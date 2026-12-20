import type { WorkflowUiSnapshot } from "./core.js";

export const SNAPSHOT_PATH = "/api/software-engineer/snapshot";

export interface UiRemoteContext {
  get?(key: string): unknown;
  inject?(dependencies: string[], callback: (ctx: UiRemoteContext) => void): unknown;
  effect(fn: () => (() => Promise<void>) | void): unknown;
}

interface SnapshotConnection {
  admit(request: {
    readonly headers: Headers;
  }): { readonly rejection: 401 | 403 } | { readonly peer: { readonly principal: { readonly kind: string } } };
  readonly fetch: {
    register(route: {
      readonly path: string;
      readonly methods: readonly ["GET"];
      readonly requestBody: "buffered";
      readonly fetch: (request: Request) => Promise<Response>;
    }): () => Promise<void>;
  };
}

// Narrow structural slices of the inspected sessions / workingDirectory APIs.
// The Session stays opaque: only its owning service interprets committed cwd.
interface SnapshotSessions {
  get(sessionId: string): object | undefined;
}

interface SnapshotWorkingDirectory {
  get(session: object): string;
}

function sessionWorkspace(ctx: UiRemoteContext, sessionId: string): string | undefined {
  const sessions = ctx.get?.("sessions") as SnapshotSessions | undefined;
  const workingDirectory = ctx.get?.("workingDirectory") as SnapshotWorkingDirectory | undefined;
  if (!sessions || !workingDirectory) return undefined;
  const session = sessions.get(sessionId);
  return session ? workingDirectory.get(session) : undefined;
}

export function idleSnapshot(): WorkflowUiSnapshot {
  return {
    schemaVersion: 1,
    sequence: 0,
    runId: null,
    stateTag: "Idle",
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
}

/** This browser-only endpoint deliberately denies non-owner API peers. */
export function registerUiRemote(
  ctx: UiRemoteContext,
  observer: {
    getLatestSnapshot(sessionId: string, workspace?: string): WorkflowUiSnapshot | null;
    getLatestSnapshotAsync?(sessionId: string, workspace?: string): Promise<WorkflowUiSnapshot | null>;
  }
): void {
  // Connection may become ready after this observer, or be replaced on reload.
  // The injected child owns the route so either dependency or observer teardown
  // removes it, while headless observers remain active without Connection.
  ctx.inject?.(["connection"], (remoteCtx) => {
    const connection = remoteCtx.get?.("connection") as SnapshotConnection | undefined;
    if (!connection) return;
    remoteCtx.effect(() =>
      connection.fetch.register({
        path: SNAPSHOT_PATH,
        methods: ["GET"],
        requestBody: "buffered",
        fetch: async (request) => {
          const admission = connection.admit(request);
          if ("rejection" in admission) return new Response(null, { status: admission.rejection });
          if (admission.peer.principal.kind !== "owner") return new Response(null, { status: 403 });
          const sessionId = new URL(request.url).searchParams.get("sessionId");
          if (!sessionId || sessionId.length > 512 || /[\u0000-\u001f]/.test(sessionId)) {
            return Response.json({ error: "A valid sessionId is required." }, { status: 400 });
          }
          // Resolve only the requested live Session, after admission and validation.
          // Never accept a client filesystem root or fall back to another workspace.
          const workspace = sessionWorkspace(remoteCtx, sessionId);
          const snapshot = observer.getLatestSnapshotAsync
            ? await observer.getLatestSnapshotAsync(sessionId, workspace)
            : observer.getLatestSnapshot(sessionId, workspace);
          return Response.json(snapshot ?? idleSnapshot(), {
            headers: { "Cache-Control": "no-store" },
          });
        },
      })
    );
  });
}
