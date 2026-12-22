import { parseDocumentJson, parseResultBlock } from "./core.documents.js";
import { validateMarkdownProtocolBlocks } from "./core.trace.js";
import {
  bandContractError,
  err,
  isNodeId,
  isRecord,
  ok,
  parseError,
  VALID_GATES,
  type BandContractError,
  type ContentBlock,
  type GateName,
  type ParseError,
  type Result,
  type VerificationTier,
  type WorkerRole,
} from "./core.types.js";

// ── Pipeline Plan & Band Topology ───────────────────────────────────────────

export const BAND_ORDER = [
  "Ci",
  "RCi",
  "REFS",
  "RSi",
  "DESIGN_CORE",
  "FVi",
  "APP_DESIGN",
  "Si",
  "HARNESS",
  "AFVi",
  "Pi",
  "REVIEW",
  "ADR_WRITER",
  "IMPL_PROMPT",
] as const;

export type BandName = (typeof BAND_ORDER)[number];

export interface BandNode {
  nodeId: string;
  role: WorkerRole;
  dependsOn: string[];
}

export type BandStatus =
  { readonly tag: "Declared" } | { readonly tag: "Completed" } | { readonly tag: "Skipped"; readonly reason: string };

export interface PipelineBand {
  nodes: BandNode[];
  completed: boolean;
  skipReason?: string;
  /** Only the rewind transition can carry verified evidence across revisions. */
  reusedNodeIds?: string[];
}

export function bandStatus(band: PipelineBand): BandStatus {
  if (band.completed && band.nodes.length === 0 && typeof band.skipReason === "string") {
    return { tag: "Skipped", reason: band.skipReason };
  }
  return band.completed ? { tag: "Completed" } : { tag: "Declared" };
}

export type PipelinePlan = Partial<Record<BandName, PipelineBand>>;

export const BAND_WAVE: Record<BandName, number> = {
  Ci: 0,
  RCi: 0,
  REFS: 0,
  RSi: 0,
  DESIGN_CORE: 1,
  FVi: 2,
  APP_DESIGN: 2,
  Si: 2,
  HARNESS: 2,
  AFVi: 3,
  Pi: 3,
  REVIEW: 3,
  ADR_WRITER: 4,
  IMPL_PROMPT: 4,
};

const SINGLE_NODE_BANDS: ReadonlySet<BandName> = new Set<BandName>([
  "REFS",
  "DESIGN_CORE",
  "APP_DESIGN",
  "REVIEW",
  "ADR_WRITER",
  "IMPL_PROMPT",
]);

export function bandRole(band: BandName): WorkerRole {
  return `W${BAND_WAVE[band]}.${band}` as WorkerRole;
}

export function isPipelinePlan(value: unknown): value is PipelinePlan {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([name, band]) => {
    if (!BAND_ORDER.includes(name as BandName) || !isRecord(band)) return false;
    if (typeof band.completed !== "boolean") return false;
    if (band.skipReason !== undefined && typeof band.skipReason !== "string") return false;
    if (!Array.isArray(band.nodes) || band.nodes.length > 128) return false;
    if (band.reusedNodeIds !== undefined) {
      const ids = new Set(band.nodes.map((n) => (isRecord(n) ? n.nodeId : undefined)));
      if (
        ![0, 2].includes(BAND_WAVE[name as BandName]) ||
        !Array.isArray(band.reusedNodeIds) ||
        band.reusedNodeIds.length > ids.size ||
        new Set(band.reusedNodeIds).size !== band.reusedNodeIds.length ||
        !band.reusedNodeIds.every((id) => isNodeId(id) && ids.has(id))
      )
        return false;
    }
    const expectedRole = bandRole(name as BandName);
    return band.nodes.every(
      (node) =>
        isRecord(node) &&
        isNodeId(node.nodeId) &&
        node.role === expectedRole &&
        Array.isArray(node.dependsOn) &&
        node.dependsOn.every(isNodeId)
    );
  });
}

export function configureBandResult(
  plan: PipelinePlan,
  wave: number,
  raw: Record<string, unknown>,
  verificationTier?: VerificationTier
): Result<PipelinePlan, ParseError | BandContractError> {
  const band = raw.band as BandName;
  if (!BAND_ORDER.includes(band) || BAND_WAVE[band] !== wave) {
    return err(bandContractError("Band is not in the active wave."));
  }
  if (plan[band]) {
    return err(bandContractError("Band is already declared; retry its existing nodes or rewind."));
  }
  const index = BAND_ORDER.indexOf(band);
  if (index > 0 && !plan[BAND_ORDER[index - 1]!]?.completed) {
    return err(bandContractError("Complete the preceding band first."));
  }
  if (verificationTier === "fv_fuzz" && band === "FVi" && Array.isArray(raw.nodes) && raw.nodes.length === 0) {
    return err(bandContractError("Verification tier 'fv_fuzz' requires non-empty FVi formal verification nodes."));
  }
  const candidate = {
    nodes: raw.nodes,
    completed: false,
    ...(raw.skipReason !== undefined ? { skipReason: raw.skipReason } : {}),
  };
  if (!isPipelinePlan({ [band]: candidate })) {
    return err(parseError("Invalid bounded band node declaration.", "INVALID_BAND"));
  }
  const nodes = candidate.nodes as BandNode[];
  const minimum = band === "FVi" || band === "Si" || band === "AFVi" || band === "HARNESS" ? 0 : 1;
  if (
    nodes.length < minimum ||
    (band === "HARNESS" && nodes.length !== 0 && nodes.length !== 2) ||
    (SINGLE_NODE_BANDS.has(band) && nodes.length !== 1)
  ) {
    return err(bandContractError("Band cardinality does not satisfy the pipeline contract."));
  }
  if (
    nodes.length === 0 &&
    (typeof raw.skipReason !== "string" || !raw.skipReason.trim() || raw.skipReason.length > 1024)
  ) {
    return err(parseError("An optional empty band requires a bounded skipReason.", "INVALID_BAND"));
  }
  const existing = new Set(Object.values(plan).flatMap((b) => b.nodes.map((n) => n.nodeId)));
  const ids = new Set<string>();
  for (const node of nodes) {
    if (existing.has(node.nodeId) || ids.has(node.nodeId)) {
      return err(bandContractError("Duplicate declared node ID."));
    }
    ids.add(node.nodeId);
    if (new Set(node.dependsOn).size !== node.dependsOn.length || node.dependsOn.some((id) => !existing.has(id))) {
      return err(bandContractError("Dependencies must name prior declared nodes."));
    }
  }
  if (band === "RCi") {
    const ci = plan.Ci!.nodes.map((n) => n.nodeId);
    if (
      nodes.length !== ci.length ||
      nodes.some((n) => n.dependsOn.length !== 1 || !ci.includes(n.dependsOn[0]!)) ||
      new Set(nodes.map((n) => n.dependsOn[0])).size !== ci.length
    ) {
      return err(bandContractError("Declare exactly one RCi dependent on each Ci."));
    }
  }
  if (band === "RSi") {
    const maxThreads = plan.Ci?.nodes.length ?? 0;
    if (nodes.length < 1 || nodes.length > maxThreads) {
      return err(bandContractError("RSi cardinality must be between 1 and the declared Ci thread count."));
    }
  }
  return ok({ ...plan, [band]: candidate } as PipelinePlan);
}

export function checkWaveComplete(plan: PipelinePlan | undefined, wave: number): Result<void, BandContractError> {
  if (BAND_ORDER.some((b) => BAND_WAVE[b] === wave && !plan?.[b]?.completed)) {
    return err(bandContractError("Complete every declared required band before leaving this wave."));
  }
  return ok(undefined);
}

export interface AttemptEvidence {
  readonly nodeId: string;
  readonly role: string;
  readonly phaseKey?: string;
  readonly status: string;
  readonly invalidated?: boolean;
  readonly result?: string;
  readonly verdict?: string;
  readonly contentVerdict?: string;
}

function successful(attempt: AttemptEvidence | undefined, node: BandNode): attempt is AttemptEvidence {
  return (
    !!attempt &&
    attempt.role === node.role &&
    attempt.status === "settled" &&
    !attempt.invalidated &&
    (attempt.result === "done" || attempt.result === "evolved") &&
    attempt.verdict === "PASS"
  );
}

function phaseMatches(attempt: AttemptEvidence, band: PipelineBand, phase: string): boolean {
  if (attempt.phaseKey === phase) return true;
  if (!band.reusedNodeIds?.includes(attempt.nodeId)) return false;
  const previous = /^pipeline:(\d+):W([02])$/.exec(attempt.phaseKey ?? "");
  const current = /^pipeline:(\d+):W([02])$/.exec(phase);
  return !!previous && !!current && previous[2] === current[2] && Number(previous[1]) < Number(current[1]);
}

// Mandatory shared inputs supplement declared edges. Missing edges are not evidence of independence.
function explicitInputs(plan: PipelinePlan, band: BandName, node: BandNode): boolean {
  const usesAll = (source: BandName) => plan[source]?.nodes.every((n) => node.dependsOn.includes(n.nodeId)) === true;
  switch (band) {
    case "Ci":
      return !node.dependsOn.length;
    case "RCi":
      return node.dependsOn.length === 1 && !!plan.Ci?.nodes.some((n) => node.dependsOn.includes(n.nodeId));
    case "REFS":
      return usesAll("RCi");
    case "RSi":
      return usesAll("REFS") && !!plan.RCi?.nodes.some((n) => node.dependsOn.includes(n.nodeId));
    case "FVi":
      return usesAll("DESIGN_CORE");
    case "APP_DESIGN":
      return usesAll("DESIGN_CORE") && usesAll("FVi");
    case "Si":
      return usesAll("APP_DESIGN");
    default:
      return false; // Harnesses publish multiple files; one OUTPUT_FILE cannot attest the set.
  }
}

export function rewindPipelineDecision(
  plan: PipelinePlan,
  wave: 0 | 2,
  affectedNodeIds: readonly string[] | undefined,
  attempts: Readonly<Record<string, AttemptEvidence>>,
  revision: number,
  currentArtifactAttemptIds: ReadonlySet<string>
): Result<PipelinePlan, BandContractError> {
  const next: PipelinePlan = {};
  for (const band of BAND_ORDER) {
    const declared = plan[band];
    if (declared && BAND_WAVE[band] < wave) next[band] = declared;
  }
  if (!affectedNodeIds) return ok(next);
  const target = BAND_ORDER.filter((b) => BAND_WAVE[b] === wave);
  const nodes = new Set(target.flatMap((b) => plan[b]?.nodes.map((n) => n.nodeId) ?? []));
  if (!affectedNodeIds.length || affectedNodeIds.some((id) => !nodes.has(id))) {
    return err(bandContractError("Selective rewind requires existing node IDs in the target wave."));
  }
  const dirty = new Set(affectedNodeIds);
  const latest = new Map(Object.entries(attempts).map(([id, a]) => [a.nodeId, { id, a }] as const));
  const phase = `pipeline:${revision}:W${wave}`;
  if (wave === 2) {
    const design = plan.DESIGN_CORE?.nodes[0];
    const source = design && latest.get(design.nodeId);
    if (!design || !source || !successful(source.a, design) || !currentArtifactAttemptIds.has(source.id))
      return ok(next);
  }
  let pending = false;
  for (const band of target) {
    const declared = plan[band];
    // A research rejection may need RetryRejectedResearch before REFS can be declared.
    if (!declared?.completed || (band === "REFS" && pending)) break;
    const reusedNodeIds: string[] = [];
    for (const node of declared.nodes) {
      const evidence = latest.get(node.nodeId);
      if (
        dirty.has(node.nodeId) ||
        node.dependsOn.some((id) => dirty.has(id)) ||
        !explicitInputs(plan, band, node) ||
        !evidence ||
        !phaseMatches(evidence.a, declared, phase) ||
        !successful(evidence.a, node) ||
        evidence.a.result !== "done" ||
        (band === "RCi" && evidence.a.contentVerdict !== "PASS") ||
        (band === "FVi" && evidence.a.contentVerdict !== "PROVED") ||
        !currentArtifactAttemptIds.has(evidence.id)
      ) {
        dirty.add(node.nodeId);
      } else {
        reusedNodeIds.push(node.nodeId);
      }
    }
    pending ||= reusedNodeIds.length !== declared.nodes.length;
    next[band] = { ...declared, completed: !pending, reusedNodeIds };
  }
  // W1 after research, and all W3 proofs, reviewers and sign-off, are always fresh.
  return ok(next);
}

function contentError(band: BandName, latest: AttemptEvidence): string | undefined {
  if (
    (band === "FVi" || band === "AFVi") &&
    !["PROVED", "UNVERIFIED", "COUNTEREXAMPLE"].includes(latest.contentVerdict ?? "")
  ) {
    return "Formal nodes require an explicit verification verdict.";
  }
  if (band === "Pi" && latest.contentVerdict !== "PASS" && latest.contentVerdict !== "FAIL") {
    return "Pi review nodes require an explicit PASS or FAIL verdict.";
  }
  if ((band === "RCi" || band === "REVIEW") && latest.contentVerdict !== "PASS") {
    return "Review content must have a current PASS verdict.";
  }
  return undefined;
}

export function dispatchBlocked(
  band: BandName,
  node: BandNode,
  latest: AttemptEvidence | undefined,
  phase: string
): boolean {
  if (!latest || latest.phaseKey !== phase || latest.invalidated || latest.status !== "settled") return false;
  return !latest.result || (successful(latest, node) && !contentError(band, latest));
}

export function completeBandDecision(
  plan: PipelinePlan,
  wave: number,
  band: BandName,
  attempts: Readonly<Record<string, AttemptEvidence>>,
  currentPhaseKey: string,
  pipelineRevision: number
): Result<PipelinePlan, BandContractError> {
  const declared = plan[band];
  if (!BAND_ORDER.includes(band) || BAND_WAVE[band] !== wave || !declared || declared.completed) {
    return err(bandContractError("No incomplete active declared band."));
  }
  const preceding = BAND_ORDER[BAND_ORDER.indexOf(band) - 1];
  if (preceding && !plan[preceding]?.completed) {
    return err(bandContractError("Complete the preceding band first."));
  }
  const latestByNode = new Map(Object.values(attempts).map((a) => [a.nodeId, a] as const));
  if (band === "REVIEW") {
    for (const source of ["FVi", "AFVi"] as const) {
      const proofs = plan[source];
      if (!proofs?.completed) return err(bandContractError("Complete formal bands before REVIEW."));
      const phase = `pipeline:${pipelineRevision}:W${BAND_WAVE[source]}`;
      for (const node of proofs.nodes) {
        const latest = latestByNode.get(node.nodeId);
        if (!successful(latest, node) || !phaseMatches(latest, proofs, phase) || latest.contentVerdict !== "PROVED") {
          return err(
            bandContractError("Unresolved or unverified formal evidence blocks REVIEW; rewind and resolve it first.")
          );
        }
      }
    }
  }
  for (const node of declared.nodes) {
    const latest = latestByNode.get(node.nodeId);
    if (!successful(latest, node) || !phaseMatches(latest, declared, currentPhaseKey)) {
      return err(bandContractError("Every declared node needs current verified successful evidence."));
    }
    const error = contentError(band, latest);
    if (error) return err(bandContractError(error));
  }
  return ok({ ...plan, [band]: { ...declared, completed: true } } as PipelinePlan);
}

export function retryRejectedResearchDecision(
  plan: PipelinePlan | undefined,
  wave: number,
  attempts: Readonly<Record<string, AttemptEvidence>>,
  currentPhaseKey: string,
  nodeId: string,
  rejectionAttemptId: string
): Result<
  { readonly invalidatedAttemptIds: readonly string[]; readonly pipelinePlan: PipelinePlan },
  BandContractError
> {
  if (wave !== 0 || plan?.REFS) {
    return err(bandContractError("Research rejection retry is available only before REFS is declared."));
  }
  const rejection = Object.hasOwn(attempts, rejectionAttemptId) ? attempts[rejectionAttemptId] : undefined;
  const rc = plan?.RCi?.nodes.find(
    (n) => n.nodeId === rejection?.nodeId && n.dependsOn.length === 1 && n.dependsOn[0] === nodeId
  );
  const latest = Object.entries(attempts)
    .reverse()
    .find(([, a]) => a.nodeId === rc?.nodeId && a.phaseKey === currentPhaseKey);
  if (
    !plan?.Ci ||
    !plan.RCi ||
    !rc ||
    !plan.Ci.nodes.some((n) => n.nodeId === nodeId) ||
    !rejection ||
    rejection.invalidated ||
    rejection.role !== "W0.RCi" ||
    rejection.status !== "settled" ||
    !rejection.result ||
    !["FAIL", "PASS_WITH_NOTES"].includes(rejection.contentVerdict ?? "") ||
    latest?.[0] !== rejectionAttemptId
  ) {
    return err(bandContractError("Retry requires the latest recorded RCi content rejection of this exact Ci."));
  }
  const invalidatedAttemptIds = Object.entries(attempts)
    .filter(([, a]) => a.phaseKey === currentPhaseKey && (a.nodeId === nodeId || a.nodeId === rc.nodeId))
    .map(([id]) => id);
  return ok({
    invalidatedAttemptIds,
    pipelinePlan: {
      ...plan,
      Ci: { ...plan.Ci, completed: false, reusedNodeIds: (plan.Ci.reusedNodeIds ?? []).filter((id) => id !== nodeId) },
      RCi: {
        ...plan.RCi,
        completed: false,
        reusedNodeIds: (plan.RCi.reusedNodeIds ?? []).filter((id) => id !== rc.nodeId),
      },
    },
  });
}

export function resolveImplUnitStep(params: {
  readonly previousHandoff:
    | { readonly fileName: string; readonly digest: string; readonly unitIndex: number }
    | undefined;
  readonly stateTag: string;
  readonly currentContinuation: "NextUnit" | "NextImplFile" | "Final" | undefined;
  readonly fileName: string;
  readonly digest: string;
  readonly sequence: number;
  readonly unitIds: readonly string[];
  readonly requestedUnitId: unknown;
  readonly hasNextFile: boolean;
}): Result<
  { readonly unitIndex: number; readonly continuation: "NextUnit" | "NextImplFile" | "Final" },
  BandContractError
> {
  const {
    previousHandoff,
    stateTag,
    currentContinuation,
    fileName,
    digest,
    sequence,
    unitIds,
    requestedUnitId,
    hasNextFile,
  } = params;
  const previousSequence = previousHandoff ? Number(previousHandoff.fileName.slice(1, 3)) : 0;
  const sameFile = previousHandoff?.fileName === fileName;
  if (sameFile && previousHandoff.digest !== digest) {
    return err(bandContractError("The accepted handoff changed during execution."));
  }
  if (previousHandoff && !sameFile && stateTag === "Impl" && currentContinuation === "NextUnit") {
    return err(bandContractError("Finish the current handoff's units before moving to another file."));
  }
  if (!sameFile && sequence !== previousSequence + 1) {
    return err(bandContractError("Numbered handoff files must be executed in order, beginning with .01.impl."));
  }
  const unitIndex = sameFile ? previousHandoff.unitIndex + 1 : 0;
  const expectedUnitId = unitIds[unitIndex];
  if (!expectedUnitId || requestedUnitId !== expectedUnitId) {
    return err(bandContractError("Start the next unit in the validated handoff's order."));
  }
  const continuation = unitIndex + 1 < unitIds.length ? "NextUnit" : hasNextFile ? "NextImplFile" : "Final";
  return ok({ unitIndex, continuation });
}

// ── Closing Result & Gate Observation Parser ────────────────────────────────

export interface ClosingResult {
  readonly status?: "done" | "evolved" | "failed";
  readonly contentVerdict?: string;
  readonly outputFile?: string;
  readonly summary?: string;
  readonly verdict: "PASS" | "FAIL";
}

export const GATE_METRICS: Readonly<Record<GateName, readonly string[]>> = {
  GATE_BEH: [
    "TEST_PASSED",
    "TEST_FAILED",
    "TEST_IGNORED",
    "REGRESSIONS",
    "LINT_WARNS",
    "RACE_DETECTED",
    "DEAD_COMMENTS",
    "LINT_SUPPRESSIONS",
  ],
  GATE_PERF: ["SIZE_BEFORE", "SIZE_AFTER", "SIZE_DELTA", "PEAK_RSS", "COMPILE_TIME", "BENCH_PASS_FAIL"],
  GATE_RUN: [
    "HELP_EXIT_CODE",
    "STARTUP_MS",
    "STARTUP_RSS_KB",
    "LOG_LINES_SAMPLE",
    "BAD_ARG_OUTPUT",
    "SHUTDOWN_EXIT",
    "UI_SMOKE",
  ],
  GATE_SEC: ["FUZZ_CRASHES", "AUDIT_VULNS", "UNSAFE_BLOCKS", "STUB_MARKERS", "NEW_DEPS", "SECRET_HITS"],
  GATE_DOCS: ["DOCS_DIFF_STAT", "FILE_SIZES", "LEAKAGE_HITS"],
};

const ALLOWED_NON_GATE_VERDICTS: ReadonlySet<string> = new Set(["PASS", "PROVED", "UNVERIFIED", "COUNTEREXAMPLE"]);

const NUMERIC_METRIC_KEYS: readonly string[] = [
  "TEST_PASSED",
  "TEST_FAILED",
  "TEST_IGNORED",
  "REGRESSIONS",
  "LINT_WARNS",
  "RACE_DETECTED",
  "DEAD_COMMENTS",
  "LINT_SUPPRESSIONS",
  "SIZE_BEFORE",
  "SIZE_AFTER",
  "SIZE_DELTA",
  "PEAK_RSS",
  "COMPILE_TIME",
  "HELP_EXIT_CODE",
  "STARTUP_MS",
  "STARTUP_RSS_KB",
  "SHUTDOWN_EXIT",
  "FUZZ_CRASHES",
  "AUDIT_VULNS",
  "UNSAFE_BLOCKS",
  "STUB_MARKERS",
  "SECRET_HITS",
  "LEAKAGE_HITS",
];

const ZERO_REQUIRED_METRIC_KEYS: readonly string[] = [
  "TEST_FAILED",
  "REGRESSIONS",
  "LINT_WARNS",
  "RACE_DETECTED",
  "DEAD_COMMENTS",
  "LINT_SUPPRESSIONS",
  "FUZZ_CRASHES",
  "AUDIT_VULNS",
  "STUB_MARKERS",
  "SECRET_HITS",
  "LEAKAGE_HITS",
  "HELP_EXIT_CODE",
  "SHUTDOWN_EXIT",
];

const MEASURED_TEXT_KEYS: readonly string[] = ["DOCS_DIFF_STAT", "BAD_ARG_OUTPUT", "BENCH_PASS_FAIL"];

const MEASURED_LIST_KEYS: readonly string[] = ["LOG_LINES_SAMPLE", "NEW_DEPS"];

const PLACEHOLDER_PATTERN = /placeholder|<[^>]*>|^n\/?a$|not (?:run|measured)|unknown/i;

function isMeasuredText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0 && !PLACEHOLDER_PATTERN.test(value);
}

export function parseClosingResult(
  stopReason: string,
  lastAssistantMessage: readonly ContentBlock[] | undefined,
  role: WorkerRole
): ClosingResult {
  const failed: ClosingResult = { verdict: "FAIL" };
  if (stopReason !== "completed") return failed;
  const closing = (lastAssistantMessage ?? [])
    .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("\n");
  const block = parseResultBlock(closing);
  if (!block) return failed;
  const { status, fields } = block;
  const contentVerdict = fields.VERDICT;
  const outputFile = fields.OUTPUT_FILE?.trim() || undefined;
  const rawSummary = (fields.SUMMARY?.trim() || fields.TRACE?.trim() || "").replace(/\s+/g, " ");
  const summary = rawSummary ? rawSummary.slice(0, 240) : undefined;
  const parsed: ClosingResult = {
    status,
    ...(contentVerdict ? { contentVerdict } : {}),
    ...(outputFile ? { outputFile } : {}),
    ...(summary ? { summary } : {}),
    verdict: "FAIL",
  };
  if (status === "failed") return parsed;

  if (Object.values(fields).some((val) => ARTIFACT_PLACEHOLDER_PATTERN.test(val))) {
    return parsed;
  }

  if (status === "evolved" && (role !== "W0.Ci" || !fields.EVOLVED_TOPIC?.trim())) {
    return parsed;
  }

  if (!VALID_GATES.has(role)) {
    if (role === "W1.DESIGN_CORE" && fields.INVARIANT_COUNT !== undefined) {
      const count = parseNonNegativeInt(fields.INVARIANT_COUNT);
      if (count === null || count < 3 || count > 12) return parsed;
    }
    if (role === "W2.APP_DESIGN") {
      if (!isEmptyJsonArray(fields.FR_UNCOVERED)) return parsed;
    }
    if (role === "W2.HARNESS" && fields.COMPILE_EXIT_STATUS?.trim() !== "0") {
      return parsed;
    }
    if (role === "W3.Pi" && contentVerdict === "PASS" && fields.BLOCKER_COUNT !== undefined) {
      if (parseNonNegativeInt(fields.BLOCKER_COUNT) !== 0) return parsed;
    }
    if (role === "W3.REVIEW" && contentVerdict === "PASS") {
      for (const key of ["COUNTEREXAMPLE_COUNT", "BLOCKER_COUNT", "GAP_COUNT"] as const) {
        if (fields[key] !== undefined && parseNonNegativeInt(fields[key]) !== 0) return parsed;
      }
    }
    if (role === "W4.IMPL_PROMPT") {
      if (fields.FR_UNCOVERED !== undefined && !isEmptyJsonArray(fields.FR_UNCOVERED)) return parsed;
      if (fields.UNIT_COUNT !== undefined) {
        const units = parseNonNegativeInt(fields.UNIT_COUNT);
        if (units === null || units < 1) return parsed;
      }
    }
    const verdictOk =
      contentVerdict === undefined ||
      ALLOWED_NON_GATE_VERDICTS.has(contentVerdict) ||
      (role === "W3.Pi" && contentVerdict === "FAIL");
    return {
      ...parsed,
      verdict: verdictOk ? "PASS" : "FAIL",
    };
  }

  if (status !== "done" || contentVerdict !== "PASS" || !fields.OBSERVE || !block.observeBeforeVerdict) {
    return parsed;
  }
  const decoded = parseDocumentJson(fields.OBSERVE);
  if (!decoded.ok) return parsed;
  const observe = decoded.value;

  const requiredMetrics = GATE_METRICS[role as GateName];
  if (
    !isRecord(observe) ||
    !Array.isArray(observe.exitStatuses) ||
    observe.exitStatuses.length === 0 ||
    observe.exitStatuses.length > 64 ||
    observe.exitStatuses.some((code) => code !== 0) ||
    requiredMetrics.some((key) => !Object.hasOwn(observe, key)) ||
    (observe.diagnostics !== undefined &&
      (!Array.isArray(observe.diagnostics) ||
        observe.diagnostics.length > 20 ||
        observe.diagnostics.some((line) => typeof line !== "string" || line.includes("\n")))) ||
    observe.incomplete === true ||
    observe.clipped === true
  ) {
    return parsed;
  }

  if (
    NUMERIC_METRIC_KEYS.some(
      (key) =>
        Object.hasOwn(observe, key) &&
        (typeof observe[key] !== "number" ||
          !Number.isFinite(observe[key]) ||
          (key !== "SIZE_DELTA" && (observe[key] as number) < 0))
    )
  ) {
    return parsed;
  }

  if (MEASURED_TEXT_KEYS.some((key) => Object.hasOwn(observe, key) && !isMeasuredText(observe[key]))) {
    return parsed;
  }

  if (Object.hasOwn(observe, "BENCH_PASS_FAIL") && observe.BENCH_PASS_FAIL !== "PASS") {
    return parsed;
  }

  if (
    Object.hasOwn(observe, "UI_SMOKE") &&
    observe.UI_SMOKE !== true &&
    (!isMeasuredText(observe.UI_SMOKE) || /fail|skip|incomplete/i.test(String(observe.UI_SMOKE)))
  ) {
    return parsed;
  }

  for (const key of MEASURED_LIST_KEYS) {
    if (
      Object.hasOwn(observe, key) &&
      (!Array.isArray(observe[key]) || !(observe[key] as unknown[]).every(isMeasuredText))
    ) {
      return parsed;
    }
  }

  if (
    Object.hasOwn(observe, "FILE_SIZES") &&
    (!isRecord(observe.FILE_SIZES) ||
      Object.keys(observe.FILE_SIZES).length === 0 ||
      Object.values(observe.FILE_SIZES).some((size) => typeof size !== "number" || !Number.isFinite(size) || size < 0))
  ) {
    return parsed;
  }

  if (role === "GATE_BEH" && (observe.TEST_PASSED as number) < 1) {
    return parsed;
  }

  if (ZERO_REQUIRED_METRIC_KEYS.some((key) => Object.hasOwn(observe, key) && observe[key] !== 0)) {
    return parsed;
  }

  return { ...parsed, verdict: "PASS" };
}

// ── Pure Closing-Result & Role Artifact Contract Validators ─────────────────

const ARTIFACT_PLACEHOLDER_PATTERN = /\b(?:TBD|SPEC_NEEDED)\b/i;
const ARTIFACT_VERDICT_LINE = /^##\s+Verdict\s*:\s*([A-Z_]+)/m;

function parseNonNegativeInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

function isEmptyJsonArray(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length === 0;
  } catch {
    return false;
  }
}

export const ROLE_ARTIFACT_MARKERS: Readonly<Partial<Record<WorkerRole, readonly string[]>>> = {
  "W0.RCi": ["## Verdict:"],
  "W0.RSi": ["## Findings"],
  "W1.DESIGN_CORE": ["## Invariants"],
  "W2.FVi": ["## Verdict:"],
  "W3.AFVi": ["## Verdict:"],
  "W3.Pi": ["## Verdict:", "## Findings", "## Summary"],
  "W3.REVIEW": ["## Verdict:"],
};

const PROTOCOL_DESIGN_ROLES: ReadonlySet<WorkerRole> = new Set(["W1.DESIGN_CORE", "W2.APP_DESIGN", "W2.Si"]);

export function validateRoleArtifact(
  role: WorkerRole,
  content: string,
  expectedVerdict?: string
): Result<void, string> {
  if (!content.trim()) {
    return err(`Artifact for '${role}' is empty.`);
  }
  if (ARTIFACT_PLACEHOLDER_PATTERN.test(content)) {
    return err(`Artifact for '${role}' contains forbidden placeholder token (TBD or SPEC_NEEDED).`);
  }
  const required = ROLE_ARTIFACT_MARKERS[role];
  if (required) {
    for (const marker of required) {
      if (!content.includes(marker)) {
        return err(`Artifact for '${role}' is missing required section heading '${marker}'.`);
      }
    }
  }
  if (PROTOCOL_DESIGN_ROLES.has(role)) {
    const protocolCheck = validateMarkdownProtocolBlocks(role, content);
    if (!protocolCheck.ok) return protocolCheck;
  }
  if (expectedVerdict) {
    const match = ARTIFACT_VERDICT_LINE.exec(content);
    if (match && match[1] !== expectedVerdict) {
      return err(
        `Artifact verdict '${match[1]}' for '${role}' contradicts closing RESULT verdict '${expectedVerdict}'.`
      );
    }
  }
  return ok(undefined);
}
