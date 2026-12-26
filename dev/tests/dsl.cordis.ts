import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Context } from "@deepseek-ai/cordis";
import type {
  AgentLike,
  ToolDefinitionLike,
  ToolExecutionLike,
  ToolGuardDenialLike,
  UserMessageLike,
} from "../../packages/dsh-software-engineer/src/host.types.js";
import * as defaultMainPlugin from "../../packages/dsh-software-engineer/src/index.js";
import * as defaultUiPlugin from "../../packages/dsh-software-engineer-ui/src/index.js";

export function withTempGitRepo<T>(prefix: string, run: (ws: string) => Promise<T>): Promise<T> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "integration@test.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Integration Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".wave/\n", "utf8");
  fs.writeFileSync(path.join(dir, "README.md"), "# Integration\n", "utf8");
  execFileSync("git", ["add", ".gitignore", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return run(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) {
      deepFreeze(v);
    }
  }
  return value;
}

export interface CordisHarnessOptions {
  ws: string;
  config?: Record<string, unknown>;
  withUi?: boolean;
  withConnection?: boolean;
  withPromptsAndSkills?: boolean;
  deferTools?: boolean;
  mainPlugin?: unknown;
  uiPlugin?: unknown;
  admit?: (req: {
    readonly headers: Headers;
  }) =>
    | { readonly rejection: 401 | 403 }
    | { readonly peer: { readonly principal: { readonly kind: string } } };
}

export interface TransitionResponse {
  ok: boolean;
  summary?: string;
  data?: Record<string, unknown>;
}

export interface RunWorkerOptions {
  runId: string;
  nodeId: string;
  role: string;
  writeScope: Record<string, unknown>;
  unitId?: string;
  epoch?: number;
  childId?: string;
  files?: Readonly<Record<string, string>>;
  resultText?: string;
  stopReason?: string;
  recordStatus?: "done" | "evolved" | "failed" | null;
}

export const PASS_RESULT_TEXT = "---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ok\n---END---";
export const GATE_BEH_PASS_TEXT =
  '---RESULT---\nSTATUS: done\nOBSERVE: {"exitStatuses":[0],"diagnostics":[],"TEST_PASSED":1,"TEST_FAILED":0,"TEST_IGNORED":0,"REGRESSIONS":0,"LINT_WARNS":0,"RACE_DETECTED":0,"DEAD_COMMENTS":0,"LINT_SUPPRESSIONS":0}\nVERDICT: PASS\nSUMMARY: green\n---END---';

export interface RegisteredAgentHandle {
  readonly agent: AgentLike;
  readonly notices: UserMessageLike[];
  readonly steers: UserMessageLike[];
}

export interface CordisHarness {
  readonly ctx: Context;
  readonly tools: Map<string, ToolDefinitionLike>;
  readonly guards: Array<(exec: Readonly<ToolExecutionLike>) => ToolGuardDenialLike | undefined>;
  readonly httpRoutes: Map<string, (req: Request) => Promise<Response>>;
  readonly promptSections: Map<string, { text: (assemble?: { agent?: AgentLike }) => string }>;
  readonly skills: Map<string, { name: string }>;
  readonly agentDirs: Map<string, string>;
  readonly sig: AbortSignal;
  readonly registerRoot: (id: string, dir?: string) => RegisteredAgentHandle;
  readonly registerChild: (
    id: string,
    parent: AgentLike,
    name: string,
    dir?: string,
  ) => RegisteredAgentHandle;
  readonly transition: (
    agent: AgentLike,
    args: Record<string, unknown>,
  ) => Promise<TransitionResponse>;
  readonly transitionOk: (
    agent: AgentLike,
    args: Record<string, unknown>,
  ) => Promise<TransitionResponse>;
  readonly checkGuard: (exec: Omit<ToolExecutionLike, "signal">) => ToolGuardDenialLike | undefined;
  readonly dispatchPreStep: (payload: {
    agent: AgentLike;
    messages: UserMessageLike[];
    turn: number;
    step: number;
    signal: AbortSignal;
    modelSelection: Record<string, unknown>;
  }) => Promise<{ kind: string; messages?: UserMessageLike[] }>;
  readonly dispatchLlmStream: (
    options: Record<string, unknown>,
    chunks: unknown[],
  ) => AsyncIterable<unknown>;
  readonly dispatchTurnStopping: (payload: {
    agent: AgentLike;
    turn: number;
    signal: AbortSignal;
  }) => Promise<void>;
  readonly emit: (event: string, payload: unknown) => void;
  readonly runWorker: (
    root: AgentLike,
    worker: RunWorkerOptions,
  ) => Promise<{
    prep: TransitionResponse;
    attemptId: string;
    workerName: string;
    child: RegisteredAgentHandle;
    recorded: TransitionResponse | undefined;
  }>;
  readonly passGate: (
    root: AgentLike,
    params: { runId: string; unitId: string; gate: string; epoch: number; resultText?: string },
  ) => Promise<{
    prep: TransitionResponse;
    attemptId: string;
    workerName: string;
    child: RegisteredAgentHandle;
    recorded: TransitionResponse | undefined;
    gateRes: TransitionResponse;
  }>;
  readonly commitFiles: (files: readonly string[], message: string, dir?: string) => void;
  readonly provideTools: () => void;
  readonly provideConnection: (admit?: CordisHarnessOptions["admit"]) => void;
  readonly dispose: () => Promise<void>;
}

export async function mountCordisHarness(opts: CordisHarnessOptions): Promise<CordisHarness> {
  const ctx = new Context();
  const tools = new Map<string, ToolDefinitionLike>();
  const guards: Array<(exec: Readonly<ToolExecutionLike>) => ToolGuardDenialLike | undefined> = [];
  const agents = new Map<string, AgentLike>();
  const roots = new Map<string, AgentLike>();
  const childNames = new Map<string, string>();
  const agentDirs = new Map<string, string>();
  const httpRoutes = new Map<string, (req: Request) => Promise<Response>>();
  const promptSections = new Map<string, { text: (assemble?: { agent?: AgentLike }) => string }>();
  const skills = new Map<string, { name: string }>();

  function provideTools(): void {
    ctx.provide("tools", {
      register(def: ToolDefinitionLike) {
        tools.set(def.name, def);
        return () => {
          tools.delete(def.name);
        };
      },
      guard(fn: (exec: Readonly<ToolExecutionLike>) => ToolGuardDenialLike | undefined) {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i >= 0) {
            guards.splice(i, 1);
          }
        };
      },
    });
  }

  if (!opts.deferTools) {
    provideTools();
  }

  ctx.provide("workingDirectory", {
    defaultDirectory: opts.ws,
    get: (session?: { id?: string }) =>
      (session?.id ? agentDirs.get(session.id) : undefined) ?? opts.ws,
  });
  ctx.provide("agents", { get: (id: string) => agents.get(id) });
  ctx.provide("sessions", { get: (id: string) => agents.get(id)?.session });
  ctx.provide("subagents", {
    rootOf: (a: AgentLike) => roots.get(a.id) ?? a,
    namesOf: (a: AgentLike) => ({
      self: childNames.get(a.id) ?? a.id,
      parent: roots.get(a.id) && roots.get(a.id) !== a ? roots.get(a.id)!.id : undefined,
    }),
  });

  if (opts.withPromptsAndSkills) {
    ctx.provide("systemPrompt", {
      section(def: { name: string; text: (assemble?: { agent?: AgentLike }) => string }) {
        promptSections.set(def.name, def);
      },
    });
    ctx.provide("skills", {
      register(skill: { name: string }) {
        skills.set(skill.name, skill);
      },
    });
  }

  function provideConnection(
    admit: NonNullable<CordisHarnessOptions["admit"]> = opts.admit
      ?? (() => ({ peer: { principal: { kind: "owner" } } })),
  ): void {
    ctx.provide("connection", {
      admit,
      fetch: {
        register(route: { path: string; fetch: (req: Request) => Promise<Response> }) {
          httpRoutes.set(route.path, route.fetch);
          return async () => {
            httpRoutes.delete(route.path);
          };
        },
      },
    });
  }

  if (opts.withConnection) {
    provideConnection();
  }

  const mainMod = opts.mainPlugin ?? defaultMainPlugin;
  const uiMod = opts.uiPlugin ?? defaultUiPlugin;
  const mainFiber = ctx.plugin(
    mainMod as unknown as Parameters<Context["plugin"]>[0],
    opts.config ?? { worktreeStage: "all" },
  );
  const uiFiber = opts.withUi
    ? ctx.plugin(uiMod as unknown as Parameters<Context["plugin"]>[0])
    : undefined;
  await new Promise((r) => setTimeout(r, 15));

  const sig = new AbortController().signal;

  function registerRoot(id: string, dir = opts.ws): RegisteredAgentHandle {
    const notices: UserMessageLike[] = [];
    const steers: UserMessageLike[] = [];
    const agent: AgentLike = {
      id,
      session: { id, header: { origin: "user", delegationDepth: 0 } },
      inject: (m) => notices.push(m),
      steer: (m) => steers.push(m),
    };
    agents.set(id, agent);
    roots.set(id, agent);
    agentDirs.set(id, dir);
    return { agent, notices, steers };
  }

  function registerChild(
    id: string,
    parent: AgentLike,
    name: string,
    dir = agentDirs.get(parent.id) ?? opts.ws,
  ): RegisteredAgentHandle {
    const notices: UserMessageLike[] = [];
    const steers: UserMessageLike[] = [];
    const agent: AgentLike = {
      id,
      session: { id, header: { origin: "subagent", delegationDepth: 1 } },
      inject: (m) => notices.push(m),
      steer: (m) => steers.push(m),
    };
    agents.set(id, agent);
    roots.set(id, parent);
    childNames.set(id, name);
    agentDirs.set(id, dir);
    return { agent, notices, steers };
  }

  async function transition(
    agent: AgentLike,
    args: Record<string, unknown>,
  ): Promise<TransitionResponse> {
    return (await tools.get("workflow_transition")!.execute(args, {
      name: "workflow_transition",
      arguments: args,
      agent,
      signal: sig,
    })) as unknown as TransitionResponse;
  }

  async function transitionOk(
    agent: AgentLike,
    args: Record<string, unknown>,
  ): Promise<TransitionResponse> {
    const res = await transition(agent, args);
    assert.equal(res.ok, true, `${String(args.tag)} failed: ${res.summary ?? ""}`);
    return res;
  }

  function checkGuard(exec: Omit<ToolExecutionLike, "signal">): ToolGuardDenialLike | undefined {
    const frozenExec: Readonly<ToolExecutionLike> = Object.freeze({
      ...exec,
      arguments: deepFreeze(structuredClone(exec.arguments)),
      signal: sig,
    });
    for (const fn of guards) {
      const denied = fn(frozenExec);
      if (denied) {
        return denied;
      }
    }
    return undefined;
  }

  function dispatchPreStep(payload: {
    agent: AgentLike;
    messages: UserMessageLike[];
    turn: number;
    step: number;
    signal: AbortSignal;
    modelSelection: Record<string, unknown>;
  }): Promise<{ kind: string; messages?: UserMessageLike[] }> {
    return (
      ctx as unknown as {
        waterfall: (
          e: string,
          p: unknown,
          fallback: () => Promise<{ kind: string; messages?: UserMessageLike[] }>,
        ) => Promise<{ kind: string; messages?: UserMessageLike[] }>;
      }
    ).waterfall("agent/pre-step", payload, async () => ({
      kind: "enter",
      messages: payload.messages,
    }));
  }

  function dispatchLlmStream(
    options: Record<string, unknown>,
    chunks: unknown[],
  ): AsyncIterable<unknown> {
    return (
      ctx as unknown as {
        waterfall: (
          e: string,
          o: unknown,
          fallback: () => AsyncIterable<unknown>,
        ) => AsyncIterable<unknown>;
      }
    ).waterfall("llm/stream", options, async function* () {
      for (const c of chunks) {
        yield c;
      }
    });
  }

  function dispatchTurnStopping(payload: {
    agent: AgentLike;
    turn: number;
    signal: AbortSignal;
  }): Promise<void> {
    return (ctx as unknown as { serial: (e: string, p: unknown) => Promise<void> }).serial(
      "agent/turn-stopping",
      payload,
    );
  }

  function emit(event: string, payload: unknown): void {
    (ctx.emit as (e: string, p: unknown) => void)(event, payload);
  }

  async function runWorker(root: AgentLike, worker: RunWorkerOptions) {
    const prepArgs: Record<string, unknown> = {
      tag: "PrepareWorker",
      runId: worker.runId,
      nodeId: worker.nodeId,
      role: worker.role,
      writeScope: worker.writeScope,
    };
    if (worker.unitId !== undefined) {
      prepArgs.unitId = worker.unitId;
    }
    if (worker.epoch !== undefined) {
      prepArgs.epoch = worker.epoch;
    }
    const prep = await transitionOk(root, prepArgs);
    const attemptId = prep.data!.attemptId as string;
    const workerName = prep.data!.name as string;
    const child = registerChild(
      worker.childId ?? `child-${worker.nodeId}-${attemptId}`,
      root,
      workerName,
    );
    const actId = `act-${worker.nodeId}-${attemptId}`;
    emit("subagent/start", {
      runId: actId,
      id: child.agent.id,
      parentSessionId: root.id,
      local: true,
    });
    if (worker.files) {
      const baseDir = agentDirs.get(root.id) ?? opts.ws;
      for (const [rel, content] of Object.entries(worker.files)) {
        const abs = path.join(baseDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, "utf8");
      }
    }
    emit("subagent/end", {
      runId: actId,
      id: child.agent.id,
      parentSessionId: root.id,
      local: true,
      stopReason: worker.stopReason ?? "completed",
      lastAssistantMessage: [{ type: "text", text: worker.resultText ?? PASS_RESULT_TEXT }],
    });
    const recordStatus = worker.recordStatus === undefined ? "done" : worker.recordStatus;
    const recorded =
      recordStatus !== null
        ? await transitionOk(root, {
            tag: "RecordWorkerResult",
            runId: worker.runId,
            attemptId,
            status: recordStatus,
          })
        : undefined;
    return { prep, attemptId, workerName, child, recorded };
  }

  async function passGate(
    root: AgentLike,
    params: { runId: string; unitId: string; gate: string; epoch: number; resultText?: string },
  ) {
    const res = await runWorker(root, {
      runId: params.runId,
      nodeId: `${params.unitId}.gate.${params.gate.toLowerCase()}`,
      role: params.gate,
      unitId: params.unitId,
      epoch: params.epoch,
      writeScope: { tag: "ReadOnly" },
      resultText: params.resultText ?? GATE_BEH_PASS_TEXT,
      recordStatus: null,
    });
    const gateRes = await transitionOk(root, {
      tag: "RecordGatePass",
      runId: params.runId,
      unitId: params.unitId,
      gate: params.gate,
      epoch: params.epoch,
      attemptId: res.attemptId,
    });
    return { ...res, gateRes };
  }

  const commitFiles = (files: readonly string[], message: string, dir = opts.ws) => {
    execFileSync("git", ["add", "--", ...files], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
  };

  const dispose = async () => {
    await uiFiber?.dispose();
    await mainFiber.dispose();
  };

  return {
    ctx,
    tools,
    guards,
    httpRoutes,
    promptSections,
    skills,
    agentDirs,
    sig,
    registerRoot,
    registerChild,
    transition,
    transitionOk,
    checkGuard,
    dispatchPreStep,
    dispatchLlmStream,
    dispatchTurnStopping,
    emit,
    runWorker,
    passGate,
    commitFiles,
    provideTools,
    provideConnection,
    dispose,
  };
}
