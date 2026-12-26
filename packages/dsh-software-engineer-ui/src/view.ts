import type { ViewPhase, WorkflowPhase } from "./core.js";
import { escapeHtml, VIEW_MESSAGES, type ViewTranslator } from "./messages.js";
import {
  glyphSpan,
  type MsgKey,
  type PhaseRenderContext,
  type PhaseWorkspaceSlices,
  renderContextPhase,
  renderExecutePhase,
  renderFilesPhase,
  renderImplPhase,
} from "./view.phases.js";
import type { UiViewModel } from "./viewmodel.js";

// DSH-compliant 3-phase operator panel shell (Zero DOM, Zero I/O).
// Mounts inside DSH conversation.view: no <main> or <h1>; all files open via sidebarRight.

const PHASE_LABEL_KEYS: Record<WorkflowPhase, { readonly title: MsgKey; readonly sub: MsgKey }> = {
  context: { title: "phaseContext", sub: "phaseContextSub" },
  execute: { title: "phaseExecute", sub: "phaseExecuteSub" },
  impl: { title: "phaseImpl", sub: "phaseImplSub" },
};

export function renderOperatorPanelHtml(
  vm: UiViewModel,
  translate?: ViewTranslator,
  idPrefix = "se",
): string {
  const prefix = escapeHtml(idPrefix);

  function message(key: MsgKey, values: Readonly<Record<string, string | number>> = {}): string {
    const fallback = VIEW_MESSAGES.en[key];
    const template = translate?.(key, fallback) || fallback;
    return template.replace(/\{(\w+)\}/g, (token, name: string) =>
      Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : token,
    );
  }

  const label = (key: MsgKey, values?: Readonly<Record<string, string | number>>): string =>
    escapeHtml(message(key, values));
  const ctx: PhaseRenderContext = { prefix, message, label };

  const tabId = (phase: ViewPhase): string => `${prefix}-tab-${phase}`;
  const panelId = (phase: ViewPhase): string => `${prefix}-tabpanel-${phase}`;
  const snap = vm.remote.tag === "Ready" ? vm.remote.snapshot : null;

  function renderLoadingSkeleton(): string {
    return `<section class="skeletonCard graphSpanFull" aria-busy="true" role="status"><p class="srOnly">${label("loading")}</p><div class="skeletonLine skeletonTitle"></div><div class="skeletonMetaRow"><span class="skeletonPill"></span><span class="skeletonPill"></span></div><div class="skeletonGraphBox"></div><div class="skeletonLine skeletonBody"></div><p class="alertDetail">${label("loading")}</p></section>`;
  }

  function renderPhaseRail(): string {
    const phaseTabs = vm.phases
      .map((p) => {
        function phaseGlyph(): string {
          if (p.status === "done") {
            return "✓";
          }
          if (p.hasFailure) {
            return "✕";
          }
          if (p.status === "active") {
            return "●";
          }
          return "○";
        }

        const glyph = phaseGlyph();
        const selected = vm.viewPhase === p.id;
        const isLive = vm.livePhase === p.id;
        const keys = PHASE_LABEL_KEYS[p.id];
        const cls = `phaseStep phaseStep-${p.status}${selected ? " phaseStep-selected" : ""}${p.hasFailure ? " phaseStep-error" : ""}`;
        const phaseTitle = `${p.index}. ${label(keys.title)} (${p.index})`;
        return `<li role="presentation"><button type="button" role="tab" id="${tabId(p.id)}" aria-controls="${panelId(p.id)}" aria-selected="${selected ? "true" : "false"}"${isLive ? ' aria-current="step"' : ""} aria-keyshortcuts="${p.index}" title="${phaseTitle}" tabindex="${selected ? "0" : "-1"}" class="${cls}" data-action="select-phase" data-phase="${p.id}" data-phase-status="${p.status}"><span class="phaseStepGlyph" aria-hidden="true">${glyph}</span><span class="phaseStepText"><span class="phaseStepLabel">${p.index}. ${label(keys.title)}</span><span class="phaseStepSub">${label(keys.sub)}</span></span></button></li>`;
      })
      .join("");

    const filesSelected = vm.viewPhase === "files";
    const filesTab = `<li role="presentation"><button type="button" role="tab" id="${tabId("files")}" aria-controls="${panelId("files")}" aria-selected="${filesSelected ? "true" : "false"}" aria-keyshortcuts="f" title="${label("files")} (F)" tabindex="${filesSelected ? "0" : "-1"}" class="phaseStep phaseStep-files${filesSelected ? " phaseStep-selected" : ""}" data-action="select-phase" data-phase="files">${label("files")} <kbd class="kbd" aria-hidden="true">F</kbd></button></li>`;

    return `<nav class="phaseNav" aria-label="${label("workflowPhases")}"><ol class="phaseRail" role="tablist" aria-label="${label("operatorViews")}"${vm.guideModalPresence === "Foreground" ? " inert" : ""}>${phaseTabs}${filesTab}</ol></nav>`;
  }

  function renderBanners(): string {
    const banners: string[] = [];
    if (vm.freshnessBanner) {
      banners.push(
        `<aside class="alert alertWarning graphSpanFull" role="status"><div class="staleRow"><p class="alertTitle">${glyphSpan("▲")} ${escapeHtml(vm.freshnessBanner)}</p><button type="button" class="retryButton" data-action="retry-fetch">${label("refresh")}</button></div><p class="alertDetail">${label("staleDetail")}</p></aside>`,
      );
    }
    if (vm.isPeeking) {
      const viewedLabel = message(PHASE_LABEL_KEYS[vm.viewPhase as WorkflowPhase].title);
      const liveLabel = message(PHASE_LABEL_KEYS[vm.livePhase].title);
      banners.push(
        `<aside class="alert graphSpanFull peekBanner" role="status"><div class="staleRow"><p class="alertDetail">${label("peekingPhase", { viewed: viewedLabel, live: liveLabel })}</p><button type="button" class="commandChip" data-action="follow-live">${label("jumpToLive")}</button></div></aside>`,
      );
    }
    if (vm.alertBanner && vm.viewPhase !== "files") {
      const alertToneCls: Record<string, string> = {
        danger: "alert alertDanger graphSpanFull",
        warning: "alert alertWarning graphSpanFull",
      };
      const cls = alertToneCls[vm.alertBanner.tone] ?? "alert graphSpanFull";
      const role = vm.alertBanner.urgency === "assertive" ? "alert" : "status";
      const path = vm.alertBanner.actionArtifactPath;
      let evidence = "";
      if (path) {
        evidence = `<button type="button" class="commandChip" data-focus-key="signoff-evidence" data-action="open-artifact" data-path="${escapeHtml(path)}">${label("inspectEvidence")}</button>`;
      } else if (snap?.stateTag === "WaitingSignOff") {
        evidence = `<span class="sectionMeta">${label("evidenceUnavailable")}</span>`;
      }
      const cmdChips = (vm.alertBanner.suggestedCommands ?? [])
        .map(
          (c) =>
            `<button type="button" class="commandChip" data-action="copy-command" data-copy-label="${escapeHtml(c.label)}" data-copy-text="${escapeHtml(c.command)}" title="${escapeHtml(c.command)}">Copy: ${escapeHtml(c.label)}</button>`,
        )
        .join("");
      const actionsRow =
        evidence || cmdChips ? `<div class="insightPillRow">${evidence}${cmdChips}</div>` : "";
      banners.push(
        `<aside class="${cls}" role="${role}"><p class="alertTitle">${glyphSpan(vm.alertBanner.glyph)} ${escapeHtml(vm.alertBanner.title)}</p>${vm.alertBanner.detail ? `<p class="alertDetail">${escapeHtml(vm.alertBanner.detail)}</p>` : ""}${actionsRow}</aside>`,
      );
    }
    return banners.length > 0 ? `<div class="bannerSlot">${banners.join("")}</div>` : "";
  }

  function renderActiveWorkspace(): string {
    if (vm.remote.tag === "Loading") {
      return renderLoadingSkeleton();
    }
    if (vm.remote.tag === "Failed") {
      return `<section class="alert alertDanger graphSpanFull" role="alert"><p class="alertTitle">${glyphSpan("✕")} ${label("connectionError")}</p><p class="alertDetail">${escapeHtml(vm.remote.reason)}</p>${
        vm.remote.canRetry
          ? `<div><button type="button" class="retryButton" data-action="retry-fetch">${label("retry")}</button></div>`
          : ""
      }</section>`;
    }
    let slices: PhaseWorkspaceSlices;
    try {
      switch (vm.viewPhase) {
        case "context":
          slices = renderContextPhase(snap, ctx);
          break;
        case "execute":
          slices = renderExecutePhase(snap, vm, ctx);
          break;
        case "impl":
          slices = renderImplPhase(snap, vm, ctx);
          break;
        case "files":
          slices = renderFilesPhase(snap, ctx);
          break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `<section class="alert alertDanger graphSpanFull" role="alert"><p class="alertTitle">${glyphSpan("✕")} ${label("connectionError")}</p><p class="alertDetail">${escapeHtml(msg)}</p></section>`;
    }
    const primaryHtml = slices.primary
      ? `<section class="slotPrimary" aria-label="${label("currentFocus")}">${slices.primary}</section>`
      : "";
    const visualHtml = slices.visual
      ? `<section class="slotVisual" aria-label="${label("diagrams")}">${slices.visual}</section>`
      : "";
    const secondaryHtml = slices.secondary
      ? `<section class="slotSecondary" aria-label="${label("supportingEvidence")}"><details class="evidenceDrawer"><summary class="drawerSummary" data-focus-key="evidence-${vm.viewPhase}">${label("supportingEvidence")}</summary><div class="drawerBody">${slices.secondary}</div></details></section>`
      : "";
    return `${primaryHtml}${visualHtml}${secondaryHtml}`;
  }

  function renderGuideBody(): string {
    const slug = snap?.slotDir
      ? snap.slotDir.replace(/^\.wave\//, "").replace(/\/+$/, "") || "invoice-currencies"
      : "invoice-currencies";
    const handoff = snap?.handoffFile ?? ".01.impl";
    const groups = [
      {
        key: "guidePhaseContext" as const,
        items: [
          ["CONTEXT", `CONTEXT ${slug} ${message("exampleProblem")}`, "guideContext"],
        ] as const,
      },
      {
        key: "guidePhaseExecute" as const,
        items: [
          ["EXECUTE", `EXECUTE ${slug} ${message("exampleProblem")}`, "guideExecute"],
          ["GO", "GO", "guideSignoff"],
          ["REVISE", `REVISE ${message("exampleFeedback")}`, "guideRevise"],
        ] as const,
      },
      {
        key: "guidePhaseImpl" as const,
        items: [["IMPL", `IMPL ${slug} ${handoff}`, "guideImpl"]] as const,
      },
    ];
    const shortcuts: readonly (readonly [string, MsgKey])[] = [
      ["1 / 2 / 3", "shortcutNavPhases"],
      ["F", "shortcutNavFiles"],
      ["/ · Enter", "shortcutFilterFiles"],
      ["?", "shortcutNavGuide"],
      ["Esc", "shortcutNavEsc"],
      ["+ / − / 0 / 1", "shortcutDiagramZoom"],
      ["F (in diagram)", "shortcutDiagramFullscreen"],
      ["/ · [ / ]", "shortcutDiagramSearch"],
      ["Ctrl+Scroll / Drag", "shortcutDiagramPan"],
      ["Double-click", "shortcutDiagramDblClick"],
    ];
    const shortcutHtml =
      `<section class="guidePhaseGroup"><h3 class="guidePhaseHeading">${label("keyboardShortcuts")}</h3><dl class="shortcutList">`
      + shortcuts
        .map(
          ([keys, desc]) =>
            `<div class="shortcutRow"><dt><kbd class="kbd">${escapeHtml(keys)}</kbd></dt><dd>${label(desc)}</dd></div>`,
        )
        .join("")
      + `</dl></section>`;
    return (
      `<p class="alertDetail">${label("guideIntro")}</p>`
      + groups
        .map(
          (g) =>
            `<section class="guidePhaseGroup"><h3 class="guidePhaseHeading">${label(g.key)}</h3>`
            + g.items
              .map(
                ([name, example, description]) =>
                  `<div class="guideCard"><p class="alertDetail">${label(description)}</p><code class="commandPreview">${escapeHtml(example)}</code><div><button type="button" class="commandChip" data-action="copy-command" data-label="${name}" data-text="${escapeHtml(example)}">${label("copyLabel", { label: name })}</button></div></div>`,
              )
              .join("")
            + `</section>`,
        )
        .join("")
      + shortcutHtml
    );
  }

  const headerBadgeClasses: Record<string, string> = {
    danger: "badge badgeDanger",
    warning: "badge badgeWarning",
    active: "badge badgeActive",
  };
  const badgeCls = headerBadgeClasses[vm.headerBadge.tone] ?? "badge";
  let slotDirHtml = "";
  if (snap?.slotDir) {
    const ctxPath = `${snap.slotDir}/.context`;
    const hasContext = snap.artifacts.some((a) => a.path === ctxPath && a.exists);
    slotDirHtml = hasContext
      ? `<button type="button" class="stagePill slotLink" data-action="open-artifact" data-path="${escapeHtml(ctxPath)}" title="${escapeHtml(ctxPath)}">${escapeHtml(snap.slotDir)}</button>`
      : `<code class="artifactPath">${escapeHtml(snap.slotDir)}</code>`;
  }
  const bodyCls = `body${vm.layout === "split-column" ? " bodySplit" : ""}${vm.bodyPresence === "Inert" ? " bodyInert" : ""}`;
  const inactivePanels = (["context", "execute", "impl", "files"] as const)
    .filter((p) => p !== vm.viewPhase)
    .map(
      (p) => `<div id="${panelId(p)}" role="tabpanel" aria-labelledby="${tabId(p)}" hidden></div>`,
    )
    .join("");
  const modal =
    vm.guideModalPresence === "Foreground"
      ? `<dialog class="guideModal" aria-modal="true" aria-labelledby="${prefix}-guide-title" tabindex="-1" data-focus-target="guide-modal"><div class="modalHeader"><h2 id="${prefix}-guide-title" class="modalTitle">${label("commandGuide")}</h2><div class="modalActions"><kbd class="kbd" aria-hidden="true">Esc</kbd><button type="button" class="iconButton" data-action="close-guide" aria-label="${label("closeGuide")}">${glyphSpan("✕")}</button></div></div><p class="guideFeedback" data-copy-feedback role="status" aria-live="polite" aria-atomic="true"></p>${renderGuideBody()}</dialog>`
      : "";

  return `<section class="root" role="region" aria-label="${label("monitor")}" data-layout="${vm.layout}" data-live-phase="${vm.livePhase}" data-view-phase="${vm.viewPhase}" data-reduced-motion="${vm.reducedMotion ? "true" : "false"}">
  <header class="stickyHeader"${vm.guideModalPresence === "Foreground" ? " inert" : ""}>
    <div class="headerRow statusBar">
      <div class="headerBadges">
        ${snap && snap.stateTag !== "Idle" ? `<span class="${badgeCls}">${glyphSpan(vm.headerBadge.glyph)} ${escapeHtml(vm.headerBadge.label)}</span>` : ""}
        ${slotDirHtml}
        ${snap?.verificationTier ? `<span class="stagePill">${escapeHtml(snap.verificationTier)}</span>` : ""}
        ${snap && snap.worktreeStage !== "all" ? `<span class="stagePill">${label("worktree")}: ${escapeHtml(snap.worktreeStage)}</span>` : ""}
      </div>
      <button type="button" class="guideTrigger" data-action="open-guide" data-focus-target="guide-trigger" aria-keyshortcuts="?" aria-haspopup="dialog">${label("commandGuide")} <kbd class="kbd" aria-hidden="true">?</kbd></button>
    </div>
    ${renderPhaseRail()}
  </header>
  <div class="banners"${vm.guideModalPresence === "Foreground" ? " inert" : ""}>${renderBanners()}</div>
  <div id="${panelId(vm.viewPhase)}" role="tabpanel" aria-labelledby="${tabId(vm.viewPhase)}" tabindex="0" class="${bodyCls}"${vm.bodyPresence === "Inert" ? " inert" : ""}>${renderActiveWorkspace()}</div>
  ${inactivePanels}
  ${modal}
  <div class="liveRegion" aria-live="polite" aria-atomic="true" role="status">${vm.copyAnnouncement ? escapeHtml(vm.copyAnnouncement) : ""}</div>
</section>`;
}
