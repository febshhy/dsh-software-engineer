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

export interface CommandChip {
  readonly label: string;
  readonly command: string;
  readonly emphasis: "primary" | "secondary";
}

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
  readonly commandStrip: readonly CommandChip[];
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

function buildCommandStrip(snap: WorkflowUiSnapshot | null): readonly CommandChip[] {
  const slot = snap?.slotDir ? snap.slotDir.replace(/^\.wave\//, "") : "<slot>";
  const handoffFile = snap?.handoffFile ?? ".01.impl";
  if (!snap || snap.stateTag === "Idle") {
    const stage = snap?.worktreeStage ?? "all";
    if (stage === "context") {
      return [{ label: "CONTEXT", command: `CONTEXT ${slot}`, emphasis: "primary" }];
    }
    if (stage === "trigger") {
      return [{ label: "EXECUTE", command: `EXECUTE ${slot}`, emphasis: "primary" }];
    }
    if (stage === "impl") {
      return [
        { label: "IMPL", command: `IMPL ${slot} ${handoffFile}`, emphasis: "primary" },
        { label: "MIGRATE", command: `MIGRATE ${slot}`, emphasis: "secondary" },
      ];
    }
    return [
      { label: "CONTEXT", command: `CONTEXT ${slot}`, emphasis: "secondary" },
      { label: "EXECUTE", command: `EXECUTE ${slot}`, emphasis: "primary" },
      { label: "IMPL", command: `IMPL ${slot} ${handoffFile}`, emphasis: "secondary" },
    ];
  }
  switch (snap.stateTag) {
    case "WaitingSignOff":
      return [
        { label: "GO", command: "GO", emphasis: "primary" },
        { label: "REVISE", command: "REVISE ", emphasis: "secondary" },
      ];
    case "Pipeline":
      return [{ label: "RESET", command: "RESET", emphasis: "secondary" }];
    case "Impl":
      return [
        { label: "IMPL", command: `IMPL ${slot} ${handoffFile}`, emphasis: "secondary" },
        { label: "RESET", command: "RESET", emphasis: "secondary" },
      ];
    case "Migration":
    case "Halted":
      return [{ label: "RESET", command: "RESET", emphasis: "primary" }];
  }
}

function buildAlertBanner(snap: WorkflowUiSnapshot | null): AlertBannerView | null {
  if (!snap) return null;
  if (snap.stateTag === "Halted") {
    return {
      tone: "danger",
      glyph: "✕",
      title: "Run Halted",
      detail: snap.haltReason ?? "Inspect failure history or reset the run.",
    };
  }
  if (snap.stateTag === "WaitingSignOff") {
    const evidence = snap.artifacts.filter((a) => a.exists && (a.kind === "review" || a.kind === "handoff"));
    const review = evidence.find((a) => snap.afterWave === undefined || a.wave === snap.afterWave);
    return {
      tone: "info",
      glyph: "⏸",
      title: `Sign-Off Required${snap.afterWave !== undefined ? ` (After W${snap.afterWave})` : ""}`,
      detail: "Inspect evidence artifacts, then reply GO or REVISE in chat.",
      ...(review ? { actionArtifactPath: review.path } : {}),
    };
  }
  const fs = snap.failureSummary;
  if (fs.lastFailedGate === "GATE_SEC") {
    return {
      tone: "danger",
      glyph: "▲",
      title: `GATE_SEC Failed (${fs.consecutiveFailureCount}/3)`,
      detail: `Warm repair locked; fresh Ui.repair.sec required.${fs.lastErrorSig ? ` (${fs.lastErrorSig})` : ""}`,
    };
  }
  if (fs.consecutiveFailureCount > 0) {
    const escalated = fs.consecutiveFailureCount >= 2 ? " High effort unlocked; 3rd failure triggers halt/evolve." : "";
    return {
      tone: fs.consecutiveFailureCount >= 2 ? "danger" : "warning",
      glyph: "▲",
      title: `Failure Streak ${fs.consecutiveFailureCount}/3`,
      detail: `${fs.lastErrorSig ?? "Verification failure"}.${escalated}`,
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
      label: `W${snap.wave ?? 0}${running > 0 ? ` · ${running} running` : ""}`,
      tone: snap.failureSummary.consecutiveFailureCount > 0 ? "warning" : "active",
    };
  }
  if (snap.stateTag === "Impl") {
    return {
      glyph: snap.failureSummary.lastFailedGate ? "▲" : "◐",
      label: `${snap.unitId ?? "U?"} · E${snap.epoch ?? 1}`,
      tone: snap.failureSummary.lastFailedGate ? "danger" : "active",
    };
  }
  return { glyph: "◐", label: `Migration · E${snap.epoch ?? 1}`, tone: "active" };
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
    state.remote.tag === "Ready" && state.remote.freshness === "Stale"
      ? state.stream.tag === "Reconnecting"
        ? `Stale snapshot · Reconnecting (attempt ${state.stream.attempt})`
        : "Stale snapshot"
      : null;

  return {
    layout,
    bodyPresence,
    guideModalPresence,
    headerBadge: buildHeaderBadge(snap),
    commandStrip: buildCommandStrip(snap),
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
