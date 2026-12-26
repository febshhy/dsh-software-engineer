import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupTarget, parseGuardConfig } from "./core.config.js";
import {
  diagramReportFingerprint,
  formatDiagramSelfImprovementNotice,
} from "./core.diagnostics.js";
import { BAND_ORDER } from "./core.pipeline.js";
import {
  ALL_GATES,
  ALL_WORKER_ROLES,
  type CordisGuardAttemptView,
  type CordisGuardSnapshot,
  DEFAULT_WORKTREE_STAGE,
  type IdleTurnCommand,
  isExpectedWorkflowError,
  type PluginState,
  STRATEGY_REGISTRY,
  VARIANT_REGISTRY,
  WorkflowDomainError,
} from "./core.types.js";
import { classifyIdleTurnCommand, evaluateCordisToolGuard } from "./guards.cordis.js";
import {
  canonicalizeWorkspacePath,
  evaluatePreStep,
  evaluateStop,
  normalExecutionViolation,
  normalizeEffort,
  normalizeToolExecution,
  routesForRole,
} from "./guards.js";
import { createNodePathOracle } from "./host.git.js";
import { createWorkflowHost } from "./host.js";
import { errorText, isDelegated, type RunAccess, workspaceOf } from "./host.runtime.js";
import {
  type CordisContext,
  type JsonSchemaNode,
  type ToolDefinitionLike,
  type ToolExecutionLike,
  type ToolGuardDenialLike,
  toJsonValue,
  type UserMessageLike,
} from "./host.types.js";
import { loadBundledSkills, loadCanonicalPrompt } from "./store.assets.js";
import {
  formatHandoffIndexText,
  formatHandoffUnitText,
  type HandoffIndexEntry,
  type HandoffUnit,
} from "./store.handoff.js";
import type { WorkerAttempt } from "./store.journal.js";

export const name = "dsh-software-engineer";
export const inject = ["tools"] as const;
const PROMPT_SECTION_ORDER = 20;
const MAX_STOP_STEERS_PER_TURN = 2;
const tags = [
  "GetRun",
  "ReadGraph",
  "ReadHandoff",
  "EvaluateDiagrams",
  "StartPipeline",
  "AdvanceWave",
  "RewindPipeline",
  "EnterWaitingSignOff",
  "StartImplUnit",
  "PrepareWorker",
  "PrepareRepair",
  "CancelWorker",
  "RecordWorkerResult",
  "RecordGatePass",
  "RecordGateFail",
  "SkipCleanUnit",
  "RecordCommit",
  "CleanupCompleted",
  "StartMigration",
  "ResumeRun",
  "Halt",
  "Reset",
  "ConfigureBand",
  "CompleteBand",
  "RetryRejectedResearch",
];

function string(description: string): JsonSchemaNode {
  return { type: "string", description };
}

const WORKFLOW_TRANSITION_PARAMETERS = {
  type: "object",
  properties: {
    tag: { type: "string", enum: tags },
    runId: string(
      "Exact active run ID from GetRun. Omit for Idle starts and previews, GetRun and ReadGraph.",
    ),
    slotDir: string("Owned workspace-relative .wave/<slug> slot. Required when starting a run."),
    fileName: string("Exact numbered implementation handoff, e.g. .01.impl."),
    unitId: string("Unit ID from the validated handoff (migration for migration gates)."),
    nodeId: string(
      "Stable logical node ID. In implementation, prefix it with the current unit ID and a dot.",
    ),
    attemptId: string("Exact attempt returned by PrepareWorker or PrepareRepair."),
    rejectionAttemptId: string(
      "Recorded rejected RCi attempt authorizing the matching upstream research retry.",
    ),
    wave: { type: "integer", description: "Pipeline wave target for AdvanceWave/RewindPipeline." },
    affectedNodeIds: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      maxItems: 128,
      uniqueItems: true,
      description:
        "RewindPipeline only: changed nodes in the target wave for unchanged topology. Omit for a full rewind.",
    },
    band: { type: "string", enum: [...BAND_ORDER] },
    nodes: {
      type: "array",
      items: {
        type: "object",
        required: ["nodeId", "role", "dependsOn"],
        additionalProperties: false,
        properties: {
          nodeId: string("Stable node ID declared before its band starts."),
          role: { type: "string", enum: [...ALL_WORKER_ROLES] },
          dependsOn: { type: "array", items: { type: "string" } },
          writeScope: {
            type: "object",
            required: ["tag"],
            additionalProperties: false,
            properties: {
              tag: { type: "string", enum: ["ReadOnly", "Prefixes"] },
              prefixes: { type: "array", items: { type: "string" } },
            },
          },
        },
      },
    },
    epoch: { type: "integer", description: "Exact current gate epoch from GetRun." },
    gate: { type: "string", enum: [...ALL_GATES] },
    role: { type: "string", enum: [...ALL_WORKER_ROLES] },
    writeScope: {
      type: "object",
      required: ["tag"],
      additionalProperties: false,
      properties: {
        tag: { type: "string", enum: ["ReadOnly", "Prefixes"] },
        prefixes: { type: "array", items: { type: "string" } },
      },
    },
    skipReason: string(
      "Required evidence-based reason for an explicitly empty optional FVi, Si, HARNESS, or AFVi band.",
    ),
    status: { type: "string", enum: ["done", "evolved", "failed"] },
    verificationTier: { type: "string", enum: ["pbt_fuzz", "targeted_fv", "fv_fuzz"] },
    reason: string("Short explanation for rewind, cancellation, failed worker result, or halt."),
    errorSig: string("Canonical, stable gate failure signature."),
    limit: { type: "integer", description: "Maximum event or handoff index rows, 1–30." },
    offset: { type: "integer", description: "Zero-based start position for a handoff index page." },
    allowedTargets: { type: "array", items: { type: "string" } },
    targetsToDelete: { type: "array", items: { type: "string" } },
    variant: { type: "string", enum: [...VARIANT_REGISTRY] },
    strategies: { type: "array", items: { type: "string", enum: [...STRATEGY_REGISTRY] } },
  },
  required: ["tag"],
  additionalProperties: false,
};

const WORKFLOW_TRANSITION_OUTPUT_SCHEMA: JsonSchemaNode = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    summary: { type: "string" },
    data: { type: "object", additionalProperties: true },
  },
  required: ["ok", "summary"],
  additionalProperties: false,
};

function packageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (fs.existsSync(path.resolve(here, "../prompts"))) return path.resolve(here, "..");
  return path.resolve(here, "../..");
}

function rejection(reason: string): ToolGuardDenialLike {
  return { reason, info: { name: "WorkflowGuardError", code: "WORKFLOW_GUARD_DENIED", reason } };
}

function notice(summary: string, text: string): UserMessageLike {
  return {
    id: crypto.randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "dsh-software-engineer-guard", form: "notice", summary },
  };
}

function active(access: RunAccess | undefined): access is RunAccess {
  return access !== undefined && access.state.tag !== "Idle" && access.state.tag !== "Halted";
}

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function renderTransitionOutput(args: unknown, value: unknown): [{ type: "text"; text: string }] {
  if (fields(args).tag === "ReadHandoff") {
    const res = fields(value);
    const data = fields(res.data);
    if (res.ok === true && typeof data.fileName === "string") {
      if (data.unit !== undefined && typeof data.unit === "object" && data.unit !== null) {
        return [
          { type: "text", text: formatHandoffUnitText(data.fileName, data.unit as HandoffUnit) },
        ];
      }
      if (
        Array.isArray(data.units)
        && typeof data.totalUnits === "number"
        && typeof data.metadata === "object"
        && data.metadata !== null
      ) {
        const meta = data.metadata as { sequence: number; summary: string };
        const offset =
          typeof fields(args).offset === "number" ? (fields(args).offset as number) : 0;
        return [
          {
            type: "text",
            text: formatHandoffIndexText(
              data.fileName,
              meta,
              data.totalUnits,
              offset,
              data.units as readonly HandoffIndexEntry[],
            ),
          },
        ];
      }
    }
  }
  return [{ type: "text", text: JSON.stringify(value) }];
}

export function apply(ctx: CordisContext, rawConfig: unknown = {}): void {
  const config = parseGuardConfig(rawConfig);
  const worktreeStage = config.worktreeStage ?? DEFAULT_WORKTREE_STAGE;
  const host = createWorkflowHost(
    ctx,
    worktreeStage,
    undefined,
    config.preserveDesignCache ?? false,
  );
  const rootDir = packageRoot();
  const routeTable = ALL_WORKER_ROLES.map((role) => {
    const candidates = routesForRole(role);
    const routes = candidates.map(({ provider, model }) => `\`${provider}/${model}\``);
    const { minEffort, maxEffort } = candidates[0];
    return `| \`${role}\` | ${routes.join(", ")} | ${minEffort} | ${maxEffort} |`;
  }).join("\n");
  const canonicalPrompt = loadCanonicalPrompt(
    fs.readFileSync(path.join(rootDir, "prompts", "meta.md"), "utf8"),
    routeTable,
  );
  const bundledSkills = loadBundledSkills(path.join(rootDir, "skills"), name);
  const stopSteers = new Map<string, { turn: number; count: number }>();
  const pollTimes = new Map<string, Map<string, number>>();
  const idleCommandDirectives: Readonly<
    Record<IdleTurnCommand, (stage: string) => UserMessageLike | null>
  > = {
    context: () =>
      notice(
        "CONTEXT command boundary (strictly enforced)",
        [
          "Your ONLY permitted file output is creating or updating `.wave/<slug>/.context` (if no `<slug>` followed `CONTEXT`, derive a short kebab-case `<slug>` from the workspace or topic).",
          "Communicate with the user in plain, easy-to-read language (never raw `.context` syntax). Ask only real, high-signal clarifying questions to resolve genuine ambiguities (never deadwood/filler questions). Do web search or current repository search only when explicitly asked by the user (never run web search automatically).",
          "Extract and synthesize the user's underlying intent in your own clear, precise problem-space language—never copy-paste or dump raw prompt text verbatim into `.context`. Preserve every factual detail, constraint, exact domain term, and existing valid domain object, integrating follow-up clarifications cleanly rather than appending raw chat snippets.",
          'Do NOT implement code, create source/build files, run builds, start pipeline/impl transitions, or spawn subagents. You MAY call read-only `workflow_transition({tag:"EvaluateDiagrams"})` after writing `.context` to check Workflow UI diagram warnings and self-evaluate/self-improve before finishing.',
          "Write `.wave/<slug>/.context` as a single cohesive problem-space **world model** (how the problem world operates or must operate — never solution architecture or code) with ONLY these two sections:",
          "# Context: <slug>",
          "",
          "## Problem, Goals & Constraints",
          "<synthesized in your own clear problem-space language (never verbatim copy-paste of raw prompts): problem statement (what is broken/missing in the world), goals (desired world outcomes/invariants), constraints (hard rules, limits, rejections, idempotency, non-goals), and open questions — using the same domain vocabulary as `## Domains`>",
          "",
          "## Domains",
          "### Domain: <DomainName>",
          "<optional 1-line note on this problem area's scope and rules>",
          "",
          "#### Object: <ObjectName>",
          "```text",
          "[<DomainName>.<ObjectName>] State: <StateA>",
          "  → In: <Event>",
          "    → <StateA> -> <StateB>",
          "    → Fx: <Intent> -> [<OtherDomain>.<OtherObject>] In: <Feedback>",
          "  → In: <BadRequest> -> Err: <Reason> (S unchanged, Fx = [])",
          "```",
          "",
          "World-model rules: a **Domain** (`PascalCase`) is a distinct problem area in the world with its own rules; a **Domain Object** (`PascalCase`) is a concrete thing/concept in that domain with its own lifecycle (NEVER software/enterprise OOP wrappers like `*Service`, `*Repository`, `*Controller`, `*Manager`, `*Factory`, `*DTO`, or DB tables). Define every Domain Object with ONE cohesive message-protocol block unifying its three facets: **State** (concrete closed modes, never `Before`/`After` or boolean flags), **Behaviour** (`In: <Request|Fact>` transitions `S -> S'`, idempotent `S -> S (Fx = [])`, or `Err: <Reason> (S unchanged, Fx = [])` for rejectable Requests — Facts are never rejected), and **Side Effects** (`→ Fx: <Intent>` nested directly under the transition that emits it, optionally routing `-> [<OtherDomain>.<OtherObject>] In: <Feedback>`). Enforce **closed reception** across all Domain Objects: every `→ Fx: <Intent> -> [<OtherDomain>.<OtherObject>] In: <Msg>` MUST have a matching `→ In: <Msg>` (or `Query: <Msg>`) handler on `[<OtherDomain>.<OtherObject>]` with the exact same input name, every state must be reachable from initial `State:`, and `(State, In)` transitions must be deterministic. Keep `## Problem, Goals & Constraints` and `## Domains` cohesive (shared vocabulary; goals/constraints govern transitions, rejections, and effects; `[<DomainName>.<ObjectName>]` matches headings and message-protocol). Record only supplied or observed domain objects (`none` when unknown; never invent states, effects, or solution designs). Preserve valid existing facts, constraints, and domain objects (synthesized cleanly in your own clear problem-space language, never raw prompt copy-paste); keep unknowns in `## Problem, Goals & Constraints`. Once the user is satisfied, write ONLY `.wave/<slug>/.context`, report its path, explain how to run `EXECUTE <slug>` (or `EXECUTE --auto <slug>`) in either the current session or a new session, and stop immediately.",
        ].join("\n"),
      ),
    execute: () =>
      notice(
        "EXECUTE command boundary (strictly enforced)",
        'Read only `.wave/<slug>/.context` if present (as data); do NOT research the codebase, implement code, write files, run builds, or spawn subagents before activation. Resolve `verificationTier` from explicit request or default `pbt_fuzz`; remember `--auto` for the W3 sign-off gate (`StartPipeline` has no `auto` flag). Call `workflow_transition(tag:"StartPipeline", slotDir:".wave/<slug>", verificationTier:...)`, then continue immediately as the active Pipeline Coordinator (never stop to wait for Coordinator instructions).',
      ),
    impl: (stage) =>
      stage === "trigger"
        ? null
        : notice(
            "IMPL command boundary (strictly enforced)",
            'Do NOT implement code, write files, run builds, or spawn subagents before activation. Activate the workflow first via `workflow_transition(tag:"StartImplUnit", slotDir:".wave/<slug>", fileName:".01.impl", unitId:"U1")` (using the requested handoff/unit), then continue immediately as the active Impl Coordinator (never stop to wait for Coordinator instructions).',
          ),
    resume: () =>
      notice(
        "RESUME command boundary (strictly enforced)",
        'Do NOT implement code, write files, run builds, or spawn subagents before activation. Resume the saved slot first via `workflow_transition(tag:"ResumeRun", slotDir:".wave/<slug>")` (call `GetRun()` first if the slug is omitted to list `resumableSlots`), then continue immediately as the active Coordinator from the resumed state.',
      ),
    migration: () =>
      notice(
        "MIGRATION_MAP command boundary (strictly enforced)",
        'Do NOT edit files, delete files, run builds, or spawn subagents before activation. Activate the workflow first via `workflow_transition(tag:"StartMigration", slotDir:..., allowedTargets:..., targetsToDelete:...)`, then continue immediately as the active Migration Coordinator (never stop to wait for Coordinator instructions).',
      ),
  };

  function idleCommandDirective(command: IdleTurnCommand, stage: string): UserMessageLike | null {
    return idleCommandDirectives[command](stage);
  }

  function activeCoordinatorDirective(state: PluginState): UserMessageLike | null {
    if (state.tag === "WaitingSignOff") {
      const approveAction =
        state.afterWave === 3
          ? 'workflow_transition(tag:"AdvanceWave", wave:4)'
          : 'workflow_transition(tag:"StartImplUnit", ...)';
      return notice(
        "WaitingSignOff gate boundary (strictly enforced)",
        `Active WaitingSignOff gate after W${state.afterWave} (${state.slotDir}): only approve via \`${approveAction}\` on explicit GO, or rewind on an explicit revision request. Never implement code, write files, run builds, or spawn subagents directly.`,
      );
    }
    if (state.tag === "Pipeline" || state.tag === "Impl" || state.tag === "Migration") {
      return notice(
        `Active ${state.tag} Coordinator boundary (strictly enforced)`,
        `You are the active ${state.tag} Coordinator (${state.slotDir}). Coordinate strictly via \`workflow_transition\` and reserved \`subagent\` workers (\`PrepareWorker\` -> \`subagent\` -> \`RecordWorkerResult\`). Never implement code directly, write workspace files directly, run builds directly, or spawn unreserved \`invoke_subagent\`/\`swarm\`/\`run_workflow\` helpers.`,
      );
    }
    return null;
  }

  const idleTurnCommands = new Map<
    string,
    { turn: number; command: IdleTurnCommand; injected: boolean }
  >();
  const activeTurnDirectives = new Map<string, number>();
  const activatedPendingProgress = new Set<string>();
  const lastDiagramNoticeFingerprint = new Map<string, string>();

  function pendingDiagramImprovementNotice(access: RunAccess | undefined): UserMessageLike | null {
    if (!access?.isRoot) return null;
    const report = host.refreshDiagramEvaluation(access);
    if (!report || (!report.hasWarnings && !report.hasErrors)) {
      lastDiagramNoticeFingerprint.delete(access.root.id);
      return null;
    }
    const fp = diagramReportFingerprint(report);
    if (lastDiagramNoticeFingerprint.get(access.root.id) === fp) return null;
    const text = formatDiagramSelfImprovementNotice(report);
    if (!text) return null;
    lruSet(lastDiagramNoticeFingerprint, access.root.id, fp, 256);
    return notice("Workflow UI diagram warnings (self-evaluate & improve)", text);
  }

  ctx.inject(["systemPrompt"], function registerPromptSections(promptCtx) {
    const idlePrompt = canonicalPrompt.idleForStage(worktreeStage);
    const coordinatorPrompt = canonicalPrompt.coordinatorForStage(
      worktreeStage,
      config.preserveDesignCache ?? false,
    );
    promptCtx.systemPrompt?.section({
      name: "dsh-software-engineer-coordinator",
      order: PROMPT_SECTION_ORDER,
      interpolate: false,
      text: (assemble) => {
        if (!assemble?.agent) return idlePrompt;
        if (isDelegated(ctx, assemble.agent)) return "";
        const access = host.access(assemble.agent);
        if (access && host.fault(access)) {
          return 'Workflow journal unavailable. Retry workflow_transition({tag:"GetRun"}) once. If recovery fails, report the blocker and stop.';
        }
        if (access?.state.tag === "Halted") {
          return "Workflow halted. Inspect with GetRun; only Reset with the active runId on explicit request.";
        }
        return active(access) ? coordinatorPrompt : idlePrompt;
      },
    });
    promptCtx.systemPrompt?.section({
      name: "dsh-software-engineer-worker",
      order: PROMPT_SECTION_ORDER,
      interpolate: false,
      text: (assemble) => {
        if (!assemble?.agent || !isDelegated(ctx, assemble.agent)) return "";
        try {
          const access = host.access(assemble.agent);
          return active(access)
            && (access.attempt?.status === "running" || access.attempt?.status === "reserved")
            ? canonicalPrompt.workerForRole(access.attempt.systemRole ?? access.attempt.role)
            : "";
        } catch {
          return "";
        }
      },
    });
  });
  ctx.inject(["skills"], (skillCtx) => {
    for (const skill of bundledSkills) skillCtx.skills?.register(skill);
  });

  function attemptView(attempt: WorkerAttempt | undefined): CordisGuardAttemptView | undefined {
    return attempt
      ? {
          name: attempt.name,
          role: attempt.role,
          status: attempt.status,
          hasSession: attempt.sessionId !== undefined,
        }
      : undefined;
  }

  function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
    if (map.has(key)) map.delete(key);
    else if (map.size >= max) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  function lruTouchSet<K>(set: Set<K>, key: K, max: number): void {
    if (set.has(key)) set.delete(key);
    else if (set.size >= max) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(key);
  }

  function guard(exec: Readonly<ToolExecutionLike>): ToolGuardDenialLike | undefined {
    const { agent } = exec;
    const args = fields(exec.arguments);
    if (!agent) {
      return exec.name === "workflow_transition"
        ? rejection("Workflow actions require an authenticated coordinator.")
        : undefined;
    }
    try {
      const access = host.access(agent);
      const coordinator = access?.isRoot === true;
      const callerDirectory = coordinator ? access.workspace : workspaceOf(ctx, agent);
      const workspace = access?.workspace ?? callerDirectory;
      if (exec.name === "workflow_transition" && !coordinator) {
        return rejection("Only the root coordinator can transition its workflow.");
      }
      const fault = access && host.fault(access);
      const isCoordinatorGetRun =
        coordinator && exec.name === "workflow_transition" && args.tag === "GetRun";
      if (fault && !isCoordinatorGetRun) {
        return rejection(fault);
      }
      const now = performance.now();
      const timestamps = pollTimes.get(agent.id) ?? new Map<string, number>();
      const normalized = normalizeToolExecution(
        exec,
        (raw) => fs.existsSync(path.resolve(workspace, raw)),
        (_agent, tool, pollTarget) => {
          const previous = timestamps.get(`${tool}:${pollTarget}`);
          return previous === undefined ? undefined : Math.max(0, now - previous);
        },
        access?.attempt?.name ?? agent.id,
      );
      const check = normalized && { ...normalized, isCoordinator: coordinator };
      const target = check ? canonicalizeWorkspacePath(check.targetPath, workspace) : null;
      let spawnCwdValid = true;
      if ((exec.name === "subagent" || exec.name === "subagent_fork") && args.cwd !== undefined) {
        try {
          spawnCwdValid =
            typeof args.cwd === "string"
            && fs.realpathSync(path.resolve(workspace, args.cwd)) === workspace;
        } catch {
          spawnCwdValid = false;
        }
      }
      const isRunActive = active(access);
      const idleTurnCommand =
        !isRunActive && coordinator ? idleTurnCommands.get(agent.id)?.command : undefined;
      const spawnAttempt =
        isRunActive && (exec.name === "subagent" || exec.name === "subagent_fork")
          ? attemptView(host.activeAttempt(access, args.name))
          : undefined;
      const messageAttempt =
        isRunActive && exec.name === "send_message" && coordinator
          ? attemptView(host.activeAttempt(access, args.agent))
          : undefined;
      const snapshot: CordisGuardSnapshot = {
        toolName: exec.name,
        args,
        isCoordinator: coordinator,
        isActive: isRunActive,
        state: isRunActive ? access.state : { tag: "Idle" },
        worktreeStage,
        ...(idleTurnCommand ? { idleTurnCommand } : {}),
        callerInOwnedWorkspace: callerDirectory === workspace,
        spawnCwdValid,
        ownsTargetSlot: target !== null && host.ownsSlot(access, target),
        ...(spawnAttempt ? { spawnAttempt } : {}),
        ...(messageAttempt ? { messageAttempt } : {}),
      };
      const decision = evaluateCordisToolGuard(
        snapshot,
        check,
        createNodePathOracle(workspace),
        config,
      );
      if (decision.kind === "deny") return rejection(decision.reason);
      if (isRunActive && check?.operation === "poll" && check.poll) {
        lruSet(timestamps, `${check.poll.toolName}:${check.poll.targetKey}`, now, 64);
        lruSet(pollTimes, agent.id, timestamps, 256);
      }
      return undefined;
    } catch (error) {
      if (isExpectedWorkflowError(error)) {
        return rejection(`Workflow guard could not resolve its scope: ${errorText(error)}`);
      }
      throw error;
    }
  }

  ctx.effect(function registerWorkflowRuntime() {
    const disposers = [
      ctx.tools.guard(guard),
      ctx.on("subagent/start", (info) => host.onStart(info)),
      ctx.on("subagent/end", (info) => host.onEnd(info)),
      ctx.on("workflow/ui-diagnostics", (payload) => host.onUiDiagnostics(payload)),
      ctx.on("agent/pre-step", async function handlePreStep(payload, next) {
        const access = host.access(payload.agent);
        const isRoot = access?.isRoot === true;
        if (!active(access)) {
          activatedPendingProgress.delete(payload.agent.id);
          let directive: UserMessageLike | null = null;
          if (isRoot) {
            const turnKind = classifyIdleTurnCommand(payload.messages);
            if (turnKind !== null && turnKind !== "other") {
              const prev = idleTurnCommands.get(payload.agent.id);
              const alreadyInjected =
                prev?.turn === payload.turn && prev.command === turnKind && prev.injected;
              if (!alreadyInjected) directive = idleCommandDirective(turnKind, worktreeStage);
              lruSet(
                idleTurnCommands,
                payload.agent.id,
                { turn: payload.turn, command: turnKind, injected: true },
                256,
              );
            } else if (
              turnKind === "other"
              || idleTurnCommands.get(payload.agent.id)?.turn !== payload.turn
            ) {
              idleTurnCommands.delete(payload.agent.id);
            }
          }
          const diagNotice = isRoot ? pendingDiagramImprovementNotice(access) : null;
          const decision = await next();
          if ((directive || diagNotice) && decision.kind === "enter") {
            const extra = [directive, diagNotice].filter((m): m is UserMessageLike => m !== null);
            return { ...decision, messages: [...decision.messages, ...extra] };
          }
          return decision;
        }
        idleTurnCommands.delete(payload.agent.id);
        const modeViolation = normalExecutionViolation(payload.modelSelection);
        if (modeViolation) {
          payload.agent.inject?.(notice("Workflow rejected execution mode", modeViolation));
          return { kind: "reject" };
        }
        if (access.isRoot) {
          const routeViolation = host.bindRoute(access, payload.modelSelection);
          if (routeViolation) {
            payload.agent.inject?.(notice("Workflow rejected route change", routeViolation));
            return { kind: "reject" };
          }
          const directive =
            activeTurnDirectives.get(payload.agent.id) !== payload.turn
              ? activeCoordinatorDirective(access.state)
              : null;
          if (directive) {
            lruSet(activeTurnDirectives, payload.agent.id, payload.turn, 256);
          }
          const diagNotice = pendingDiagramImprovementNotice(access);
          const decision = await next();
          if ((directive || diagNotice) && decision.kind === "enter") {
            const extra = [directive, diagNotice].filter((m): m is UserMessageLike => m !== null);
            return { ...decision, messages: [...decision.messages, ...extra] };
          }
          return decision;
        }
        const attempt = access.attempt;
        if (
          host.fault(access)
          || !attempt
          || attempt.status !== "running"
          || workspaceOf(ctx, payload.agent) !== access.workspace
        ) {
          return { kind: "reject" };
        }
        const decision = evaluatePreStep(
          access.state,
          {
            sessionId: attempt.name,
            provider: payload.modelSelection.provider,
            modelId: payload.modelSelection.model,
            effort: normalizeEffort(payload.modelSelection.reasoningEffort),
            humanOverride: false,
          },
          config,
        );
        if (decision.kind === "deny") {
          payload.agent.inject?.(notice("Workflow rejected worker step", decision.reason));
          return { kind: "reject" };
        }
        const routeViolation = host.bindRoute(access, payload.modelSelection);
        if (routeViolation) {
          payload.agent.inject?.(notice("Workflow rejected route change", routeViolation));
          return { kind: "reject" };
        }
        return next();
      }),
      ctx.on("llm/stream", async function* (options, next) {
        const agent = options.sessionId ? ctx.get("agents")?.get(options.sessionId) : undefined;
        const access = host.access(agent);
        const violation = active(access)
          ? (normalExecutionViolation(options) ?? host.bindRoute(access, options))
          : undefined;
        if (violation) throw new WorkflowDomainError(`Workflow request rejected: ${violation}`);
        yield* next();
      }),
      ctx.on("agent/turn-stopping", function handleTurnStopping({ agent, turn }) {
        if (idleTurnCommands.get(agent.id)?.turn === turn) idleTurnCommands.delete(agent.id);
        if (activeTurnDirectives.get(agent.id) === turn) activeTurnDirectives.delete(agent.id);
        const access = host.access(agent);
        if (!active(access) || !access.isRoot || !agent.steer) return;
        if (host.fault(access) || host.isAwaiting(access)) return;
        const state = access.state;
        const exists =
          state.tag === "Impl"
          && state.continuation === "Final"
          && fs.existsSync(
            path.resolve(
              access.workspace,
              cleanupTarget(state.slotDir, config.preserveDesignCache),
            ),
          );
        const decision = evaluateStop(state, exists, config.preserveDesignCache);
        const justActivated = activatedPendingProgress.has(agent.id);
        const slotHint = "slotDir" in state ? ` in ${state.slotDir}` : "";
        let blockReason: string | null = null;
        if (decision.kind === "block") {
          blockReason = decision.reason;
        } else if (justActivated) {
          blockReason = `Workflow just activated (${state.tag}${slotHint}). Continue immediately as the active ${state.tag} Coordinator instead of waiting for instructions.`;
        }
        const previous = stopSteers.get(agent.id);
        const count = previous?.turn === turn ? previous.count : 0;
        if (blockReason && count < MAX_STOP_STEERS_PER_TURN) {
          if (justActivated) activatedPendingProgress.delete(agent.id);
          lruSet(stopSteers, agent.id, { turn, count: count + 1 }, 256);
          agent.steer(notice("Workflow has unfinished work", blockReason));
        }
      }),
    ];
    const READ_ONLY_TRANSITION_TAGS = new Set(["ReadGraph", "ReadHandoff", "EvaluateDiagrams"]);
    const transitionTool: ToolDefinitionLike = {
      name: "workflow_transition",
      description: [
        "Advance the caller's owned workflow, prepare named workers, or read bounded graph, diagram evaluation, and handoff data.",
        "GetRun() reconciles workers and retries journal recovery; call separately. Parallel-safe reads: ReadGraph(), ReadHandoff(runId?, slotDir?, fileName, unitId?), EvaluateDiagrams() (queries Workflow UI for diagram warnings & self-improvement actions). From Idle, supply slotDir without runId to inspect an unclaimed handoff.",
        "Key mutating tags: StartPipeline(slotDir, verificationTier), ResumeRun(slotDir), ConfigureBand(runId, band, nodes), PrepareWorker(runId, nodeId, role, writeScope),",
        "RecordWorkerResult(runId, attemptId, status), CompleteBand(runId, band), AdvanceWave(runId, wave), RewindPipeline(runId, wave, reason),",
        "StartImplUnit(slotDir, fileName, unitId), PrepareRepair(runId, attemptId, writeScope), RecordGatePass/Fail(runId, epoch, gate, attemptId), RecordCommit(runId), CleanupCompleted(runId).",
      ].join(" "),
      parameters: WORKFLOW_TRANSITION_PARAMETERS,
      output: {
        schema: WORKFLOW_TRANSITION_OUTPUT_SCHEMA,
        render: renderTransitionOutput,
      },
      isConcurrencySafe: (args) => {
        const tag = fields(args).tag;
        return typeof tag === "string" && READ_ONLY_TRANSITION_TAGS.has(tag);
      },
      presentCall: (args) => ({
        card: "generic",
        title: `Workflow: ${String(fields(args).tag ?? "transition")}`,
        kind: "other",
        rawInput: args,
      }),
      async execute(args, exec) {
        try {
          const access = host.access(exec.agent);
          if (!access?.isRoot) {
            return { ok: false, summary: "Only the root coordinator can transition its workflow." };
          }
          const data = await host.execute(access, args, exec.signal);
          const tag = fields(args).tag;
          const agentId = exec.agent?.id;
          const isActivation =
            tag === "StartPipeline"
            || tag === "StartImplUnit"
            || tag === "StartMigration"
            || tag === "ResumeRun";
          if (agentId) {
            if (isActivation) {
              lruTouchSet(activatedPendingProgress, agentId, 256);
            } else if (
              tag !== "GetRun"
              && tag !== "ReadGraph"
              && tag !== "ReadHandoff"
              && tag !== "EvaluateDiagrams"
            ) {
              activatedPendingProgress.delete(agentId);
            }
          }
          let summary = "Workflow action accepted.";
          if (tag === "ResumeRun") {
            summary = "Workflow resumed. Continue immediately as the active Coordinator.";
          } else if (isActivation) {
            summary = "Workflow activated. Continue immediately as the active Coordinator.";
          }
          return {
            ok: true,
            summary,
            data: toJsonValue(data),
          };
        } catch (error) {
          if (isExpectedWorkflowError(error)) return { ok: false, summary: errorText(error) };
          throw error;
        }
      },
    };
    disposers.push(ctx.tools.register(transitionTool));
    return () => {
      for (const dispose of disposers.reverse()) dispose();
      idleTurnCommands.clear();
      activeTurnDirectives.clear();
      activatedPendingProgress.clear();
      lastDiagramNoticeFingerprint.clear();
      stopSteers.clear();
      pollTimes.clear();
    };
  });
}
