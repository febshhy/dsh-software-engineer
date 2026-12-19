import { escapeHtml, VIEW_MESSAGES, type ViewTranslator } from "./messages.js";
import { renderPipelineGraph, renderUnitDependencyGraph } from "./graph.js";
import { renderContextMachines } from "./context.render.js";
import { renderProtocolVisualizer } from "./protocol.js";
import { renderArchitectureDiagram, renderTimelineAndTelemetry, renderTraceabilityDiagram, renderWaveInsightsSection } from "./diagrams.js";
import type { ActiveTab, GateName, UiAdrDigest, UiArtifactLink, UiAttemptView, UiInvariantView, UiWaveTask, WorkflowUiSnapshot } from "./core.js";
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
        return `<button type="button" class="${cls} gateButton" data-gate="${escapeHtml(gate)}" data-status="${status}" data-action="open-artifact" data-path="${escapeHtml(evidencePath)}" aria-label="${label("openGateEvidence", { gate, path: evidencePath })} · ${status}" title="${escapeHtml(evidencePath)}">${glyphSpan(glyph)} ${escapeHtml(gate)} ${status}</button>`;
      }
      return `<span class="${cls}" data-gate="${escapeHtml(gate)}" data-status="${status}">${glyphSpan(glyph)} ${escapeHtml(gate)} ${status}</span>`;
    });
    return `<section class="panelCard panelFocal" aria-label="${label("unitGates")}"><div class="sectionHeader"><h3 class="sectionTitle">${label("unitGates")}</h3><span class="sectionMeta">${snap.passedGates.length}/${snap.requiredGates.length}</span></div><div class="gateMatrix" role="group" aria-label="${label("unitGates")}">${items.join("")}</div></section>`;
  }

  function renderWorkerRow(a: UiAttemptView): string {
    const isPass = a.verdict ? a.verdict === "PASS" : a.result === "done";
    const isFail = a.verdict ? a.verdict === "FAIL" : a.result === "failed";
    const glyph = a.status === "running" ? "◐" : a.status === "reserved" ? "○" : isPass ? "✓" : isFail ? "✕" : "•";
    const statusLabel = a.verdict ?? a.result ?? a.status;
    const statusCls = isPass ? "badge badgeSuccess" : a.status === "running" ? "badge badgeActive" : isFail ? "badge badgeDanger" : "badge";
    const routeText = a.provider && a.model ? `${a.provider}/${a.model}${a.effort ? ` · ${a.effort}` : ""}` : "";
    const route = routeText ? `<span class="routePill" title="${escapeHtml(routeText)}">${escapeHtml(routeText)}</span>` : "";
    const scopePill = (a.status === "running" || a.status === "reserved") && a.writeScope
      ? `<span class="routePill" title="${escapeHtml(a.writeScope)}">${escapeHtml(a.writeScope)}</span>`
      : "";
    const contentBadge = a.contentVerdict && a.contentVerdict !== statusLabel
      ? `<span class="routePill">${escapeHtml(a.contentVerdict)}</span>`
      : "";
    const invalidated = a.invalidated ? `<span class="badge badgeWarning">${label("invalidated")}</span>` : "";
    const openBtn = a.outputFile
      ? `<button type="button" class="commandChip workerAction" data-action="open-artifact" data-path="${escapeHtml(a.outputFile)}" aria-label="${label("openOutput", { path: a.outputFile })}">${label("open")}</button>`
      : "";
    const summaryLine = a.summary
      ? `<div class="sectionMeta"><code>${escapeHtml(a.summary)}</code></div>`
      : "";
    return `<li class="workerRow"><div class="bandRow"><span>${glyphSpan(glyph)} <strong>${escapeHtml(a.nodeId)}</strong> <code>${escapeHtml(a.role)}</code></span><span class="${statusCls}">${escapeHtml(statusLabel)}</span></div><div class="workerMeta">${scopePill}${route}${contentBadge}${invalidated}${openBtn}</div>${summaryLine}</li>`;
  }

  function renderWorkersSection(attempts: readonly UiAttemptView[]): string {
    if (attempts.length === 0) return "";
    const inFlight = attempts.filter((a) => a.status === "running" || a.status === "reserved");
    const settled = attempts.filter((a) => a.status !== "running" && a.status !== "reserved");
    const currentSettled = settled.filter((a) => !a.invalidated).slice(-8).reverse();
    const priorSettled = settled.filter((a) => a.invalidated).slice(-8).reverse();
    const activeRows = inFlight.map(renderWorkerRow).join("");
    const currentTotal = settled.filter((a) => !a.invalidated).length;
    const priorTotal = settled.filter((a) => a.invalidated).length;
    const currentDetails = currentSettled.length
      ? `<details class="workerHistory"><summary data-focus-key="worker-history">${label("recentResults", { shown: currentSettled.length, total: currentTotal })}</summary><ul class="accordionList">${currentSettled.map(renderWorkerRow).join("")}</ul></details>`
      : "";
    const priorDetails = priorSettled.length
      ? `<details class="workerHistory workerHistoryDimmed"><summary data-focus-key="worker-history-prior">${label("priorRevisionAttempts", { count: priorTotal })}</summary><ul class="accordionList">${priorSettled.map(renderWorkerRow).join("")}</ul></details>`
      : "";
    return `<section class="accordionCard" aria-labelledby="${prefix}-workers-heading"><div class="sectionHeader"><h3 id="${prefix}-workers-heading" class="sectionTitle">${label("workers")}</h3><span class="sectionMeta">${label("workerCounts", { active: inFlight.length, total: attempts.length })}</span></div>${activeRows ? `<ul class="accordionList">${activeRows}</ul>` : ""}${currentDetails}${priorDetails}</section>`;
  }

  function renderInvariantsMatrix(invariants: readonly UiInvariantView[]): string {
    if (invariants.length === 0) return "";
    const proved = invariants.filter((i) => i.status === "PROVED").length;
    const items = invariants.map((inv) => {
      const cls = inv.status === "PROVED" ? "badge badgeSuccess" : inv.status === "FAILED" ? "badge badgeDanger" : "badge";
      const glyph = inv.status === "PROVED" ? "✓" : inv.status === "FAILED" ? "✕" : "○";
      const meta = [inv.appSurface ? "App↔Surface" : "", inv.tool ?? "", inv.versions && inv.versions.length > 1 ? `${inv.versions.length}v` : ""].filter(Boolean).join(" · ");
      const title = inv.statement ? `${inv.path} — ${inv.statement}` : inv.path;
      return `<button type="button" class="${cls} gateButton" data-action="open-artifact" data-path="${escapeHtml(inv.path)}" title="${escapeHtml(title)}">${glyphSpan(glyph)} ${escapeHtml(inv.id)} ${escapeHtml(inv.version)} · ${escapeHtml(inv.status)}${meta ? ` (${escapeHtml(meta)})` : ""}</button>`;
    }).join("");
    return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-invariants-title"><div class="sectionHeader"><h3 id="${prefix}-invariants-title" class="sectionTitle">${label("invariantMatrix")}</h3><span class="sectionMeta">${proved}/${invariants.length}</span></div><div class="gateMatrix">${items}</div></section>`;
  }

  function renderAdrDigest(adrs: readonly UiAdrDigest[]): string {
    if (adrs.length === 0) return "";
    const items = adrs.map((adr) => {
      const statusPill = adr.status ? `<span class="stagePill">${escapeHtml(adr.status)}</span>` : "";
      const metaParts = [adr.date, adr.scope, adr.refs?.length ? `Refs: ${adr.refs.join(", ")}` : undefined].filter(Boolean).join(" · ");
      const metaLine = metaParts ? `<code class="artifactPath">${escapeHtml(metaParts)}</code>` : "";
      return `<button type="button" class="artifactButton" data-action="open-artifact" data-path="${escapeHtml(adr.path)}"><div class="artifactTop"><span class="artifactLabel">${escapeHtml(adr.id)} · ${escapeHtml(adr.title)}</span>${statusPill}</div>${metaLine}</button>`;
    }).join("");
    return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-adrs-title"><div class="sectionHeader"><h3 id="${prefix}-adrs-title" class="sectionTitle">${label("adrDigest")}</h3><span class="sectionMeta">${adrs.length}</span></div><div class="adrList">${items}</div></section>`;
  }

  function renderWriteScopeMap(snap: WorkflowUiSnapshot): string {
    const unitsWithPaths = snap.handoffUnits.filter((u) => u.writePaths.length > 0);
    if (unitsWithPaths.length === 0 && snap.activeScopes.length === 0) return "";
    const lockedScopes = new Set(snap.activeScopes.map((s) => s.scope));
    const rows = unitsWithPaths.map((u) => {
      const paths = u.writePaths.map((p) => {
        const isLocked = lockedScopes.has(p) || snap.activeScopes.some((s) => p.startsWith(s.scope) || s.scope.startsWith(p));
        const lockTag = isLocked ? ` <span class="badge badgeWarning">${label("locked")}</span>` : "";
        const isFile = !p.endsWith("/") && !/[*?[\]{}]/.test(p);
        const pill = isFile
          ? `<button type="button" class="routePill scopeFileButton" data-action="open-artifact" data-path="${escapeHtml(p)}" title="${escapeHtml(p)}">${escapeHtml(p)}</button>`
          : `<code class="routePill">${escapeHtml(p)}</code>`;
        return `${pill}${lockTag}`;
      }).join("");
      return `<div class="scopeRow"><strong class="scopeUnitId">${escapeHtml(u.id)}</strong><div class="scopePaths">${paths}</div></div>`;
    }).join("");
    return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-scopes-title"><div class="sectionHeader"><h3 id="${prefix}-scopes-title" class="sectionTitle">${label("writeScopeMap")}</h3><span class="sectionMeta">${unitsWithPaths.length}</span></div><div class="scopeList">${rows}</div></section>`;
  }

  function renderLoadingSkeleton(): string {
    return `<section class="skeletonCard graphSpanFull" aria-busy="true" role="status"><p class="srOnly">${label("loading")}</p><div class="skeletonLine skeletonTitle"></div><div class="skeletonMetaRow"><span class="skeletonPill"></span><span class="skeletonPill"></span></div><div class="skeletonGraphBox"></div><div class="skeletonLine skeletonBody"></div><p class="alertDetail">${label("loading")}</p></section>`;
  }

  function renderArtifactButton(a: UiArtifactLink, rewindAtMs?: number): string {
    const updated = rewindAtMs !== undefined && a.mtimeMs !== undefined && a.mtimeMs > rewindAtMs;
    const updatedTag = updated ? `<span class="badge badgeActive" data-updated-since-signoff="true">${label("updatedSinceSignOff")}</span>` : "";
    return `<button type="button" class="artifactButton" data-action="open-artifact" data-path="${escapeHtml(a.path)}"${a.exists ? "" : " disabled"}><span class="artifactLabel">${escapeHtml(a.label)}</span>${a.exists ? "" : `<span class="sectionMeta">${label("unavailable")}</span>`}${updatedTag}<code class="artifactPath" title="${escapeHtml(a.path)}">${escapeHtml(a.path)}</code></button>`;
  }

  function renderArtifactsList(artifacts: readonly UiArtifactLink[], rewindAtMs?: number): string {
    if (artifacts.length === 0) {
      return `<section class="emptyState graphSpanFull"><p class="alertDetail">${label("noArtifacts")}</p></section>`;
    }
    const updatedCount = rewindAtMs === undefined ? 0 : artifacts.filter(a => a.mtimeMs !== undefined && a.mtimeMs > rewindAtMs).length;
    const updated = updatedCount ? `<span class="sectionMeta" data-updated-count="${updatedCount}">${label("updatedFilesBanner", { count: updatedCount })}</span>` : "";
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
        `<details open class="panelCard graphSpanFull" data-wave-group="${key}"><summary data-focus-key="files-${key}">${heading}</summary>${items.map((a) => renderArtifactButton(a, rewindAtMs)).join("")}</details>`
      );
    }
    return `<input type="search" class="fileFilter graphSpanFull" data-file-filter data-focus-key="file-filter" aria-label="${label("filterFiles")}" placeholder="${label("filterFiles")}">${updated}${sections.join("")}<p class="alertDetail graphSpanFull" role="status" data-no-matches hidden>${label("noMatches")}</p>`;
  }

  function renderWaveTasksSection(tasks: readonly UiWaveTask[]): string {
    const cards = tasks.map((task) => {
      const counts = [
        label("taskFilesCount", { count: task.artifactCount }),
        task.unitCount !== undefined ? label("taskUnitsCount", { count: task.unitCount }) : null,
      ].filter(Boolean).join(" · ");
      const stageCls = task.stage === "Handoff" || task.stage === "Implementing"
        ? "badge badgeActive"
        : task.stage === "Review"
          ? "badge badgeWarning"
          : "badge";
      const actions: string[] = [];
      if (task.hasContext) {
        const p = `${task.slotDir}/.context`;
        actions.push(`<button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(p)}" title="${escapeHtml(p)}">.context</button>`);
      }
      if (task.hasReview) {
        const p = `${task.slotDir}/REVIEW.md`;
        actions.push(`<button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(p)}" title="${escapeHtml(p)}">REVIEW.md</button>`);
      }
      if (task.handoffFiles.length > 0) {
        const latest = task.handoffFiles[task.handoffFiles.length - 1]!;
        const p = `${task.slotDir}/${latest}`;
        actions.push(`<button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(p)}" title="${escapeHtml(p)}">${escapeHtml(latest)}</button>`);
      }
      const actionsHtml = actions.length > 0 ? `<div class="taskCardActions">${actions.join("")}</div>` : "";
      const hasContextDiagram = (task.examples && task.examples.length > 0) || (task.domainObjects && task.domainObjects.length > 0);
      const hasVerifiedProtocols = Boolean(task.protocols && task.protocols.length > 0);
      const contextDiagramsHtml = hasContextDiagram
        ? (hasVerifiedProtocols
            ? `<details class="protocolBlock contextUnverifiedBlock"><summary class="protocolSummary">${escapeHtml(message("contextExamples"))}</summary><div class="protocolBody">${renderContextMachines(task.examples ?? [], message, task.domainObjects)}</div></details>`
            : renderContextMachines(task.examples ?? [], message, task.domainObjects))
        : "";
      const openQuestionsHtml = task.openQuestions && task.openQuestions.length > 0
        ? `<div class="openQuestionsBox"><span class="badge badgeWarning">Open questions (${task.openQuestions.length})</span><ul class="contextTraces">${task.openQuestions.map((q) => `<li>${escapeHtml(q)}</li>`).join("")}</ul></div>`
        : "";
      const taskInsightsHtml = renderWaveInsightsSection(task, message, `${prefix}-task-${escapeHtml(task.slug)}`);
      const taskTraceHtml = renderTraceabilityDiagram(task, message, `${prefix}-task-${escapeHtml(task.slug)}`, false);
      const taskArchHtml = task.architecture ? renderArchitectureDiagram(task.architecture, [], message, `${prefix}-task-${escapeHtml(task.slug)}`, false) : "";
      return `<article class="taskCard"><div class="taskCardTop"><span class="taskSlug">${escapeHtml(task.slug)}</span><span class="${stageCls}">${escapeHtml(task.stage)}</span></div>${task.problem ? `<p class="alertDetail">${escapeHtml(task.problem)}</p>` : ""}${openQuestionsHtml}<div class="taskCardMeta"><code class="artifactPath">${escapeHtml(task.slotDir)}</code><span class="sectionMeta">${counts}</span></div>${contextDiagramsHtml}${taskTraceHtml}${taskArchHtml}${hasVerifiedProtocols ? renderProtocolVisualizer(task.protocols!, message, `${prefix}-task-${escapeHtml(task.slug)}`, task.observedTraces) : ""}${taskInsightsHtml}${actionsHtml}</article>`;
    }).join("");
    return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-tasks-title"><div class="sectionHeader"><h3 id="${prefix}-tasks-title" class="sectionTitle">${label("projectTasks")}</h3><span class="sectionMeta">${tasks.length}</span></div><p class="graphHint">${label("projectTasksHint")}</p><div class="taskList">${cards}</div></section>`;
  }

  function renderStatusBody(vm: UiViewModel): string {
    if (vm.remote.tag === "Loading") {
      return renderLoadingSkeleton();
    }
    if (vm.remote.tag === "Empty" || (vm.remote.tag === "Ready" && vm.remote.snapshot.stateTag === "Idle" && !vm.remote.snapshot.attempts.length && !vm.remote.snapshot.bands.length)) {
      const tasks = vm.remote.tag === "Ready" ? vm.remote.snapshot.tasks : undefined;
      if (tasks && tasks.length > 0) {
        return renderWaveTasksSection(tasks);
      }
      return `<section class="emptyState graphSpanFull"><p class="alertDetail">${label("empty")}</p></section>`;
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
      const path = vm.alertBanner.actionArtifactPath;
      const evidence = path
        ? `<button type="button" class="commandChip" data-focus-key="signoff-evidence" data-action="open-artifact" data-path="${escapeHtml(path)}">${label("inspectEvidence")}</button>`
        : snap.stateTag === "WaitingSignOff" ? `<span class="sectionMeta">${label("evidenceUnavailable")}</span>` : "";
      parts.push(`<div class="${cls}" role="status"><p class="alertTitle">${glyphSpan(vm.alertBanner.glyph)} ${escapeHtml(vm.alertBanner.title)}</p>${vm.alertBanner.detail ? `<p class="alertDetail">${escapeHtml(vm.alertBanner.detail)}</p>` : ""}${evidence}</div>`);
    }
    if (snap.stateTag === "Pipeline" && snap.lastRewind) {
      parts.push(`<div class="alert alertWarning graphSpanFull" role="status"><p class="alertDetail">${glyphSpan("↺")} ${label("rewoundToWave", { wave: snap.lastRewind.wave, reason: snap.lastRewind.reason })}</p></div>`);
    }
    if (snap.handoffSummary) {
      const { summary, frCoverage, verifiedInvariants, deferredFrs, variant, strategies, fileCount } = snap.handoffSummary;
      const counts = [
        frCoverage.length && label("frCoverageCount", { count: frCoverage.length }),
        verifiedInvariants.length && label("invariantCount", { count: verifiedInvariants.length }),
        deferredFrs.length && label("deferredFrCount", { count: deferredFrs.length }),
        fileCount && fileCount > 1 ? `${fileCount} .impl files` : "",
      ].filter(Boolean);
      const metaTags = [variant, ...(strategies ?? [])].filter((x): x is string => Boolean(x))
        .map((t) => `<span class="stagePill">${escapeHtml(t)}</span>`).join("");
      const totalFrs = frCoverage.length + deferredFrs.length;
      const pct = totalFrs > 0 ? Math.round((frCoverage.length / totalFrs) * 100) : 0;
      const barHtml = totalFrs > 0
        ? `<div class="coverageBar" role="progressbar" aria-label="${label("frCoverageCount", { count: frCoverage.length })}" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><div class="coverageFill" style="width:${pct}%"></div></div>`
        : "";
      const pillsHtml = frCoverage.length > 0 || deferredFrs.length > 0
        ? `<div class="coveragePills">${frCoverage.map((fr) => `<span class="badge badgeSuccess">${escapeHtml(fr)}</span>`).join("")}${deferredFrs.map((fr) => `<span class="badge badgeWarning">${escapeHtml(fr)}</span>`).join("")}</div>`
        : "";
      if (summary || counts.length || metaTags) {
        parts.push(`<section class="panelCard graphSpanFull">${summary ? `<p class="alertDetail">${escapeHtml(summary)}</p>` : ""}${counts.length || metaTags ? `<p class="sectionMeta">${counts.join(" · ")}${metaTags ? ` ${metaTags}` : ""}</p>` : ""}${barHtml}${pillsHtml}</section>`);
      }
    }
    if (snap.stateTag === "Impl" || snap.stateTag === "Migration") {
      if (snap.handoffFile) {
        const current = snap.handoffUnitIndex !== undefined ? snap.handoffUnitIndex + 1 : undefined;
        const total = snap.handoffUnits.length;
        const progress = current !== undefined && total > 0
          ? label("handoffProgress", { file: snap.handoffFile, current, total })
          : escapeHtml(snap.handoffFile);
        const contKey =
          snap.continuation === "NextUnit" ? "continuationNextUnit"
          : snap.continuation === "NextImplFile" ? "continuationNextImplFile"
          : snap.continuation === "Final" ? "continuationFinal" : undefined;
        const contPill = contKey ? `<span class="stagePill">${label(contKey)}</span>` : "";
        parts.push(`<div class="bandRow graphSpanFull"><span class="sectionMeta">${progress}</span>${contPill}</div>`);
      }
      if (snap.handoffUnits.length > 0) {
        const selectedUnit = vm.selection.tag === "Unit" ? vm.selection.unitId : snap.unitId;
        const unitGraph = renderUnitDependencyGraph(snap, selectedUnit, message, prefix);
        parts.push(unitGraph.html);
        const unit = snap.handoffUnits.find((u) => u.id === selectedUnit);
        if (unit) {
          const downstreamLine = unitGraph.downstreamIds.length > 0
            ? `<p class="alertDetail">${label("downstreamDeps")}: ${escapeHtml(unitGraph.downstreamIds.join(", "))}</p>`
            : "";
          const contractLines = [
            unit.frIds?.length ? `<p class="alertDetail">FRs: ${escapeHtml(unit.frIds.join(", "))}</p>` : "",
            unit.invariantSlugs?.length ? `<p class="alertDetail">Invariants: ${escapeHtml(unit.invariantSlugs.join(", "))}</p>` : "",
            unit.domainShapes?.length ? `<p class="alertDetail">Domain shapes: ${escapeHtml(unit.domainShapes.join(", "))}</p>` : "",
            unit.errorTypes?.length ? `<p class="alertDetail">Errors: ${escapeHtml(unit.errorTypes.join(", "))}</p>` : "",
            unit.portDeps?.length ? `<p class="alertDetail">Ports: ${escapeHtml(unit.portDeps.join(", "))}</p>` : "",
            unit.codePaths?.length || unit.testPaths?.length ? `<p class="alertDetail">Code (${unit.codePaths?.length ?? 0}) ∥ Tests (${unit.testPaths?.length ?? 0})</p>` : "",
            unit.protocolReason ? `<p class="alertDetail">Protocol: ${escapeHtml(unit.protocolReason)}</p>` : "",
            unit.requirements?.length ? `<details class="unitListDetails"><summary>Requirements (${unit.requirements.length})</summary><ul class="contextTraces">${unit.requirements.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul></details>` : "",
            unit.testCases?.length ? `<details class="unitListDetails"><summary>Test cases (${unit.testCases.length})</summary><ul class="contextTraces">${unit.testCases.map((tc) => `<li>${escapeHtml(tc)}</li>`).join("")}</ul></details>` : "",
            unit.gateCriteria && Object.keys(unit.gateCriteria).length > 0 ? `<details class="unitListDetails"><summary>Gate criteria (${Object.keys(unit.gateCriteria).length})</summary><ul class="contextTraces">${Object.entries(unit.gateCriteria).map(([g, items]) => `<li><strong>${escapeHtml(g)}</strong>: ${escapeHtml(items.join("; "))}</li>`).join("")}</ul></details>` : "",
          ].filter(Boolean).join("");
          const unitTitle = unit.slug ? `${label("unit", { id: unit.id })} · ${escapeHtml(unit.slug)}` : label("unit", { id: unit.id });
          const contractBox = contractLines ? `<div class="unitContractGrid">${contractLines}</div>` : "";
          parts.push(`<section class="inspectorCard panelFocal"><h3 class="inspectorTitle">${unitTitle}</h3>${contractBox}<p class="alertDetail">${label("dependencies")}: ${escapeHtml(unit.dependsOn.join(", ") || message("none"))}</p>${downstreamLine}<p class="alertDetail">${label("requiredGates")}: ${escapeHtml(unit.requiredGates.join(", ") || message("unspecified"))}</p><p class="alertDetail">${label("writePaths")}: ${escapeHtml(unit.writePaths.join(", ") || message("unspecified"))}</p></section>`);
        }
      }
      if (vm.selection.tag !== "Unit" || vm.selection.unitId === snap.unitId) parts.push(renderGateMatrix(snap));
      else parts.push(`<p class="alertDetail">${label("otherUnit", { unit: snap.unitId ?? message("activeUnit") })}</p>`);
    } else if (snap.bands.length > 0) {
      parts.push(renderPipelineGraph(snap, vm.selection, message, prefix, renderWorkerRow));
    }
    if (snap.protocols && snap.protocols.length > 0) {
      const selectedUnit = vm.selection.tag === "Unit" ? vm.selection.unitId : snap.unitId;
      const orderedProtocols = selectedUnit
        ? [...snap.protocols].sort((a, b) => {
            const aMatch = a.label.includes(` · ${selectedUnit} · `) ? 0 : 1;
            const bMatch = b.label.includes(` · ${selectedUnit} · `) ? 0 : 1;
            return aMatch - bMatch;
          })
        : snap.protocols;
      parts.push(renderProtocolVisualizer(orderedProtocols, message, prefix, snap.observedTraces, snap.precomputedLayouts));
    }
    const traceHtml = renderTraceabilityDiagram(snap, message, prefix);
    if (traceHtml) parts.push(traceHtml);
    if (snap.architecture) {
      const archHtml = renderArchitectureDiagram(snap.architecture, snap.handoffUnits, message, prefix);
      if (archHtml) parts.push(archHtml);
    }
    const insightsHtml = renderWaveInsightsSection(snap, message, prefix);
    if (insightsHtml) parts.push(insightsHtml);
    const telemetryHtml = renderTimelineAndTelemetry(snap.timeline, snap.gateMetrics, message, prefix);
    if (telemetryHtml) parts.push(telemetryHtml);
    if (snap.invariants && snap.invariants.length > 0) {
      parts.push(renderInvariantsMatrix(snap.invariants));
    }
    if (snap.adrs && snap.adrs.length > 0) {
      parts.push(renderAdrDigest(snap.adrs));
    }
    if (snap.handoffUnits.length > 0 || snap.activeScopes.length > 0) {
      const scopeHtml = renderWriteScopeMap(snap);
      if (scopeHtml) parts.push(scopeHtml);
    }
    if (snap.attempts.length > 0) {
      parts.push(renderWorkersSection(snap.attempts));
    }
    return parts.join("") || `<section class="emptyState graphSpanFull" role="status"><p class="alertDetail">${label("preparing")}</p></section>`;
  }

  function renderArtifactsBody(vm: UiViewModel): string {
    if (vm.remote.tag === "Loading" || vm.remote.tag === "Failed") return renderStatusBody(vm);
    const snap = vm.remote.tag === "Ready" ? vm.remote.snapshot : null;
    if (snap && snap.artifacts.length === 0 && snap.tasks && snap.tasks.length > 0) {
      const taskArtifacts: UiArtifactLink[] = [];
      for (const task of snap.tasks) {
        if (task.hasContext) taskArtifacts.push({ kind: "context", label: `${task.slug} · .context`, path: `${task.slotDir}/.context`, exists: true, wave: 0 });
        if (task.hasReview) taskArtifacts.push({ kind: "review", label: `${task.slug} · REVIEW.md`, path: `${task.slotDir}/REVIEW.md`, exists: true, wave: 3 });
        for (const hf of task.handoffFiles) {
          taskArtifacts.push({ kind: "handoff", label: `${task.slug} · ${hf}`, path: `${task.slotDir}/${hf}`, exists: true, wave: 4 });
        }
      }
      if (taskArtifacts.length > 0) return renderArtifactsList(taskArtifacts);
    }
    return renderArtifactsList(snap?.artifacts ?? [], snap?.lastSignOffRewindAtMs);
  }

  function renderGuideBody(snap: WorkflowUiSnapshot | null): string {
    const slug = snap?.slotDir ? snap.slotDir.replace(/^\.wave\//, "").replace(/\/+$/, "") || "invoice-currencies" : "invoice-currencies";
    const handoff = snap?.handoffFile ?? ".01.impl";
    const examples = [
      ["CONTEXT", `CONTEXT ${slug} ${message("exampleProblem")}`, "guideContext"],
      ["EXECUTE", `EXECUTE ${slug} ${message("exampleProblem")}`, "guideExecute"],
      ["GO", "GO", "guideSignoff"],
      ["REVISE", `REVISE ${message("exampleFeedback")}`, "guideRevise"],
      ["IMPL", `IMPL ${slug} ${handoff}`, "guideImpl"],
    ] as const;
    return `<p class="alertDetail">${label("guideIntro")}</p>` + examples.map(([name, example, description]) =>
      `<div class="guideCard"><p class="alertDetail">${label(description)}</p><code class="commandPreview">${escapeHtml(example)}</code><div><button type="button" class="commandChip" data-action="copy-command" data-label="${name}" data-text="${escapeHtml(example)}">${label("copyLabel", { label: name })}</button></div></div>`
    ).join("");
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
  const tabLabels: Record<ActiveTab, string> = { Status: message("overview"), Artifacts: message("files") };
  const tabs = (["Status", "Artifacts"] as const)
    .map((tab) => {
      const selected = vm.activeTab === tab;
      return `<button type="button" role="tab" id="${tabId(tab)}" aria-controls="${panelIdForTab(tab)}" tabindex="${selected ? "0" : "-1"}" class="tabButton${selected ? " tabButtonActive" : ""}" aria-selected="${selected ? "true" : "false"}" data-action="select-tab" data-tab="${tab}">${escapeHtml(tabLabels[tab])}</button>`;
    })
    .join("");
  const inactiveTab = vm.activeTab === "Status" ? "Artifacts" : "Status";
  const activeContent = vm.activeTab === "Status" ? renderStatusBody(vm) : renderArtifactsBody(vm);
  const bodyCls = `body${vm.layout === "split-column" ? " bodySplit" : ""}${vm.bodyPresence === "Inert" ? " bodyInert" : ""}`;
  const snap = vm.remote.tag === "Ready" ? vm.remote.snapshot : null;
  const modal =
    vm.guideModalPresence === "Foreground"
      ? `<dialog class="guideModal" aria-modal="true" aria-labelledby="${prefix}-guide-title" tabindex="-1" data-focus-target="guide-modal"><div class="modalHeader"><h2 id="${prefix}-guide-title" class="modalTitle">${label("commandGuide")}</h2><div class="modalActions"><kbd class="kbd" aria-hidden="true">Esc</kbd><button type="button" class="iconButton" data-action="close-guide" aria-label="${label("closeGuide")}">${glyphSpan("✕")}</button></div></div><p class="guideFeedback" data-copy-feedback role="status" aria-live="polite" aria-atomic="true"></p>${renderGuideBody(snap)}</dialog>`
      : "";
  return `<section class="root" role="region" aria-label="${label("monitor")}" data-layout="${vm.layout}" data-reduced-motion="${vm.reducedMotion ? "true" : "false"}">
  <header class="stickyHeader"${vm.guideModalPresence === "Foreground" ? " inert" : ""}>
    <div class="headerRow">
      <div class="headerBadges">
        ${snap && snap.stateTag !== "Idle" ? `<span class="${badgeCls}">${glyphSpan(vm.headerBadge.glyph)} ${escapeHtml(vm.headerBadge.label)}</span>` : ""}
        ${snap?.slotDir ? (snap.artifacts.some((a) => a.path === `${snap.slotDir}/.context` && a.exists)
          ? `<button type="button" class="stagePill slotLink" data-action="open-artifact" data-path="${escapeHtml(`${snap.slotDir}/.context`)}" title="${escapeHtml(`${snap.slotDir}/.context`)}">${escapeHtml(snap.slotDir)}</button>`
          : `<code class="artifactPath">${escapeHtml(snap.slotDir)}</code>`) : ""}
        ${snap?.verificationTier ? `<span class="stagePill">${escapeHtml(snap.verificationTier)}</span>` : ""}
        ${snap && snap.worktreeStage !== "all" ? `<span class="stagePill">${label("worktree")}: ${escapeHtml(snap.worktreeStage)}</span>` : ""}
      </div>
      <button type="button" class="guideTrigger" data-action="open-guide" data-focus-target="guide-trigger" aria-keyshortcuts="?" aria-haspopup="dialog">${label("commandGuide")} <kbd class="kbd" aria-hidden="true">?</kbd></button>
    </div>
  </header>
  <div class="tabBar" role="tablist" aria-label="${label("operatorViews")}"${vm.guideModalPresence === "Foreground" ? " inert" : ""}>${tabs}</div>
  <div id="${panelIdForTab(vm.activeTab)}" role="tabpanel" aria-labelledby="${tabId(vm.activeTab)}" tabindex="0" class="${bodyCls}"${vm.bodyPresence === "Inert" ? " inert" : ""}>${vm.freshnessBanner ? `<div class="alert alertWarning graphSpanFull" role="status"><div class="staleRow"><p class="alertTitle">${glyphSpan("▲")} ${escapeHtml(vm.freshnessBanner)}</p><button type="button" class="retryButton" data-action="retry-fetch">${label("refresh")}</button></div><p class="alertDetail">${label("staleDetail")}</p></div>` : ""}${activeContent}</div>
  <div id="${panelIdForTab(inactiveTab)}" role="tabpanel" aria-labelledby="${tabId(inactiveTab)}" hidden></div>
  ${modal}
  <div class="liveRegion" aria-live="polite" aria-atomic="true" role="status">${vm.copyAnnouncement ? escapeHtml(vm.copyAnnouncement) : ""}</div>
</section>`;
}
