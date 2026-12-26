import {
  type CopyNotice,
  deriveLivePhase,
  type PresenceMode,
  type RemoteData,
  resolveViewPhase,
  type Selection,
  type UiState,
  type UiStateTag,
  type ViewPhase,
  type WorkflowPhase,
  type WorkflowUiSnapshot,
} from "./core.js";

export interface PhaseStepView {
  readonly id: WorkflowPhase;
  readonly index: 1 | 2 | 3;
  readonly status: "done" | "active" | "pending";
  readonly hasFailure?: boolean;
}

export interface AlertCommandChip {
  readonly label: string;
  readonly command: string;
}

export interface AlertBannerView {
  readonly tone: "info" | "warning" | "danger";
  readonly urgency: "assertive" | "polite";
  readonly glyph: string;
  readonly title: string;
  readonly detail: string;
  readonly actionArtifactPath?: string;
  readonly suggestedCommands?: readonly AlertCommandChip[];
}

export interface UiViewModel {
  readonly layout: "single-column" | "split-column";
  readonly bodyPresence: PresenceMode;
  readonly guideModalPresence: PresenceMode;
  readonly livePhase: WorkflowPhase;
  readonly viewPhase: ViewPhase;
  readonly isPeeking: boolean;
  readonly phases: readonly PhaseStepView[];
  readonly headerBadge: {
    readonly glyph: string;
    readonly label: string;
    readonly tone: "neutral" | "active" | "warning" | "danger";
  };
  readonly alertBanner: AlertBannerView | null;
  readonly freshnessBanner: string | null;
  readonly notice: CopyNotice;
  readonly copyAnnouncement: string | null;
  readonly reducedMotion: boolean;
  readonly remote: RemoteData;
  readonly selection: Selection;
}

function buildPhases(
  snap: WorkflowUiSnapshot | null,
  livePhase: WorkflowPhase,
): readonly PhaseStepView[] {
  const order: readonly WorkflowPhase[] = ["context", "execute", "impl"];
  const activeIdx = order.indexOf(livePhase);

  function statusOf(idx: number): "done" | "active" | "pending" {
    if (idx < activeIdx) {
      return "done";
    }
    return idx === activeIdx ? "active" : "pending";
  }

  const implFailed = Boolean(
    snap
      && (snap.stateTag === "Impl" || snap.stateTag === "Migration")
      && snap.failureSummary.lastFailedGate,
  );
  return [
    { id: "context", index: 1, status: statusOf(0) },
    { id: "execute", index: 2, status: statusOf(1) },
    { id: "impl", index: 3, status: statusOf(2), ...(implFailed ? { hasFailure: true } : {}) },
  ];
}

function slotSlugOf(slotDir?: string): string | null {
  if (!slotDir) {
    return null;
  }
  const slug = slotDir.replace(/^\.wave\//, "").replace(/\/+$/, "");
  return slug || null;
}

function buildAlertBanner(snap: WorkflowUiSnapshot | null): AlertBannerView | null {
  if (!snap) {
    return null;
  }
  const slug = slotSlugOf(snap.slotDir);
  if (snap.stateTag === "Halted") {
    return {
      tone: "danger",
      urgency: "assertive",
      glyph: "✕",
      title: "Run Halted",
      detail: snap.haltReason ?? "No halt reason reported.",
      ...(slug ? { suggestedCommands: [{ label: "RESUME", command: `RESUME ${slug}` }] } : {}),
    };
  }
  if (snap.stateTag === "WaitingSignOff") {
    const review = snap.artifacts.find(
      (a) =>
        a.exists
        && (a.kind === "review" || a.kind === "handoff")
        && (snap.afterWave === undefined || a.wave === snap.afterWave),
    );
    return {
      tone: "info",
      urgency: "polite",
      glyph: "⏸",
      title: `Waiting for sign-off${snap.afterWave !== undefined ? ` after W${snap.afterWave}` : ""}`,
      detail: review?.path ?? "",
      ...(review ? { actionArtifactPath: review.path } : {}),
      suggestedCommands: [
        { label: "GO", command: "GO" },
        { label: "REVISE", command: "REVISE <feedback>" },
      ],
    };
  }
  const { lastFailedGate, consecutiveFailureCount, lastErrorSig } = snap.failureSummary;
  if (lastFailedGate || consecutiveFailureCount > 0 || lastErrorSig) {
    const implCmd =
      slug && snap.handoffFile && snap.stateTag === "Impl"
        ? [{ label: "IMPL", command: `IMPL ${slug} ${snap.handoffFile}` }]
        : undefined;
    return {
      tone: "warning",
      urgency: lastFailedGate ? "assertive" : "polite",
      glyph: "▲",
      title: lastFailedGate ? `Last failed gate: ${lastFailedGate}` : "Last failure",
      detail: [
        consecutiveFailureCount > 0 ? `Consecutive failures: ${consecutiveFailureCount}` : null,
        lastErrorSig,
      ]
        .filter(Boolean)
        .join(" · "),
      ...(implCmd ? { suggestedCommands: implCmd } : {}),
    };
  }
  return null;
}

const HEADER_BADGE_HANDLERS: Readonly<
  Record<UiStateTag, (snap: WorkflowUiSnapshot) => UiViewModel["headerBadge"]>
> = {
  Idle: () => ({ glyph: "○", label: "Idle", tone: "neutral" }),
  Halted: () => ({ glyph: "✕", label: "Halted", tone: "danger" }),
  WaitingSignOff: () => ({ glyph: "⏸", label: "Sign-Off", tone: "warning" }),
  Pipeline: function buildPipelineBadge(snap) {
    const running = snap.attempts.filter((a) => a.status === "running").length;
    return {
      glyph: running > 0 ? "◐" : "●",
      label: `${snap.wave === undefined ? "Pipeline" : `W${snap.wave}`}${running > 0 ? ` · ${running} running` : ""}`,
      tone: snap.failureSummary.consecutiveFailureCount > 0 ? "warning" : "active",
    };
  },
  Impl: function buildImplBadge(snap) {
    const epoch = snap.epoch === undefined ? "" : ` · E${snap.epoch}`;
    return {
      glyph: snap.failureSummary.lastFailedGate ? "▲" : "◐",
      label: `${snap.unitId ?? "Implementation"}${epoch}`,
      tone: snap.failureSummary.lastFailedGate ? "danger" : "active",
    };
  },
  Migration: function buildMigrationBadge(snap) {
    const epoch = snap.epoch === undefined ? "" : ` · E${snap.epoch}`;
    return { glyph: "◐", label: `Migration${epoch}`, tone: "active" };
  },
};

function buildHeaderBadge(snap: WorkflowUiSnapshot | null): UiViewModel["headerBadge"] {
  if (!snap) {
    return { glyph: "○", label: "Idle", tone: "neutral" };
  }
  return HEADER_BADGE_HANDLERS[snap.stateTag](snap);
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
  let bodyPresence: PresenceMode = "Foreground";
  if (state.panelVisibility === "Hidden-Preserved") {
    bodyPresence = "Hidden-Preserved";
  } else if (state.guideModal === "Open") {
    bodyPresence = "Inert";
  }
  const guideModalPresence: PresenceMode = state.guideModal === "Open" ? "Foreground" : "Unmounted";
  const isStale =
    (state.remote.tag === "Ready" && state.remote.freshness === "Stale")
    || (state.remote.tag === "Empty" && state.stream.tag === "Reconnecting");
  let freshnessBanner: string | null = null;
  if (isStale) {
    freshnessBanner =
      state.stream.tag === "Reconnecting"
        ? `Stale snapshot · Reconnecting (attempt ${state.stream.attempt})`
        : "Stale snapshot";
  }

  const livePhase = deriveLivePhase(snap);
  const viewPhase = resolveViewPhase(state);
  const isPeeking = state.viewPhase !== "auto" && viewPhase !== "files" && viewPhase !== livePhase;
  const phases = buildPhases(snap, livePhase);
  return {
    layout,
    bodyPresence,
    guideModalPresence,
    livePhase,
    viewPhase,
    isPeeking,
    phases,
    headerBadge: buildHeaderBadge(snap),
    alertBanner: buildAlertBanner(snap),
    freshnessBanner,
    notice: state.copyNotice,
    copyAnnouncement: formatNoticeAnnouncement(state.copyNotice),
    reducedMotion: state.reducedMotion,
    remote: state.remote,
    selection: state.selection,
  };
}
