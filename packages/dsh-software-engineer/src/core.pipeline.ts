import {
  type ClosingResult,
  GATE_METRICS,
  parseClosingResult,
  ROLE_ARTIFACT_MARKERS,
  validateRoleArtifact,
} from "./core.closing.js";
import {
  type BandContractError,
  bandContractError,
  err,
  isNodeId,
  isRecord,
  ok,
  type ParseError,
  parseError,
  type Result,
  type VerificationTier,
  type WorkerRole,
} from "./core.types.js";

export {
  type ClosingResult,
  GATE_METRICS,
  parseClosingResult,
  ROLE_ARTIFACT_MARKERS,
  validateRoleArtifact,
};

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

export interface PipelineBand {
  nodes: BandNode[];
  completed: boolean;
  skipReason?: string;
  /** Only the rewind transition can carry verified evidence across revisions. */
  reusedNodeIds?: string[];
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
  if (!isRecord(value)) {
    return false;
  }
  return Object.entries(value).every(function isValidBandEntry([name, band]) {
    if (!BAND_ORDER.includes(name as BandName) || !isRecord(band)) {
      return false;
    }
    if (typeof band.completed !== "boolean") {
      return false;
    }
    if (band.skipReason !== undefined && typeof band.skipReason !== "string") {
      return false;
    }
    if (!Array.isArray(band.nodes) || band.nodes.length > 128) {
      return false;
    }
    if (band.reusedNodeIds !== undefined) {
      const ids = new Set(band.nodes.map((n) => (isRecord(n) ? n.nodeId : undefined)));
      const reusableWave = [0, 2].includes(BAND_WAVE[name as BandName]);
      const validReused =
        reusableWave
        && Array.isArray(band.reusedNodeIds)
        && band.reusedNodeIds.length <= ids.size
        && new Set(band.reusedNodeIds).size === band.reusedNodeIds.length
        && band.reusedNodeIds.every((id) => isNodeId(id) && ids.has(id));
      if (!validReused) {
        return false;
      }
    }
    const expectedRole = bandRole(name as BandName);
    return band.nodes.every(
      (node) =>
        isRecord(node)
        && isNodeId(node.nodeId)
        && node.role === expectedRole
        && Array.isArray(node.dependsOn)
        && node.dependsOn.every(isNodeId),
    );
  });
}

export function configureBandResult(
  plan: PipelinePlan,
  wave: number,
  raw: Record<string, unknown>,
  verificationTier?: VerificationTier,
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
  if (
    verificationTier === "fv_fuzz"
    && band === "FVi"
    && Array.isArray(raw.nodes)
    && raw.nodes.length === 0
  ) {
    return err(
      bandContractError(
        "Verification tier 'fv_fuzz' requires non-empty FVi formal verification nodes.",
      ),
    );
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
  const invalidHarnessCount = band === "HARNESS" && nodes.length !== 0 && nodes.length !== 2;
  const invalidSingleCount = SINGLE_NODE_BANDS.has(band) && nodes.length !== 1;
  if (nodes.length < minimum || invalidHarnessCount || invalidSingleCount) {
    return err(bandContractError("Band cardinality does not satisfy the pipeline contract."));
  }
  if (
    nodes.length === 0
    && (typeof raw.skipReason !== "string"
      || !raw.skipReason.trim()
      || raw.skipReason.length > 1024)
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
    if (
      new Set(node.dependsOn).size !== node.dependsOn.length
      || node.dependsOn.some((id) => !existing.has(id))
    ) {
      return err(bandContractError("Dependencies must name prior declared nodes."));
    }
  }
  if (band === "RCi") {
    const ci = plan.Ci!.nodes.map((n) => n.nodeId);
    if (
      nodes.length !== ci.length
      || nodes.some((n) => n.dependsOn.length !== 1 || !ci.includes(n.dependsOn[0]!))
      || new Set(nodes.map((n) => n.dependsOn[0])).size !== ci.length
    ) {
      return err(bandContractError("Declare exactly one RCi dependent on each Ci."));
    }
  }
  if (band === "RSi") {
    const maxThreads = plan.Ci?.nodes.length ?? 0;
    if (nodes.length < 1 || nodes.length > maxThreads) {
      return err(
        bandContractError("RSi cardinality must be between 1 and the declared Ci thread count."),
      );
    }
  }
  return ok({ ...plan, [band]: candidate } as PipelinePlan);
}

export function checkWaveComplete(
  plan: PipelinePlan | undefined,
  wave: number,
): Result<void, BandContractError> {
  if (BAND_ORDER.some((b) => BAND_WAVE[b] === wave && !plan?.[b]?.completed)) {
    return err(
      bandContractError("Complete every declared required band before leaving this wave."),
    );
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

function successful(
  attempt: AttemptEvidence | undefined,
  node: BandNode,
): attempt is AttemptEvidence {
  return (
    Boolean(attempt)
    && attempt!.role === node.role
    && attempt!.status === "settled"
    && !attempt!.invalidated
    && (attempt!.result === "done" || attempt!.result === "evolved")
    && attempt!.verdict === "PASS"
  );
}

function phaseMatches(attempt: AttemptEvidence, band: PipelineBand, phase: string): boolean {
  if (attempt.phaseKey === phase) {
    return true;
  }
  if (!band.reusedNodeIds?.includes(attempt.nodeId)) {
    return false;
  }
  const previous = /^pipeline:(\d+):W([02])$/.exec(attempt.phaseKey ?? "");
  const current = /^pipeline:(\d+):W([02])$/.exec(phase);
  if (!previous || !current) {
    return false;
  }
  return previous[2] === current[2] && Number(previous[1]) < Number(current[1]);
}

// Mandatory shared inputs supplement declared edges. Missing edges are not evidence of independence.
function explicitInputs(plan: PipelinePlan, band: BandName, node: BandNode): boolean {
  const depSet = new Set(node.dependsOn);
  const usesAll = (source: BandName) =>
    plan[source]?.nodes.every((n) => depSet.has(n.nodeId)) === true;
  switch (band) {
    case "Ci":
      return !node.dependsOn.length;
    case "RCi":
      return (
        node.dependsOn.length === 1 && Boolean(plan.Ci?.nodes.some((n) => depSet.has(n.nodeId)))
      );
    case "REFS":
      return usesAll("RCi");
    case "RSi":
      return usesAll("REFS") && Boolean(plan.RCi?.nodes.some((n) => depSet.has(n.nodeId)));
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
  currentArtifactAttemptIds: ReadonlySet<string>,
): Result<PipelinePlan, BandContractError> {
  const next: PipelinePlan = {};
  for (const band of BAND_ORDER) {
    const declared = plan[band];
    if (declared && BAND_WAVE[band] < wave) {
      next[band] = declared;
    }
  }
  if (!affectedNodeIds) {
    return ok(next);
  }
  const target = BAND_ORDER.filter((b) => BAND_WAVE[b] === wave);
  const nodes = new Set(target.flatMap((b) => plan[b]?.nodes.map((n) => n.nodeId) ?? []));
  if (!affectedNodeIds.length || affectedNodeIds.some((id) => !nodes.has(id))) {
    return err(
      bandContractError("Selective rewind requires existing node IDs in the target wave."),
    );
  }
  const dirty = new Set(affectedNodeIds);
  const latest = new Map(Object.entries(attempts).map(([id, a]) => [a.nodeId, { id, a }] as const));
  const phase = `pipeline:${revision}:W${wave}`;
  if (wave === 2) {
    const design = plan.DESIGN_CORE?.nodes[0];
    const source = design && latest.get(design.nodeId);
    if (
      !design
      || !source
      || !successful(source.a, design)
      || !currentArtifactAttemptIds.has(source.id)
    ) {
      return ok(next);
    }
  }
  let pending = false;
  for (const band of target) {
    const declared = plan[band];
    // A research rejection may need RetryRejectedResearch before REFS can be declared.
    if (!declared?.completed || (band === "REFS" && pending)) {
      break;
    }
    const reusedNodeIds: string[] = [];

    function canReuseNode(node: BandNode, bandDef: PipelineBand): boolean {
      if (dirty.has(node.nodeId) || node.dependsOn.some((id) => dirty.has(id))) {
        return false;
      }
      if (!explicitInputs(plan, band, node)) {
        return false;
      }
      const evidence = latest.get(node.nodeId);
      if (!evidence || !phaseMatches(evidence.a, bandDef, phase)) {
        return false;
      }
      if (!successful(evidence.a, node) || evidence.a.result !== "done") {
        return false;
      }
      if (band === "RCi" && evidence.a.contentVerdict !== "PASS") {
        return false;
      }
      if (band === "FVi" && evidence.a.contentVerdict !== "PROVED") {
        return false;
      }
      return currentArtifactAttemptIds.has(evidence.id);
    }

    for (const node of declared.nodes) {
      if (canReuseNode(node, declared)) {
        reusedNodeIds.push(node.nodeId);
      } else {
        dirty.add(node.nodeId);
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
    (band === "FVi" || band === "AFVi")
    && !["PROVED", "UNVERIFIED", "COUNTEREXAMPLE"].includes(latest.contentVerdict ?? "")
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
  phase: string,
): boolean {
  if (!latest || latest.phaseKey !== phase || latest.invalidated || latest.status !== "settled") {
    return false;
  }
  return !latest.result || (successful(latest, node) && !contentError(band, latest));
}

export function completeBandDecision(
  plan: PipelinePlan,
  wave: number,
  band: BandName,
  attempts: Readonly<Record<string, AttemptEvidence>>,
  currentPhaseKey: string,
  pipelineRevision: number,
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
      if (!proofs?.completed) {
        return err(bandContractError("Complete formal bands before REVIEW."));
      }
      const phase = `pipeline:${pipelineRevision}:W${BAND_WAVE[source]}`;
      for (const node of proofs.nodes) {
        const latest = latestByNode.get(node.nodeId);
        if (
          !successful(latest, node)
          || !phaseMatches(latest, proofs, phase)
          || latest.contentVerdict !== "PROVED"
        ) {
          return err(
            bandContractError(
              "Unresolved or unverified formal evidence blocks REVIEW; rewind and resolve it first.",
            ),
          );
        }
      }
    }
  }
  for (const node of declared.nodes) {
    const latest = latestByNode.get(node.nodeId);
    if (!successful(latest, node) || !phaseMatches(latest, declared, currentPhaseKey)) {
      return err(
        bandContractError("Every declared node needs current verified successful evidence."),
      );
    }
    const error = contentError(band, latest);
    if (error) {
      return err(bandContractError(error));
    }
  }
  return ok({ ...plan, [band]: { ...declared, completed: true } } as PipelinePlan);
}

export function retryRejectedResearchDecision(
  plan: PipelinePlan | undefined,
  wave: number,
  attempts: Readonly<Record<string, AttemptEvidence>>,
  currentPhaseKey: string,
  nodeId: string,
  rejectionAttemptId: string,
): Result<
  { readonly invalidatedAttemptIds: readonly string[]; readonly pipelinePlan: PipelinePlan },
  BandContractError
> {
  if (wave !== 0 || plan?.REFS) {
    return err(
      bandContractError("Research rejection retry is available only before REFS is declared."),
    );
  }
  const rejection = Object.hasOwn(attempts, rejectionAttemptId)
    ? attempts[rejectionAttemptId]
    : undefined;
  const rc = plan?.RCi?.nodes.find(
    (n) => n.nodeId === rejection?.nodeId && n.dependsOn.length === 1 && n.dependsOn[0] === nodeId,
  );
  const latest = Object.entries(attempts)
    .reverse()
    .find(([, a]) => a.nodeId === rc?.nodeId && a.phaseKey === currentPhaseKey);
  const retryMsg = "Retry requires the latest recorded RCi content rejection of this exact Ci.";
  if (!plan?.Ci || !plan.RCi || !rc || !rejection) {
    return err(bandContractError(retryMsg));
  }
  const isSettledRciRejection =
    plan.Ci.nodes.some((n) => n.nodeId === nodeId)
    && !rejection.invalidated
    && rejection.role === "W0.RCi"
    && rejection.status === "settled"
    && Boolean(rejection.result)
    && ["FAIL", "PASS_WITH_NOTES"].includes(rejection.contentVerdict ?? "");
  if (!isSettledRciRejection || latest?.[0] !== rejectionAttemptId) {
    return err(bandContractError(retryMsg));
  }
  const invalidatedAttemptIds = Object.entries(attempts)
    .filter(
      ([, a]) => a.phaseKey === currentPhaseKey && (a.nodeId === nodeId || a.nodeId === rc.nodeId),
    )
    .map(([id]) => id);
  return ok({
    invalidatedAttemptIds,
    pipelinePlan: {
      ...plan,
      Ci: {
        ...plan.Ci,
        completed: false,
        reusedNodeIds: (plan.Ci.reusedNodeIds ?? []).filter((id) => id !== nodeId),
      },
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
    return err(
      bandContractError("Finish the current handoff's units before moving to another file."),
    );
  }
  if (!sameFile && sequence !== previousSequence + 1) {
    return err(
      bandContractError(
        "Numbered handoff files must be executed in order, beginning with .01.impl.",
      ),
    );
  }
  const unitIndex = sameFile ? previousHandoff.unitIndex + 1 : 0;
  const expectedUnitId = unitIds[unitIndex];
  if (!expectedUnitId || requestedUnitId !== expectedUnitId) {
    return err(bandContractError("Start the next unit in the validated handoff's order."));
  }
  let continuation: "NextUnit" | "NextImplFile" | "Final" = "Final";
  if (unitIndex + 1 < unitIds.length) {
    continuation = "NextUnit";
  } else if (hasNextFile) {
    continuation = "NextImplFile";
  }
  return ok({ unitIndex, continuation });
}
