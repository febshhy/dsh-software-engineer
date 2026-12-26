import {
  createInitialUiState,
  mapActionToInput,
  mapKeyToInput,
  type PhaseSelection,
  parseSnapshot,
  stepUi,
  subscriptionsOf,
  type UiEffect,
  type UiInput,
  type UiState,
  type UiSubscription,
} from "./core.js";
import { renderOperatorPanelHtml } from "./view.js";
import { deriveViewModel, type UiViewModel } from "./viewmodel.js";

export interface SidebarRightLike {
  openResource(address: string): void;
}

export interface ClientRpcLike {
  fetchSnapshot(sessionId: string, signal?: AbortSignal): Promise<unknown>;
  subscribe(
    sessionId: string,
    onEvent: (raw: unknown) => void,
    onDrop: (fatalReason?: string) => void,
    fetching?: boolean,
  ): () => void;
}

export interface ClientUiConfig {
  readonly defaultPhase?: PhaseSelection;
  readonly initialVisibility?: UiState["panelVisibility"];
  readonly copyNoticeDurationMs?: number;
}

export const name = "dsh-software-engineer-ui-client";

export interface UiShell {
  readonly getState: () => UiState;
  readonly getViewModel: () => UiViewModel;
  readonly renderHtml: () => string;
  readonly dispatch: (input: UiInput) => void;
  readonly handleKeyDown: (key: string) => boolean;
  readonly handleAction: (
    action: string,
    dataset?: Readonly<Record<string, string | undefined>>,
  ) => void;
  readonly subscribeViewModel: (listener: (vm: UiViewModel) => void) => () => void;
  readonly subscribe: (listener: (vm: UiViewModel, html: string) => void) => () => void;
  readonly dispose: () => void;
}

export function createUiShell(
  sessionId: string,
  ports: {
    rpc?: ClientRpcLike;
    sidebarRight?: SidebarRightLike;
    copyText?: (text: string) => void | Promise<void>;
    focusTarget?: (target: "guide-modal" | "guide-trigger") => void;
    setTimer?: (ms: number, fn: () => void) => () => void;
  },
  config?: ClientUiConfig,
): UiShell {
  let disposed = false;
  let reqCounter = 0;

  function nextId(prefix: string): string {
    reqCounter += 1;
    return `${prefix}-${reqCounter}`;
  }

  const activeTimers = new Map<string, () => void>();
  const activeSubs = new Map<string, { dispose: () => void }>();
  let activeFetch: { reqId: string; controller: AbortController } | undefined;
  const cancelFetch = () => {
    const previous = activeFetch;
    activeFetch = undefined;
    previous?.controller.abort();
  };
  const listeners = new Set<(vm: UiViewModel, html: string) => void>();
  const viewListeners = new Set<(vm: UiViewModel) => void>();

  const initial = createInitialUiState(sessionId, nextId("req"), {
    ...(config?.defaultPhase ? { defaultPhase: config.defaultPhase } : {}),
    ...(config?.initialVisibility ? { panelVisibility: config.initialVisibility } : {}),
  });
  let state: UiState = initial.state;
  let cachedVm: UiViewModel = deriveViewModel(state);
  let cachedHtml: string | null = null;

  // Iterative FIFO dispatch queue prevents re-entrant state corruption and
  // coalesces synchronous cascading updates into a single settled notify().
  const queue: UiInput[] = [];
  let dispatching = false;
  let dirty = false;

  function getHtml(): string {
    if (cachedHtml === null) {
      cachedHtml = renderOperatorPanelHtml(cachedVm);
    }
    return cachedHtml;
  }

  function notify() {
    for (const listener of viewListeners) {
      listener(cachedVm);
    }
    if (listeners.size === 0) {
      return;
    }
    const html = getHtml();
    for (const listener of listeners) {
      listener(cachedVm, html);
    }
  }

  function reconcileSubs(nextSubs: readonly UiSubscription[]) {
    const wanted = new Map<string, UiSubscription>();
    for (const sub of nextSubs) {
      wanted.set(`${sub.tag}\0${sub.sessionId}`, sub);
    }
    for (const [key, entry] of activeSubs) {
      if (!wanted.has(key)) {
        activeSubs.delete(key); // Invalidate before cleanup can deliver a final callback.
        entry.dispose();
      }
    }
    for (const [key, sub] of wanted) {
      if (activeSubs.has(key) || !ports.rpc) {
        continue;
      }
      const entry = { dispose: () => {} };
      const isCurrent = () => !disposed && activeSubs.get(key) === entry;
      activeSubs.set(key, entry); // subscribe may synchronously publish its first value.
      const dispose = ports.rpc.subscribe(
        sub.sessionId,
        (raw) => {
          if (!isCurrent()) {
            return;
          }
          const parsed = parseSnapshot(raw);
          if (parsed.ok) {
            dispatch({ tag: "StreamPush", snapshot: parsed.value });
          } else {
            dispatch({ tag: "StreamDropped" });
          }
        },
        (fatalReason) => {
          if (!isCurrent()) {
            return;
          }
          if (fatalReason) {
            dispatch({ tag: "StreamFailed", reason: fatalReason, errorKind: "auth" });
          } else {
            dispatch({ tag: "StreamDropped" });
          }
        },
        state.remote.tag === "Loading",
      );
      entry.dispose = dispose;
      if (!isCurrent()) {
        dispose();
      }
    }
  }

  function runEffect(fx: UiEffect) {
    switch (fx.tag) {
      case "FetchSnapshot": {
        if (
          state.panelVisibility !== "Foreground"
          || state.remote.tag !== "Loading"
          || state.remote.reqId !== fx.reqId
        ) {
          return;
        }
        cancelFetch();
        if (!ports.rpc) {
          dispatch({
            tag: "SnapshotErr",
            reqId: fx.reqId,
            reason:
              "Workflow connection is unavailable. Enable the Software Engineer UI host plugin, then refresh.",
            errorKind: "unavailable",
          });
          return;
        }
        const request = { reqId: fx.reqId, controller: new AbortController() };
        activeFetch = request;
        const isCurrent = () => !disposed && activeFetch === request;

        function fail(error: unknown) {
          if (!isCurrent()) {
            return;
          }
          activeFetch = undefined;
          dispatch({
            tag: "SnapshotErr",
            reqId: request.reqId,
            reason: error instanceof Error ? error.message : String(error),
            errorKind: "network",
          });
        }

        try {
          ports.rpc.fetchSnapshot(fx.sessionId, request.controller.signal).then((raw) => {
            if (!isCurrent()) {
              return;
            }
            activeFetch = undefined;
            const parsed = parseSnapshot(raw);
            if (parsed.ok) {
              dispatch({ tag: "SnapshotOk", reqId: fx.reqId, snapshot: parsed.value });
            } else {
              dispatch({
                tag: "SnapshotErr",
                reqId: fx.reqId,
                reason: parsed.error,
                errorKind: "parse",
              });
            }
          }, fail);
        } catch (error) {
          fail(error);
        }
        break;
      }
      case "CopyToClipboard": {
        const fail = () => dispatch({ tag: "CopyFailed", noticeId: fx.noticeId });
        try {
          if (ports.copyText) {
            Promise.resolve(ports.copyText(fx.text)).then(
              () => dispatch({ tag: "CopySucceeded", noticeId: fx.noticeId }),
              fail,
            );
          } else {
            fail();
          }
        } catch {
          fail();
        }
        break;
      }
      case "ScheduleCopyNoticeExpiry": {
        activeTimers.get(fx.key)?.();
        const ms = config?.copyNoticeDurationMs ?? 1500;
        const cancel = ports.setTimer
          ? ports.setTimer(ms, () => dispatch({ tag: "CopyNoticeExpired", noticeId: fx.noticeId }))
          : (function scheduleDefaultTimer() {
              const handle = setTimeout(
                () => dispatch({ tag: "CopyNoticeExpired", noticeId: fx.noticeId }),
                ms,
              );
              return () => clearTimeout(handle);
            })();
        activeTimers.set(fx.key, cancel);
        break;
      }
      case "OpenResource":
        ports.sidebarRight?.openResource(fx.address);
        break;
      case "Focus":
        ports.focusTarget?.(fx.target);
        break;
    }
  }

  function drainQueue(): void {
    while (!disposed && queue.length > 0) {
      const next = queue.shift()!;
      const outcome = stepUi(state, next);
      const stateChanged = outcome.state !== state;
      if (!stateChanged && outcome.effects.length === 0) {
        continue;
      }
      if (stateChanged) {
        state = outcome.state;
        if (
          activeFetch
          && (state.panelVisibility !== "Foreground"
            || state.remote.tag !== "Loading"
            || state.remote.reqId !== activeFetch.reqId)
        ) {
          cancelFetch();
        }
        cachedVm = deriveViewModel(state);
        cachedHtml = null;
        dirty = true;
        reconcileSubs(subscriptionsOf(state));
      }
      for (const fx of outcome.effects) {
        runEffect(fx);
      }
    }
  }

  function dispatch(input: UiInput): UiViewModel {
    if (disposed) {
      return cachedVm;
    }
    queue.push(input);
    if (dispatching) {
      return cachedVm;
    }
    dispatching = true;
    try {
      drainQueue();
      if (!disposed && dirty) {
        dirty = false;
        notify();
      }
    } finally {
      dispatching = false;
      if (disposed) {
        queue.length = 0;
      }
    }
    return cachedVm;
  }

  function handleKeyDown(key: string): boolean {
    const mapped = mapKeyToInput(state, key);
    if (!mapped) {
      return false;
    }
    dispatch(mapped);
    return true;
  }

  function handleAction(
    action: string,
    dataset: Readonly<Record<string, string | undefined>> = {},
  ): boolean {
    const mapped = mapActionToInput(action, dataset, {
      reqId: nextId("req"),
      noticeId: nextId("notice"),
    });
    if (!mapped) {
      return false;
    }
    dispatch(mapped);
    return true;
  }

  dispatching = true;
  try {
    reconcileSubs(subscriptionsOf(state));
    drainQueue();
    for (const fx of initial.effects) {
      runEffect(fx);
    }
    drainQueue();
    dirty = false;
  } finally {
    dispatching = false;
    if (disposed) {
      queue.length = 0;
    }
  }

  return {
    getState: () => state,
    getViewModel: () => cachedVm,
    renderHtml: () => getHtml(),
    dispatch,
    handleKeyDown,
    handleAction,
    subscribeViewModel(listener: (vm: UiViewModel) => void): () => void {
      viewListeners.add(listener);
      return () => {
        viewListeners.delete(listener);
      };
    },
    subscribe(listener: (vm: UiViewModel, html: string) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      queue.length = 0;
      cancelFetch();
      for (const cancel of activeTimers.values()) {
        cancel();
      }
      activeTimers.clear();
      const subscriptions = [...activeSubs.values()];
      activeSubs.clear();
      for (const entry of subscriptions) {
        entry.dispose();
      }
      listeners.clear();
      viewListeners.clear();
    },
  };
}
