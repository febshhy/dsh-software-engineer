import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Context } from "@deepseek-ai/cordis";
import * as defaultMainPlugin from "../../packages/dsh-software-engineer/src/index.js";
import * as defaultUiPlugin from "../../packages/dsh-software-engineer-ui/src/index.js";
import type {
  AgentLike,
  ToolDefinitionLike,
  ToolExecutionLike,
  ToolGuardDenialLike,
  UserMessageLike,
} from "../../packages/dsh-software-engineer/src/core.types.js";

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
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

export interface CordisHarnessOptions {
  ws: string;
  config?: Record<string, unknown>;
  withUi?: boolean;
  withConnection?: boolean;
  deferTools?: boolean;
  mainPlugin?: unknown;
  uiPlugin?: unknown;
  admit?: (req: {
    readonly headers: Headers;
  }) => { readonly rejection: 401 | 403 } | { readonly peer: { readonly principal: { readonly kind: string } } };
}

export async function mountCordisHarness(opts: CordisHarnessOptions) {
  const ctx = new Context();
  const tools = new Map<string, ToolDefinitionLike>();
  const guards: Array<(exec: Readonly<ToolExecutionLike>) => ToolGuardDenialLike | undefined> = [];
  const agents = new Map<string, AgentLike>();
  const roots = new Map<string, AgentLike>();
  const childNames = new Map<string, string>();
  const agentDirs = new Map<string, string>();
  const httpRoutes = new Map<string, (req: Request) => Promise<Response>>();

  const provideTools = () => {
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
          if (i >= 0) guards.splice(i, 1);
        };
      },
    });
  };
  if (!opts.deferTools) provideTools();

  ctx.provide("workingDirectory", {
    defaultDirectory: opts.ws,
    get: (session?: { id?: string }) => (session?.id ? agentDirs.get(session.id) : undefined) ?? opts.ws,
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

  const provideConnection = (admit = opts.admit ?? (() => ({ peer: { principal: { kind: "owner" } } }))) => {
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
  };
  if (opts.withConnection) provideConnection();

  const mainMod = opts.mainPlugin ?? defaultMainPlugin;
  const uiMod = opts.uiPlugin ?? defaultUiPlugin;
  const mainFiber = ctx.plugin(
    mainMod as unknown as Parameters<Context["plugin"]>[0],
    opts.config ?? { worktreeStage: "all" }
  );
  const uiFiber = opts.withUi ? ctx.plugin(uiMod as unknown as Parameters<Context["plugin"]>[0]) : undefined;
  await new Promise((r) => setTimeout(r, 15));

  const sig = new AbortController().signal;
  const registerRoot = (id: string, dir = opts.ws) => {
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
  };

  const registerChild = (id: string, parent: AgentLike, name: string, dir = agentDirs.get(parent.id) ?? opts.ws) => {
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
  };

  const transition = async (agent: AgentLike, args: Record<string, unknown>) =>
    (await tools
      .get("workflow_transition")!
      .execute(args, { name: "workflow_transition", arguments: args, agent, signal: sig })) as {
      ok: boolean;
      summary?: string;
      data?: Record<string, unknown>;
    };

  const checkGuard = (exec: Omit<ToolExecutionLike, "signal">): ToolGuardDenialLike | undefined => {
    const frozenExec: Readonly<ToolExecutionLike> = Object.freeze({
      ...exec,
      arguments: deepFreeze(structuredClone(exec.arguments)),
      signal: sig,
    });
    for (const fn of guards) {
      const denied = fn(frozenExec);
      if (denied) return denied;
    }
    return undefined;
  };

  const dispatchPreStep = (payload: {
    agent: AgentLike;
    messages: UserMessageLike[];
    turn: number;
    step: number;
    signal: AbortSignal;
    modelSelection: Record<string, unknown>;
  }) =>
    (
      ctx as unknown as {
        waterfall: (
          e: string,
          p: unknown,
          fallback: () => Promise<{ kind: string; messages?: UserMessageLike[] }>
        ) => Promise<{ kind: string; messages?: UserMessageLike[] }>;
      }
    ).waterfall("agent/pre-step", payload, async () => ({ kind: "enter", messages: payload.messages }));

  const dispatchLlmStream = (options: Record<string, unknown>, chunks: unknown[]) =>
    (
      ctx as unknown as {
        waterfall: (e: string, o: unknown, fallback: () => AsyncIterable<unknown>) => AsyncIterable<unknown>;
      }
    ).waterfall("llm/stream", options, async function* () {
      for (const c of chunks) yield c;
    });

  const dispatchTurnStopping = (payload: { agent: AgentLike; turn: number; signal: AbortSignal }) =>
    (ctx as unknown as { serial: (e: string, p: unknown) => Promise<void> }).serial("agent/turn-stopping", payload);

  const emit = (event: string, payload: unknown) => (ctx.emit as (e: string, p: unknown) => void)(event, payload);

  const dispose = async () => {
    await uiFiber?.dispose();
    await mainFiber.dispose();
  };

  return {
    ctx,
    tools,
    guards,
    httpRoutes,
    agentDirs,
    sig,
    registerRoot,
    registerChild,
    transition,
    checkGuard,
    dispatchPreStep,
    dispatchLlmStream,
    dispatchTurnStopping,
    emit,
    provideTools,
    provideConnection,
    dispose,
  };
}
