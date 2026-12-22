export * from "./core.ids.js";

import type {
  AttemptId,
  EffortLevel,
  GateName,
  NodeId,
  PositiveEpoch,
  ProviderId,
  SessionId,
  SlotDir,
  UnitId,
  VerificationTier,
  WaveNumber,
  WorkerRole,
  WorkflowStrategy,
  WorkflowVariant,
  WorktreeStage,
} from "./core.ids.js";

// ── Core Domain Shapes ──────────────────────────────────────────────────────

export interface GateAttemptIdentity {
  readonly unitId: UnitId;
  readonly gate: GateName;
  readonly epoch: PositiveEpoch;
  readonly attemptId: AttemptId;
}

export type GateAttempts = Readonly<Partial<Record<GateName, AttemptId>>>;

export interface PipelineRewind {
  readonly wave: 0 | 2;
  readonly reason: string;
}

export interface RoleRoute {
  readonly provider: ProviderId;
  readonly model: string;
  readonly minEffort: "low" | "medium";
  readonly maxEffort: "low" | "medium" | "high";
}

export type WriteScope =
  { readonly tag: "ReadOnly" } | { readonly tag: "Prefixes"; readonly prefixes: readonly string[] };

export interface WorkerScopeEntry {
  readonly role: WorkerRole;
  readonly writeScope: WriteScope;
}

export type UnitOutcome = { readonly tag: "Active" } | { readonly tag: "Committed" } | { readonly tag: "Skipped" };

export type ImplContinuation = "NextUnit" | "NextImplFile" | "Final";

export type MigrationCommitStatus = "Pending" | "Committed";

export type PluginState =
  | { readonly tag: "Idle" }
  | {
      readonly tag: "Pipeline";
      readonly slotDir: SlotDir;
      readonly wave: WaveNumber;
      readonly lastRewind?: PipelineRewind;
      readonly verificationTier: VerificationTier;
      readonly workerScopes: Readonly<Record<string, WorkerScopeEntry>>;
      readonly failureCounts: Readonly<Record<string, number>>;
      readonly lastErrorSig: string | null;
      readonly consecutiveFailureCount?: number;
    }
  | {
      readonly tag: "WaitingSignOff";
      readonly slotDir: SlotDir;
      readonly verificationTier: VerificationTier;
      readonly afterWave: 3 | 4;
    }
  | {
      readonly tag: "Impl";
      readonly slotDir: SlotDir;
      readonly activeUnit: UnitId;
      readonly verificationTier: VerificationTier;
      readonly workerScopes: Readonly<Record<string, WorkerScopeEntry>>;
      readonly requiredGates: readonly GateName[];
      readonly passedGates: readonly GateName[];
      readonly gateEpoch: PositiveEpoch;
      readonly gateAttempts: GateAttempts;
      readonly unitOutcome: UnitOutcome;
      readonly continuation: ImplContinuation;
      readonly failureCounts: Readonly<Record<string, number>>;
      readonly lastErrorSig: string | null;
      readonly consecutiveFailureCount?: number;
      readonly lastFailedGate?: GateName;
      readonly codeWritePaths?: readonly string[];
      readonly testWritePaths?: readonly string[];
    }
  | {
      readonly tag: "Migration";
      readonly slotDir: SlotDir;
      readonly allowedTargets: readonly string[];
      readonly targetsToDelete: readonly string[];
      readonly workerScopes: Readonly<Record<string, WorkerScopeEntry>>;
      readonly passedGates: readonly GateName[];
      readonly gateEpoch: PositiveEpoch;
      readonly gateAttempts: GateAttempts;
      readonly commitStatus: MigrationCommitStatus;
    }
  | { readonly tag: "Halted"; readonly slotDir: SlotDir; readonly reason: string };

export type PluginInput =
  | {
      readonly tag: "StartPipeline";
      readonly slotDir: SlotDir;
      readonly verificationTier: VerificationTier;
    }
  | { readonly tag: "AdvanceWave"; readonly wave: WaveNumber }
  | ({ readonly tag: "RewindPipeline"; readonly affectedNodeIds?: readonly NodeId[] } & PipelineRewind)
  | { readonly tag: "RecordPipelineFail"; readonly errorSig: string }
  | { readonly tag: "EnterWaitingSignOff" }
  | {
      readonly tag: "StartImplUnit";
      readonly slotDir: SlotDir;
      readonly unitId: UnitId;
      readonly requiredGates: readonly GateName[];
      readonly continuation: ImplContinuation;
      readonly verificationTier: VerificationTier;
      readonly codeWritePaths?: readonly string[];
      readonly testWritePaths?: readonly string[];
    }
  | {
      readonly tag: "RegisterWorkerScope";
      readonly sessionId: SessionId;
      readonly role: WorkerRole;
      readonly writeScope: WriteScope;
    }
  | { readonly tag: "UnregisterWorkerScope"; readonly sessionId: SessionId }
  | ({ readonly tag: "RegisterGateAttempt" } & GateAttemptIdentity)
  | ({ readonly tag: "RecordGatePass" } & GateAttemptIdentity)
  | ({ readonly tag: "RecordGateFail"; readonly errorSig: string } & GateAttemptIdentity)
  | { readonly tag: "RecordCommit" }
  | { readonly tag: "SkipCleanUnit"; readonly unitId: UnitId }
  | { readonly tag: "CleanupCompleted" }
  | {
      readonly tag: "StartMigration";
      readonly slotDir: SlotDir;
      readonly allowedTargets: readonly string[];
      readonly targetsToDelete: readonly string[];
      readonly variant?: WorkflowVariant;
      readonly strategies?: readonly WorkflowStrategy[];
    }
  | { readonly tag: "Halt"; readonly reason: string }
  | { readonly tag: "Reset" };

// ── Step Effects & Read-Before-Decide Context ───────────────────────────────

export type PluginEffect =
  | { readonly tag: "ClaimSlot"; readonly slotDir: SlotDir }
  | { readonly tag: "ReleaseSlot"; readonly slotDir: SlotDir }
  | { readonly tag: "CancelActiveWorkers"; readonly sessionIds: readonly SessionId[]; readonly reason: string }
  | { readonly tag: "InvalidateGateWorkers"; readonly slotDir: SlotDir; readonly gateEpoch: PositiveEpoch };

export interface StepContext {
  readonly worktreeStage?: WorktreeStage;
}

export interface StepOutcome {
  readonly state: PluginState;
  readonly effects: readonly PluginEffect[];
}

// ── Guard & Cordis Snapshot Types ───────────────────────────────────────────

export type ToolOperation = "read" | "write" | "delete" | "exec" | "spawn" | "poll" | "message";

export type PollToolName = "list_agents" | "wait_agent" | "job_list" | "job_output";

export interface PollCheckDetails {
  readonly toolName: PollToolName;
  readonly targetKey: string;
  readonly wait?: boolean;
  readonly timeoutMs?: number;
  readonly elapsedSinceLastMs?: number;
}

export interface SpawnCheckDetails {
  readonly toolName: "subagent" | "subagent_fork";
  readonly subagentName?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly prompt?: string;
}

export interface MessageCheckDetails {
  readonly agent?: string;
  readonly message?: string;
}

interface ToolCallCheckBase {
  readonly sessionId: string;
  readonly isCoordinator?: boolean;
  readonly targetPath: string;
  readonly isExistingFile: boolean;
  readonly isPartialEdit?: boolean;
}

export type ToolCallCheck =
  | (ToolCallCheckBase & {
      readonly operation: "read" | "delete";
    })
  | (ToolCallCheckBase & {
      readonly operation: "write";
      readonly content?: string;
    })
  | (ToolCallCheckBase & {
      readonly operation: "exec";
      readonly command?: string;
    })
  | (ToolCallCheckBase & {
      readonly operation: "spawn";
      readonly spawn?: SpawnCheckDetails;
    })
  | (ToolCallCheckBase & {
      readonly operation: "poll";
      readonly poll?: PollCheckDetails;
    })
  | (ToolCallCheckBase & {
      readonly operation: "message";
      readonly message?: MessageCheckDetails;
    });

export interface PreStepCheck {
  readonly sessionId?: string;
  readonly provider?: string;
  readonly modelId: string;
  readonly effort: EffortLevel;
  readonly humanOverride: boolean;
}

export interface GuardConfig {
  readonly maxOpenAiPayloadBytes: number;
  readonly pollCooldownMs?: number;
  readonly minWaitTimeoutMs?: number;
  readonly worktreeStage?: WorktreeStage;
  readonly preserveDesignCache?: boolean;
}

export type GuardDecision = { readonly kind: "allow" } | { readonly kind: "deny"; readonly reason: string };

export type StopDecision = { readonly kind: "allow" } | { readonly kind: "block"; readonly reason: string };

export interface CordisGuardAttemptView {
  readonly name: string;
  readonly role: WorkerRole;
  readonly status: "reserved" | "running" | "settled" | "cancelled";
  readonly hasSession: boolean;
}

export type IdleTurnCommand = "context" | "execute" | "impl" | "migration" | "resume";

export interface CordisGuardSnapshot {
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly isCoordinator: boolean;
  readonly isActive: boolean;
  readonly state: PluginState;
  readonly worktreeStage: WorktreeStage;
  readonly idleTurnCommand?: IdleTurnCommand;
  readonly callerInOwnedWorkspace: boolean;
  readonly spawnCwdValid: boolean;
  readonly ownsTargetSlot: boolean;
  readonly spawnAttempt?: CordisGuardAttemptView;
  readonly messageAttempt?: CordisGuardAttemptView;
}

// ── Pure Content & Tool Execution Shapes ────────────────────────────────────

export interface TextContentBlock {
  readonly type: "text";
  readonly text: string;
}

export type ContentBlock = TextContentBlock | Readonly<Record<string, unknown>>;

export interface RawUserMessage {
  readonly content: readonly ContentBlock[];
  readonly source?: Readonly<Record<string, unknown>>;
}

export interface RawToolExecution {
  readonly name: string;
  readonly arguments: unknown;
  readonly agent?: { readonly id: string };
  readonly signal?: unknown;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
