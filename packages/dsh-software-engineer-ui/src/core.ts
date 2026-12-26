export { isGateName, parseSnapshot } from "./core.snapshot.js";
export * from "./core.types.js";

import type {
  PhaseSelection,
  RemoteData,
  Selection,
  UiInput,
  UiState,
  UiStepOutcome,
  UiSubscription,
  ViewPhase,
  WorkflowPhase,
  WorkflowUiSnapshot,
} from "./core.types.js";

export function createInitialUiState(
  sessionId: string,
  reqId: string,
  opts?: {
    paneWidth?: number;
    reducedMotion?: boolean;
    defaultPhase?: PhaseSelection;
    panelVisibility?: UiState["panelVisibility"];
  },
): UiStepOutcome {
  const panelVisibility = opts?.panelVisibility ?? "Foreground";
  const state: UiState = {
    sessionId,
    viewPhase: opts?.defaultPhase ?? "auto",
    selection: { tag: "None" },
    panelVisibility,
    remote: { tag: "Loading", reqId },
    stream: panelVisibility === "Foreground" ? { tag: "Subscribing" } : { tag: "Idle" },
    guideModal: "Closed",
    copyNotice: { tag: "None" },
    paneWidth: opts?.paneWidth ?? 420,
    reducedMotion: opts?.reducedMotion ?? false,
  };
  return {
    state,
    effects:
      panelVisibility === "Foreground"
        ? [{ tag: "FetchSnapshot", key: "fetch-snapshot", sessionId, reqId }]
        : [],
  };
}

function selectionsEqual(a: Selection, b: Selection): boolean {
  if (a.tag !== b.tag) {
    return false;
  }
  if (a.tag === "None") {
    return true;
  }
  if (a.tag === "Band" && b.tag === "Band") {
    return a.band === b.band;
  }
  return a.tag === "Unit" && b.tag === "Unit" && a.unitId === b.unitId;
}

function dataEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a)
      && Array.isArray(b)
      && a.length === b.length
      && a.every((v, i) => dataEqual(v, b[i]))
    );
  }
  const ar = a as Record<string, unknown>;
  const br = b as Record<string, unknown>;
  const ak = Object.keys(ar);
  return (
    ak.length === Object.keys(br).length
    && ak.every((k) => Object.prototype.hasOwnProperty.call(br, k) && dataEqual(ar[k], br[k]))
  );
}

function retainedSelection(state: UiState, snap: WorkflowUiSnapshot): Selection {
  const { selection, remote } = state;
  if (remote.tag === "Ready" && remote.snapshot.runId === snap.runId) {
    if (
      selection.tag === "Unit"
      && snap.handoffUnits.some((unit) => unit.id === selection.unitId)
    ) {
      return selection;
    }
    if (selection.tag === "Band" && snap.bands.some((band) => band.band === selection.band)) {
      return selection;
    }
  }
  return { tag: "None" };
}

function snapshotRemote(snap: WorkflowUiSnapshot): RemoteData {
  // An idle run can still carry indexed files, worktree metadata or history.
  const empty =
    snap.stateTag === "Idle"
    && snap.runId === null
    && !snap.slotDir
    && snap.worktreeStage === "all"
    && snap.wave === undefined
    && snap.afterWave === undefined
    && snap.unitId === undefined
    && snap.epoch === undefined
    && !snap.haltReason
    && snap.attempts.length === 0
    && snap.artifacts.length === 0
    && snap.handoffUnits.length === 0
    && (!snap.tasks || snap.tasks.length === 0)
    && (!snap.protocols || snap.protocols.length === 0)
    && snap.bands.length === 0
    && snap.activeScopes.length === 0
    && snap.requiredGates.length === 0
    && snap.passedGates.length === 0
    && snap.failureSummary.consecutiveFailureCount === 0
    && snap.failureSummary.lastErrorSig === null
    && !snap.failureSummary.lastFailedGate;
  return empty ? { tag: "Empty" } : { tag: "Ready", snapshot: snap, freshness: "Live" };
}

export function stepUi(state: UiState, input: UiInput): UiStepOutcome {
  switch (input.tag) {
    case "SelectPhase":
      return state.viewPhase === input.phase
        ? { state, effects: [] }
        : { state: { ...state, viewPhase: input.phase }, effects: [] };
    case "FollowLivePhase":
      return state.viewPhase === "auto"
        ? { state, effects: [] }
        : { state: { ...state, viewPhase: "auto" }, effects: [] };

    case "SelectTarget": {
      if (selectionsEqual(state.selection, input.selection)) {
        return { state, effects: [] };
      }
      return { state: { ...state, selection: input.selection }, effects: [] };
    }

    case "CopyCommand":
      return {
        state: {
          ...state,
          copyNotice: { tag: "CopyPending", noticeId: input.noticeId, label: input.label },
        },
        effects: [{ tag: "CopyToClipboard", text: input.text, noticeId: input.noticeId }],
      };

    case "CopySucceeded":
    case "CopyFailed":
      if (state.copyNotice.tag !== "CopyPending" || state.copyNotice.noticeId !== input.noticeId) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          copyNotice:
            input.tag === "CopySucceeded"
              ? { tag: "Copied", noticeId: input.noticeId, label: state.copyNotice.label }
              : { tag: "CopyFailed", noticeId: input.noticeId },
        },
        effects: [
          { tag: "ScheduleCopyNoticeExpiry", key: "copy-notice", noticeId: input.noticeId },
        ],
      };

    case "OpenResourceFailed":
      return {
        state: { ...state, copyNotice: { tag: "OpenFailed", noticeId: input.noticeId } },
        effects: [
          { tag: "ScheduleCopyNoticeExpiry", key: "copy-notice", noticeId: input.noticeId },
        ],
      };

    case "CopyNoticeExpired":
      if (state.copyNotice.tag === "None" || state.copyNotice.noticeId !== input.noticeId) {
        return { state, effects: [] };
      }
      return { state: { ...state, copyNotice: { tag: "None" } }, effects: [] };

    case "OpenArtifact": {
      const normalized = input.path
        .replace(/\\/g, "/")
        .replace(/^\/+/, "")
        .replace(/^(?:\.\/)+/, "");
      if (
        !normalized
        || normalized.split("/").includes("..")
        || /[\u0000-\u001f]/.test(normalized)
      ) {
        return { state, effects: [] };
      }
      const encodeSegment = (segment: string) => encodeURIComponent(segment).replace(/%3A/gi, ":");
      const encoded = normalized.split("/").map(encodeSegment).join("/");
      const address = `dsh-resource://file/session/${encodeSegment(state.sessionId)}/${encoded}`;
      return { state, effects: [{ tag: "OpenResource", address }] };
    }

    case "OpenGuide":
      if (state.guideModal === "Open") {
        return { state, effects: [] };
      }
      return {
        state: { ...state, guideModal: "Open" },
        effects: [{ tag: "Focus", target: "guide-modal" }],
      };

    case "CloseGuide":
      if (state.guideModal === "Closed") {
        return { state, effects: [] };
      }
      return {
        state: { ...state, guideModal: "Closed" },
        effects: [{ tag: "Focus", target: "guide-trigger" }],
      };

    case "RetryFetch":
      return {
        state: {
          ...state,
          remote: { tag: "Loading", reqId: input.reqId },
          stream: { tag: "Subscribing" },
        },
        effects: [
          {
            tag: "FetchSnapshot",
            key: "fetch-snapshot",
            sessionId: state.sessionId,
            reqId: input.reqId,
          },
        ],
      };

    case "SessionChanged":
      if (state.sessionId === input.sessionId) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          sessionId: input.sessionId,
          selection: { tag: "None" },
          remote: { tag: "Loading", reqId: input.reqId },
          stream: { tag: "Subscribing" },
        },
        effects: [
          {
            tag: "FetchSnapshot",
            key: "fetch-snapshot",
            sessionId: input.sessionId,
            reqId: input.reqId,
          },
        ],
      };

    case "PanelVisibilityChanged":
      if (state.panelVisibility === input.visibility) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          panelVisibility: input.visibility,
          stream:
            input.visibility === "Hidden-Preserved" || state.remote.tag === "Failed"
              ? { tag: "Idle" }
              : { tag: "Subscribing" },
        },
        effects:
          input.visibility === "Foreground" && state.remote.tag === "Loading"
            ? [
                {
                  tag: "FetchSnapshot",
                  key: "fetch-snapshot",
                  sessionId: state.sessionId,
                  reqId: state.remote.reqId,
                },
              ]
            : [],
      };

    case "PaneResized":
      if (state.paneWidth === input.width) {
        return { state, effects: [] };
      }
      return {
        state: { ...state, paneWidth: Math.max(240, Math.floor(input.width)) },
        effects: [],
      };

    case "ReducedMotionChanged":
      if (state.reducedMotion === input.reducedMotion) {
        return { state, effects: [] };
      }
      return { state: { ...state, reducedMotion: input.reducedMotion }, effects: [] };

    case "SnapshotOk": {
      if (state.remote.tag !== "Loading" || state.remote.reqId !== input.reqId) {
        return { state, effects: [] };
      }
      const snap = input.snapshot;
      return {
        state: {
          ...state,
          remote: snapshotRemote(snap),
          selection: retainedSelection(state, snap),
          stream: { tag: "Live", lastSeq: snap.sequence, runId: snap.runId },
        },
        effects: [],
      };
    }

    case "SnapshotErr":
      if (state.remote.tag !== "Loading" || state.remote.reqId !== input.reqId) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          remote: {
            tag: "Failed",
            reason: input.reason,
            canRetry: true,
            ...(input.errorKind ? { errorKind: input.errorKind } : {}),
          },
          stream: { tag: "Idle" },
        },
        effects: [],
      };

    case "StreamPush": {
      const sameRunReadySeq =
        state.remote.tag === "Ready" && state.remote.snapshot.runId === input.snapshot.runId
          ? state.remote.snapshot.sequence
          : -1;
      const minSeq =
        state.stream.tag === "Live" && state.stream.runId === input.snapshot.runId
          ? Math.max(state.stream.lastSeq, sameRunReadySeq)
          : sameRunReadySeq;
      if (input.snapshot.sequence < minSeq) {
        return { state, effects: [] };
      }
      const remote = snapshotRemote(input.snapshot);
      const unchanged =
        remote.tag === "Empty"
          ? state.remote.tag === "Empty"
          : state.remote.tag === "Ready"
            && state.remote.freshness === "Live"
            && dataEqual(state.remote.snapshot, input.snapshot);
      if (
        unchanged
        && state.stream.tag === "Live"
        && state.stream.runId === input.snapshot.runId
        && state.stream.lastSeq === input.snapshot.sequence
      ) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          remote,
          selection: retainedSelection(state, input.snapshot),
          stream: { tag: "Live", lastSeq: input.snapshot.sequence, runId: input.snapshot.runId },
        },
        effects: [],
      };
    }

    case "StreamDropped": {
      const attempt = state.stream.tag === "Reconnecting" ? state.stream.attempt + 1 : 1;
      const remote: RemoteData =
        state.remote.tag === "Ready" ? { ...state.remote, freshness: "Stale" } : state.remote;
      return { state: { ...state, remote, stream: { tag: "Reconnecting", attempt } }, effects: [] };
    }

    case "StreamFailed":
      return {
        state: {
          ...state,
          remote: {
            tag: "Failed",
            reason: input.reason,
            canRetry: true,
            ...(input.errorKind ? { errorKind: input.errorKind } : {}),
          },
          stream: { tag: "Idle" },
        },
        effects: [],
      };
  }
}

export function subscriptionsOf(state: UiState): readonly UiSubscription[] {
  if (state.panelVisibility !== "Foreground") {
    return [];
  }
  if (state.remote.tag === "Failed") {
    return [];
  }
  return [{ tag: "WorkflowStream", sessionId: state.sessionId }];
}

const PHASE_ORDER: readonly ViewPhase[] = ["context", "execute", "impl", "files"];

const LIVE_PHASE_BY_TAG: Readonly<
  Record<WorkflowUiSnapshot["stateTag"], (snap: WorkflowUiSnapshot) => WorkflowPhase>
> = {
  Idle: () => "context",
  Pipeline: () => "execute",
  WaitingSignOff: () => "execute",
  Impl: () => "impl",
  Migration: () => "impl",
  Halted: (snap) => (snap.unitId || snap.handoffFile ? "impl" : "execute"),
};

export function deriveLivePhase(snap: WorkflowUiSnapshot | null): WorkflowPhase {
  if (!snap) {
    return "context";
  }
  return LIVE_PHASE_BY_TAG[snap.stateTag](snap);
}

export function resolveViewPhase(state: UiState): ViewPhase {
  return state.viewPhase !== "auto"
    ? state.viewPhase
    : deriveLivePhase(state.remote.tag === "Ready" ? state.remote.snapshot : null);
}

function shiftPhase(state: UiState, delta: number): UiInput {
  const idx = PHASE_ORDER.indexOf(resolveViewPhase(state));
  return {
    tag: "SelectPhase",
    phase: PHASE_ORDER[(idx + delta + PHASE_ORDER.length) % PHASE_ORDER.length]!,
  };
}

const KEY_INPUT_HANDLERS: Readonly<Record<string, (state: UiState) => UiInput>> = {
  "?": () => ({ tag: "OpenGuide" }),
  "1": () => ({ tag: "SelectPhase", phase: PHASE_ORDER[0]! }),
  "2": () => ({ tag: "SelectPhase", phase: PHASE_ORDER[1]! }),
  "3": () => ({ tag: "SelectPhase", phase: PHASE_ORDER[2]! }),
  f: (state) =>
    resolveViewPhase(state) === "files"
      ? { tag: "FollowLivePhase" }
      : { tag: "SelectPhase", phase: "files" },
  F: (state) =>
    resolveViewPhase(state) === "files"
      ? { tag: "FollowLivePhase" }
      : { tag: "SelectPhase", phase: "files" },
  ArrowRight: (state) => shiftPhase(state, 1),
  ArrowLeft: (state) => shiftPhase(state, -1),
  Home: () => ({ tag: "SelectPhase", phase: "context" }),
  End: () => ({ tag: "SelectPhase", phase: "files" }),
};

export function mapKeyToInput(state: UiState, key: string): UiInput | null {
  if (state.guideModal === "Open") {
    return key === "Escape" ? { tag: "CloseGuide" } : null;
  }
  const handler = Object.hasOwn(KEY_INPUT_HANDLERS, key) ? KEY_INPUT_HANDLERS[key] : undefined;
  return handler ? handler(state) : null;
}

export function mapActionToInput(
  action: string,
  dataset: Readonly<Record<string, string | undefined>>,
  ids: { readonly reqId: string; readonly noticeId: string },
): UiInput | null {
  switch (action) {
    case "select-phase": {
      const p = dataset.phase;
      return p === "context" || p === "execute" || p === "impl" || p === "files"
        ? { tag: "SelectPhase", phase: p }
        : null;
    }
    case "follow-live":
      return { tag: "FollowLivePhase" };
    case "copy-command":
      return typeof dataset.label === "string"
        && typeof dataset.text === "string"
        && dataset.text.length > 0
        ? { tag: "CopyCommand", noticeId: ids.noticeId, label: dataset.label, text: dataset.text }
        : null;
    case "open-artifact":
      return typeof dataset.path === "string" && dataset.path.length > 0
        ? { tag: "OpenArtifact", path: dataset.path }
        : null;
    case "open-guide":
      return { tag: "OpenGuide" };
    case "close-guide":
      return { tag: "CloseGuide" };
    case "retry-fetch":
      return { tag: "RetryFetch", reqId: ids.reqId };
    case "select-unit":
      return typeof dataset.unit === "string" && dataset.unit.length > 0
        ? { tag: "SelectTarget", selection: { tag: "Unit", unitId: dataset.unit } }
        : null;
    case "select-band":
      return typeof dataset.band === "string" && dataset.band.length > 0
        ? { tag: "SelectTarget", selection: { tag: "Band", band: dataset.band } }
        : null;
    case "clear-selection":
      return { tag: "SelectTarget", selection: { tag: "None" } };
    default:
      return null;
  }
}
