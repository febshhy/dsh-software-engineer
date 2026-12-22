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
  readonly id: string;
  readonly slug?: string;
  readonly waveGroup?: number;
  readonly dependsOn: readonly string[];
  readonly requiredGates: readonly GateName[];
  readonly writePaths: readonly string[];
  readonly frIds?: readonly string[];
  readonly invariantSlugs?: readonly string[];
  readonly domainShapes?: readonly string[];
  readonly errorTypes?: readonly string[];
  readonly portDeps?: readonly string[];
  readonly codePaths?: readonly string[];
  readonly testPaths?: readonly string[];
  readonly requirements?: readonly string[];
  readonly testCases?: readonly string[];
  readonly gateCriteria?: Readonly<Record<string, readonly string[]>>;
  readonly protocolReason?: string;
  readonly handoffFile?: string;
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
  readonly summary?: string;
  readonly frCoverage: readonly string[];
  readonly verifiedInvariants: readonly string[];
  readonly deferredFrs: readonly string[];
  readonly variant?: string;
  readonly strategies?: readonly string[];
  readonly sequence?: number;
  readonly fileCount?: number;
}

export type WaveTaskStage = "Empty" | "Context" | "Designing" | "Review" | "Handoff" | "Implementing";

import {
  type ContextDomainObject,
  type ContextExample,
  contextDomainObjects,
  contextExamples,
  contextStrings,
} from "./context.js";
import type {
  UiArchitectureDigest,
  UiContextSummary,
  UiGateMetric,
  UiObservedTrace,
  UiOverviewDigest,
  UiResearchSummary,
  UiReviewDigest,
  UiSnapshotExtras,
  UiSurfaceDigest,
  UiTimelineEvent,
} from "./extract.js";

export {
  type ContextDomainObject,
  type ContextExample,
  contextDomainObjects,
  contextExamples,
  contextStrings,
  type UiArchitectureDigest,
  type UiContextSummary,
  type UiGateMetric,
  type UiObservedTrace,
  type UiOverviewDigest,
  type UiResearchSummary,
  type UiReviewDigest,
  type UiSnapshotExtras,
  type UiSurfaceDigest,
  type UiTimelineEvent,
};

export interface UiWaveTask extends UiSnapshotExtras {
  readonly examples?: readonly ContextExample[];
  readonly domainObjects?: readonly ContextDomainObject[];
  readonly openQuestions?: readonly string[];
  readonly protocols?: readonly UiProtocolBlock[];
  readonly slug: string;
  readonly slotDir: string;
  readonly stage: WaveTaskStage;
  readonly problem?: string;
  readonly artifactCount: number;
  readonly handoffFiles: readonly string[];
  readonly hasContext?: boolean;
  readonly hasReview?: boolean;
  readonly unitCount?: number;
  readonly mtimeMs?: number;
}

export interface UiProtocolBlock {
  readonly sourcePath: string;
  readonly label: string;
  readonly text: string;
}

export interface UiInvariantView {
  readonly id: string;
  readonly version: string;
  readonly status: "PROVED" | "FAILED" | "UNKNOWN";
  readonly path: string;
  readonly versions?: readonly string[];
  readonly appSurface?: boolean;
  readonly tool?: "quint" | "bend2";
  readonly statement?: string;
}

export interface UiAdrDigest {
  readonly id: string;
  readonly title: string;
  readonly status?: string;
  readonly path: string;
  readonly date?: string;
  readonly scope?: string;
  readonly refs?: readonly string[];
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

export type UiErrorKind = "parse" | "auth" | "network" | "unavailable";

export type RemoteData =
  | { readonly tag: "Loading"; readonly reqId: string }
  | { readonly tag: "Empty" }
  | { readonly tag: "Ready"; readonly snapshot: WorkflowUiSnapshot; readonly freshness: "Live" | "Stale" }
  | { readonly tag: "Failed"; readonly reason: string; readonly canRetry: boolean; readonly errorKind?: UiErrorKind };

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
  | { readonly tag: "SnapshotErr"; readonly reqId: string; readonly reason: string; readonly errorKind?: UiErrorKind }
  | { readonly tag: "StreamPush"; readonly snapshot: WorkflowUiSnapshot }
  | { readonly tag: "StreamDropped" }
  | { readonly tag: "StreamFailed"; readonly reason: string; readonly errorKind?: UiErrorKind }
  | { readonly tag: "CopySucceeded"; readonly noticeId: string }
  | { readonly tag: "CopyFailed"; readonly noticeId: string }
  | { readonly tag: "OpenResourceFailed"; readonly noticeId: string }
  | { readonly tag: "CopyNoticeExpired"; readonly noticeId: string };

// ── §6: Cancellable Keyed Effects, Subscriptions & Host Commands ────────────

export type UiEffect =
  | {
      readonly tag: "FetchSnapshot";
      readonly key: "fetch-snapshot";
      readonly sessionId: string;
      readonly reqId: string;
    }
  | { readonly tag: "CopyToClipboard"; readonly text: string; readonly noticeId: string }
  | { readonly tag: "ScheduleCopyNoticeExpiry"; readonly key: "copy-notice"; readonly noticeId: string }
  | { readonly tag: "OpenResource"; readonly address: string }
  | { readonly tag: "Focus"; readonly target: "guide-modal" | "guide-trigger" };

export type UiSubscription = { readonly tag: "WorkflowStream"; readonly sessionId: string };

export interface UiStepOutcome {
  readonly state: UiState;
  readonly effects: readonly UiEffect[];
}

export { isRecord } from "./context.js";
