import {
  DEFAULT_MAX_OPENAI_PAYLOAD_BYTES,
  DEFAULT_MIN_WAIT_TIMEOUT_MS,
  DEFAULT_POLL_COOLDOWN_MS,
  DEFAULT_WORKTREE_STAGE,
  stageDeniedError,
  VALID_WORKTREE_STAGES,
  type GuardConfig,
  type StageDeniedError,
  type WorktreeStage,
} from "./core.types.js";

// ── Guard & Worktree Config Parsers ─────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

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

// ── Pure Worktree Stage Policy ──────────────────────────────────────────────

const CONTEXT_STAGE_DENIED_TAGS = new Set<string>([
  "StartPipeline", "StartImplUnit", "StartMigration", "ConfigureBand", "CompleteBand",
  "AdvanceWave", "RewindPipeline", "RecordPipelineFail", "RetryRejectedResearch", "EnterWaitingSignOff",
  "RegisterWorkerScope", "RegisterGateAttempt", "PrepareWorker", "PrepareRepair", "CancelWorker",
  "RecordWorkerResult", "RecordGatePass", "RecordGateFail", "SkipCleanUnit", "RecordCommit", "CleanupCompleted",
]);

const TRIGGER_STAGE_DENIED_TAGS = new Set<string>([
  "StartImplUnit", "StartMigration", "PrepareRepair",
  "RegisterGateAttempt", "RecordGatePass", "RecordGateFail",
  "SkipCleanUnit", "RecordCommit", "CleanupCompleted",
]);

const IMPL_STAGE_DENIED_TAGS = new Set<string>([
  "StartPipeline", "ConfigureBand", "CompleteBand",
  "AdvanceWave", "RewindPipeline", "RecordPipelineFail", "RetryRejectedResearch", "EnterWaitingSignOff",
]);

export function checkWorktreeStage(stage: WorktreeStage | undefined, tag: string): StageDeniedError | null {
  if (!stage || stage === "all") return null;
  if (stage === "context" && CONTEXT_STAGE_DENIED_TAGS.has(tag)) {
    return stageDeniedError(
      "Worktree stage 'context' only prepares .wave/<slot>/.context (human or AI-generated); run W0-W4 in a 'trigger' worktree or W5 in an 'impl' worktree."
    );
  }
  if (stage === "trigger" && TRIGGER_STAGE_DENIED_TAGS.has(tag)) {
    return stageDeniedError(
      "Worktree stage 'trigger' stops at W4 handoff/sign-off; use ReadHandoff from Idle for ordinary work, or opt into 'impl' for managed W5."
    );
  }
  if (stage === "impl" && IMPL_STAGE_DENIED_TAGS.has(tag)) {
    return stageDeniedError(
      "Worktree stage 'impl' runs W5 implementation from a validated .wave/<slot>/.NN.impl handoff (or migration); run W0-W4 design in a 'trigger' worktree."
    );
  }
  return null;
}
