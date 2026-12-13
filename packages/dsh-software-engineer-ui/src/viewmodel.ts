import type {
  ActiveTab,
  CopyNotice,
  PresenceMode,
  RemoteData,
  Selection,
  UiState,
  WorkflowUiSnapshot,
} from "./core.js";

// ── §3 & §4: Pure ViewModel Derivation (View(S) -> Screen) ──────────────────

export interface AlertBannerView {
  readonly tone: "info" | "warning" | "danger";
  readonly glyph: string;
  readonly title: string;
  readonly detail: string;
  readonly actionArtifactPath?: string;
}

export interface UiViewModel {
  readonly layout: "single-column" | "split-column";
  readonly bodyPresence: PresenceMode;
  readonly guideModalPresence: PresenceMode;
  readonly headerBadge: { readonly glyph: string; readonly label: string; readonly tone: "neutral" | "active" | "warning" | "danger" };
  readonly alertBanner: AlertBannerView | null;
  readonly freshnessBanner: string | null;
  readonly notice: CopyNotice;
  readonly copyAnnouncement: string | null;
  readonly activeTab: ActiveTab;
  readonly locksDrawer: "Collapsed" | "Expanded";
  readonly reducedMotion: boolean;
  readonly remote: RemoteData;
  readonly selection: Selection;
}

function buildAlertBanner(snap: WorkflowUiSnapshot | null): AlertBannerView | null {
  if (!snap) return null;
  if (snap.stateTag === "Halted") {
    return {
      tone: "danger",
      glyph: "✕",
      title: "Run Halted",
      detail: snap.haltReason ?? "No halt reason reported.",
    };
  }
  if (snap.stateTag === "WaitingSignOff") {
    const review = snap.artifacts.find((a) => a.exists && (a.kind === "review" || a.kind === "handoff") &&
      (snap.afterWave === undefined || a.wave === snap.afterWave));
    return {
      tone: "info",
      glyph: "⏸",
      title: `Waiting for sign-off${snap.afterWave !== undefined ? ` after W${snap.afterWave}` : ""}`,
      detail: review?.path ?? "",
      ...(review ? { actionArtifactPath: review.path } : {}),
    };
  }
  const { lastFailedGate, consecutiveFailureCount, lastErrorSig } = snap.failureSummary;
  if (lastFailedGate || consecutiveFailureCount > 0 || lastErrorSig) {
    return {
      tone: "warning",
      glyph: "▲",
      title: lastFailedGate ? `Last failed gate: ${lastFailedGate}` : "Last failure",
      detail: [consecutiveFailureCount > 0 ? `Consecutive failures: ${consecutiveFailureCount}` : null, lastErrorSig].filter(Boolean).join(" · "),
    };
  }
  return null;
}

function buildHeaderBadge(snap: WorkflowUiSnapshot | null): UiViewModel["headerBadge"] {
  if (!snap || snap.stateTag === "Idle") {
    return { glyph: "○", label: "Idle", tone: "neutral" };
  }
  if (snap.stateTag === "Halted") {
    return { glyph: "✕", label: "Halted", tone: "danger" };
  }
  if (snap.stateTag === "WaitingSignOff") {
    return { glyph: "⏸", label: "Sign-Off", tone: "warning" };
  }
  if (snap.stateTag === "Pipeline") {
    const running = snap.attempts.filter((a) => a.status === "running").length;
    return {
      glyph: running > 0 ? "◐" : "●",
      label: `${snap.wave === undefined ? "Pipeline" : `W${snap.wave}`}${running > 0 ? ` · ${running} running` : ""}`,
      tone: snap.failureSummary.consecutiveFailureCount > 0 ? "warning" : "active",
    };
  }
  const epoch = snap.epoch === undefined ? "" : ` · E${snap.epoch}`;
  if (snap.stateTag === "Impl") {
    return {
      glyph: snap.failureSummary.lastFailedGate ? "▲" : "◐",
      label: `${snap.unitId ?? "Implementation"}${epoch}`,
      tone: snap.failureSummary.lastFailedGate ? "danger" : "active",
    };
  }
  return { glyph: "◐", label: `Migration${epoch}`, tone: "active" };
}

function formatNoticeAnnouncement(notice: CopyNotice): string | null {
  switch (notice.tag) {
    case "None":
    case "CopyPending":
      return null;
    case "Copied":
      return `Copied ${notice.label} to clipboard`;
    case "CopyFailed":
      return "Copy failed. Select and copy the command from the Guide.";
    case "OpenFailed":
      return "Could not open this file in the sidebar viewer.";
  }
}

export function deriveViewModel(state: UiState): UiViewModel {
  const snap = state.remote.tag === "Ready" ? state.remote.snapshot : null;
  const layout = state.paneWidth >= 540 ? "split-column" : "single-column";
  const bodyPresence: PresenceMode =
    state.panelVisibility === "Hidden-Preserved"
      ? "Hidden-Preserved"
      : state.guideModal === "Open"
        ? "Inert"
        : "Foreground";
  const guideModalPresence: PresenceMode = state.guideModal === "Open" ? "Foreground" : "Unmounted";
  const freshnessBanner =
    (state.remote.tag === "Ready" && state.remote.freshness === "Stale") ||
    (state.remote.tag === "Empty" && state.stream.tag === "Reconnecting")
      ? state.stream.tag === "Reconnecting"
        ? `Stale snapshot · Reconnecting (attempt ${state.stream.attempt})`
        : "Stale snapshot"
      : null;

  return {
    layout,
    bodyPresence,
    guideModalPresence,
    headerBadge: buildHeaderBadge(snap),
    alertBanner: buildAlertBanner(snap),
    freshnessBanner,
    notice: state.copyNotice,
    copyAnnouncement: formatNoticeAnnouncement(state.copyNotice),
    activeTab: state.activeTab,
    locksDrawer: state.locksDrawer,
    reducedMotion: state.reducedMotion,
    remote: state.remote,
    selection: state.selection,
  };
}
