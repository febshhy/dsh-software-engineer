import path from "node:path";
import { checkWorktreeStage, cleanupTarget } from "./core.config.js";
import {
  assertNever,
  DEFAULT_MAX_OPENAI_PAYLOAD_BYTES,
  HANDOFF_FILE_PATTERN,
  MIGRATION_GATES,
  type CordisGuardSnapshot,
  type GuardConfig,
  type GuardDecision,
  type IdleTurnCommand,
  type PluginState,
  type PollCheckDetails,
  type PollToolName,
  type SpawnCheckDetails,
  type PreStepCheck,
  type StopDecision,
  type ToolCallCheck,
  type ToolExecutionLike,
  type UserMessageLike,
} from "./core.types.js";
import {
  canonicalizeWorkspacePath,
  CONTEXT_FILE_PATTERN,
  validateContextTemplate,
  denyRoleRoute,
  evaluateConformanceWritePolicy,
  evaluateEffortForRoute,
  evaluatePoll,
  evaluateRequestPolicy,
  evaluateSpawn,
  implUnitComplete,
  isActive,
  isAllowedRole,
  MODEL_EFFORT_BOUNDS,
  referencesWavePath,
  isCoordinator,
  matchesScope,
  matchRoleRoute,
  MAX_WARM_REPAIR_MESSAGE_BYTES,
  NOOP_PATH_ORACLE,
  normalExecutionViolation,
  normalizeEffort,
  parseEffort,
  registeredWorker,
  ROLE_ROUTE,
  routesForRole,
  terminalSlot,
  underPath,
  type PathOraclePort,
} from "./guards.routes.js";
import {
  evaluateExecCommand,
  exactShellPath,
  migrationAllows,
  evaluatePipelineReadFirewall,
  evaluateReservedToolMutationPure,
} from "./guards.shell.js";

export {
  canonicalizeWorkspacePath,
  evaluatePoll,
  evaluateRequestPolicy,
  evaluateReservedToolMutationPure,
  MAX_WARM_REPAIR_MESSAGE_BYTES,
  NOOP_PATH_ORACLE,
  normalExecutionViolation,
  normalizeEffort,
  parseEffort,
  ROLE_ROUTE,
  routesForRole,
  type PathOraclePort,
};

export function evaluatePreToolPure(
  state: PluginState,
  call: ToolCallCheck,
  oracle: PathOraclePort = NOOP_PATH_ORACLE,
  config?: GuardConfig
): GuardDecision {
  const reserved = evaluateReservedToolMutationPure(call, oracle);
  if (reserved.kind === "deny") return reserved;

  if (call.operation === "poll") {
    return call.poll ? evaluatePoll(call.poll, config) : { kind: "allow" };
  }

  if (call.operation === "spawn") {
    if (!isActive(state)) return { kind: "allow" };
    if (!isCoordinator(state, call) || !call.spawn) {
      return { kind: "deny", reason: "Delegation guard: only the active coordinator can launch a registered worker." };
    }
    return evaluateSpawn(state, call.spawn, config);
  }

  if (call.operation === "message") {
    if (!isActive(state)) return { kind: "allow" };
    if (state.tag !== "Impl") {
      return { kind: "deny", reason: "Delegation guard: send_message is only permitted for warm repair in W5 Impl Mode." };
    }
    if (!isCoordinator(state, call)) {
      return { kind: "deny", reason: "Delegation guard: only the active coordinator can send_message during W5 Impl Mode." };
    }
    if (state.lastFailedGate === "GATE_SEC") {
      return {
        kind: "deny",
        reason: "Security gate failures require a fresh Ui.repair.sec worker; warm repair send_message is forbidden after GATE_SEC failure.",
      };
    }
    const message = call.message?.message;
    if (!message?.trim() || Buffer.byteLength(message, "utf-8") > MAX_WARM_REPAIR_MESSAGE_BYTES) {
      return {
        kind: "deny",
        reason: `Warm repair message must be nonempty and at most ${MAX_WARM_REPAIR_MESSAGE_BYTES} UTF-8 bytes.`,
      };
    }
    if (referencesWavePath(message)) {
      return {
        kind: "deny",
        reason: "Context firewall: send_message payloads in W5 Impl Mode cannot reference .wave/ paths.",
      };
    }
    return { kind: "allow" };
  }

  if (call.operation === "exec") {
    return evaluateExecCommand(state, call, oracle, config);
  }

  const target = canonicalizeWorkspacePath(call.targetPath, oracle.workspaceRoot);
  if (target === null) {
    if (state.tag === "Idle" && call.operation === "read") {
      return { kind: "allow" };
    }
    return {
      kind: "deny",
      reason: `Path guard: '${call.targetPath}' escapes workspace or uses forbidden absolute/parent traversal.`,
    };
  }

  if (target.startsWith("adr/ADR-") && target.endsWith(".md")) {
    if (call.operation === "delete") {
      return {
        kind: "deny",
        reason: "ADR immutability: existing adr/ADR-*.md files cannot be deleted.",
      };
    }
    if (call.operation === "write" && call.isExistingFile) {
      return {
        kind: "deny",
        reason:
          "ADR immutability: existing adr/ADR-*.md files are strictly append-only and cannot be modified; append a new ADR instead.",
      };
    }
    if (call.operation === "write" && call.content !== undefined) {
      const adrPolicy = evaluateNewAdrPolicy(call.content);
      if (adrPolicy.kind === "deny") return adrPolicy;
    }
  }

  if (/^provness\/[^/]+\/[^/]+\/v\d+(?:\/|$)/.test(target)) {
    if (call.operation === "delete") {
      return {
        kind: "deny",
        reason: "Proof immutability: existing versioned proofs under provness/<slot>/<invariant>/v<N>/ cannot be deleted.",
      };
    }
    if (call.operation === "write" && call.isExistingFile) {
      return {
        kind: "deny",
        reason:
          "Proof immutability: existing versioned proofs under provness/<slot>/<invariant>/v<N>/ are immutable; write a new v<N+1>/ directory.",
      };
    }
  }

  if (!isActive(state)) {
    if (
      state.tag === "Idle" &&
      config?.worktreeStage === "context" &&
      (call.operation === "write" || call.operation === "delete")
    ) {
      if (call.operation === "write" && CONTEXT_FILE_PATTERN.test(target)) {
        if (call.content !== undefined && (!call.isPartialEdit || /^#{1,6}\s+/m.test(call.content))) {
          const invalid = validateContextTemplate(call.content);
          if (invalid) return { kind: "deny", reason: invalid };
        }
        return { kind: "allow" };
      }
      return {
        kind: "deny",
        reason:
          "Worktree stage 'context' only writes .wave/<slot>/.context; run W0-W4 in a 'trigger' worktree or W5 in an 'impl' worktree.",
      };
    }
    return { kind: "allow" };
  }
  const worker = registeredWorker(state, call.sessionId);
  const coordinator = isCoordinator(state, call);

  if (state.tag === "Pipeline" && call.operation === "read" && worker) {
    const physical = oracle.resolvePhysical(target);
    if (physical === null) {
      return { kind: "deny", reason: "Context firewall: pipeline inputs must resolve inside the workspace." };
    }
    const direct = evaluatePipelineReadFirewall(
      state.slotDir,
      worker.role,
      target,
      state.lastRewind?.wave === 2,
      worker.writeScope
    );
    return direct.kind === "deny"
      ? direct
      : evaluatePipelineReadFirewall(state.slotDir, worker.role, physical, state.lastRewind?.wave === 2, worker.writeScope);
  }

  if (
    state.tag === "Pipeline" &&
    coordinator &&
    call.operation === "write" &&
    target === `${canonicalizeWorkspacePath(state.slotDir) ?? ""}/.context`
  ) {
    return { kind: "allow" };
  }

  if (state.tag === "Impl") {
    const realTarget = oracle.resolvePhysical(target);
    if (target === "" || realTarget === null || underPath(target, ".wave") || underPath(realTarget, ".wave")) {
      const slot = terminalSlot(state);
      if (
        coordinator &&
        call.operation === "delete" &&
        slot &&
        target === cleanupTarget(slot, config?.preserveDesignCache) &&
        exactShellPath(call.targetPath, oracle) === target
      ) {
        return { kind: "allow" };
      }
      if (
        coordinator &&
        call.operation === "read" &&
        realTarget === target &&
        path.posix.dirname(target) === canonicalizeWorkspacePath(state.slotDir) &&
        HANDOFF_FILE_PATTERN.test(path.posix.basename(target))
      ) {
        return { kind: "deny", reason: "Use ReadHandoff to validate and read the selected unit." };
      }
      return {
        kind: "deny",
        reason: `Context firewall: '${target || "."}' must not expose .wave/ during W5 Impl Mode.`,
      };
    }
    if (call.operation === "read" && worker) {
      const forbiddenPrefixes =
        worker.role === "Ui.tests"
          ? state.codeWritePaths
          : worker.role === "Ui.code"
            ? state.testWritePaths
            : undefined;
      if (
        forbiddenPrefixes?.some(
          (prefix) =>
            underPath(target, prefix) ||
            underPath(realTarget, prefix) ||
            prefix.startsWith(`${target}/`) ||
            prefix.startsWith(`${realTarget}/`)
        )
      ) {
        return {
          kind: "deny",
          reason:
            worker.role === "Ui.tests"
              ? `Clean-room firewall (Ui.tests): cannot read implementation code path '${target}'; derive black-box conformance tests from the verified contract only.`
              : `Clean-room firewall (Ui.code): cannot read unit test path '${target}'; implement strictly from the verified contract.`,
        };
      }
    }
  }

  if (call.operation !== "write" && call.operation !== "delete") return { kind: "allow" };

  if (state.tag === "Migration") {
    if (
      state.commitStatus === "Committed" ||
      Object.keys(state.gateAttempts).length > 0 ||
      underPath(target, ".wave") ||
      !migrationAllows(state, target, call.operation) ||
      exactShellPath(call.targetPath, oracle) !== target
    ) {
      return {
        kind: "deny",
        reason: `Migration guard: '${target}' is not an authorized ${call.operation} target of this migration.`,
      };
    }
    if (coordinator) return { kind: "allow" };
  }

  if (!worker || !isAllowedRole(state, worker.role)) {
    return {
      kind: "deny",
      reason: `WRITE_SCOPE violation: '${call.sessionId}' is not a registered ${state.tag} worker permitted to modify '${target}'.`,
    };
  }
  if (call.operation === "write") {
    if (
      state.tag === "Impl" &&
      worker.role === "Ui.repair.code" &&
      /(?:^|\/)tests\/[^/]+\.conformance(?:\.[^/]+)+$/i.test(target)
    ) {
      return {
        kind: "deny",
        reason:
          "Repair guard: Ui.repair.code cannot modify *.conformance.* tests; fix production code or add a regression test instead.",
      };
    }
    const conformanceDecision = evaluateConformanceWritePolicy(target, call.content);
    if (conformanceDecision.kind === "deny") return conformanceDecision;
  }
  if (!matchesScope(target, worker.writeScope)) {
    return {
      kind: "deny",
      reason: `WRITE_SCOPE violation for ${worker.role} (${call.sessionId}): '${target}' is outside registered scope.`,
    };
  }

  return { kind: "allow" };
}

export function evaluatePreStep(
  state: PluginState,
  req: PreStepCheck,
  _config?: GuardConfig
): GuardDecision {
  const worker = isActive(state) && req.sessionId ? registeredWorker(state, req.sessionId) : undefined;
  if (!req.humanOverride && isActive(state) && req.sessionId) {
    if (!worker) return { kind: "deny", reason: "Role enforcement: the worker step has no exact registered scope." };
    if (!isAllowedRole(state, worker.role)) {
      return { kind: "deny", reason: `Role enforcement: '${worker.role}' cannot execute during ${state.tag}.` };
    }
    const route = matchRoleRoute(worker.role, req.provider, req.modelId);
    if (!route) return denyRoleRoute(worker.role, req.provider, req.modelId);
    const effortDecision = evaluateEffortForRoute(state, worker.role, route, req.effort);
    if (effortDecision.kind === "deny") return effortDecision;
  }

  if (!req.humanOverride) {
    if (req.effort === "xhigh" || req.effort === "max") {
      return {
        kind: "deny",
        reason: `Effort cap: '${req.effort}' is banned in automated runs; use 'medium' (or 'high' after 2 failed retries).`,
      };
    }
    const bound = Object.hasOwn(MODEL_EFFORT_BOUNDS, req.modelId)
      ? MODEL_EFFORT_BOUNDS[req.modelId]
      : undefined;
    if (bound) {
      if (bound.lockLow && req.effort !== "low") {
        return { kind: "deny", reason: bound.lockLow };
      }
      if (bound.denyHigh && req.effort === "high") {
        return { kind: "deny", reason: bound.denyHigh };
      }
      if (bound.denyLow && req.effort === "low") {
        return { kind: "deny", reason: bound.denyLow };
      }
    }
    if (req.effort === "high" && !worker) {
      return {
        kind: "deny",
        reason: "Escalation rule: automated high effort is reserved for the matching worker role after consecutive failures.",
      };
    }
  }

  return { kind: "allow" };
}

export function evaluateStop(state: PluginState, cleanupTargetExists: boolean, preserveDesignCache = false): StopDecision {
  switch (state.tag) {
    case "Idle":
    case "Pipeline":
    case "WaitingSignOff":
    case "Halted":
      return { kind: "allow" };

    case "Impl": {
      const missingGates = state.requiredGates.filter((g) => !state.passedGates.includes(g));
      if (state.unitOutcome.tag !== "Skipped" && missingGates.length > 0) {
        return {
          kind: "block",
          reason: `Cannot stop in Impl Mode (${state.activeUnit}): required gates not passed: ${missingGates.join(", ")}.`,
        };
      }
      if (!implUnitComplete(state)) {
        return {
          kind: "block",
          reason: `Cannot stop in Impl Mode (${state.activeUnit}): COMMIT_${state.activeUnit} has not completed.`,
        };
      }
      if (state.continuation === "Final" && cleanupTargetExists) {
        const target = cleanupTarget(state.slotDir, preserveDesignCache);
        return {
          kind: "block",
          reason: `Cannot stop in Impl Mode: terminal CLEANUP must delete only '${target}' then record CleanupCompleted.`,
        };
      }
      return { kind: "allow" };
    }

    case "Migration": {
      const missing = MIGRATION_GATES.filter((g) => !state.passedGates.includes(g));
      if (missing.length > 0 || state.commitStatus !== "Committed") {
        return {
          kind: "block",
          reason: `Cannot stop in Migration Mode: missing gates (${missing.join(", ") || "none"}) or uncommitted.`,
        };
      }
      return { kind: "allow" };
    }

    default:
      return assertNever(state);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function evaluateNewAdrPolicy(content: string): GuardDecision {
  const statusLines = [...content.matchAll(/^[ \t]*(?:-[ \t]+)?Status:[ \t]*(.*)$/gim)];
  const hasAccepted = statusLines.some((m) => (m[1] ?? "").trim() === "Accepted");
  const hasBadStatus = statusLines.some((m) => (m[1] ?? "").trim() !== "Accepted");
  const hasForbiddenHeader = /^[ \t]*(?:-[ \t]+)?(?:Evolves|Supersedes|Supercedes|Replaces)[ \t]*:/im.test(content);
  if (!hasAccepted || hasBadStatus || hasForbiddenHeader) {
    return {
      kind: "deny",
      reason:
        "ADR policy: new adr/ADR-*.md files must use 'Status: Accepted' only (no Superseded, Proposed, Requested, or Evolves/Supersedes headers).",
    };
  }
  return { kind: "allow" };
}

function asStringField(obj: Record<string, unknown>, key: string): string | null {
  const value = obj[key];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asFiniteNumberField(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function normalizeToolExecution(
  exec: Readonly<ToolExecutionLike>,
  fileExists: (rawPath: string) => boolean,
  lookupElapsedPollMs?: (
    sessionId: string,
    toolName: PollToolName,
    targetKey: string
  ) => number | undefined,
  resolvedSessionId?: string
): ToolCallCheck | null {
  const sessionId = resolvedSessionId ?? exec.agent?.id ?? "host";
  const args = isRecord(exec.arguments) ? exec.arguments : {};

  switch (exec.name) {
    case "list_agents":
    case "wait_agent":
    case "job_list":
    case "job_output": {
      const toolName: PollToolName = exec.name;
      const targetKey = toolName === "job_output" ? (asStringField(args, "job_id") ?? "*") : "*";
      const timeoutMs = asFiniteNumberField(args, "timeout_ms");
      const wait = typeof args.wait === "boolean" ? args.wait : undefined;
      const elapsedSinceLastMs = lookupElapsedPollMs?.(sessionId, toolName, targetKey);
      const poll: PollCheckDetails = {
        toolName,
        targetKey,
        ...(wait !== undefined ? { wait } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(elapsedSinceLastMs !== undefined ? { elapsedSinceLastMs } : {}),
      };
      return {
        sessionId,
        operation: "poll",
        targetPath: "",
        poll,
        isExistingFile: false,
      };
    }
    case "subagent":
    case "subagent_fork": {
      const subagentName = asStringField(args, "name");
      const provider = asStringField(args, "provider");
      const model = asStringField(args, "model");
      const reasoningEffort = asStringField(args, "reasoning_effort");
      const prompt = asStringField(args, "prompt");
      const spawn: SpawnCheckDetails = {
        toolName: exec.name,
        ...(subagentName ? { subagentName } : {}),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(prompt ? { prompt } : {}),
      };
      return {
        sessionId,
        operation: "spawn",
        targetPath: "",
        spawn,
        isExistingFile: false,
      };
    }
    case "send_message": {
      const targetAgent = asStringField(args, "agent");
      const message = asStringField(args, "message");
      return {
        sessionId,
        operation: "message",
        targetPath: "",
        message: {
          ...(targetAgent ? { agent: targetAgent } : {}),
          ...(message ? { message } : {}),
        },
        isExistingFile: false,
      };
    }
    case "agy_tool": {
      const innerTool = asStringField(args, "tool"), innerInput = args.input;
      if (!innerTool || typeof innerInput !== "object" || innerInput === null || Array.isArray(innerInput)) return null;
      return normalizeToolExecution({ ...exec, name: innerTool, arguments: innerInput as Readonly<Record<string, unknown>> }, fileExists, lookupElapsedPollMs, sessionId);
    }
    case "run_command":
    case "execute_command":
    case "bash":
      return { sessionId, operation: "exec", targetPath: asStringField(args, "workdir") ?? asStringField(args, "Cwd") ?? "", command: asStringField(args, "command") ?? asStringField(args, "CommandLine") ?? "", isExistingFile: false };
    case "read":
    case "read_image":
    case "read_file":
    case "view_file":
    case "open_file": {
      const filePath = asStringField(args, "file_path") ?? asStringField(args, "Path") ?? asStringField(args, "AbsolutePath");
      return filePath ? { sessionId, operation: "read", targetPath: filePath, isExistingFile: true } : null;
    }
    case "glob":
    case "grep":
    case "list_dir":
    case "list_directory":
    case "find_by_name":
    case "grep_search":
    case "search_files":
    case "search_file_content": {
      const dir = asStringField(args, "path") ?? asStringField(args, "DirectoryPath") ?? asStringField(args, "SearchDirectory") ?? asStringField(args, "SearchPath") ?? ".";
      const pattern =
        exec.name === "glob" || exec.name === "find_by_name"
          ? (asStringField(args, "pattern") ?? asStringField(args, "Pattern"))?.replace(/^\.\//, "")
          : undefined;
      const first = pattern?.split("/")[0];
      const dirPath =
        pattern && referencesWavePath(pattern)
          ? ".wave"
          : dir === "." &&
              first &&
              pattern?.includes("/") &&
              /^[A-Za-z0-9_.-]+$/.test(first) &&
              first !== "." &&
              first !== ".." &&
              !pattern.split("/").includes("..")
            ? first
            : dir;
      return {
        sessionId,
        operation: "read",
        targetPath: dirPath,
        isExistingFile: true,
      };
    }
    case "write":
    case "write_file":
    case "write_to_file":
    case "create_file": {
      const filePath = asStringField(args, "file_path") ?? asStringField(args, "Path") ?? asStringField(args, "TargetFile");
      if (!filePath) return null;
      const content = asStringField(args, "content") ?? asStringField(args, "Content") ?? asStringField(args, "CodeContent");
      return {
        sessionId,
        operation: "write",
        targetPath: filePath,
        ...(content !== null ? { content } : {}),
        isExistingFile: fileExists(filePath),
      };
    }
    case "edit":
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content": {
      const filePath = asStringField(args, "file_path") ?? asStringField(args, "Path") ?? asStringField(args, "TargetFile");
      if (!filePath) return null;
      const newStr = asStringField(args, "new_string") ?? asStringField(args, "Replacement") ?? asStringField(args, "ReplacementContent") ?? "";
      return {
        sessionId,
        operation: "write",
        targetPath: filePath,
        content: newStr,
        isExistingFile: fileExists(filePath),
        isPartialEdit: true,
      };
    }
    case "delete_file": {
      const filePath = asStringField(args, "file_path") ?? asStringField(args, "Path");
      if (!filePath) return null;
      return { sessionId, operation: "delete", targetPath: filePath, isExistingFile: fileExists(filePath) };
    }
    default:
      return null;
  }
}

const IDLE_READ_ONLY_TRANSITION_TAGS = new Set<string>(["GetRun", "ReadGraph", "ReadHandoff"]);
const IDLE_DELEGATION_TOOLS = new Set<string>(["subagent", "subagent_fork", "workflow", "run_code", "invoke_subagent", "swarm", "run_workflow"]);

function isIdleDelegationTool(toolName: string, args: Readonly<Record<string, unknown>>): boolean {
  if (IDLE_DELEGATION_TOOLS.has(toolName)) return true;
  if (toolName === "agy_tool") {
    const inner = asStringField(args, "tool");
    return inner !== null && IDLE_DELEGATION_TOOLS.has(inner);
  }
  return false;
}

export function classifyIdleTurnCommand(messages: readonly UserMessageLike[]): IdleTurnCommand | "other" | null {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.source?.kind === "dsh-software-engineer-guard" || message.source?.kind === "time-context") continue;
    for (const block of message.content) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      const t = block.text.trim();
      if (!t || t.startsWith("<system-reminder>")) continue;
      parts.push(t);
    }
  }
  const trimmed = parts.join("\n").trim();
  if (trimmed.length === 0) return null;
  if (/^CONTEXT(?:\s|$)/.test(trimmed)) return "context";
  if (/^EXECUTE(?:\s|$)/.test(trimmed)) return "execute";
  if (/^IMPL(?:\s|$)/.test(trimmed)) return "impl";
  if (/^MIGRATION_MAP:(?:\s|$)/.test(trimmed)) return "migration";
  return "other";
}

function evaluateIdleCommandGuard(
  snapshot: CordisGuardSnapshot,
  check: ToolCallCheck | null,
  oracle: PathOraclePort,
  config?: GuardConfig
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
        reason: "CONTEXT only prepares .wave/<slot>/.context directly; do not spawn subagents, workflows, or code runners.",
      };
    }
    if (check) return evaluatePreToolPure({ tag: "Idle" }, check, oracle, contextConfig);
    return { kind: "allow" };
  }

  if (command === "impl" && snapshot.worktreeStage === "trigger") {
    if (snapshot.toolName === "workflow_transition") {
      const tag = typeof snapshot.args.tag === "string" ? snapshot.args.tag : "";
      if (!IDLE_READ_ONLY_TRANSITION_TAGS.has(tag)) {
        return {
          kind: "deny",
          reason: "Worktree stage 'trigger' treats IMPL as ordinary implementation; do not start StartPipeline, StartImplUnit, or StartMigration.",
        };
      }
    }
    return { kind: "allow" };
  }

  if (command === "execute" || command === "impl" || command === "migration") {
    const expectedTag =
      command === "execute" ? "StartPipeline" : command === "impl" ? "StartImplUnit" : "StartMigration";
    const label = command === "execute" ? "EXECUTE" : command === "impl" ? "IMPL" : "MIGRATION_MAP";
    if (snapshot.toolName === "workflow_transition") {
      const tag = typeof snapshot.args.tag === "string" ? snapshot.args.tag : "";
      const stageDenied = checkWorktreeStage(snapshot.worktreeStage, tag);
      if (stageDenied) return { kind: "deny", reason: stageDenied.message };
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
  config?: GuardConfig
): GuardDecision {
  if (check) {
    const protectedPath = evaluateReservedToolMutationPure(check, oracle);
    if (protectedPath.kind === "deny") return protectedPath;
    const target = canonicalizeWorkspacePath(check.targetPath, oracle.workspaceRoot);
    if (target && /^\.wave\/[^/]+\/\.\d{2}\.impl$/.test(target)) {
      if ((check.operation === "read" || check.operation === "write" || check.operation === "delete") && !snapshot.ownsTargetSlot) {
        return { kind: "deny", reason: "This implementation handoff belongs to a different workflow slot." };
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
  if (snapshot.toolName === "workflow" || snapshot.toolName === "run_code" || isIdleDelegationTool(snapshot.toolName, snapshot.args) && snapshot.toolName !== "subagent" && snapshot.toolName !== "subagent_fork") {
    return { kind: "deny", reason: "Use reserved native worker attempts for this workflow." };
  }
  if (snapshot.toolName === "subagent" || snapshot.toolName === "subagent_fork") {
    const attempt = snapshot.spawnAttempt;
    if (
      !snapshot.isCoordinator ||
      !attempt ||
      attempt.name !== snapshot.args.name ||
      attempt.status !== "reserved" ||
      attempt.hasSession
    ) {
      return { kind: "deny", reason: "Prepare a fresh worker attempt and use its returned name. Use send_message for a warm repair." };
    }
    if (!snapshot.spawnCwdValid) {
      return { kind: "deny", reason: "A worker must start in the workflow's owned workspace." };
    }
  }
  if (snapshot.toolName === "send_message" && snapshot.isCoordinator) {
    const attempt = snapshot.messageAttempt;
    if (!attempt || attempt.status !== "reserved" || !attempt.hasSession || attempt.role !== "Ui.repair.code") {
      return { kind: "deny", reason: "PrepareRepair is required before sending a warm-worker delta." };
    }
  }
  if (!check) return { kind: "allow" };
  return evaluatePreToolPure(snapshot.state, check, oracle, config);
}
