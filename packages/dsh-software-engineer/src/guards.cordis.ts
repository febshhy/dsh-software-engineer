import { checkWorktreeStage } from "./core.config.js";
import {
  type CordisGuardSnapshot,
  DEFAULT_MAX_OPENAI_PAYLOAD_BYTES,
  type GuardConfig,
  type GuardDecision,
  type IdleTurnCommand,
  type RawUserMessage,
  type ToolCallCheck,
} from "./core.types.js";
import { evaluatePreToolPure } from "./guards.js";
import {
  canonicalizeWorkspacePath,
  NOOP_PATH_ORACLE,
  type PathOraclePort,
} from "./guards.routes.js";
import { evaluateReservedToolMutationPure } from "./guards.shell.js";

function asStringField(args: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = args[key];
  return typeof v === "string" && v.length > 0 ? v : null;
}

const IDLE_READ_ONLY_TRANSITION_TAGS = new Set<string>([
  "GetRun",
  "ReadGraph",
  "ReadHandoff",
  "EvaluateDiagrams",
]);
const IDLE_DELEGATION_TOOLS = new Set<string>([
  "subagent",
  "subagent_fork",
  "workflow",
  "run_code",
  "invoke_subagent",
  "swarm",
  "run_workflow",
]);

function isIdleDelegationTool(toolName: string, args: Readonly<Record<string, unknown>>): boolean {
  if (IDLE_DELEGATION_TOOLS.has(toolName)) {
    return true;
  }
  if (toolName === "agy_tool") {
    const inner = asStringField(args, "tool");
    return inner !== null && IDLE_DELEGATION_TOOLS.has(inner);
  }
  return false;
}

export function classifyIdleTurnCommand(
  messages: readonly RawUserMessage[],
): IdleTurnCommand | "other" | null {
  const parts: string[] = [];
  for (const message of messages) {
    if (
      message.source?.kind === "dsh-software-engineer-guard"
      || message.source?.kind === "time-context"
    ) {
      continue;
    }
    for (const block of message.content) {
      if (block.type !== "text" || typeof block.text !== "string") {
        continue;
      }
      const t = block.text.trim();
      if (!t || t.startsWith("<system-reminder>")) {
        continue;
      }
      parts.push(t);
    }
  }
  const trimmed = parts.join("\n").trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^CONTEXT(?:\s|$)/.test(trimmed)) {
    return "context";
  }
  if (/^EXECUTE(?:\s|$)/.test(trimmed)) {
    return "execute";
  }
  if (/^IMPL(?:\s|$)/.test(trimmed)) {
    return "impl";
  }
  if (/^MIGRATION_MAP:(?:\s|$)/.test(trimmed)) {
    return "migration";
  }
  if (/^RESUME(?:\s|$)/.test(trimmed)) {
    return "resume";
  }
  return "other";
}

function evaluateIdleCommandGuard(
  snapshot: CordisGuardSnapshot,
  check: ToolCallCheck | null,
  oracle: PathOraclePort,
  config?: GuardConfig,
): GuardDecision {
  const command = snapshot.idleTurnCommand;
  const contextConfig: GuardConfig = config
    ? { ...config, worktreeStage: "context" }
    : { maxOpenAiPayloadBytes: DEFAULT_MAX_OPENAI_PAYLOAD_BYTES, worktreeStage: "context" };

  if (snapshot.worktreeStage === "context" || command === "context") {
    if (snapshot.toolName === "workflow_transition") {
      const tag = typeof snapshot.args.tag === "string" ? snapshot.args.tag : "";
      const denied = checkWorktreeStage("context", tag);
      if (denied) {
        return {
          kind: "deny",
          reason:
            command === "context" && snapshot.worktreeStage !== "context"
              ? "CONTEXT only prepares .wave/<slot>/.context and stops; do not start EXECUTE, IMPL, or any workflow transition in a CONTEXT turn."
              : denied.message,
        };
      }
    }
    if (isIdleDelegationTool(snapshot.toolName, snapshot.args)) {
      return {
        kind: "deny",
        reason:
          "CONTEXT only prepares .wave/<slot>/.context directly; do not spawn subagents, workflows, or code runners.",
      };
    }
    if (check) {
      return evaluatePreToolPure({ tag: "Idle" }, check, oracle, contextConfig);
    }
    return { kind: "allow" };
  }

  if (command === "impl" && snapshot.worktreeStage === "trigger") {
    if (snapshot.toolName === "workflow_transition") {
      const tag = typeof snapshot.args.tag === "string" ? snapshot.args.tag : "";
      if (!IDLE_READ_ONLY_TRANSITION_TAGS.has(tag)) {
        return {
          kind: "deny",
          reason:
            "Worktree stage 'trigger' treats IMPL as ordinary implementation; do not start StartPipeline, StartImplUnit, or StartMigration.",
        };
      }
    }
    return { kind: "allow" };
  }

  const activationCommands: Record<
    "execute" | "impl" | "migration" | "resume",
    { readonly tag: string; readonly label: string }
  > = {
    execute: { tag: "StartPipeline", label: "EXECUTE" },
    impl: { tag: "StartImplUnit", label: "IMPL" },
    migration: { tag: "StartMigration", label: "MIGRATION_MAP" },
    resume: { tag: "ResumeRun", label: "RESUME" },
  };
  if (
    command === "execute"
    || command === "impl"
    || command === "migration"
    || command === "resume"
  ) {
    const { tag: expectedTag, label } = activationCommands[command];
    if (snapshot.toolName === "workflow_transition") {
      const tag = typeof snapshot.args.tag === "string" ? snapshot.args.tag : "";
      const stageDenied = checkWorktreeStage(snapshot.worktreeStage, tag);
      if (stageDenied) {
        return { kind: "deny", reason: stageDenied.message };
      }
      if (tag !== expectedTag && !IDLE_READ_ONLY_TRANSITION_TAGS.has(tag)) {
        return {
          kind: "deny",
          reason: `${label} must activate the workflow via ${expectedTag}; do not start other workflow transitions in a ${label} turn.`,
        };
      }
    }
    if (isIdleDelegationTool(snapshot.toolName, snapshot.args)) {
      return {
        kind: "deny",
        reason: `${label} must call ${expectedTag} first; do not spawn subagents, workflows, or code runners before activation.`,
      };
    }
    if (check) {
      if (check.operation === "write" || check.operation === "delete") {
        return {
          kind: "deny",
          reason: `${label} must activate the workflow via ${expectedTag} before writing or deleting files.`,
        };
      }
      if (check.operation === "exec") {
        return evaluatePreToolPure({ tag: "Idle" }, check, oracle, contextConfig);
      }
    }
  }

  return { kind: "allow" };
}

export function evaluateCordisToolGuard(
  snapshot: CordisGuardSnapshot,
  check: ToolCallCheck | null,
  oracle: PathOraclePort = NOOP_PATH_ORACLE,
  config?: GuardConfig,
): GuardDecision {
  if (check) {
    const protectedPath = evaluateReservedToolMutationPure(check, oracle);
    if (protectedPath.kind === "deny") {
      return protectedPath;
    }
    const target = canonicalizeWorkspacePath(check.targetPath, oracle.workspaceRoot);
    if (target && /^\.wave\/[^/]+\/\.\d{2}\.impl$/.test(target)) {
      if (
        (check.operation === "read" || check.operation === "write" || check.operation === "delete")
        && !snapshot.ownsTargetSlot
      ) {
        return {
          kind: "deny",
          reason: "This implementation handoff belongs to a different workflow slot.",
        };
      }
      if (check.operation === "read" && snapshot.isCoordinator) {
        return { kind: "deny", reason: "Use ReadHandoff to validate and read the selected unit." };
      }
    }
  }
  if (!snapshot.isActive) {
    return evaluateIdleCommandGuard(snapshot, check, oracle, config);
  }
  if (!snapshot.callerInOwnedWorkspace) {
    return { kind: "deny", reason: "Workflow tools must run in the owned workspace." };
  }
  if (snapshot.toolName === "working_directory" && snapshot.args.cd !== undefined) {
    return { kind: "deny", reason: "Do not change directories during an active workflow." };
  }
  const isNonSubagentDelegation =
    isIdleDelegationTool(snapshot.toolName, snapshot.args)
    && snapshot.toolName !== "subagent"
    && snapshot.toolName !== "subagent_fork";
  if (
    snapshot.toolName === "workflow"
    || snapshot.toolName === "run_code"
    || isNonSubagentDelegation
  ) {
    return { kind: "deny", reason: "Use reserved native worker attempts for this workflow." };
  }
  if (snapshot.toolName === "subagent" || snapshot.toolName === "subagent_fork") {
    const attempt = snapshot.spawnAttempt;
    const isFreshReservedAttempt =
      Boolean(attempt)
      && attempt!.name === snapshot.args.name
      && attempt!.status === "reserved"
      && !attempt!.hasSession;
    if (!snapshot.isCoordinator || !isFreshReservedAttempt) {
      return {
        kind: "deny",
        reason:
          "Prepare a fresh worker attempt and use its returned name. Use send_message for a warm repair.",
      };
    }
    if (!snapshot.spawnCwdValid) {
      return { kind: "deny", reason: "A worker must start in the workflow's owned workspace." };
    }
  }
  if (snapshot.toolName === "send_message" && snapshot.isCoordinator) {
    const attempt = snapshot.messageAttempt;
    if (
      !attempt
      || attempt.status !== "reserved"
      || !attempt.hasSession
      || attempt.role !== "Ui.repair.code"
    ) {
      return {
        kind: "deny",
        reason: "PrepareRepair is required before sending a warm-worker delta.",
      };
    }
  }
  if (!check) {
    return { kind: "allow" };
  }
  return evaluatePreToolPure(snapshot.state, check, oracle, config);
}
