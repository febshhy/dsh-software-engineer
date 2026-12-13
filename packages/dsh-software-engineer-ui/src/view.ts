import { escapeHtml, VIEW_MESSAGES, type ViewTranslator } from "./messages.js";
import { renderLifecycleFlow, renderPipelineGraph, renderUnitDependencyGraph } from "./graph.js";
import type { ActiveTab, GateName, UiArtifactLink, UiAttemptView, WorkflowUiSnapshot } from "./core.js";
import type { UiViewModel } from "./viewmodel.js";

// Escaped, theme-aligned view markup. Browser accessibility needs live testing.

function glyphSpan(glyph: string): string {
  return `<span aria-hidden="true">${escapeHtml(glyph)}</span>`;
}

const WAVE_GROUP_KEYS = [
  "waveGroup0",
  "waveGroup1",
  "waveGroup2",
  "waveGroup3",
  "waveGroup4",
  "waveGroup5",
] as const;

// Helpers are scoped to a render, so parallel panels cannot share locale state.
export function renderOperatorPanelHtml(vm: UiViewModel, translate?: ViewTranslator, idPrefix = "se"): string {
  const prefix = escapeHtml(idPrefix);
  const message = (key: keyof typeof VIEW_MESSAGES.en, values: Readonly<Record<string, string | number>> = {}): string => {
    const fallback = VIEW_MESSAGES.en[key];
    const template = translate?.(key, fallback) || fallback;
    return template.replace(/\{(\w+)\}/g, (token, name: string) => Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : token);
  };
  const label = (key: keyof typeof VIEW_MESSAGES.en, values?: Readonly<Record<string, string | number>>): string => escapeHtml(message(key, values));

  function resolveGateEvidencePath(snap: WorkflowUiSnapshot, gate: GateName): string | undefined {
    for (let i = snap.attempts.length - 1; i >= 0; i -= 1) {
      const a = snap.attempts[i]!;
      if (a.invalidated || a.status !== "settled" || !a.outputFile) continue;
      if (a.role === gate || a.role.endsWith(`.${gate}`)) return a.outputFile;
    }
    return snap.artifacts.find((a) => a.path === "tests/EXECUTION.md" && a.exists)?.path;
  }

  function renderGateMatrix(snap: WorkflowUiSnapshot): string {
    if (snap.requiredGates.length === 0) return "";
    const items = snap.requiredGates.map((gate: GateName) => {
      const passed = snap.passedGates.includes(gate);
      const failed = snap.failureSummary.lastFailedGate === gate;
      const glyph = passed ? "✓" : failed ? "✕" : "○";
      const status = passed ? "PASS" : failed ? "FAIL" : "PENDING";
      const cls = passed ? "badge badgeSuccess" : failed ? "badge badgeDanger" : "badge";
      const evidencePath = passed || failed ? resolveGateEvidencePath(snap, gate) : undefined;
      if (evidencePath) {
        return `<button type="button" class="${cls} gateButton" role="listitem" data-gate="${escapeHtml(gate)}" data-status="${status}" data-action="open-artifact" data-path="${escapeHtml(evidencePath)}" aria-label="${label("openGateEvidence", { gate, path: evidencePath })}" title="${escapeHtml(evidencePath)}">${glyphSpan(glyph)} ${escapeHtml(gate)} ${status}</button>`;
      }
      return `<span class="${cls}" role="listitem" data-gate="${escapeHtml(gate)}" data-status="${status}">${glyphSpan(glyph)} ${escapeHtml(gate)} ${status}</span>`;
    });
    return `<section class="panelCard" aria-label="${label("unitGates")}"><div class="sectionHeader"><h3 class="sectionTitle">${label("unitGates")}</h3><span class="sectionMeta">${snap.passedGates.length}/${snap.requiredGates.length}</span></div><div class="gateMatrix" role="list" aria-label="${label("unitGates")}">${items.join("")}</div></section>`;
  }

  function renderWorkerRow(a: UiAttemptView): string {
    const isPass = a.verdict ? a.verdict === "PASS" : a.result === "done";
    const isFail = a.verdict ? a.verdict === "FAIL" : a.result === "failed";
    const glyph = a.status === "running" ? "◐" : a.status === "reserved" ? "○" : isPass ? "✓" : isFail ? "✕" : "•";
    const statusLabel = a.verdict ?? a.result ?? a.status;
    const statusCls = isPass ? "badge badgeSuccess" : a.status === "running" ? "badge badgeActive" : isFail ? "badge badgeDanger" : "badge";
    const routeText = a.provider && a.model ? `${a.provider}/${a.model}${a.effort ? ` · ${a.effort}` : ""}` : "";
    const route = routeText ? `<span class="routePill" title="${escapeHtml(routeText)}">${escapeHtml(routeText)}</span>` : "";
    const contentBadge = a.contentVerdict && a.contentVerdict !== statusLabel
      ? `<span class="routePill">${escapeHtml(a.contentVerdict)}</span>`
      : "";
    const invalidated = a.invalidated ? `<span class="badge badgeWarning">${label("invalidated")}</span>` : "";
    const openBtn = a.outputFile
      ? `<button type="button" class="commandChip workerAction" data-action="open-artifact" data-path="${escapeHtml(a.outputFile)}" aria-label="${label("openOutput", { path: a.outputFile })}">${label("open")}</button>`
      : "";
    return `<li class="workerRow"><div class="bandRow"><span>${glyphSpan(glyph)} <strong>${escapeHtml(a.nodeId)}</strong> <code>${escapeHtml(a.role)}</code></span><span class="${statusCls}">${escapeHtml(statusLabel)}</span></div><div class="workerMeta">${route}${contentBadge}${invalidated}${openBtn}</div></li>`;
  }

  function renderWorkersSection(attempts: readonly UiAttemptView[]): string {
    if (attempts.length === 0) return "";
    const inFlight = attempts.filter((a) => a.status === "running" || a.status === "reserved");
    const settled = attempts.filter((a) => a.status !== "running" && a.status !== "reserved").slice(-8);
    const visible = [...inFlight, ...settled].slice(0, 12);
    const activeRows = inFlight.map(renderWorkerRow).join("");
    const history = visible.filter((a) => a.status !== "running" && a.status !== "reserved");
    return `<section class="accordionCard" aria-labelledby="${prefix}-workers-heading"><div class="sectionHeader"><h3 id="${prefix}-workers-heading" class="sectionTitle">${label("workers")}</h3><span class="sectionMeta">${label("workerCounts", { active: inFlight.length, total: attempts.length })}</span></div>${activeRows ? `<ul class="accordionList">${activeRows}</ul>` : `<p class="sectionHint">${label("noWorkers")}</p>`}${history.length ? `<details class="workerHistory"><summary data-focus-key="worker-history">${label("recentResults", { shown: history.length, total: attempts.length - inFlight.length })}</summary><ul class="accordionList">${history.map(renderWorkerRow).join("")}</ul></details>` : ""}</section>`;
  }

  function renderRunSummary(vm: UiViewModel, showingStatus: boolean): string {
    if (vm.remote.tag !== "Ready") return "";
    const snap = vm.remote.snapshot;
    const completed = snap.bands.filter((b) => b.completed).length;
    const active = snap.attempts.filter((a) => a.status === "running" || a.status === "reserved").length;
    const frCount = snap.handoffSummary?.frCoverage.length ?? 0;
    const invCount = snap.handoffSummary?.verifiedInvariants.length ?? 0;
    const updatedCount = snap.lastSignOffRewindAtMs !== undefined
      ? snap.artifacts.filter((a) => a.mtimeMs !== undefined && a.mtimeMs > snap.lastSignOffRewindAtMs!).length
      : 0;
    return `<section class="summaryCard graphSpanFull" aria-label="${label("runSummary")}"><div class="summaryTop"><p class="summaryTitle">${escapeHtml(snap.slotDir ?? message("currentWorkflow"))}</p><div class="summaryMetrics"><span class="metricPill">${label("activeWorkers", { count: active })}</span>${snap.bands.length ? `<span class="metricPill">${label("bandsComplete", { done: completed, total: snap.bands.length })}</span>` : ""}${snap.requiredGates.length ? `<span class="metricPill">${label("gatesPassed", { done: snap.passedGates.length, total: snap.requiredGates.length })}</span>` : ""}${frCount > 0 ? `<span class="metricPill">${label("frCoverageCount", { count: frCount })}</span>` : ""}${invCount > 0 ? `<span class="metricPill">${label("invariantCount", { count: invCount })}</span>` : ""}${updatedCount > 0 ? `<span class="metricPill" data-updated-count="${updatedCount}">${label("updatedFilesBanner", { count: updatedCount })}</span>` : ""}</div></div>${snap.bands.length ? `<progress max="${snap.bands.length}" value="${completed}" aria-label="${label("completedBands")}">${completed}/${snap.bands.length}</progress>` : ""}${showingStatus && vm.alertBanner ? "" : `<p class="alertDetail">${escapeHtml(vm.alertBanner?.detail ?? (snap.stateTag === "Idle" ? message("choosePhase") : message("monitoring")))}</p>`}</section>`;
  }

  function renderLoadingSkeleton(): string {
    return `<section class="skeletonCard graphSpanFull" aria-busy="true" role="status"><p class="srOnly">${label("loading")}</p><div class="skeletonLine skeletonTitle"></div><div class="skeletonMetaRow"><span class="skeletonPill"></span><span class="skeletonPill"></span></div><div class="skeletonGraphBox"></div><div class="skeletonLine skeletonBody"></div><p class="alertDetail">${label("loading")}</p></section>`;
  }

  function renderArtifactButton(a: UiArtifactLink, rewindAtMs?: number): string {
    const waveTag = a.wave !== undefined ? `W${a.wave} · ${a.kind}` : a.kind;
    const updated = rewindAtMs !== undefined && a.mtimeMs !== undefined && a.mtimeMs > rewindAtMs;
    const updatedTag = updated ? `<span class="badge badgeActive" data-updated-since-signoff="true">${label("updatedSinceSignOff")}</span>` : "";
    return `<button type="button" class="artifactButton" data-action="open-artifact" data-path="${escapeHtml(a.path)}"${a.exists ? "" : " disabled"}><div class="artifactTop"><span class="artifactLabel">${escapeHtml(a.label)}</span><span class="artifactTags">${updatedTag}<span class="kindTag">${escapeHtml(waveTag)}</span></span></div><code class="artifactPath" title="${escapeHtml(a.path)}">${escapeHtml(a.path)}</code></button>`;
  }

  function renderArtifactsList(artifacts: readonly UiArtifactLink[], groupByWave: boolean, rewindAtMs?: number): string {
    if (artifacts.length === 0) {
      return `<section class="emptyState graphSpanFull"><p class="alertDetail">${label("noArtifacts")}</p></section>`;
    }
    const hasWaves = groupByWave && artifacts.some((a) => a.wave !== undefined);
    if (!hasWaves) {
      return artifacts.map((a) => renderArtifactButton(a, rewindAtMs)).join("");
    }
    const buckets = new Map<number | "other", UiArtifactLink[]>();
    for (const a of artifacts) {
      const key = a.wave !== undefined && a.wave >= 0 && a.wave <= 5 ? a.wave : "other";
      const list = buckets.get(key) ?? [];
      list.push(a);
      buckets.set(key, list);
    }
    const order: ReadonlyArray<number | "other"> = [0, 1, 2, 3, 4, 5, "other"];
    const sections: string[] = [];
    for (const key of order) {
      const items = buckets.get(key);
      if (!items || items.length === 0) continue;
      const heading = key === "other" ? label("waveGroupOther") : label(WAVE_GROUP_KEYS[key]!);
      sections.push(
        `<section class="panelCard graphSpanFull" data-wave-group="${String(key)}"><div class="sectionHeader"><h3 class="sectionTitle">${heading}</h3><span class="sectionMeta">${items.length}</span></div>${items.map((a) => renderArtifactButton(a, rewindAtMs)).join("")}</section>`
      );
    }
    return sections.join("");
  }

  function renderPhaseBody(vm: UiViewModel, phase: "Context" | "Execute" | "Impl"): string {
    const snap = vm.remote.tag === "Ready" ? vm.remote.snapshot : null;
    const slot = snap?.slotDir?.replace(/^\.wave\//, "") ?? "<slot>";
    const handoffName = snap?.handoffFile ?? snap?.artifacts.find((a) => a.kind === "handoff" && a.exists)?.path.split("/").at(-1) ?? ".01.impl";
    const config = {
      Context: {
        title: message("prepareContext"),
        detail: message("contextDetail"),
        command: `CONTEXT ${slot}`,
        filter: (a: UiArtifactLink) => a.wave === 0 || a.kind === "context",
        stage: "context" as const,
        headingKey: "contextReferences" as const,
      },
      Execute: {
        title: message("designReview"),
        detail: message("executeDetail"),
        command: `EXECUTE ${slot}`,
        filter: (a: UiArtifactLink) =>
          (a.wave !== undefined ? a.wave >= 1 && a.wave <= 3 : a.kind === "design" || a.kind === "proof" || a.kind === "review" || a.kind === "adr"),
        stage: "trigger" as const,
        headingKey: "designEvidence" as const,
      },
      Impl: {
        title: message("implementVerify"),
        detail: message("implDetail"),
        command: `IMPL ${slot} ${handoffName}`,
        filter: (a: UiArtifactLink) => a.kind === "handoff" || a.wave === 4 || a.wave === 5,
        stage: "impl" as const,
        headingKey: "handoffsVerification" as const,
      },
    }[phase];
    const relevant = snap?.artifacts.filter(config.filter) ?? [];
    const requirement = snap && snap.worktreeStage !== "all" && snap.worktreeStage !== config.stage
      ? `<p class="alertDetail">${label("phaseRequirement", { stage: config.stage })}</p>` : "";
    const intro = `<section class="phaseCard graphSpanFull"><h2 class="phaseTitle">${escapeHtml(config.title)}</h2><p class="alertDetail">${escapeHtml(config.detail)}</p>${requirement}<code class="commandPreview">${escapeHtml(config.command)}</code><div class="phaseActions"><button type="button" class="commandChip commandChipPrimary" data-action="copy-command" data-label="${phase}" data-text="${escapeHtml(config.command)}">${label("copyPhaseCommand", { phase: phase === "Impl" ? "IMPL" : phase.toUpperCase() })}</button></div><p class="alertDetail">${label(slot === "<slot>" ? "pastePlaceholder" : "pasteCommand")}</p></section>`;
    const filesHeading = `<h3 class="sectionTitle graphSpanFull">${label(config.headingKey)}</h3>`;
    const filesBody = relevant.length
      ? renderArtifactsList(relevant, true, snap?.lastSignOffRewindAtMs)
      : `<p class="alertDetail graphSpanFull">${label(snap ? "noPhaseFiles" : "awaitingFiles")}</p>`;
    if (showingStatus) return renderStatusBody(vm) + filesHeading + filesBody;
    return intro + (vm.remote.tag === "Failed" || vm.remote.tag === "Loading" ? renderStatusBody(vm) : "") + filesHeading + filesBody;
  }

  function renderStatusBody(vm: UiViewModel): string {
    if (vm.remote.tag === "Loading") {
      return renderLoadingSkeleton();
    }
    if (vm.remote.tag === "Empty") {
      return `${renderLifecycleFlow(vm.activeTab, null, message)}<section class="emptyState graphSpanFull"><p class="alertDetail">${label("empty")}</p></section>`;
    }
    if (vm.remote.tag === "Failed") {
      return `<section class="alert alertDanger graphSpanFull" role="alert"><p class="alertTitle">${glyphSpan("✕")} ${label("connectionError")}</p><p class="alertDetail">${escapeHtml(vm.remote.reason)}</p>${
        vm.remote.canRetry ? `<div><button type="button" class="retryButton" data-action="retry-fetch">${label("retry")}</button></div>` : ""
      }</section>`;
    }
    const snap = vm.remote.snapshot;
    const parts: string[] = [];
    if (vm.alertBanner) {
      const cls = vm.alertBanner.tone === "danger" ? "alert alertDanger graphSpanFull" : vm.alertBanner.tone === "warning" ? "alert alertWarning graphSpanFull" : "alert graphSpanFull";
      parts.push(`<div class="${cls}" role="status"><p class="alertTitle">${glyphSpan(vm.alertBanner.glyph)} ${escapeHtml(vm.alertBanner.title)}</p><p class="alertDetail">${escapeHtml(vm.alertBanner.detail)}</p></div>`);
    }
    if (snap.stateTag === "Idle") {
      parts.push(renderLifecycleFlow(vm.activeTab, snap.stateTag, message));
    }
    if (snap.stateTag === "Impl" || snap.stateTag === "Migration") {
      if (snap.handoffUnits.length > 0) {
        const selectedUnit = vm.selection.tag === "Unit" ? vm.selection.unitId : snap.unitId;
        const unitGraph = renderUnitDependencyGraph(snap, selectedUnit, message, prefix);
        parts.push(unitGraph.html);
        const unit = snap.handoffUnits.find((u) => u.id === selectedUnit);
        if (unit) {
          const downstreamLine = unitGraph.downstreamIds.length > 0
            ? `<p class="alertDetail">${label("downstreamDeps")}: ${escapeHtml(unitGraph.downstreamIds.join(", "))}</p>`
            : "";
          parts.push(`<section class="inspectorCard"><h3 class="inspectorTitle">${label("unit", { id: unit.id })}</h3><p class="alertDetail">${label("dependencies")}: ${escapeHtml(unit.dependsOn.join(", ") || message("none"))}</p>${downstreamLine}<p class="alertDetail">${label("requiredGates")}: ${escapeHtml(unit.requiredGates.join(", ") || message("unspecified"))}</p><p class="alertDetail">${label("writePaths")}: ${escapeHtml(unit.writePaths.join(", ") || message("unspecified"))}</p></section>`);
        }
      }
      if (vm.selection.tag !== "Unit" || vm.selection.unitId === snap.unitId) parts.push(renderGateMatrix(snap));
      else parts.push(`<p class="alertDetail">${label("otherUnit", { unit: snap.unitId ?? message("activeUnit") })}</p>`);
    } else if (snap.bands.length > 0) {
      parts.push(renderPipelineGraph(snap, vm.selection, message, prefix, renderWorkerRow));
    }
    if (snap.attempts.length > 0) {
      parts.push(renderWorkersSection(snap.attempts));
    }
    if (snap.activeScopes.length > 0) {
      const expanded = vm.locksDrawer === "Expanded";
      const lockPanelId = `${prefix}-active-locks-panel`;
      const lockRows = expanded
        ? snap.activeScopes.map((l) => `<li class="bandRow"><code>${escapeHtml(l.role)}</code><span class="artifactPath">${escapeHtml(l.scope)}</span></li>`).join("")
        : "";
      parts.push(
        `<section class="accordionCard"><button type="button" class="accordionTrigger" data-action="toggle-locks" aria-expanded="${expanded ? "true" : "false"}" aria-controls="${lockPanelId}"><span>${label("activeLocks")} (${snap.activeScopes.length})</span>${glyphSpan(expanded ? "▾" : "▸")}</button>${expanded ? `<ul id="${lockPanelId}" class="accordionList">${lockRows}</ul>` : ""}</section>`
      );
    }
    return parts.join("");
  }

  function renderArtifactsBody(vm: UiViewModel): string {
    if (vm.remote.tag === "Loading" || vm.remote.tag === "Failed") return renderStatusBody(vm);
    const snap = vm.remote.tag === "Ready" ? vm.remote.snapshot : null;
    return renderArtifactsList(snap?.artifacts ?? [], true, snap?.lastSignOffRewindAtMs);
  }

  function renderGuideBody(): string {
    const commands = [
      ["CONTEXT <slot>", message("guideContext")],
      ["EXECUTE <slot>", message("guideExecute")],
      ["GO", message("guideSignoff")],
      ["REVISE <feedback>", message("guideSignoff")],
      ["IMPL <slot> .01.impl", message("guideImpl")],
      ["MIGRATE <slot>", message("guideMigrate")],
    ] as const;
    return commands
      .map(
        ([cmd, desc]) =>
          `<div class="guideCard"><code class="commandPreview">${escapeHtml(cmd)}</code><div><button type="button" class="commandChip" data-action="copy-command" data-label="${escapeHtml(cmd)}" data-text="${escapeHtml(cmd)}">${label("copyLabel", { label: cmd })}</button></div><p class="alertDetail">${escapeHtml(desc)}</p></div>`
      )
      .join("");
  }

  function tabId(tab: ActiveTab): string {
    return `${prefix}-tab-${tab.toLowerCase()}`;
  }

  function panelIdForTab(tab: ActiveTab): string {
    return `${prefix}-tabpanel-${tab.toLowerCase()}`;
  }

  const badgeCls =
    vm.headerBadge.tone === "danger"
      ? "badge badgeDanger"
      : vm.headerBadge.tone === "warning"
        ? "badge badgeWarning"
        : vm.headerBadge.tone === "active"
          ? "badge badgeActive"
          : "badge";
  const evidence = vm.alertBanner?.actionArtifactPath
    ? `<button type="button" class="commandChip" data-focus-key="signoff-evidence" data-action="open-artifact" data-path="${escapeHtml(vm.alertBanner.actionArtifactPath)}">${label("inspectEvidence")}</button>`
    : vm.remote.tag === "Ready" && vm.remote.snapshot.stateTag === "WaitingSignOff"
      ? `<span class="sectionMeta">${label("evidenceUnavailable")}</span>` : "";
  const chips = vm.commandStrip
    .map(
      (c) =>
        `<button type="button" class="commandChip${c.emphasis === "primary" ? " commandChipPrimary" : ""}" data-action="copy-command" data-label="${escapeHtml(c.label)}" data-text="${escapeHtml(c.command)}" aria-label="${label("copyCommand", { command: c.command })}">${label("copyLabel", { label: c.label })}</button>`
    )
    .join("");
  const tabLabels: Record<ActiveTab, string> = { Context: message("context"), Execute: message("execute"), Impl: message("impl"), Status: message("overview"), Artifacts: message("files") };
  const tabs = (["Context", "Execute", "Impl", "Status", "Artifacts"] as const)
    .map((tab) => {
      const selected = vm.activeTab === tab;
      return `<button type="button" role="tab" id="${tabId(tab)}" aria-controls="${panelIdForTab(tab)}" tabindex="${selected ? "0" : "-1"}" class="tabButton${selected ? " tabButtonActive" : ""}" aria-selected="${selected ? "true" : "false"}" data-action="select-tab" data-tab="${tab}">${escapeHtml(tabLabels[tab])}</button>`;
    })
    .join("");
  const state = vm.remote.tag === "Ready" ? vm.remote.snapshot.stateTag : null;
  const showingStatus = vm.activeTab === "Status"
    || (vm.activeTab === "Impl" && (state === "Impl" || state === "Migration"))
    || (vm.activeTab === "Execute" && (state === "Pipeline" || state === "WaitingSignOff"));
  const activeContent =
    vm.activeTab === "Status"
      ? renderStatusBody(vm)
      : vm.activeTab === "Artifacts"
        ? renderArtifactsBody(vm)
        : renderPhaseBody(vm, vm.activeTab);
  const showSummary = vm.activeTab !== "Artifacts";
  const bodyCls = `body${vm.layout === "split-column" ? " bodySplit" : ""}${vm.bodyPresence === "Inert" ? " bodyInert" : ""}`;
  const connectionLabel = vm.remote.tag === "Loading" ? message("connecting") : vm.remote.tag === "Failed" ? message("disconnected") : vm.remote.tag === "Empty" ? message("noActiveRun") : vm.freshnessBanner ? message("reconnecting") : message("connected");
  const modal =
    vm.guideModalPresence === "Foreground"
      ? `<dialog class="guideModal" aria-modal="true" aria-labelledby="${prefix}-guide-title" tabindex="-1" data-focus-target="guide-modal"><div class="modalHeader"><h2 id="${prefix}-guide-title" class="modalTitle">${label("commandGuide")}</h2><div class="modalActions"><kbd class="kbd" aria-hidden="true">Esc</kbd><button type="button" class="iconButton" data-action="close-guide" aria-label="${label("closeGuide")}">${glyphSpan("✕")}</button></div></div><p class="guideFeedback" data-copy-feedback role="status" aria-live="polite" aria-atomic="true"></p>${renderGuideBody()}</dialog>`
      : "";
  return `<section class="root" role="region" aria-label="${label("monitor")}" data-layout="${vm.layout}" data-reduced-motion="${vm.reducedMotion ? "true" : "false"}">
  <header class="stickyHeader"${vm.guideModalPresence === "Foreground" ? " inert" : ""}>
    <div class="headerRow">
      <div class="headerBadges">
        <span class="${badgeCls}">${glyphSpan(vm.headerBadge.glyph)} ${escapeHtml(vm.remote.tag === "Ready" ? vm.headerBadge.label : connectionLabel)}</span>
        ${vm.remote.tag === "Ready" ? `<span class="sectionMeta">${escapeHtml(connectionLabel)}</span>` : ""}
        ${vm.remote.tag === "Ready" ? `<span class="stagePill">${label("worktree")}: ${escapeHtml(vm.remote.snapshot.worktreeStage)}</span>` : ""}
        <p class="monitorHint">${label("readOnly")}</p>
      </div>
      <button type="button" class="iconButton" data-action="open-guide" data-focus-target="guide-trigger" aria-label="${label("openGuide")}" aria-haspopup="dialog">?</button>
    </div>
    ${vm.remote.tag === "Ready" && vm.remote.snapshot.stateTag !== "Idle" ? `<div class="commandStrip" role="group" aria-label="${label("contextualCommands")}">${evidence}${chips}</div>` : ""}
  </header>
  <nav class="tabBar" role="tablist" aria-label="${label("operatorViews")}"${vm.guideModalPresence === "Foreground" ? " inert" : ""}>${tabs}</nav>
  <main id="${panelIdForTab(vm.activeTab)}" role="tabpanel" aria-labelledby="${tabId(vm.activeTab)}" tabindex="0" class="${bodyCls}"${vm.bodyPresence === "Inert" ? " inert" : ""}>${vm.freshnessBanner ? `<div class="alert alertWarning graphSpanFull" role="status"><div class="staleRow"><p class="alertTitle">${glyphSpan("▲")} ${escapeHtml(vm.freshnessBanner)}</p><button type="button" class="retryButton" data-action="retry-fetch">${label("refresh")}</button></div><p class="alertDetail">${label("staleDetail")}</p></div>` : ""}${showSummary ? renderRunSummary(vm, showingStatus) : ""}${activeContent}</main>
  ${modal}
  <div class="liveRegion" aria-live="polite" aria-atomic="true" role="status">${vm.copyAnnouncement ? escapeHtml(vm.copyAnnouncement) : ""}</div>
</section>`;
}
