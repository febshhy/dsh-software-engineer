import { contextDomainObjects } from "./context.js";
import {
  err,
  type GateName,
  isRecord,
  ok,
  type Result,
  type UiAdrDigest,
  type UiArtifactLink,
  type UiAttemptView,
  type UiBandSummary,
  type UiFailureSummary,
  type UiHandoffUnit,
  type UiInvariantView,
  type UiProtocolBlock,
  type UiStateTag,
  type UiWaveTask,
  type UiWriteLock,
  type WaveTaskStage,
  type WorkflowUiSnapshot,
  type WorktreeStage,
} from "./core.types.js";
import { parseSnapshotExtras } from "./extract.js";

const VALID_STATE_TAGS: ReadonlySet<string> = new Set([
  "Idle",
  "Pipeline",
  "WaitingSignOff",
  "Impl",
  "Migration",
  "Halted",
]);
const VALID_STAGES: ReadonlySet<string> = new Set(["all", "context", "trigger", "impl"]);
const VALID_GATES: ReadonlySet<string> = new Set([
  "GATE_BEH",
  "GATE_PERF",
  "GATE_RUN",
  "GATE_SEC",
  "GATE_DOCS",
]);
const VALID_ARTIFACT_KINDS: ReadonlySet<string> = new Set([
  "context",
  "design",
  "review",
  "proof",
  "adr",
  "handoff",
  "output",
]);
const VALID_TASK_STAGES: ReadonlySet<string> = new Set([
  "Empty",
  "Context",
  "Designing",
  "Review",
  "Handoff",
  "Implementing",
]);

function asSnapshotString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function isGateName(value: unknown): value is GateName {
  return typeof value === "string" && VALID_GATES.has(value);
}

function parseGates(raw: unknown): GateName[] {
  return Array.isArray(raw) ? raw.filter(isGateName) : [];
}

export function parseSnapshot(raw: unknown): Result<WorkflowUiSnapshot, string> {
  if (!isRecord(raw)) {
    return err("Snapshot must be an object.");
  }
  if (raw.schemaVersion !== 1) {
    return err("Unsupported snapshot schemaVersion.");
  }
  if (typeof raw.sequence !== "number" || !Number.isSafeInteger(raw.sequence) || raw.sequence < 0) {
    return err("Snapshot sequence must be a non-negative integer.");
  }
  if (typeof raw.stateTag !== "string" || !VALID_STATE_TAGS.has(raw.stateTag)) {
    return err("Invalid snapshot stateTag.");
  }
  if (
    raw.worktreeStage !== undefined
    && (typeof raw.worktreeStage !== "string" || !VALID_STAGES.has(raw.worktreeStage))
  ) {
    return err("Invalid snapshot worktreeStage.");
  }
  const worktreeStage: WorktreeStage = (raw.worktreeStage as WorktreeStage | undefined) ?? "all";
  const runId = raw.runId === null ? null : (asSnapshotString(raw.runId) ?? null);
  const bands: UiBandSummary[] = Array.isArray(raw.bands)
    ? raw.bands
        .filter(isRecord)
        .filter(
          (b) =>
            typeof b.band === "string"
            && typeof b.wave === "number"
            && typeof b.completed === "boolean",
        )
        .map((b) => ({
          band: b.band as string,
          wave: b.wave as number,
          completed: b.completed as boolean,
          nodeIds: Array.isArray(b.nodeIds)
            ? b.nodeIds.filter((n): n is string => typeof n === "string")
            : [],
          ...(asSnapshotString(b.skipReason)
            ? { skipReason: asSnapshotString(b.skipReason)! }
            : {}),
        }))
    : [];
  const attempts: UiAttemptView[] = [];
  if (Array.isArray(raw.attempts)) {
    for (const a of raw.attempts) {
      if (
        !isRecord(a)
        || typeof a.attemptId !== "string"
        || typeof a.nodeId !== "string"
        || typeof a.role !== "string"
      ) {
        return err("Invalid snapshot attempt entry.");
      }
      if (
        a.status !== "reserved"
        && a.status !== "running"
        && a.status !== "settled"
        && a.status !== "cancelled"
      ) {
        return err(`Invalid snapshot attempt status '${String(a.status)}'.`);
      }
      attempts.push({
        attemptId: a.attemptId,
        name: asSnapshotString(a.name) ?? a.nodeId,
        nodeId: a.nodeId,
        role: a.role,
        status: a.status,
        ...(a.verdict === "PASS" || a.verdict === "FAIL" ? { verdict: a.verdict } : {}),
        ...(a.result === "done" || a.result === "evolved" || a.result === "failed"
          ? { result: a.result }
          : {}),
        ...(asSnapshotString(a.contentVerdict)
          ? { contentVerdict: asSnapshotString(a.contentVerdict)! }
          : {}),
        ...(asSnapshotString(a.provider) ? { provider: asSnapshotString(a.provider)! } : {}),
        ...(asSnapshotString(a.model) ? { model: asSnapshotString(a.model)! } : {}),
        ...(asSnapshotString(a.effort) ? { effort: asSnapshotString(a.effort)! } : {}),
        ...(asSnapshotString(a.outputFile) ? { outputFile: asSnapshotString(a.outputFile)! } : {}),
        ...(asSnapshotString(a.summary) ? { summary: asSnapshotString(a.summary)! } : {}),
        ...(a.invalidated === true ? { invalidated: true } : {}),
        ...(asSnapshotString(a.writeScope) ? { writeScope: asSnapshotString(a.writeScope)! } : {}),
      });
    }
  }
  const handoffUnits: UiHandoffUnit[] = Array.isArray(raw.handoffUnits)
    ? raw.handoffUnits
        .filter(isRecord)
        .filter((u) => typeof u.id === "string")
        .map(function mapHandoffUnit(u) {
          return {
            id: u.id as string,
            ...(asSnapshotString(u.slug) ? { slug: asSnapshotString(u.slug)! } : {}),
            ...(typeof u.waveGroup === "number" ? { waveGroup: u.waveGroup } : {}),
            dependsOn: Array.isArray(u.dependsOn)
              ? u.dependsOn.filter((d): d is string => typeof d === "string")
              : [],
            requiredGates: parseGates(u.requiredGates),
            writePaths: Array.isArray(u.writePaths)
              ? u.writePaths.filter((p): p is string => typeof p === "string")
              : [],
            ...(Array.isArray(u.frIds) && u.frIds.length
              ? { frIds: u.frIds.filter((x): x is string => typeof x === "string") }
              : {}),
            ...(Array.isArray(u.invariantSlugs) && u.invariantSlugs.length
              ? {
                  invariantSlugs: u.invariantSlugs.filter(
                    (x): x is string => typeof x === "string",
                  ),
                }
              : {}),
            ...(Array.isArray(u.domainShapes) && u.domainShapes.length
              ? { domainShapes: u.domainShapes.filter((x): x is string => typeof x === "string") }
              : {}),
            ...(Array.isArray(u.errorTypes) && u.errorTypes.length
              ? { errorTypes: u.errorTypes.filter((x): x is string => typeof x === "string") }
              : {}),
            ...(Array.isArray(u.portDeps) && u.portDeps.length
              ? { portDeps: u.portDeps.filter((x): x is string => typeof x === "string") }
              : {}),
            ...(Array.isArray(u.codePaths) && u.codePaths.length
              ? { codePaths: u.codePaths.filter((x): x is string => typeof x === "string") }
              : {}),
            ...(Array.isArray(u.testPaths) && u.testPaths.length
              ? { testPaths: u.testPaths.filter((x): x is string => typeof x === "string") }
              : {}),
            ...(Array.isArray(u.requirements) && u.requirements.length
              ? { requirements: u.requirements.filter((x): x is string => typeof x === "string") }
              : {}),
            ...(Array.isArray(u.testCases) && u.testCases.length
              ? { testCases: u.testCases.filter((x): x is string => typeof x === "string") }
              : {}),
            ...(isRecord(u.gateCriteria)
              ? (function extractGateCriteria() {
                  const gc = Object.fromEntries(
                    Object.entries(u.gateCriteria)
                      .filter(
                        (e): e is [string, unknown[]] => isGateName(e[0]) && Array.isArray(e[1]),
                      )
                      .map(([k, v]): [string, string[]] => [
                        k,
                        v.filter((x): x is string => typeof x === "string"),
                      ])
                      .filter(([, v]) => v.length > 0),
                  );
                  return Object.keys(gc).length ? { gateCriteria: gc } : {};
                })()
              : {}),
            ...(asSnapshotString(u.protocolReason)
              ? { protocolReason: asSnapshotString(u.protocolReason)! }
              : {}),
            ...(asSnapshotString(u.handoffFile)
              ? { handoffFile: asSnapshotString(u.handoffFile)! }
              : {}),
          };
        })
    : [];
  const artifacts: UiArtifactLink[] = Array.isArray(raw.artifacts)
    ? raw.artifacts
        .filter(isRecord)
        .filter(
          (f) =>
            typeof f.kind === "string"
            && VALID_ARTIFACT_KINDS.has(f.kind)
            && typeof f.label === "string"
            && typeof f.path === "string",
        )
        .map((f) => ({
          kind: f.kind as UiArtifactLink["kind"],
          label: f.label as string,
          path: f.path as string,
          exists: f.exists === true,
          ...(typeof f.wave === "number" && Number.isInteger(f.wave) && f.wave >= 0 && f.wave <= 5
            ? { wave: f.wave }
            : {}),
          ...(typeof f.mtimeMs === "number" && Number.isFinite(f.mtimeMs) && f.mtimeMs >= 0
            ? { mtimeMs: Math.floor(f.mtimeMs) }
            : {}),
        }))
    : [];

  function parseProtocols(input: unknown): UiProtocolBlock[] | undefined {
    if (!Array.isArray(input)) {
      return undefined;
    }
    return input
      .filter(isRecord)
      .filter(
        (p) =>
          asSnapshotString(p.sourcePath) && asSnapshotString(p.label) && asSnapshotString(p.text),
      )
      .map((p) => ({
        sourcePath: asSnapshotString(p.sourcePath)!,
        label: asSnapshotString(p.label)!,
        text: asSnapshotString(p.text)!,
      }));
  }

  const tasks: UiWaveTask[] | undefined = Array.isArray(raw.tasks)
    ? raw.tasks
        .filter(isRecord)
        .filter(
          (t) =>
            asSnapshotString(t.slug)
            && asSnapshotString(t.slotDir)
            && typeof t.stage === "string"
            && VALID_TASK_STAGES.has(t.stage),
        )
        .map((t) => {
          const taskDomainObjects = Array.isArray(t.domainObjects)
            ? contextDomainObjects(t.domainObjects)
            : [];
          const taskProtocols = parseProtocols(t.protocols);
          return {
            slug: asSnapshotString(t.slug)!,
            slotDir: asSnapshotString(t.slotDir)!,
            stage: t.stage as WaveTaskStage,
            ...(taskDomainObjects.length > 0 ? { domainObjects: taskDomainObjects } : {}),
            ...(taskProtocols && taskProtocols.length > 0 ? { protocols: taskProtocols } : {}),
            ...(asSnapshotString(t.problem) ? { problem: asSnapshotString(t.problem)! } : {}),
            artifactCount:
              typeof t.artifactCount === "number"
              && Number.isInteger(t.artifactCount)
              && t.artifactCount >= 0
                ? t.artifactCount
                : 0,
            handoffFiles: Array.isArray(t.handoffFiles)
              ? t.handoffFiles.filter((x): x is string => typeof x === "string" && x.length > 0)
              : [],
            ...(t.hasContext === true ? { hasContext: true } : {}),
            ...(t.hasReview === true ? { hasReview: true } : {}),
            ...(typeof t.unitCount === "number" && Number.isInteger(t.unitCount) && t.unitCount >= 0
              ? { unitCount: t.unitCount }
              : {}),
            ...(typeof t.mtimeMs === "number" && Number.isFinite(t.mtimeMs) && t.mtimeMs >= 0
              ? { mtimeMs: Math.floor(t.mtimeMs) }
              : {}),
            ...parseSnapshotExtras(t),
          };
        })
    : undefined;
  const protocols: UiProtocolBlock[] | undefined = parseProtocols(raw.protocols);
  const invariants: UiInvariantView[] | undefined = Array.isArray(raw.invariants)
    ? raw.invariants
        .filter(isRecord)
        .filter(
          (inv) =>
            asSnapshotString(inv.id) && asSnapshotString(inv.version) && asSnapshotString(inv.path),
        )
        .map((inv) => ({
          id: asSnapshotString(inv.id)!,
          version: asSnapshotString(inv.version)!,
          status: inv.status === "PROVED" || inv.status === "FAILED" ? inv.status : "UNKNOWN",
          path: asSnapshotString(inv.path)!,
          ...(Array.isArray(inv.versions) && inv.versions.length
            ? { versions: inv.versions.filter((x): x is string => typeof x === "string") }
            : {}),
          ...(inv.appSurface === true ? { appSurface: true } : {}),
          ...(inv.tool === "quint" || inv.tool === "bend2" || inv.tool === "pbt_fuzz"
            ? { tool: inv.tool }
            : {}),
          ...(asSnapshotString(inv.statement)
            ? { statement: asSnapshotString(inv.statement)! }
            : {}),
        }))
    : undefined;
  const adrs: UiAdrDigest[] | undefined = Array.isArray(raw.adrs)
    ? raw.adrs
        .filter(isRecord)
        .filter(
          (a) => asSnapshotString(a.id) && asSnapshotString(a.title) && asSnapshotString(a.path),
        )
        .map((a) => ({
          id: asSnapshotString(a.id)!,
          title: asSnapshotString(a.title)!,
          path: asSnapshotString(a.path)!,
          ...(asSnapshotString(a.status) ? { status: asSnapshotString(a.status)! } : {}),
          ...(asSnapshotString(a.date) ? { date: asSnapshotString(a.date)! } : {}),
          ...(asSnapshotString(a.scope) ? { scope: asSnapshotString(a.scope)! } : {}),
          ...(Array.isArray(a.refs) && a.refs.length
            ? { refs: a.refs.filter((x): x is string => typeof x === "string") }
            : {}),
        }))
    : undefined;
  const activeScopes: UiWriteLock[] = Array.isArray(raw.activeScopes)
    ? raw.activeScopes
        .filter(isRecord)
        .filter(
          (s) =>
            typeof s.sessionId === "string"
            && typeof s.role === "string"
            && typeof s.scope === "string",
        )
        .map((s) => ({
          sessionId: s.sessionId as string,
          role: s.role as string,
          scope: s.scope as string,
        }))
    : [];
  const fsRaw = isRecord(raw.failureSummary) ? raw.failureSummary : {};
  const failureSummary: UiFailureSummary = {
    consecutiveFailureCount:
      typeof fsRaw.consecutiveFailureCount === "number" && fsRaw.consecutiveFailureCount >= 0
        ? Math.floor(fsRaw.consecutiveFailureCount)
        : 0,
    lastErrorSig: typeof fsRaw.lastErrorSig === "string" ? fsRaw.lastErrorSig : null,
    ...(isGateName(fsRaw.lastFailedGate) ? { lastFailedGate: fsRaw.lastFailedGate } : {}),
  };
  const verificationTier =
    raw.verificationTier === "pbt_fuzz"
    || raw.verificationTier === "targeted_fv"
    || raw.verificationTier === "fv_fuzz"
      ? raw.verificationTier
      : undefined;
  const lastRewind =
    isRecord(raw.lastRewind)
    && typeof raw.lastRewind.wave === "number"
    && asSnapshotString(raw.lastRewind.reason)
      ? { wave: raw.lastRewind.wave, reason: asSnapshotString(raw.lastRewind.reason)! }
      : undefined;
  const continuation =
    raw.continuation === "NextUnit"
    || raw.continuation === "NextImplFile"
    || raw.continuation === "Final"
      ? raw.continuation
      : undefined;
  const unitStatusesRaw = isRecord(raw.unitStatuses) ? raw.unitStatuses : undefined;
  const unitStatuses: Record<string, "Active" | "Committed" | "Skipped"> | undefined =
    unitStatusesRaw
      ? Object.fromEntries(
          Object.entries(unitStatusesRaw).filter(
            (entry): entry is [string, "Active" | "Committed" | "Skipped"] =>
              entry[0].length > 0
              && (entry[1] === "Active" || entry[1] === "Committed" || entry[1] === "Skipped"),
          ),
        )
      : undefined;
  return ok({
    schemaVersion: 1,
    sequence: raw.sequence,
    runId,
    stateTag: raw.stateTag as UiStateTag,
    worktreeStage,
    ...(verificationTier ? { verificationTier } : {}),
    ...(asSnapshotString(raw.slotDir) ? { slotDir: asSnapshotString(raw.slotDir)! } : {}),
    ...(typeof raw.wave === "number" ? { wave: raw.wave } : {}),
    ...(lastRewind ? { lastRewind } : {}),
    ...(typeof raw.afterWave === "number" ? { afterWave: raw.afterWave } : {}),
    ...(asSnapshotString(raw.unitId) ? { unitId: asSnapshotString(raw.unitId)! } : {}),
    ...(typeof raw.epoch === "number" ? { epoch: raw.epoch } : {}),
    requiredGates: parseGates(raw.requiredGates),
    passedGates: parseGates(raw.passedGates),
    ...(asSnapshotString(raw.haltReason) ? { haltReason: asSnapshotString(raw.haltReason)! } : {}),
    ...(typeof raw.lastSignOffRewindAtMs === "number"
    && Number.isFinite(raw.lastSignOffRewindAtMs)
    && raw.lastSignOffRewindAtMs >= 0
      ? { lastSignOffRewindAtMs: Math.floor(raw.lastSignOffRewindAtMs) }
      : {}),
    ...(asSnapshotString(raw.handoffFile)
      ? { handoffFile: asSnapshotString(raw.handoffFile)! }
      : {}),
    ...(typeof raw.handoffUnitIndex === "number"
    && Number.isInteger(raw.handoffUnitIndex)
    && raw.handoffUnitIndex >= 0
      ? { handoffUnitIndex: raw.handoffUnitIndex }
      : {}),
    ...(raw.unitOutcome === "Active"
    || raw.unitOutcome === "Committed"
    || raw.unitOutcome === "Skipped"
      ? { unitOutcome: raw.unitOutcome }
      : {}),
    ...(continuation ? { continuation } : {}),
    ...(unitStatuses && Object.keys(unitStatuses).length > 0 ? { unitStatuses } : {}),
    ...(isRecord(raw.handoffSummary)
      ? {
          handoffSummary: {
            ...(asSnapshotString(raw.handoffSummary.summary)
              ? { summary: asSnapshotString(raw.handoffSummary.summary)! }
              : {}),
            frCoverage: Array.isArray(raw.handoffSummary.frCoverage)
              ? raw.handoffSummary.frCoverage.filter((x): x is string => typeof x === "string")
              : [],
            verifiedInvariants: Array.isArray(raw.handoffSummary.verifiedInvariants)
              ? raw.handoffSummary.verifiedInvariants.filter(
                  (x): x is string => typeof x === "string",
                )
              : [],
            deferredFrs: Array.isArray(raw.handoffSummary.deferredFrs)
              ? raw.handoffSummary.deferredFrs.filter((x): x is string => typeof x === "string")
              : [],
            ...(asSnapshotString(raw.handoffSummary.variant)
              ? { variant: asSnapshotString(raw.handoffSummary.variant)! }
              : {}),
            ...(Array.isArray(raw.handoffSummary.strategies) && raw.handoffSummary.strategies.length
              ? {
                  strategies: raw.handoffSummary.strategies.filter(
                    (x): x is string => typeof x === "string",
                  ),
                }
              : {}),
            ...(typeof raw.handoffSummary.sequence === "number"
              ? { sequence: raw.handoffSummary.sequence }
              : {}),
            ...(typeof raw.handoffSummary.fileCount === "number"
              ? { fileCount: raw.handoffSummary.fileCount }
              : {}),
          },
        }
      : {}),
    ...parseSnapshotExtras(raw),
    bands,
    attempts,
    handoffUnits,
    artifacts,
    ...(tasks && tasks.length > 0 ? { tasks } : {}),
    ...(protocols && protocols.length > 0 ? { protocols } : {}),
    ...(invariants && invariants.length > 0 ? { invariants } : {}),
    ...(adrs && adrs.length > 0 ? { adrs } : {}),
    activeScopes,
    failureSummary,
  });
}
