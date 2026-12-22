export * from "./core.ids.js";

import type {
  AttemptId,
  EffortLevel,
  GateName,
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
      readonly afterWave?: 3 | 4;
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
  | ({ readonly tag: "RewindPipeline"; readonly affectedNodeIds?: readonly string[] } & PipelineRewind)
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

export interface ToolCallCheck {
  readonly sessionId: string;
  readonly isCoordinator?: boolean;
  readonly operation: ToolOperation;
  readonly targetPath: string;
  readonly content?: string;
  readonly command?: string;
  readonly spawn?: SpawnCheckDetails;
  readonly poll?: PollCheckDetails;
  readonly message?: MessageCheckDetails;
  readonly isExistingFile: boolean;
  readonly isPartialEdit?: boolean;
}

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

// ── Cordis & DSH Structural Contracts ───────────────────────────────────────

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface JsonSchemaNode {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  oneOf?: JsonSchemaNode[];
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchemaNode;
  enum?: (string | number | boolean | null)[];
  const?: string | number | boolean | null;
  description?: string;
  title?: string;
  default?: JsonValue;
  examples?: JsonValue;
}

export interface TextContentBlock {
  readonly type: "text";
  readonly text: string;
}

export type ContentBlock = TextContentBlock | Readonly<Record<string, unknown>>;

export interface UserMessageLike {
  readonly id: string;
  readonly role: "user";
  readonly content: readonly ContentBlock[];
  readonly source: Readonly<Record<string, unknown>>;
}

export interface SessionLike {
  readonly id?: string;
  readonly header?: {
    readonly origin?: string;
    readonly delegationDepth?: number;
    readonly parentSession?: string;
  };
}

export interface AgentLike {
  readonly id: string;
  readonly session?: SessionLike;
  readonly options?: {
    readonly subagentDepth?: number;
  };
  steer?: (message: UserMessageLike) => void;
  inject?: (message: UserMessageLike) => void;
}

export interface AssembleContextLike {
  readonly agent?: AgentLike;
}

export interface SubagentMemberNamesLike {
  readonly self: string;
  readonly parent?: string;
}

export interface SubagentsServiceLike {
  namesOf(agent: AgentLike): SubagentMemberNamesLike;
  rootOf?(agent: AgentLike): AgentLike;
  listDescendants?(rootId: string, signal?: AbortSignal): Promise<readonly SubagentDescendantLike[]>;
}

export interface SubagentDescendantLike {
  readonly id: string;
  readonly parentId: string;
  readonly activity?: string;
  readonly name?: string;
  readonly path?: string;
  readonly kind: string;
}

export interface AgentsServiceLike {
  get(id: string): AgentLike | undefined;
}

export interface SubagentRunInfoLike {
  readonly runId: string;
  readonly provider: string;
  readonly parentSessionId: string;
  readonly id: string;
  readonly local: boolean;
}

export interface SubagentRunEndInfoLike extends SubagentRunInfoLike {
  readonly stopReason: string;
  readonly lastAssistantMessage?: readonly ContentBlock[];
}

export interface ModelSelectionLike {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export interface ToolExecutionLike {
  readonly name: string;
  readonly arguments: unknown;
  readonly agent?: AgentLike;
  readonly signal: AbortSignal;
}

export interface ToolGuardDenialLike {
  readonly reason: string;
  readonly info?: {
    readonly name: string;
    readonly code: string;
    readonly reason?: string;
  };
}

export interface ToolDefinitionLike {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: {
    readonly schema: JsonSchemaNode;
    render(args: unknown, value: JsonValue): ContentBlock[];
  };
  execute(args: unknown, exec: ToolExecutionLike): Promise<JsonValue>;
  isConcurrencySafe?(args: unknown): boolean;
  presentCall?(args: unknown): {
    card: "generic";
    title: string;
    kind?: "other";
    rawInput?: unknown;
  };
}

export interface ToolsServiceLike {
  register(definition: ToolDefinitionLike): () => void;
  guard(guard: (execution: Readonly<ToolExecutionLike>) => string | ToolGuardDenialLike | undefined): () => void;
}

export interface SystemPromptServiceLike {
  section(section: {
    readonly name: string;
    readonly order: number;
    readonly text: string | ((context: AssembleContextLike) => string);
    readonly interpolate?: boolean;
  }): () => void;
}

export interface SkillRegistrationLike {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly source: string;
  readonly provider: string;
  readonly path?: string;
  readonly resourceBase?: {
    readonly kind: "directory";
    readonly path: string;
  };
  readonly invocation?: {
    readonly modelInvocable: boolean;
    readonly userInvocable: boolean;
  };
}

export interface SkillsServiceLike {
  register(skill: SkillRegistrationLike): () => void;
}

export interface WorkingDirectoryServiceLike {
  readonly defaultDirectory: string;
  get(session: SessionLike): string;
}

export interface GenerateOptionsLike extends ModelSelectionLike {
  readonly sessionId?: string;
  readonly messages: readonly unknown[];
  readonly system?: string;
  readonly tools?: readonly unknown[];
}

export interface StreamChunkLike {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface PreStepPayloadLike {
  readonly agent: AgentLike;
  readonly messages: UserMessageLike[];
  readonly turn: number;
  readonly step: number;
  readonly signal: AbortSignal;
  readonly modelSelection: Readonly<ModelSelectionLike>;
}

export type PreStepDecisionLike =
  | { readonly kind: "reject" }
  | {
      readonly kind: "enter";
      readonly messages: UserMessageLike[];
      readonly startsRequestSeries?: true;
    };

export interface TurnStoppingPayloadLike {
  readonly agent: AgentLike;
  readonly turn: number;
  readonly signal: AbortSignal;
}

export interface CordisContext {
  readonly tools: ToolsServiceLike;
  readonly systemPrompt?: SystemPromptServiceLike;
  readonly skills?: SkillsServiceLike;
  readonly workingDirectory?: WorkingDirectoryServiceLike;
  readonly subagents?: SubagentsServiceLike;
  readonly agents?: AgentsServiceLike;
  get<K extends "systemPrompt" | "skills" | "workingDirectory" | "subagents" | "agents">(
    name: K
  ): CordisContext[K] | undefined;
  inject(deps: readonly string[], callback: (ctx: CordisContext) => void): unknown;
  on(
    event: "agent/pre-step",
    listener: (payload: PreStepPayloadLike, next: () => Promise<PreStepDecisionLike>) => Promise<PreStepDecisionLike>
  ): () => void;
  on(event: "agent/turn-stopping", listener: (payload: TurnStoppingPayloadLike) => Promise<void> | void): () => void;
  on(
    event: "llm/stream",
    listener: (
      options: GenerateOptionsLike,
      next: () => AsyncIterable<StreamChunkLike>
    ) => AsyncIterable<StreamChunkLike>
  ): () => void;
  on(event: "subagent/start", listener: (info: SubagentRunInfoLike) => void): () => void;
  on(event: "subagent/end", listener: (info: SubagentRunEndInfoLike) => void): () => void;
  emit?(event: string, ...args: unknown[]): void;
  effect(fn: () => (() => void) | void): () => void;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : toJsonValue(item)));
  if (isRecord(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) out[key] = toJsonValue(entry);
    }
    return out;
  }
  return null;
}
