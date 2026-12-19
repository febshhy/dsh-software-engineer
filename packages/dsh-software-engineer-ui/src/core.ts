// ── Pure GUI Design Graph Core (Zero DOM, Zero I/O, Zero Async) ─────────────

export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };
export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

export type UiStateTag = "Idle" | "Pipeline" | "WaitingSignOff" | "Impl" | "Migration" | "Halted";
export type WorktreeStage = "all" | "context" | "trigger" | "impl";
export type GateName = "GATE_BEH" | "GATE_PERF" | "GATE_RUN" | "GATE_SEC" | "GATE_DOCS";
export type WorkflowPhase = "context" | "execute" | "impl";
export type ViewPhase = WorkflowPhase | "files";
export type PhaseSelection = ViewPhase | "auto";
export type PresenceMode = "Foreground" | "Inert" | "Hidden-Preserved" | "Unmounted";

export interface UiAttemptView {
  readonly attemptId: string;
  readonly name: string;
  readonly nodeId: string;
  readonly role: string;
  readonly status: "reserved" | "running" | "settled" | "cancelled";
  readonly verdict?: "PASS" | "FAIL";
  readonly result?: "done" | "evolved" | "failed";
  readonly contentVerdict?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly outputFile?: string;
  readonly summary?: string;
  readonly invalidated?: boolean;
  readonly writeScope?: string;
}

export interface UiBandSummary {
  readonly band: string;
  readonly wave: number;
  readonly completed: boolean;
  readonly nodeIds: readonly string[];
  readonly skipReason?: string;
}

export interface UiHandoffUnit {
  readonly id: string; readonly slug?: string; readonly waveGroup?: number;
  readonly dependsOn: readonly string[]; readonly requiredGates: readonly GateName[]; readonly writePaths: readonly string[];
  readonly frIds?: readonly string[]; readonly invariantSlugs?: readonly string[];
  readonly domainShapes?: readonly string[]; readonly errorTypes?: readonly string[];
  readonly portDeps?: readonly string[]; readonly codePaths?: readonly string[]; readonly testPaths?: readonly string[];
  readonly requirements?: readonly string[]; readonly testCases?: readonly string[];
  readonly gateCriteria?: Readonly<Record<string, readonly string[]>>;
  readonly protocolReason?: string; readonly handoffFile?: string;
}

export interface UiArtifactLink {
  readonly kind: "context" | "design" | "review" | "proof" | "adr" | "handoff" | "output";
  readonly label: string;
  readonly path: string;
  readonly exists: boolean;
  readonly wave?: number;
  readonly mtimeMs?: number;
}

export interface UiWriteLock {
  readonly sessionId: string;
  readonly role: string;
  readonly scope: string;
}

export interface UiFailureSummary {
  readonly consecutiveFailureCount: number;
  readonly lastErrorSig: string | null;
  readonly lastFailedGate?: GateName;
}

export interface UiHandoffSummary {
  readonly summary?: string; readonly frCoverage: readonly string[];
  readonly verifiedInvariants: readonly string[]; readonly deferredFrs: readonly string[];
  readonly variant?: string; readonly strategies?: readonly string[]; readonly sequence?: number; readonly fileCount?: number;
}

export type WaveTaskStage = "Empty" | "Context" | "Designing" | "Review" | "Handoff" | "Implementing";

import { contextDomainObjects, contextExamples, contextStrings, type ContextDomainObject, type ContextExample } from "./context.js";
import { parseSnapshotExtras, type UiArchitectureDigest, type UiContextSummary, type UiGateMetric, type UiObservedTrace, type UiOverviewDigest, type UiResearchSummary, type UiReviewDigest, type UiSnapshotExtras, type UiSurfaceDigest, type UiTimelineEvent } from "./extract.js";
export { contextDomainObjects, contextExamples, contextStrings, type ContextDomainObject, type ContextExample, type UiArchitectureDigest, type UiContextSummary, type UiGateMetric, type UiObservedTrace, type UiOverviewDigest, type UiResearchSummary, type UiReviewDigest, type UiSnapshotExtras, type UiSurfaceDigest, type UiTimelineEvent };

export interface UiWaveTask extends UiSnapshotExtras {
  readonly examples?: readonly ContextExample[]; readonly domainObjects?: readonly ContextDomainObject[];
  readonly openQuestions?: readonly string[]; readonly protocols?: readonly UiProtocolBlock[];
  readonly slug: string; readonly slotDir: string; readonly stage: WaveTaskStage;
  readonly problem?: string; readonly artifactCount: number; readonly handoffFiles: readonly string[];
  readonly hasContext?: boolean; readonly hasReview?: boolean; readonly unitCount?: number; readonly mtimeMs?: number;
}

export interface UiProtocolBlock {
  readonly sourcePath: string;
  readonly label: string;
  readonly text: string;
}

export interface UiInvariantView {
  readonly id: string; readonly version: string; readonly status: "PROVED" | "FAILED" | "UNKNOWN"; readonly path: string;
  readonly versions?: readonly string[]; readonly appSurface?: boolean; readonly tool?: "quint" | "bend2"; readonly statement?: string;
}

export interface UiAdrDigest {
  readonly id: string; readonly title: string; readonly status?: string; readonly path: string;
  readonly date?: string; readonly scope?: string; readonly refs?: readonly string[];
}

export interface WorkflowUiSnapshot extends UiSnapshotExtras {
  readonly schemaVersion: 1;
  readonly sequence: number;
  readonly runId: string | null;
  readonly stateTag: UiStateTag;
  readonly worktreeStage: WorktreeStage;
  readonly verificationTier?: "pbt_fuzz" | "targeted_fv" | "fv_fuzz";
  readonly slotDir?: string;
  readonly wave?: number;
  readonly lastRewind?: { readonly wave: number; readonly reason: string };
  readonly afterWave?: number;
  readonly unitId?: string;
  readonly epoch?: number;
  readonly requiredGates: readonly GateName[];
  readonly passedGates: readonly GateName[];
  readonly haltReason?: string;
  readonly bands: readonly UiBandSummary[];
  readonly attempts: readonly UiAttemptView[];
  readonly handoffFile?: string;
  readonly handoffUnitIndex?: number;
  readonly unitOutcome?: "Active" | "Committed" | "Skipped";
  readonly continuation?: "NextUnit" | "NextImplFile" | "Final";
  readonly unitStatuses?: Readonly<Record<string, "Active" | "Committed" | "Skipped">>;
  readonly handoffSummary?: UiHandoffSummary;
  readonly lastSignOffRewindAtMs?: number;
  readonly handoffUnits: readonly UiHandoffUnit[];
  readonly artifacts: readonly UiArtifactLink[];
  readonly tasks?: readonly UiWaveTask[];
  readonly protocols?: readonly UiProtocolBlock[];
  readonly invariants?: readonly UiInvariantView[];
  readonly adrs?: readonly UiAdrDigest[];
  readonly activeScopes: readonly UiWriteLock[];
  readonly failureSummary: UiFailureSummary;
}

// ── §1 & §2: Closed State (4 Lifetimes, Zero Boolean Flags) ─────────────────

export type RemoteData =
  | { readonly tag: "Loading"; readonly reqId: string }
  | { readonly tag: "Empty" }
  | { readonly tag: "Ready"; readonly snapshot: WorkflowUiSnapshot; readonly freshness: "Live" | "Stale" }
  | { readonly tag: "Failed"; readonly reason: string; readonly canRetry: boolean };

export type StreamState =
  | { readonly tag: "Idle" }
  | { readonly tag: "Subscribing" }
  | { readonly tag: "Live"; readonly lastSeq: number; readonly runId: string | null }
  | { readonly tag: "Reconnecting"; readonly attempt: number };

export type CopyNotice =
  | { readonly tag: "CopyPending"; readonly noticeId: string; readonly label: string }
  | { readonly tag: "None" }
  | { readonly tag: "Copied"; readonly noticeId: string; readonly label: string }
  | { readonly tag: "CopyFailed"; readonly noticeId: string }
  | { readonly tag: "OpenFailed"; readonly noticeId: string };

export type Selection =
  | { readonly tag: "None" }
  | { readonly tag: "Band"; readonly band: string }
  | { readonly tag: "Unit"; readonly unitId: string };

export interface UiState {
  readonly sessionId: string;
  readonly viewPhase: PhaseSelection;
  readonly selection: Selection;
  readonly panelVisibility: "Foreground" | "Hidden-Preserved";
  readonly remote: RemoteData;
  readonly stream: StreamState;
  readonly locksDrawer: "Collapsed" | "Expanded";
  readonly guideModal: "Closed" | "Open";
  readonly copyNotice: CopyNotice;
  readonly paneWidth: number;
  readonly reducedMotion: boolean;
}

// ── §5: Closed Inputs (User, Host/OS, Async) ────────────────────────────────

export type UiInput =
  | { readonly tag: "SelectPhase"; readonly phase: ViewPhase }
  | { readonly tag: "FollowLivePhase" }
  | { readonly tag: "SelectTarget"; readonly selection: Selection }
  | { readonly tag: "ToggleLocks" }
  | { readonly tag: "CopyCommand"; readonly noticeId: string; readonly label: string; readonly text: string }
  | { readonly tag: "OpenArtifact"; readonly path: string }
  | { readonly tag: "OpenGuide" }
  | { readonly tag: "CloseGuide" }
  | { readonly tag: "RetryFetch"; readonly reqId: string }
  | { readonly tag: "SessionChanged"; readonly sessionId: string; readonly reqId: string }
  | { readonly tag: "PanelVisibilityChanged"; readonly visibility: "Foreground" | "Hidden-Preserved" }
  | { readonly tag: "PaneResized"; readonly width: number }
  | { readonly tag: "ReducedMotionChanged"; readonly reducedMotion: boolean }
  | { readonly tag: "SnapshotOk"; readonly reqId: string; readonly snapshot: WorkflowUiSnapshot }
  | { readonly tag: "SnapshotErr"; readonly reqId: string; readonly reason: string }
  | { readonly tag: "StreamPush"; readonly snapshot: WorkflowUiSnapshot }
  | { readonly tag: "StreamDropped" }
  | { readonly tag: "CopySucceeded"; readonly noticeId: string }
  | { readonly tag: "CopyFailed"; readonly noticeId: string }
  | { readonly tag: "OpenResourceFailed"; readonly noticeId: string }
  | { readonly tag: "CopyNoticeExpired"; readonly noticeId: string };

// ── §6: Cancellable Keyed Effects, Subscriptions & Host Commands ────────────

export type UiEffect =
  | { readonly tag: "FetchSnapshot"; readonly key: "fetch-snapshot"; readonly sessionId: string; readonly reqId: string }
  | { readonly tag: "CopyToClipboard"; readonly text: string; readonly noticeId: string }
  | { readonly tag: "ScheduleCopyNoticeExpiry"; readonly key: "copy-notice"; readonly noticeId: string }
  | { readonly tag: "OpenResource"; readonly address: string }
  | { readonly tag: "Focus"; readonly target: "guide-modal" | "guide-trigger" };

export type UiSubscription =
  | { readonly tag: "WorkflowStream"; readonly sessionId: string };

export interface UiStepOutcome {
  readonly state: UiState;
  readonly effects: readonly UiEffect[];
}

// ── §5: Boundary Parser (unknown -> WorkflowUiSnapshot) ─────────────────────

const VALID_STATE_TAGS: ReadonlySet<string> = new Set(["Idle", "Pipeline", "WaitingSignOff", "Impl", "Migration", "Halted"]);
const VALID_STAGES: ReadonlySet<string> = new Set(["all", "context", "trigger", "impl"]);
const VALID_GATES: ReadonlySet<string> = new Set(["GATE_BEH", "GATE_PERF", "GATE_RUN", "GATE_SEC", "GATE_DOCS"]);
const VALID_ARTIFACT_KINDS: ReadonlySet<string> = new Set(["context", "design", "review", "proof", "adr", "handoff", "output"]);
const VALID_TASK_STAGES: ReadonlySet<string> = new Set(["Empty", "Context", "Designing", "Review", "Handoff", "Implementing"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function isGateName(value: unknown): value is GateName {
  return typeof value === "string" && VALID_GATES.has(value);
}

function parseGates(raw: unknown): GateName[] {
  return Array.isArray(raw) ? raw.filter(isGateName) : [];
}

export function parseSnapshot(raw: unknown): Result<WorkflowUiSnapshot, string> {
  if (!isRecord(raw)) return err("Snapshot must be an object.");
  if (raw.schemaVersion !== 1) return err("Unsupported snapshot schemaVersion.");
  if (typeof raw.sequence !== "number" || !Number.isSafeInteger(raw.sequence) || raw.sequence < 0) {
    return err("Snapshot sequence must be a non-negative integer.");
  }
  if (typeof raw.stateTag !== "string" || !VALID_STATE_TAGS.has(raw.stateTag)) {
    return err("Invalid snapshot stateTag.");
  }
  if (raw.worktreeStage !== undefined && (typeof raw.worktreeStage !== "string" || !VALID_STAGES.has(raw.worktreeStage))) {
    return err("Invalid snapshot worktreeStage.");
  }
  const worktreeStage: WorktreeStage = (raw.worktreeStage as WorktreeStage | undefined) ?? "all";
  const runId = raw.runId === null ? null : (asString(raw.runId) ?? null);
  const bands: UiBandSummary[] = Array.isArray(raw.bands)
    ? raw.bands
        .filter(isRecord)
        .filter((b) => typeof b.band === "string" && typeof b.wave === "number" && typeof b.completed === "boolean")
        .map((b) => ({
          band: b.band as string,
          wave: b.wave as number,
          completed: b.completed as boolean,
          nodeIds: Array.isArray(b.nodeIds) ? b.nodeIds.filter((n): n is string => typeof n === "string") : [],
          ...(asString(b.skipReason) ? { skipReason: asString(b.skipReason)! } : {}),
        }))
    : [];
  const attempts: UiAttemptView[] = [];
  if (Array.isArray(raw.attempts)) {
    for (const a of raw.attempts) {
      if (!isRecord(a) || typeof a.attemptId !== "string" || typeof a.nodeId !== "string" || typeof a.role !== "string") {
        return err("Invalid snapshot attempt entry.");
      }
      if (a.status !== "reserved" && a.status !== "running" && a.status !== "settled" && a.status !== "cancelled") {
        return err(`Invalid snapshot attempt status '${String(a.status)}'.`);
      }
      attempts.push({
        attemptId: a.attemptId,
        name: asString(a.name) ?? a.nodeId,
        nodeId: a.nodeId,
        role: a.role,
        status: a.status,
        ...(a.verdict === "PASS" || a.verdict === "FAIL" ? { verdict: a.verdict } : {}),
        ...(a.result === "done" || a.result === "evolved" || a.result === "failed" ? { result: a.result } : {}),
        ...(asString(a.contentVerdict) ? { contentVerdict: asString(a.contentVerdict)! } : {}),
        ...(asString(a.provider) ? { provider: asString(a.provider)! } : {}),
        ...(asString(a.model) ? { model: asString(a.model)! } : {}),
        ...(asString(a.effort) ? { effort: asString(a.effort)! } : {}),
        ...(asString(a.outputFile) ? { outputFile: asString(a.outputFile)! } : {}),
        ...(asString(a.summary) ? { summary: asString(a.summary)! } : {}),
        ...(a.invalidated === true ? { invalidated: true } : {}),
        ...(asString(a.writeScope) ? { writeScope: asString(a.writeScope)! } : {}),
      });
    }
  }
  const handoffUnits: UiHandoffUnit[] = Array.isArray(raw.handoffUnits)
    ? raw.handoffUnits
        .filter(isRecord)
        .filter((u) => typeof u.id === "string")
        .map((u) => ({
          id: u.id as string,
          ...(asString(u.slug) ? { slug: asString(u.slug)! } : {}),
          ...(typeof u.waveGroup === "number" ? { waveGroup: u.waveGroup } : {}),
          dependsOn: Array.isArray(u.dependsOn) ? u.dependsOn.filter((d): d is string => typeof d === "string") : [],
          requiredGates: parseGates(u.requiredGates),
          writePaths: Array.isArray(u.writePaths) ? u.writePaths.filter((p): p is string => typeof p === "string") : [],
          ...(Array.isArray(u.frIds) && u.frIds.length ? { frIds: u.frIds.filter((x): x is string => typeof x === "string") } : {}),
          ...(Array.isArray(u.invariantSlugs) && u.invariantSlugs.length ? { invariantSlugs: u.invariantSlugs.filter((x): x is string => typeof x === "string") } : {}),
          ...(Array.isArray(u.domainShapes) && u.domainShapes.length ? { domainShapes: u.domainShapes.filter((x): x is string => typeof x === "string") } : {}),
          ...(Array.isArray(u.errorTypes) && u.errorTypes.length ? { errorTypes: u.errorTypes.filter((x): x is string => typeof x === "string") } : {}),
          ...(Array.isArray(u.portDeps) && u.portDeps.length ? { portDeps: u.portDeps.filter((x): x is string => typeof x === "string") } : {}),
          ...(Array.isArray(u.codePaths) && u.codePaths.length ? { codePaths: u.codePaths.filter((x): x is string => typeof x === "string") } : {}),
          ...(Array.isArray(u.testPaths) && u.testPaths.length ? { testPaths: u.testPaths.filter((x): x is string => typeof x === "string") } : {}),
          ...(Array.isArray(u.requirements) && u.requirements.length ? { requirements: u.requirements.filter((x): x is string => typeof x === "string") } : {}),
          ...(Array.isArray(u.testCases) && u.testCases.length ? { testCases: u.testCases.filter((x): x is string => typeof x === "string") } : {}),
          ...(isRecord(u.gateCriteria) ? (() => {
            const gc = Object.fromEntries(Object.entries(u.gateCriteria).filter((e): e is [string, unknown[]] => isGateName(e[0]) && Array.isArray(e[1])).map(([k, v]): [string, string[]] => [k, v.filter((x): x is string => typeof x === "string")]).filter(([, v]) => v.length > 0));
            return Object.keys(gc).length ? { gateCriteria: gc } : {};
          })() : {}),
          ...(asString(u.protocolReason) ? { protocolReason: asString(u.protocolReason)! } : {}),
          ...(asString(u.handoffFile) ? { handoffFile: asString(u.handoffFile)! } : {}),
        }))
    : [];
  const artifacts: UiArtifactLink[] = Array.isArray(raw.artifacts)
    ? raw.artifacts
        .filter(isRecord)
        .filter((f) => typeof f.kind === "string" && VALID_ARTIFACT_KINDS.has(f.kind) && typeof f.label === "string" && typeof f.path === "string")
        .map((f) => ({
          kind: f.kind as UiArtifactLink["kind"],
          label: f.label as string,
          path: f.path as string,
          exists: f.exists === true,
          ...(typeof f.wave === "number" && Number.isInteger(f.wave) && f.wave >= 0 && f.wave <= 5 ? { wave: f.wave } : {}),
          ...(typeof f.mtimeMs === "number" && Number.isFinite(f.mtimeMs) && f.mtimeMs >= 0 ? { mtimeMs: Math.floor(f.mtimeMs) } : {}),
        }))
    : [];
  const parseProtocols = (input: unknown): UiProtocolBlock[] | undefined =>
    Array.isArray(input)
      ? input
          .filter(isRecord)
          .filter((p) => asString(p.sourcePath) && asString(p.label) && asString(p.text))
          .map((p) => ({
            sourcePath: asString(p.sourcePath)!,
            label: asString(p.label)!,
            text: asString(p.text)!,
          }))
      : undefined;
  const tasks: UiWaveTask[] | undefined = Array.isArray(raw.tasks)
    ? raw.tasks
        .filter(isRecord)
        .filter((t) => asString(t.slug) && asString(t.slotDir) && typeof t.stage === "string" && VALID_TASK_STAGES.has(t.stage))
        .map((t) => {
          const taskExamples = Array.isArray(t.examples) ? contextExamples(t.examples) : [];
          const taskDomainObjects = Array.isArray(t.domainObjects) ? contextDomainObjects(t.domainObjects) : [];
          const taskOpenQuestions = Array.isArray(t.openQuestions) ? contextStrings(t.openQuestions) : [];
          const taskProtocols = parseProtocols(t.protocols);
          return {
            slug: asString(t.slug)!,
            slotDir: asString(t.slotDir)!,
            stage: t.stage as WaveTaskStage,
            ...(taskExamples.length > 0 ? { examples: taskExamples } : {}),
            ...(taskDomainObjects.length > 0 ? { domainObjects: taskDomainObjects } : {}),
            ...(taskOpenQuestions.length > 0 ? { openQuestions: taskOpenQuestions } : {}),
            ...(taskProtocols && taskProtocols.length > 0 ? { protocols: taskProtocols } : {}),
            ...(asString(t.problem) ? { problem: asString(t.problem)! } : {}),
            artifactCount: typeof t.artifactCount === "number" && Number.isInteger(t.artifactCount) && t.artifactCount >= 0 ? t.artifactCount : 0,
            handoffFiles: Array.isArray(t.handoffFiles) ? t.handoffFiles.filter((x): x is string => typeof x === "string" && x.length > 0) : [],
            ...(t.hasContext === true ? { hasContext: true } : {}),
            ...(t.hasReview === true ? { hasReview: true } : {}),
            ...(typeof t.unitCount === "number" && Number.isInteger(t.unitCount) && t.unitCount >= 0 ? { unitCount: t.unitCount } : {}),
            ...(typeof t.mtimeMs === "number" && Number.isFinite(t.mtimeMs) && t.mtimeMs >= 0 ? { mtimeMs: Math.floor(t.mtimeMs) } : {}),
            ...parseSnapshotExtras(t),
          };
        })
    : undefined;
  const protocols: UiProtocolBlock[] | undefined = parseProtocols(raw.protocols);
  const invariants: UiInvariantView[] | undefined = Array.isArray(raw.invariants)
    ? raw.invariants
        .filter(isRecord)
        .filter((inv) => asString(inv.id) && asString(inv.version) && asString(inv.path))
        .map((inv) => ({
          id: asString(inv.id)!, version: asString(inv.version)!,
          status: inv.status === "PROVED" || inv.status === "FAILED" ? inv.status : "UNKNOWN", path: asString(inv.path)!,
          ...(Array.isArray(inv.versions) && inv.versions.length ? { versions: inv.versions.filter((x): x is string => typeof x === "string") } : {}),
          ...(inv.appSurface === true ? { appSurface: true } : {}),
          ...(inv.tool === "quint" || inv.tool === "bend2" ? { tool: inv.tool } : {}),
          ...(asString(inv.statement) ? { statement: asString(inv.statement)! } : {}),
        }))
    : undefined;
  const adrs: UiAdrDigest[] | undefined = Array.isArray(raw.adrs)
    ? raw.adrs
        .filter(isRecord)
        .filter((a) => asString(a.id) && asString(a.title) && asString(a.path))
        .map((a) => ({
          id: asString(a.id)!, title: asString(a.title)!, path: asString(a.path)!,
          ...(asString(a.status) ? { status: asString(a.status)! } : {}),
          ...(asString(a.date) ? { date: asString(a.date)! } : {}),
          ...(asString(a.scope) ? { scope: asString(a.scope)! } : {}),
          ...(Array.isArray(a.refs) && a.refs.length ? { refs: a.refs.filter((x): x is string => typeof x === "string") } : {}),
        }))
    : undefined;
  const activeScopes: UiWriteLock[] = Array.isArray(raw.activeScopes)
    ? raw.activeScopes
        .filter(isRecord)
        .filter((s) => typeof s.sessionId === "string" && typeof s.role === "string" && typeof s.scope === "string")
        .map((s) => ({ sessionId: s.sessionId as string, role: s.role as string, scope: s.scope as string }))
    : [];
  const fsRaw = isRecord(raw.failureSummary) ? raw.failureSummary : {};
  const failureSummary: UiFailureSummary = {
    consecutiveFailureCount: typeof fsRaw.consecutiveFailureCount === "number" && fsRaw.consecutiveFailureCount >= 0 ? Math.floor(fsRaw.consecutiveFailureCount) : 0,
    lastErrorSig: typeof fsRaw.lastErrorSig === "string" ? fsRaw.lastErrorSig : null,
    ...(isGateName(fsRaw.lastFailedGate) ? { lastFailedGate: fsRaw.lastFailedGate } : {}),
  };
  const verificationTier =
    raw.verificationTier === "pbt_fuzz" || raw.verificationTier === "targeted_fv" || raw.verificationTier === "fv_fuzz"
      ? raw.verificationTier
      : undefined;
  const lastRewind =
    isRecord(raw.lastRewind) && typeof raw.lastRewind.wave === "number" && asString(raw.lastRewind.reason)
      ? { wave: raw.lastRewind.wave, reason: asString(raw.lastRewind.reason)! }
      : undefined;
  const continuation =
    raw.continuation === "NextUnit" || raw.continuation === "NextImplFile" || raw.continuation === "Final"
      ? raw.continuation
      : undefined;
  const unitStatusesRaw = isRecord(raw.unitStatuses) ? raw.unitStatuses : undefined;
  const unitStatuses: Record<string, "Active" | "Committed" | "Skipped"> | undefined = unitStatusesRaw
    ? Object.fromEntries(
        Object.entries(unitStatusesRaw).filter(
          (entry): entry is [string, "Active" | "Committed" | "Skipped"] =>
            entry[0].length > 0 && (entry[1] === "Active" || entry[1] === "Committed" || entry[1] === "Skipped")
        )
      )
    : undefined;
  return ok({
    schemaVersion: 1,
    sequence: raw.sequence,
    runId,
    stateTag: raw.stateTag as UiStateTag,
    worktreeStage,
    ...(verificationTier ? { verificationTier } : {}),
    ...(asString(raw.slotDir) ? { slotDir: asString(raw.slotDir)! } : {}),
    ...(typeof raw.wave === "number" ? { wave: raw.wave } : {}),
    ...(lastRewind ? { lastRewind } : {}),
    ...(typeof raw.afterWave === "number" ? { afterWave: raw.afterWave } : {}),
    ...(asString(raw.unitId) ? { unitId: asString(raw.unitId)! } : {}),
    ...(typeof raw.epoch === "number" ? { epoch: raw.epoch } : {}),
    requiredGates: parseGates(raw.requiredGates),
    passedGates: parseGates(raw.passedGates),
    ...(asString(raw.haltReason) ? { haltReason: asString(raw.haltReason)! } : {}),
    ...(typeof raw.lastSignOffRewindAtMs === "number" && Number.isFinite(raw.lastSignOffRewindAtMs) && raw.lastSignOffRewindAtMs >= 0 ? { lastSignOffRewindAtMs: Math.floor(raw.lastSignOffRewindAtMs) } : {}),
    ...(asString(raw.handoffFile) ? { handoffFile: asString(raw.handoffFile)! } : {}),
    ...(typeof raw.handoffUnitIndex === "number" && Number.isInteger(raw.handoffUnitIndex) && raw.handoffUnitIndex >= 0 ? { handoffUnitIndex: raw.handoffUnitIndex } : {}),
    ...(raw.unitOutcome === "Active" || raw.unitOutcome === "Committed" || raw.unitOutcome === "Skipped" ? { unitOutcome: raw.unitOutcome } : {}),
    ...(continuation ? { continuation } : {}),
    ...(unitStatuses && Object.keys(unitStatuses).length > 0 ? { unitStatuses } : {}),
    ...(isRecord(raw.handoffSummary) ? {
      handoffSummary: {
        ...(asString(raw.handoffSummary.summary) ? { summary: asString(raw.handoffSummary.summary)! } : {}),
        frCoverage: Array.isArray(raw.handoffSummary.frCoverage) ? raw.handoffSummary.frCoverage.filter((x): x is string => typeof x === "string") : [],
        verifiedInvariants: Array.isArray(raw.handoffSummary.verifiedInvariants) ? raw.handoffSummary.verifiedInvariants.filter((x): x is string => typeof x === "string") : [],
        deferredFrs: Array.isArray(raw.handoffSummary.deferredFrs) ? raw.handoffSummary.deferredFrs.filter((x): x is string => typeof x === "string") : [],
        ...(asString(raw.handoffSummary.variant) ? { variant: asString(raw.handoffSummary.variant)! } : {}),
        ...(Array.isArray(raw.handoffSummary.strategies) && raw.handoffSummary.strategies.length ? { strategies: raw.handoffSummary.strategies.filter((x): x is string => typeof x === "string") } : {}),
        ...(typeof raw.handoffSummary.sequence === "number" ? { sequence: raw.handoffSummary.sequence } : {}),
        ...(typeof raw.handoffSummary.fileCount === "number" ? { fileCount: raw.handoffSummary.fileCount } : {}),
      },
    } : {}),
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

// ── Initial State Constructor (Deep-Link / Reload Safe) ─────────────────────

export function createInitialUiState(
  sessionId: string,
  reqId: string,
  opts?: { paneWidth?: number; reducedMotion?: boolean; defaultPhase?: PhaseSelection; panelVisibility?: UiState["panelVisibility"] }
): UiStepOutcome {
  const panelVisibility = opts?.panelVisibility ?? "Foreground";
  const state: UiState = {
    sessionId,
    viewPhase: opts?.defaultPhase ?? "auto",
    selection: { tag: "None" },
    panelVisibility,
    remote: { tag: "Loading", reqId },
    stream: panelVisibility === "Foreground" ? { tag: "Subscribing" } : { tag: "Idle" },
    locksDrawer: "Collapsed",
    guideModal: "Closed",
    copyNotice: { tag: "None" },
    paneWidth: opts?.paneWidth ?? 420,
    reducedMotion: opts?.reducedMotion ?? false,
  };
  return {
    state,
    effects: panelVisibility === "Foreground" ? [{ tag: "FetchSnapshot", key: "fetch-snapshot", sessionId, reqId }] : [],
  };
}

// ── §3 & §5: Total, Idempotent Step(S, In) -> (S', Fx[]) ────────────────────

function selectionsEqual(a: Selection, b: Selection): boolean {
  if (a.tag !== b.tag) return false;
  if (a.tag === "None") return true;
  if (a.tag === "Band" && b.tag === "Band") return a.band === b.band;
  return a.tag === "Unit" && b.tag === "Unit" && a.unitId === b.unitId;
}

function dataEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => dataEqual(v, b[i]));
  const ar = a as Record<string, unknown>, br = b as Record<string, unknown>, ak = Object.keys(ar);
  return ak.length === Object.keys(br).length && ak.every((k) => Object.prototype.hasOwnProperty.call(br, k) && dataEqual(ar[k], br[k]));
}

function retainedSelection(state: UiState, snap: WorkflowUiSnapshot): Selection {
  const { selection, remote } = state;
  if (remote.tag === "Ready" && remote.snapshot.runId === snap.runId) {
    if (selection.tag === "Unit" && snap.handoffUnits.some(unit => unit.id === selection.unitId)) return selection;
    if (selection.tag === "Band" && snap.bands.some(band => band.band === selection.band)) return selection;
  }
  return { tag: "None" };
}

function snapshotRemote(snap: WorkflowUiSnapshot): RemoteData {
  // An idle run can still carry indexed files, worktree metadata or history.
  const empty = snap.stateTag === "Idle" && snap.runId === null && !snap.slotDir &&
    snap.worktreeStage === "all" && snap.wave === undefined && snap.afterWave === undefined &&
    snap.unitId === undefined && snap.epoch === undefined && !snap.haltReason &&
    snap.attempts.length === 0 && snap.artifacts.length === 0 && snap.handoffUnits.length === 0 &&
    (!snap.tasks || snap.tasks.length === 0) && (!snap.protocols || snap.protocols.length === 0) &&
    snap.bands.length === 0 && snap.activeScopes.length === 0 && snap.requiredGates.length === 0 &&
    snap.passedGates.length === 0 && snap.failureSummary.consecutiveFailureCount === 0 &&
    snap.failureSummary.lastErrorSig === null && !snap.failureSummary.lastFailedGate;
  return empty ? { tag: "Empty" } : { tag: "Ready", snapshot: snap, freshness: "Live" };
}

export function stepUi(state: UiState, input: UiInput): UiStepOutcome {
  switch (input.tag) {
    case "SelectPhase":
      return state.viewPhase === input.phase ? { state, effects: [] } : { state: { ...state, viewPhase: input.phase }, effects: [] };
    case "FollowLivePhase":
      return state.viewPhase === "auto" ? { state, effects: [] } : { state: { ...state, viewPhase: "auto" }, effects: [] };

    case "SelectTarget": {
      if (selectionsEqual(state.selection, input.selection)) return { state, effects: [] };
      return { state: { ...state, selection: input.selection }, effects: [] };
    }

    case "ToggleLocks":
      return {
        state: { ...state, locksDrawer: state.locksDrawer === "Collapsed" ? "Expanded" : "Collapsed" },
        effects: [],
      };

    case "CopyCommand":
      return {
        state: { ...state, copyNotice: { tag: "CopyPending", noticeId: input.noticeId, label: input.label } },
        effects: [{ tag: "CopyToClipboard", text: input.text, noticeId: input.noticeId }],
      };

    case "CopySucceeded":
    case "CopyFailed":
      if (state.copyNotice.tag !== "CopyPending" || state.copyNotice.noticeId !== input.noticeId) {
        return { state, effects: [] };
      }
      return {
        state: { ...state, copyNotice: input.tag === "CopySucceeded"
          ? { tag: "Copied", noticeId: input.noticeId, label: state.copyNotice.label }
          : { tag: "CopyFailed", noticeId: input.noticeId } },
        effects: [{ tag: "ScheduleCopyNoticeExpiry", key: "copy-notice", noticeId: input.noticeId }],
      };

    case "OpenResourceFailed":
      return {
        state: { ...state, copyNotice: { tag: "OpenFailed", noticeId: input.noticeId } },
        effects: [{ tag: "ScheduleCopyNoticeExpiry", key: "copy-notice", noticeId: input.noticeId }],
      };

    case "CopyNoticeExpired":
      if (state.copyNotice.tag === "None" || state.copyNotice.noticeId !== input.noticeId) {
        return { state, effects: [] };
      }
      return { state: { ...state, copyNotice: { tag: "None" } }, effects: [] };

    case "OpenArtifact": {
      const normalized = input.path.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^(?:\.\/)+/, "");
      if (!normalized || normalized.split("/").includes("..") || /[\u0000-\u001f]/.test(normalized)) return { state, effects: [] };
      const encodeSegment = (segment: string) => encodeURIComponent(segment).replace(/%3A/gi, ":");
      const encoded = normalized.split("/").map(encodeSegment).join("/");
      const address = `dsh-resource://file/session/${encodeSegment(state.sessionId)}/${encoded}`;
      return { state, effects: [{ tag: "OpenResource", address }] };
    }

    case "OpenGuide":
      if (state.guideModal === "Open") return { state, effects: [] };
      return { state: { ...state, guideModal: "Open" }, effects: [{ tag: "Focus", target: "guide-modal" }] };

    case "CloseGuide":
      if (state.guideModal === "Closed") return { state, effects: [] };
      return { state: { ...state, guideModal: "Closed" }, effects: [{ tag: "Focus", target: "guide-trigger" }] };

    case "RetryFetch":
      return {
        state: { ...state, remote: { tag: "Loading", reqId: input.reqId }, stream: { tag: "Subscribing" } },
        effects: [{ tag: "FetchSnapshot", key: "fetch-snapshot", sessionId: state.sessionId, reqId: input.reqId }],
      };

    case "SessionChanged":
      if (state.sessionId === input.sessionId) return { state, effects: [] };
      return {
        state: {
          ...state,
          sessionId: input.sessionId,
          selection: { tag: "None" },
          remote: { tag: "Loading", reqId: input.reqId },
          stream: { tag: "Subscribing" },
        },
        effects: [{ tag: "FetchSnapshot", key: "fetch-snapshot", sessionId: input.sessionId, reqId: input.reqId }],
      };

    case "PanelVisibilityChanged":
      if (state.panelVisibility === input.visibility) return { state, effects: [] };
      return {
        state: {
          ...state,
          panelVisibility: input.visibility,
          stream: input.visibility === "Hidden-Preserved" || state.remote.tag === "Failed" ? { tag: "Idle" } : { tag: "Subscribing" },
        },
        effects: input.visibility === "Foreground" && state.remote.tag === "Loading"
          ? [{ tag: "FetchSnapshot", key: "fetch-snapshot", sessionId: state.sessionId, reqId: state.remote.reqId }]
          : [],
      };

    case "PaneResized":
      if (state.paneWidth === input.width) return { state, effects: [] };
      return { state: { ...state, paneWidth: Math.max(240, Math.floor(input.width)) }, effects: [] };

    case "ReducedMotionChanged":
      if (state.reducedMotion === input.reducedMotion) return { state, effects: [] };
      return { state: { ...state, reducedMotion: input.reducedMotion }, effects: [] };

    case "SnapshotOk": {
      if (state.remote.tag !== "Loading" || state.remote.reqId !== input.reqId) {
        return { state, effects: [] };
      }
      const snap = input.snapshot;
      return {
        state: {
          ...state,
          remote: snapshotRemote(snap),
          selection: retainedSelection(state, snap),
          stream: { tag: "Live", lastSeq: snap.sequence, runId: snap.runId },
        },
        effects: [],
      };
    }

    case "SnapshotErr":
      if (state.remote.tag !== "Loading" || state.remote.reqId !== input.reqId) {
        return { state, effects: [] };
      }
      return {
        state: { ...state, remote: { tag: "Failed", reason: input.reason, canRetry: true }, stream: { tag: "Idle" } },
        effects: [],
      };

    case "StreamPush": {
      const sameRunReadySeq =
        state.remote.tag === "Ready" && state.remote.snapshot.runId === input.snapshot.runId
          ? state.remote.snapshot.sequence
          : -1;
      const minSeq = state.stream.tag === "Live" && state.stream.runId === input.snapshot.runId
        ? Math.max(state.stream.lastSeq, sameRunReadySeq) : sameRunReadySeq;
      if (input.snapshot.sequence < minSeq) return { state, effects: [] };
      const remote = snapshotRemote(input.snapshot);
      const unchanged = remote.tag === "Empty" ? state.remote.tag === "Empty" :
        state.remote.tag === "Ready" && state.remote.freshness === "Live" &&
        dataEqual(state.remote.snapshot, input.snapshot);
      if (unchanged && state.stream.tag === "Live" && state.stream.runId === input.snapshot.runId &&
          state.stream.lastSeq === input.snapshot.sequence) return { state, effects: [] };
      return {
        state: {
          ...state,
          remote,
          selection: retainedSelection(state, input.snapshot),
          stream: { tag: "Live", lastSeq: input.snapshot.sequence, runId: input.snapshot.runId },
        },
        effects: [],
      };
    }

    case "StreamDropped": {
      const attempt = state.stream.tag === "Reconnecting" ? state.stream.attempt + 1 : 1;
      const remote: RemoteData =
        state.remote.tag === "Ready" ? { ...state.remote, freshness: "Stale" } : state.remote;
      return { state: { ...state, remote, stream: { tag: "Reconnecting", attempt } }, effects: [] };
    }
  }
}

// ── §6: Pure Subscriptions Sub(S) ───────────────────────────────────────────

export function subscriptionsOf(state: UiState): readonly UiSubscription[] {
  if (state.panelVisibility !== "Foreground") return [];
  if (state.remote.tag === "Failed") return [];
  return [{ tag: "WorkflowStream", sessionId: state.sessionId }];
}

const PHASE_ORDER: readonly ViewPhase[] = ["context", "execute", "impl", "files"];

export function deriveLivePhase(snap: WorkflowUiSnapshot | null): WorkflowPhase {
  if (!snap) return "context";
  if (snap.stateTag === "Impl" || snap.stateTag === "Migration") return "impl";
  if (snap.stateTag === "Pipeline" || snap.stateTag === "WaitingSignOff") return "execute";
  return snap.stateTag === "Halted" ? (snap.unitId || snap.handoffFile ? "impl" : "execute") : "context";
}

export function resolveViewPhase(state: UiState): ViewPhase {
  return state.viewPhase !== "auto" ? state.viewPhase : deriveLivePhase(state.remote.tag === "Ready" ? state.remote.snapshot : null);
}

export function mapKeyToInput(state: UiState, key: string): UiInput | null {
  if (state.guideModal === "Open") return key === "Escape" ? { tag: "CloseGuide" } : null;
  if (key === "?") return { tag: "OpenGuide" };
  if (key === "1" || key === "2" || key === "3") return { tag: "SelectPhase", phase: PHASE_ORDER[Number(key) - 1]! };
  if (key === "f" || key === "F") return resolveViewPhase(state) === "files" ? { tag: "FollowLivePhase" } : { tag: "SelectPhase", phase: "files" };
  if (key === "ArrowRight" || key === "ArrowLeft") {
    const idx = PHASE_ORDER.indexOf(resolveViewPhase(state));
    return { tag: "SelectPhase", phase: PHASE_ORDER[(idx + (key === "ArrowRight" ? 1 : PHASE_ORDER.length - 1)) % PHASE_ORDER.length]! };
  }
  if (key === "Home") return { tag: "SelectPhase", phase: "context" };
  if (key === "End") return { tag: "SelectPhase", phase: "files" };
  return null;
}

export function mapActionToInput(
  action: string,
  dataset: Readonly<Record<string, string | undefined>>,
  ids: { readonly reqId: string; readonly noticeId: string }
): UiInput | null {
  switch (action) {
    case "select-phase": {
      const p = dataset.phase;
      return p === "context" || p === "execute" || p === "impl" || p === "files" ? { tag: "SelectPhase", phase: p } : null;
    }
    case "follow-live":
      return { tag: "FollowLivePhase" };
    case "copy-command":
      return typeof dataset.label === "string" && typeof dataset.text === "string" && dataset.text.length > 0
        ? { tag: "CopyCommand", noticeId: ids.noticeId, label: dataset.label, text: dataset.text }
        : null;
    case "open-artifact":
      return typeof dataset.path === "string" && dataset.path.length > 0
        ? { tag: "OpenArtifact", path: dataset.path }
        : null;
    case "toggle-locks":
      return { tag: "ToggleLocks" };
    case "open-guide":
      return { tag: "OpenGuide" };
    case "close-guide":
      return { tag: "CloseGuide" };
    case "retry-fetch":
      return { tag: "RetryFetch", reqId: ids.reqId };
    case "select-unit":
      return typeof dataset.unit === "string" && dataset.unit.length > 0
        ? { tag: "SelectTarget", selection: { tag: "Unit", unitId: dataset.unit } }
        : null;
    case "select-band":
      return typeof dataset.band === "string" && dataset.band.length > 0
        ? { tag: "SelectTarget", selection: { tag: "Band", band: dataset.band } }
        : null;
    case "clear-selection":
      return { tag: "SelectTarget", selection: { tag: "None" } };
    default:
      return null;
  }
}
