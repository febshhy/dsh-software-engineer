import { type ContentBlock, isRecord, type TextContentBlock } from "./core.types.js";

export type { ContentBlock, TextContentBlock };

export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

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
  listDescendants?(
    rootId: string,
    signal?: AbortSignal,
  ): Promise<readonly SubagentDescendantLike[]>;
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
  guard(
    guard: (execution: Readonly<ToolExecutionLike>) => string | ToolGuardDenialLike | undefined,
  ): () => void;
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

export interface WorkflowUiObserverLike {
  readonly readOnly: true;
  evaluateDiagrams?(sessionId: string, workspace?: string): unknown;
  evaluateDiagramsAsync?(sessionId: string, workspace?: string): Promise<unknown>;
}

export interface CordisContext {
  readonly tools: ToolsServiceLike;
  readonly systemPrompt?: SystemPromptServiceLike;
  readonly skills?: SkillsServiceLike;
  readonly workingDirectory?: WorkingDirectoryServiceLike;
  readonly subagents?: SubagentsServiceLike;
  readonly agents?: AgentsServiceLike;
  readonly workflowUiObserver?: WorkflowUiObserverLike;
  get<
    K extends
      | "systemPrompt"
      | "skills"
      | "workingDirectory"
      | "subagents"
      | "agents"
      | "workflowUiObserver",
  >(name: K): CordisContext[K] | undefined;
  inject(deps: readonly string[], callback: (ctx: CordisContext) => void): unknown;
  on(
    event: "agent/pre-step",
    listener: (
      payload: PreStepPayloadLike,
      next: () => Promise<PreStepDecisionLike>,
    ) => Promise<PreStepDecisionLike>,
  ): () => void;
  on(
    event: "agent/turn-stopping",
    listener: (payload: TurnStoppingPayloadLike) => Promise<void> | void,
  ): () => void;
  on(
    event: "llm/stream",
    listener: (
      options: GenerateOptionsLike,
      next: () => AsyncIterable<StreamChunkLike>,
    ) => AsyncIterable<StreamChunkLike>,
  ): () => void;
  on(event: "subagent/start", listener: (info: SubagentRunInfoLike) => void): () => void;
  on(event: "subagent/end", listener: (info: SubagentRunEndInfoLike) => void): () => void;
  on(event: "workflow/ui-diagnostics", listener: (payload: unknown) => void): () => void;
  emit?(event: string, ...args: unknown[]): void;
  effect(fn: () => (() => void) | void): () => void;
}

export function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : toJsonValue(item)));
  }
  if (isRecord(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        out[key] = toJsonValue(entry);
      }
    }
    return out;
  }
  return null;
}
