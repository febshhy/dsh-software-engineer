import { createUiController, type ClientRpcLike } from "../src/client.js";
import type { WorkflowUiSnapshot } from "../src/core.js";

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const BASE_SNAPSHOT: WorkflowUiSnapshot = {
  schemaVersion: 1,
  sequence: 1,
  runId: "run-1",
  stateTag: "Pipeline",
  worktreeStage: "all",
  requiredGates: [],
  passedGates: [],
  bands: [],
  attempts: [],
  handoffUnits: [],
  artifacts: [],
  activeScopes: [],
  failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
};

export function makeSnapshot(overrides?: Partial<WorkflowUiSnapshot>): WorkflowUiSnapshot {
  return { ...BASE_SNAPSHOT, ...overrides };
}

export interface UiControllerPorts {
  rpc?: ClientRpcLike;
  sidebarRight?: { openResource: (uri: string) => void };
  copyText?: (text: string) => void | Promise<void>;
}

export async function withUiController<T>(
  sessionId: string,
  ports: UiControllerPorts,
  run: (c: ReturnType<typeof createUiController>) => T | Promise<T>
): Promise<T> {
  const c = createUiController(sessionId, ports);
  try {
    return await run(c);
  } finally {
    c.dispose();
  }
}
