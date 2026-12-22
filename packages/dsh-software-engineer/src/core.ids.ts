// ── Result & Exhaustiveness ─────────────────────────────────────────────────

export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

export function assertNever(x: never): never {
  throw new Error(`Unhandled variant: ${JSON.stringify(x)}`);
}

// ── Core Domain Enumerations ────────────────────────────────────────────────

export type WaveNumber = 0 | 1 | 2 | 3 | 4;

export type VerificationTier = "pbt_fuzz" | "targeted_fv" | "fv_fuzz";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export type ProviderId = "agy-acp" | "openai-codex";

export type WorktreeStage = "all" | "context" | "trigger" | "impl";

export const VARIANT_REGISTRY = ["code", "migration", "docs", "marketing", "research", "design"] as const;

export type WorkflowVariant = (typeof VARIANT_REGISTRY)[number];
export const VALID_VARIANTS: ReadonlySet<string> = new Set<string>(VARIANT_REGISTRY);

export const STRATEGY_REGISTRY = [
  "synth_from_refs",
  "surface_from_app",
  "split_monolith",
  "xref_rewrite",
  "scaffold",
  "delete_originals",
] as const;

export type WorkflowStrategy = (typeof STRATEGY_REGISTRY)[number];
export const VALID_STRATEGIES: ReadonlySet<string> = new Set<string>(STRATEGY_REGISTRY);

export type GateName = "GATE_BEH" | "GATE_PERF" | "GATE_RUN" | "GATE_SEC" | "GATE_DOCS";

export type PipelineRole =
  | "W0.Ci"
  | "W0.RCi"
  | "W0.REFS"
  | "W0.RSi"
  | "W1.DESIGN_CORE"
  | "W2.APP_DESIGN"
  | "W2.FVi"
  | "W2.Si"
  | "W2.HARNESS"
  | "W3.AFVi"
  | "W3.Pi"
  | "W3.REVIEW"
  | "W4.ADR_WRITER"
  | "W4.IMPL_PROMPT";

export type ImplRole = "Ui.code" | "Ui.tests" | "Ui.repair.code" | "Ui.repair.sec" | GateName;

export type WorkerRole = PipelineRole | ImplRole;

export type PluginStateTag = "Idle" | "Pipeline" | "WaitingSignOff" | "Impl" | "Migration" | "Halted";

export type PluginInputTag =
  | "StartPipeline"
  | "AdvanceWave"
  | "RewindPipeline"
  | "RecordPipelineFail"
  | "EnterWaitingSignOff"
  | "StartImplUnit"
  | "RegisterWorkerScope"
  | "UnregisterWorkerScope"
  | "RegisterGateAttempt"
  | "RecordGatePass"
  | "RecordGateFail"
  | "RecordCommit"
  | "SkipCleanUnit"
  | "CleanupCompleted"
  | "StartMigration"
  | "Halt"
  | "Reset";

// ── Canonical Branded Identifiers ───────────────────────────────────────────

declare const slotDirBrand: unique symbol;
declare const strictKebabSlotDirBrand: unique symbol;
declare const repoRelativePathBrand: unique symbol;
declare const positiveEpochBrand: unique symbol;
declare const unitIdBrand: unique symbol;
declare const nodeIdBrand: unique symbol;
declare const attemptIdBrand: unique symbol;
declare const sessionIdBrand: unique symbol;
declare const runIdBrand: unique symbol;

export type SlotDir = string & { readonly [slotDirBrand]: "SlotDir" };
export type StrictKebabSlotDir = SlotDir & { readonly [strictKebabSlotDirBrand]: "StrictKebabSlotDir" };
export type RepoRelativePath = string & { readonly [repoRelativePathBrand]: "RepoRelativePath" };
export type PositiveEpoch = number & { readonly [positiveEpochBrand]: "PositiveEpoch" };
export type UnitId = string & { readonly [unitIdBrand]: "UnitId" };
export type NodeId = string & { readonly [nodeIdBrand]: "NodeId" };
export type AttemptId = string & { readonly [attemptIdBrand]: "AttemptId" };
export type SessionId = string & { readonly [sessionIdBrand]: "SessionId" };
export type RunId = string & { readonly [runIdBrand]: "RunId" };

/** Migration has no implementation artifact unit; use this synthetic unit ID for its gates. */
export const MIGRATION_UNIT_ID = "migration" as UnitId;

// ── Typed Four-Bucket Error Taxonomy ────────────────────────────────────────

export type ParseErrorCode =
  | "INVALID_INPUT"
  | "INVALID_SLOT_DIR"
  | "INVALID_PATH"
  | "INVALID_BAND"
  | "INVALID_HANDOFF"
  | "INVALID_PROMPT"
  | "INVALID_SKILL";

export type ParseError = {
  readonly tag: "ParseError";
  readonly code?: ParseErrorCode;
  readonly message: string;
};

export type InvalidTransitionError = {
  readonly tag: "InvalidTransition";
  readonly state: PluginStateTag;
  readonly input: PluginInputTag;
  readonly detail?: string;
};

export type OverlappingWriteScopeError = {
  readonly tag: "OverlappingWriteScope";
  readonly sessionId: SessionId;
  readonly conflictSessionId: SessionId;
  readonly prefix: string;
};

export type BandContractError = {
  readonly tag: "BandContractError";
  readonly message: string;
};

export type StageDeniedError = {
  readonly tag: "StageDeniedError";
  readonly message: string;
};

export type ScopeExceededError = {
  readonly tag: "ScopeExceededError";
  readonly message: string;
};

export type DomainRuleError = {
  readonly tag: "DomainRuleError";
  readonly message: string;
};

export type DomainError =
  | InvalidTransitionError
  | OverlappingWriteScopeError
  | BandContractError
  | StageDeniedError
  | ScopeExceededError
  | DomainRuleError;

export type StateError = InvalidTransitionError | OverlappingWriteScopeError | StageDeniedError;

export type InfraErrorCode = "IO_FAILED" | "GIT_FAILED" | "SLOT_CONFLICT" | "JOURNAL_CORRUPT" | "SYMLINK_ESCAPE";

export type InfraError = {
  readonly tag: "InfraError";
  readonly code: InfraErrorCode;
  readonly message: string;
  readonly cause?: unknown;
};

export function parseError(message: string, code: ParseErrorCode = "INVALID_INPUT"): ParseError {
  return { tag: "ParseError", code, message };
}

export function bandContractError(message: string): BandContractError {
  return { tag: "BandContractError", message };
}

export function scopeExceededError(message: string): ScopeExceededError {
  return { tag: "ScopeExceededError", message };
}

export function stageDeniedError(message: string): StageDeniedError {
  return { tag: "StageDeniedError", message };
}

export function domainRuleError(message: string): DomainRuleError {
  return { tag: "DomainRuleError", message };
}

export function infraError(code: InfraErrorCode, message: string, cause?: unknown): InfraError {
  return cause === undefined ? { tag: "InfraError", code, message } : { tag: "InfraError", code, message, cause };
}

export function formatDomainError(error: DomainError | ParseError): string {
  switch (error.tag) {
    case "InvalidTransition":
      return `${error.state} -> ${error.input}${error.detail ? `: ${error.detail}` : ""}`;
    case "OverlappingWriteScope":
      return `Overlapping write scope on ${error.prefix}: ${error.sessionId} and ${error.conflictSessionId}.`;
    case "BandContractError":
    case "StageDeniedError":
    case "ScopeExceededError":
    case "DomainRuleError":
    case "ParseError":
      return error.message;
  }
}

export class WorkflowParseError extends Error {
  readonly bucket = "ParseError" as const;
  readonly parseError: ParseError;
  constructor(error: ParseError) {
    super(error.message);
    this.name = "WorkflowParseError";
    this.parseError = error;
  }
}

export class WorkflowDomainError extends Error {
  readonly bucket = "DomainError" as const;
  readonly domainError: DomainError;
  constructor(error: DomainError | string) {
    const structured = typeof error === "string" ? domainRuleError(error) : error;
    super(formatDomainError(structured));
    this.name = "WorkflowDomainError";
    this.domainError = structured;
  }
}

export class WorkflowInfraError extends Error {
  readonly bucket = "InfraError" as const;
  readonly infraError: InfraError;
  constructor(error: InfraError) {
    super(error.message, error.cause !== undefined ? { cause: error.cause } : undefined);
    this.name = "WorkflowInfraError";
    this.infraError = error;
  }
}

export type ExpectedWorkflowError = WorkflowParseError | WorkflowDomainError | WorkflowInfraError;

export function isExpectedWorkflowError(error: unknown): error is ExpectedWorkflowError {
  return (
    error instanceof WorkflowParseError || error instanceof WorkflowDomainError || error instanceof WorkflowInfraError
  );
}

// ── Bounds & Smart Constructors ─────────────────────────────────────────────

export const DEFAULT_MAX_OPENAI_PAYLOAD_BYTES = 600_000;
export const DEFAULT_POLL_COOLDOWN_MS = 15_000;
export const DEFAULT_MIN_WAIT_TIMEOUT_MS = 30_000;
export const DEFAULT_WORKTREE_STAGE: WorktreeStage = "trigger";

export const ALL_WORKTREE_STAGES: readonly WorktreeStage[] = ["all", "context", "trigger", "impl"];

export const ALL_GATES: readonly GateName[] = ["GATE_BEH", "GATE_PERF", "GATE_RUN", "GATE_SEC", "GATE_DOCS"];

export const MIGRATION_GATES: readonly GateName[] = ["GATE_BEH", "GATE_SEC"];

export const ALL_WORKER_ROLES: readonly WorkerRole[] = [
  "W0.Ci",
  "W0.RCi",
  "W0.REFS",
  "W0.RSi",
  "W1.DESIGN_CORE",
  "W2.APP_DESIGN",
  "W2.FVi",
  "W2.Si",
  "W2.HARNESS",
  "W3.AFVi",
  "W3.Pi",
  "W3.REVIEW",
  "W4.ADR_WRITER",
  "W4.IMPL_PROMPT",
  "Ui.code",
  "Ui.tests",
  "Ui.repair.code",
  "Ui.repair.sec",
  "GATE_BEH",
  "GATE_PERF",
  "GATE_RUN",
  "GATE_SEC",
  "GATE_DOCS",
];

export const VALID_WORKTREE_STAGES: ReadonlySet<string> = new Set<WorktreeStage>(ALL_WORKTREE_STAGES);
export const VALID_GATES: ReadonlySet<string> = new Set<GateName>(ALL_GATES);
export const VALID_ROLES: ReadonlySet<string> = new Set<WorkerRole>(ALL_WORKER_ROLES);
export const VALID_TIERS: ReadonlySet<string> = new Set<VerificationTier>(["pbt_fuzz", "targeted_fv", "fv_fuzz"]);

export const SLOT_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const STRICT_KEBAB_SLOT_PATTERN = /^\.wave\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const HANDOFF_FILE_PATTERN = /^\.\d{2}\.impl$/;

export function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function canonicalizeWorkspacePathPure(raw: string): string | null {
  const unified = raw.replace(/\\/g, "/").trim();
  if (unified === "" || unified.startsWith("/") || unified.includes("\0") || /^[a-zA-Z]:/.test(unified)) {
    return null;
  }
  const stack: string[] = [];
  for (const seg of unified.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else stack.push("..");
    } else {
      stack.push(seg);
    }
  }
  const normalized = stack.length === 0 ? "." : stack.join("/");
  if (normalized === "" || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  return normalized;
}

export function normalizeSlotDir(raw: unknown): SlotDir | null {
  const str = asNonEmptyString(raw);
  if (str === null) return null;
  const normalized = canonicalizeWorkspacePathPure(str);
  if (normalized === null) return null;
  const parts = normalized.split("/");
  if (parts.length !== 2 || parts[0] !== ".wave") {
    return null;
  }
  const slotName = parts[1];
  if (!slotName || !SLOT_SEGMENT_PATTERN.test(slotName)) {
    return null;
  }
  return `.wave/${slotName}` as SlotDir;
}

export function parseSlotDir(raw: unknown): Result<SlotDir, ParseError> {
  const normalized = normalizeSlotDir(raw);
  if (normalized === null) {
    return err(parseError("Expected a canonical .wave/<slug> slotDir.", "INVALID_SLOT_DIR"));
  }
  return ok(normalized);
}

export function parseStrictKebabSlotDir(raw: unknown): Result<StrictKebabSlotDir, ParseError> {
  const normalized = normalizeSlotDir(raw);
  if (normalized === null || !STRICT_KEBAB_SLOT_PATTERN.test(normalized)) {
    return err(parseError("Expected a canonical kebab-case .wave/<slug> slotDir.", "INVALID_SLOT_DIR"));
  }
  return ok(normalized as StrictKebabSlotDir);
}

export function parseRepoRelativePath(raw: unknown): Result<RepoRelativePath, ParseError> {
  const s = asNonEmptyString(raw);
  if (s === null) {
    return err(parseError("Expected a non-empty repository-relative path.", "INVALID_PATH"));
  }
  const normalized = canonicalizeWorkspacePathPure(s);
  if (normalized === null) {
    return err(parseError(`Invalid repository-relative path '${s}'.`, "INVALID_PATH"));
  }
  return ok(normalized as RepoRelativePath);
}

export function isNodeId(value: unknown): value is NodeId {
  return typeof value === "string" && NODE_ID_PATTERN.test(value);
}

export function parseNodeId(raw: unknown): Result<NodeId, ParseError> {
  if (!isNodeId(raw)) {
    return err(parseError("Expected a valid nodeId.", "INVALID_INPUT"));
  }
  return ok(raw);
}

export function parseUnitId(raw: unknown): Result<UnitId, ParseError> {
  const s = asNonEmptyString(raw);
  if (s === null) {
    return err(parseError("Expected non-empty unitId.", "INVALID_INPUT"));
  }
  return ok(s as UnitId);
}

export function parseAttemptId(raw: unknown): Result<AttemptId, ParseError> {
  const s = asNonEmptyString(raw);
  if (s === null) {
    return err(parseError("Expected non-empty attemptId.", "INVALID_INPUT"));
  }
  return ok(s as AttemptId);
}

export function parseSessionId(raw: unknown): Result<SessionId, ParseError> {
  const s = asNonEmptyString(raw);
  if (s === null) {
    return err(parseError("Expected non-empty sessionId.", "INVALID_INPUT"));
  }
  return ok(s as SessionId);
}

export function parsePositiveEpoch(raw: unknown): Result<PositiveEpoch, ParseError> {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    return err(parseError("Expected a positive safe-integer epoch.", "INVALID_INPUT"));
  }
  return ok(raw as PositiveEpoch);
}

export function parseRunId(raw: unknown): Result<RunId, ParseError> {
  const s = asNonEmptyString(raw);
  if (s === null) {
    return err(parseError("Expected non-empty runId.", "INVALID_INPUT"));
  }
  return ok(s as RunId);
}

export function parseWorkerRole(raw: unknown): Result<WorkerRole, ParseError> {
  if (typeof raw !== "string" || !VALID_ROLES.has(raw as WorkerRole)) {
    return err(parseError(`Unknown worker role: ${String(raw)}`, "INVALID_INPUT"));
  }
  return ok(raw as WorkerRole);
}

export type TagHandlers<U extends { readonly tag: string }, R> = {
  readonly [K in U["tag"]]: (value: Extract<U, { tag: K }>) => R;
};

export function matchTag<U extends { readonly tag: string }, R>(value: U, handlers: TagHandlers<U, R>): R {
  const handler = handlers[value.tag as U["tag"]] as (v: U) => R;
  return handler(value);
}

export function parseGateName(raw: unknown): Result<GateName, ParseError> {
  if (typeof raw !== "string" || !VALID_GATES.has(raw as GateName)) {
    return err(parseError(`Unknown gate name: ${String(raw)}`, "INVALID_INPUT"));
  }
  return ok(raw as GateName);
}
