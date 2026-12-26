import type { ClientRpcLike } from "./client.js";

interface HttpStatusError extends Error {
  status?: number;
}

function isIdleSnapshot(raw: unknown): boolean {
  return (
    typeof raw === "object" && raw !== null && (raw as { stateTag?: unknown }).stateTag === "Idle"
  );
}

function getErrorStatus(error: unknown): number | undefined {
  return typeof error === "object"
    && error !== null
    && typeof (error as { status?: unknown }).status === "number"
    ? (error as { status: number }).status
    : undefined;
}

export function createBrowserRpc(): ClientRpcLike & { dispose: () => void } {
  const lifetime = new AbortController();
  let afterSnapshot: ((raw: unknown) => void) | undefined;

  async function load(sessionId: string, signal: AbortSignal = lifetime.signal): Promise<unknown> {
    const signals = [signal, lifetime.signal, AbortSignal.timeout(10000)];
    const response = await fetch(
      `/api/software-engineer/snapshot?sessionId=${encodeURIComponent(sessionId)}`,
      {
        credentials: "same-origin",
        signal: AbortSignal.any(signals),
      },
    );
    if (!response.ok) {
      const error: HttpStatusError = new Error(
        response.status === 404
          ? "The workflow endpoint is not available. Enable the Software Engineer host plugin in Plugins, then use Retry."
          : `Workflow connection failed (${response.status}). Use Retry to reconnect.`,
      );
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  return {
    dispose: () => lifetime.abort(),
    async fetchSnapshot(sessionId: string, signal?: AbortSignal): Promise<unknown> {
      const schedule = afterSnapshot;
      const raw = await load(sessionId, signal);
      if (!signal?.aborted && schedule === afterSnapshot) {
        schedule?.(raw);
      }
      return raw;
    },
    subscribe(
      sessionId: string,
      onEvent: (raw: unknown) => void,
      onDrop: (fatalReason?: string) => void,
      fetching?: boolean,
    ): () => void {
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let failures = 0;

      function nextDelay(raw: unknown): number {
        if (failures === 0) {
          return isIdleSnapshot(raw) ? 15000 : 2000;
        }
        const base = Math.min(30000, 2000 * Math.pow(2, failures));
        const jitter = 0.85 + Math.random() * 0.3;
        return Math.round(base * jitter);
      }

      async function tick(): Promise<void> {
        let raw: unknown;
        try {
          raw = await load(sessionId, abort.signal);
          onEvent(raw);
          failures = 0;
        } catch (error: unknown) {
          if (!abort.signal.aborted && !lifetime.signal.aborted) {
            failures += 1;
            const status = getErrorStatus(error);
            if (status === 401 || status === 403) {
              const reason =
                error instanceof Error && error.message.trim().length > 0
                  ? error.message
                  : `Workflow snapshot rejected (HTTP ${status}).`;
              onDrop(reason);
              return;
            }
            onDrop();
          }
        }
        schedule(raw);
      }

      function schedule(raw: unknown): void {
        if (abort.signal.aborted || lifetime.signal.aborted) {
          return;
        }
        clearTimeout(timer);
        timer = setTimeout(() => {
          void tick();
        }, nextDelay(raw));
      }

      afterSnapshot = schedule;
      if (!fetching) {
        void tick();
      }
      return () => {
        if (afterSnapshot === schedule) {
          afterSnapshot = undefined;
        }
        abort.abort();
        clearTimeout(timer);
      };
    },
  };
}
