import {
  DEFAULT_MAX_OPENAI_PAYLOAD_BYTES,
  DEFAULT_MIN_WAIT_TIMEOUT_MS,
  DEFAULT_POLL_COOLDOWN_MS,
  DEFAULT_WORKTREE_STAGE,
  err,
  type GuardConfig,
  isRecord,
  ok,
  type Result,
  type ScopeExceededError,
  type StageDeniedError,
  scopeExceededError,
  stageDeniedError,
  VALID_WORKTREE_STAGES,
  type WorkerRole,
  type WorktreeStage,
  type WriteScope,
} from "./core.types.js";

export function cleanupTarget(slot: string, preserveDesignCache = false): string {
  return preserveDesignCache ? `${slot}/scratchs` : slot;
}

export function parseWorktreeStage(raw: unknown): WorktreeStage {
  return typeof raw === "string" && VALID_WORKTREE_STAGES.has(raw)
    ? (raw as WorktreeStage)
    : DEFAULT_WORKTREE_STAGE;
}

export function parseGuardConfig(raw: unknown): GuardConfig {
  if (!isRecord(raw)) {
    return {
      maxOpenAiPayloadBytes: DEFAULT_MAX_OPENAI_PAYLOAD_BYTES,
      pollCooldownMs: DEFAULT_POLL_COOLDOWN_MS,
      minWaitTimeoutMs: DEFAULT_MIN_WAIT_TIMEOUT_MS,
      worktreeStage: DEFAULT_WORKTREE_STAGE,
      preserveDesignCache: false,
    };
  }
  const bytes = raw.maxOpenAiPayloadBytes;
  const maxOpenAiPayloadBytes =
    typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0
      ? Math.floor(bytes)
      : DEFAULT_MAX_OPENAI_PAYLOAD_BYTES;

  const cooldown = raw.pollCooldownMs;
  const pollCooldownMs =
    typeof cooldown === "number" && Number.isFinite(cooldown) && cooldown >= 0
      ? Math.floor(cooldown)
      : DEFAULT_POLL_COOLDOWN_MS;

  const minWait = raw.minWaitTimeoutMs;
  const minWaitTimeoutMs =
    typeof minWait === "number" && Number.isFinite(minWait) && minWait >= 0
      ? Math.floor(minWait)
      : DEFAULT_MIN_WAIT_TIMEOUT_MS;

  const worktreeStage = parseWorktreeStage(raw.worktreeStage);
  const preserveDesignCache = raw.preserveDesignCache === true;

  return {
    maxOpenAiPayloadBytes,
    pollCooldownMs,
    minWaitTimeoutMs,
    worktreeStage,
    preserveDesignCache,
  };
}

const CONTEXT_STAGE_DENIED_TAGS = new Set<string>([
  "StartPipeline",
  "StartImplUnit",
  "StartMigration",
  "ResumeRun",
  "ConfigureBand",
  "CompleteBand",
  "AdvanceWave",
  "RewindPipeline",
  "RecordPipelineFail",
  "RetryRejectedResearch",
  "EnterWaitingSignOff",
  "RegisterWorkerScope",
  "RegisterGateAttempt",
  "PrepareWorker",
  "PrepareRepair",
  "CancelWorker",
  "RecordWorkerResult",
  "RecordGatePass",
  "RecordGateFail",
  "SkipCleanUnit",
  "RecordCommit",
  "CleanupCompleted",
]);

const TRIGGER_STAGE_DENIED_TAGS = new Set<string>([
  "StartImplUnit",
  "StartMigration",
  "PrepareRepair",
  "RegisterGateAttempt",
  "RecordGatePass",
  "RecordGateFail",
  "SkipCleanUnit",
  "RecordCommit",
  "CleanupCompleted",
]);

const IMPL_STAGE_DENIED_TAGS = new Set<string>([
  "StartPipeline",
  "ConfigureBand",
  "CompleteBand",
  "AdvanceWave",
  "RewindPipeline",
  "RecordPipelineFail",
  "RetryRejectedResearch",
  "EnterWaitingSignOff",
]);

export function checkWorktreeStage(
  stage: WorktreeStage | undefined,
  tag: string,
): StageDeniedError | null {
  if (!stage || stage === "all") {
    return null;
  }
  if (stage === "context" && CONTEXT_STAGE_DENIED_TAGS.has(tag)) {
    return stageDeniedError(
      "Worktree stage 'context' only prepares .wave/<slot>/.context (human or AI-generated); run W0-W4 in a 'trigger' worktree or W5 in an 'impl' worktree.",
    );
  }
  if (stage === "trigger" && TRIGGER_STAGE_DENIED_TAGS.has(tag)) {
    return stageDeniedError(
      "Worktree stage 'trigger' stops at W4 handoff/sign-off; use ReadHandoff from Idle for ordinary work, or opt into 'impl' for managed W5.",
    );
  }
  if (stage === "impl" && IMPL_STAGE_DENIED_TAGS.has(tag)) {
    return stageDeniedError(
      "Worktree stage 'impl' runs W5 implementation from a validated .wave/<slot>/.NN.impl handoff (or migration); run W0-W4 design in a 'trigger' worktree.",
    );
  }
  return null;
}

export function checkResumeStage(
  stage: WorktreeStage | undefined,
  stateTag: string,
): StageDeniedError | null {
  if (!stage || stage === "all") {
    return null;
  }
  if (stage === "context") {
    return stageDeniedError(
      "Worktree stage 'context' only prepares .wave/<slot>/.context (human or AI-generated); run W0-W4 in a 'trigger' worktree or W5 in an 'impl' worktree.",
    );
  }
  if (stage === "trigger" && (stateTag === "Impl" || stateTag === "Migration")) {
    return stageDeniedError(
      "Worktree stage 'trigger' cannot resume an implementation or migration run; resume it in an 'impl' or 'all' worktree.",
    );
  }
  if (stage === "impl" && (stateTag === "Pipeline" || stateTag === "WaitingSignOff")) {
    return stageDeniedError(
      "Worktree stage 'impl' cannot resume a W0-W4 pipeline run; resume it in a 'trigger' or 'all' worktree.",
    );
  }
  return null;
}

/**
 * Pure unit write-scope authorization (Functional Core, Parse-don't-validate).
 * Enforces unit role write paths and the TRACE_MISMATCH repair lock.
 */
export function authorizeUnitWriteScope(params: {
  readonly stateTag: string;
  readonly lastErrorSig: string | null | undefined;
  readonly role: WorkerRole;
  readonly scope: WriteScope;
  readonly codeWritePaths: readonly string[];
  readonly testWritePaths: readonly string[];
}): Result<WriteScope, ScopeExceededError> {
  const { stateTag, lastErrorSig, role, scope, codeWritePaths, testWritePaths } = params;
  const traceMismatchLock =
    stateTag === "Impl"
    && role === "Ui.repair.code"
    && typeof lastErrorSig === "string"
    && lastErrorSig.startsWith("TRACE_MISMATCH:");

  function resolveAllowedPaths(): readonly string[] {
    if (traceMismatchLock) {
      return codeWritePaths;
    }
    switch (role) {
      case "Ui.code":
        return codeWritePaths;
      case "Ui.tests":
        return testWritePaths;
      case "Ui.repair.code":
      case "Ui.repair.sec":
        return [...codeWritePaths, ...testWritePaths];
      default:
        return [];
    }
  }

  const allow = resolveAllowedPaths();
  if (
    scope.tag === "Prefixes"
    && scope.prefixes.some(
      (prefix) => !allow.some((parent) => prefix === parent || prefix.startsWith(`${parent}/`)),
    )
  ) {
    return err(
      scopeExceededError(
        traceMismatchLock
          ? "TRACE_MISMATCH repair is locked to code.writePaths; trace/test files cannot be edited by Ui.repair.code (rewind to wave 2 if the design trace is wrong)."
          : "Requested worker scope exceeds the accepted unit contract.",
      ),
    );
  }
  return ok(scope);
}
