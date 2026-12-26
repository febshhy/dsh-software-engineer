import { extractContextDiagrams, renderContextMachines } from "./context.render.js";
import type {
  GateName,
  UiAdrDigest,
  UiArtifactLink,
  UiAttemptView,
  UiInvariantView,
  UiWaveTask,
  WorkflowUiSnapshot,
} from "./core.js";
import {
  renderArchitectureDiagram,
  renderTraceabilityDiagram,
  renderWaveInsightsSection,
} from "./diagrams.js";
import { architectureLayoutKey, traceabilityLayoutKey } from "./layout.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";
import { parseMessageProtocol, renderProtocolVisualizer } from "./protocol.js";
import {
  computeUncoveredTransitions,
  type ProtocolDiagnostic,
  summarizeDiagnosticsHealth,
} from "./protocol.lint.js";
import type { UiViewModel } from "./viewmodel.js";

export type MsgKey = keyof typeof VIEW_MESSAGES.en;
export type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

export interface PhaseRenderContext {
  readonly prefix: string;
  readonly message: MsgFn;
  readonly label: (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;
}

export interface PhaseWorkspaceSlices {
  readonly primary: string;
  readonly visual: string;
  readonly secondary: string;
}

export const WAVE_GROUP_KEYS = [
  "waveGroup0",
  "waveGroup1",
  "waveGroup2",
  "waveGroup3",
  "waveGroup4",
  "waveGroup5",
] as const;

export function glyphSpan(glyph: string): string {
  return `<span aria-hidden="true">${escapeHtml(glyph)}</span>`;
}

export function renderProtocolHealthPill(
  diags: readonly ProtocolDiagnostic[],
  ctx: PhaseRenderContext,
): string {
  const health = summarizeDiagnosticsHealth(diags);
  if (health.errors === 0 && health.warnings === 0) {
    return "";
  }
  const parts: string[] = [];
  if (health.errors > 0) {
    parts.push(ctx.label("protocolHealthErrors", { count: health.errors }));
  }
  if (health.warnings > 0) {
    parts.push(ctx.label("protocolHealthWarnings", { count: health.warnings }));
  }
  const cls = health.errors > 0 ? "badgeDanger" : "badgeWarning";
  return `<div class="bandRow graphSpanFull"><button type="button" class="badge ${cls} protocolHealthPill" data-diagram-jump-health title="Jump to first protocol warning">${glyphSpan("⚠")} ${parts.join(" · ")}</button></div>`;
}

export function renderImplCoverageCard(snap: WorkflowUiSnapshot, ctx: PhaseRenderContext): string {
  if (!snap.protocols?.length || !snap.observedTraces?.length) {
    return "";
  }
  const expected = snap.protocols
    .map((p) => parseMessageProtocol(p.text))
    .filter((p) => p.machines.length > 0);
  const observed = snap.observedTraces
    .map((t) => parseMessageProtocol(t.trace))
    .filter((p) => p.machines.length > 0);
  if (expected.length === 0 || observed.length === 0) {
    return "";
  }
  const report = computeUncoveredTransitions(expected, observed);
  if (report.totalTransitions === 0) {
    return "";
  }
  const pct = Math.round((report.matchedTransitions / report.totalTransitions) * 100);
  const tone = pct === 100 ? "badgeSuccess" : "badgeWarning";
  const uncoveredHtml =
    report.uncovered.length > 0
      ? `<details class="unitListDetails"><summary>${ctx.label("uncoveredTransitions", { count: report.uncovered.length })}</summary><ul class="contextTraces">${report.uncovered
          .slice(0, 24)
          .map(
            (u) =>
              `<li><strong>[${escapeHtml(u.machine)}]</strong> ${escapeHtml(u.from)} —<code>${escapeHtml(u.trigger || "ε")}</code>→ ${escapeHtml(u.to)}</li>`,
          )
          .join("")}</ul></details>`
      : "";
  return `<section class="panelCard graphSpanFull" data-protocol-coverage><div class="sectionHeader"><h3 class="sectionTitle">${ctx.label("protocolCoverageTitle")}</h3><span class="badge ${tone}">${pct}% · ${report.matchedTransitions}/${report.totalTransitions}T · ${report.visitedStates}/${report.totalStates}S</span></div><div class="coverageBar" aria-hidden="true"><div class="waveProgressFill" style="width:${pct}%"></div></div>${uncoveredHtml}</section>`;
}

function resolveGateEvidencePath(snap: WorkflowUiSnapshot, gate: GateName): string | undefined {
  for (let i = snap.attempts.length - 1; i >= 0; i -= 1) {
    const a = snap.attempts[i]!;
    if (a.invalidated || a.status !== "settled" || !a.outputFile) {
      continue;
    }
    if (a.role === gate || a.role.endsWith(`.${gate}`)) {
      return a.outputFile;
    }
  }
  return snap.artifacts.find((a) => a.path === "tests/EXECUTION.md" && a.exists)?.path;
}

export function renderGateMatrix(snap: WorkflowUiSnapshot, ctx: PhaseRenderContext): string {
  if (snap.requiredGates.length === 0) {
    return "";
  }
  const items = snap.requiredGates.map((gate: GateName) => {
    const passed = snap.passedGates.includes(gate);
    const failed = snap.failureSummary.lastFailedGate === gate;
    let glyph = "○";
    let status = "PENDING";
    let cls = "badge";
    if (passed) {
      glyph = "✓";
      status = "PASS";
      cls = "badge badgeSuccess";
    } else if (failed) {
      glyph = "✕";
      status = "FAIL";
      cls = "badge badgeDanger";
    }
    const evidencePath = passed || failed ? resolveGateEvidencePath(snap, gate) : undefined;
    if (evidencePath) {
      return `<button type="button" class="${cls} gateButton" data-gate="${escapeHtml(gate)}" data-status="${status}" data-action="open-artifact" data-path="${escapeHtml(evidencePath)}" aria-label="${ctx.label("openGateEvidence", { gate, path: evidencePath })} · ${status}" title="${escapeHtml(evidencePath)}">${glyphSpan(glyph)} ${escapeHtml(gate)} ${status}</button>`;
    }
    return `<span class="${cls}" data-gate="${escapeHtml(gate)}" data-status="${status}">${glyphSpan(glyph)} ${escapeHtml(gate)} ${status}</span>`;
  });
  const meta =
    snap.epoch !== undefined
      ? `Epoch ${snap.epoch} · ${snap.passedGates.length}/${snap.requiredGates.length}`
      : `${snap.passedGates.length}/${snap.requiredGates.length}`;
  const streak = snap.failureSummary.consecutiveFailureCount;
  const repairNote =
    streak > 0 && snap.failureSummary.lastErrorSig
      ? `<p class="alertDetail"><span class="badge badgeDanger">${escapeHtml(snap.failureSummary.lastFailedGate ?? "REPAIR")} ×${streak}</span> ${escapeHtml(snap.failureSummary.lastErrorSig)}</p>`
      : "";
  return `<section class="panelCard panelFocal" aria-label="${ctx.label("unitGates")}"><div class="sectionHeader"><h3 class="sectionTitle">${ctx.label("unitGates")}</h3><span class="sectionMeta">${escapeHtml(meta)}</span></div><div class="gateMatrix" role="group" aria-label="${ctx.label("unitGates")}">${items.join("")}</div>${repairNote}</section>`;
}

function workerRowGlyph(status: string, isPass: boolean, isFail: boolean): string {
  if (status === "running") {
    return "◐";
  }
  if (status === "reserved") {
    return "○";
  }
  if (isPass) {
    return "✓";
  }
  if (isFail) {
    return "✕";
  }
  return "•";
}

export function renderWorkerRow(a: UiAttemptView, ctx: PhaseRenderContext): string {
  const isPass = a.verdict ? a.verdict === "PASS" : a.result === "done";
  const isFail = a.verdict ? a.verdict === "FAIL" : a.result === "failed";
  const glyph = workerRowGlyph(a.status, isPass, isFail);
  const statusLabel = a.verdict ?? a.result ?? a.status;

  function resolveWorkerStatusClass(): string {
    if (isPass) {
      return "badge badgeSuccess";
    }
    if (a.status === "running") {
      return "badge badgeActive";
    }
    if (isFail) {
      return "badge badgeDanger";
    }
    return "badge";
  }

  const statusCls = resolveWorkerStatusClass();
  const routeText =
    a.provider && a.model ? `${a.provider}/${a.model}${a.effort ? ` · ${a.effort}` : ""}` : "";
  const route = routeText
    ? `<span class="routePill" title="${escapeHtml(routeText)}">${escapeHtml(routeText)}</span>`
    : "";
  const scopePill =
    (a.status === "running" || a.status === "reserved") && a.writeScope
      ? `<span class="routePill" title="${escapeHtml(a.writeScope)}">${escapeHtml(a.writeScope)}</span>`
      : "";
  const contentBadge =
    a.contentVerdict && a.contentVerdict !== statusLabel
      ? `<span class="routePill">${escapeHtml(a.contentVerdict)}</span>`
      : "";
  const invalidated = a.invalidated
    ? `<span class="badge badgeWarning">${ctx.label("invalidated")}</span>`
    : "";
  const openBtn = a.outputFile
    ? `<button type="button" class="commandChip workerAction" data-action="open-artifact" data-path="${escapeHtml(a.outputFile)}" aria-label="${ctx.label("openOutput", { path: a.outputFile })}">${ctx.label("open")}</button>`
    : "";
  const summaryLine = a.summary
    ? `<div class="sectionMeta"><code>${escapeHtml(a.summary)}</code></div>`
    : "";
  const rowCls = `workerRow${a.status === "running" ? " workerRowRunning" : ""}${a.invalidated ? " workerRowInvalidated" : ""}`;
  return `<li class="${rowCls}"><div class="bandRow"><span>${glyphSpan(glyph)} <strong>${escapeHtml(a.nodeId)}</strong> <code>${escapeHtml(a.role)}</code></span><span class="${statusCls}">${escapeHtml(statusLabel)}</span></div><div class="workerMeta">${scopePill}${route}${contentBadge}${invalidated}${openBtn}</div>${summaryLine}</li>`;
}

export function renderWorkersSection(
  attempts: readonly UiAttemptView[],
  ctx: PhaseRenderContext,
): string {
  if (attempts.length === 0) {
    return "";
  }
  const inFlight = attempts.filter((a) => a.status === "running" || a.status === "reserved");
  const settled = attempts.filter((a) => a.status !== "running" && a.status !== "reserved");
  const currentSettled = settled
    .filter((a) => !a.invalidated)
    .slice(-8)
    .reverse();
  const priorSettled = settled
    .filter((a) => a.invalidated)
    .slice(-8)
    .reverse();
  const activeRows = inFlight.map((a) => renderWorkerRow(a, ctx)).join("");
  const currentTotal = settled.filter((a) => !a.invalidated).length;
  const priorTotal = settled.filter((a) => a.invalidated).length;
  const currentDetails = currentSettled.length
    ? `<details class="workerHistory"><summary data-focus-key="worker-history">${ctx.label("recentResults", { shown: currentSettled.length, total: currentTotal })}</summary><ul class="accordionList">${currentSettled.map((a) => renderWorkerRow(a, ctx)).join("")}</ul></details>`
    : "";
  const priorDetails = priorSettled.length
    ? `<details class="workerHistory workerHistoryDimmed"><summary data-focus-key="worker-history-prior">${ctx.label("priorRevisionAttempts", { count: priorTotal })}</summary><ul class="accordionList">${priorSettled.map((a) => renderWorkerRow(a, ctx)).join("")}</ul></details>`
    : "";
  return `<section class="accordionCard" aria-labelledby="${ctx.prefix}-workers-heading"><div class="sectionHeader"><h3 id="${ctx.prefix}-workers-heading" class="sectionTitle">${ctx.label("workers")}</h3><span class="sectionMeta">${ctx.label("workerCounts", { active: inFlight.length, total: attempts.length })}</span></div>${activeRows ? `<ul class="accordionList">${activeRows}</ul>` : ""}${currentDetails}${priorDetails}</section>`;
}

export function renderInvariantsMatrix(
  invariants: readonly UiInvariantView[],
  ctx: PhaseRenderContext,
): string {
  if (invariants.length === 0) {
    return "";
  }
  const proved = invariants.filter((i) => i.status === "PROVED").length;
  const invBadgeByStatus: Record<string, { readonly cls: string; readonly glyph: string }> = {
    PROVED: { cls: "badge badgeSuccess", glyph: "✓" },
    FAILED: { cls: "badge badgeDanger", glyph: "✕" },
  };
  const items = invariants
    .map((inv) => {
      const style = invBadgeByStatus[inv.status] ?? { cls: "badge", glyph: "○" };
      const cls = style.cls;
      const glyph = style.glyph;
      const meta = [
        inv.appSurface ? "App↔Surface" : "",
        inv.tool ?? "",
        inv.versions && inv.versions.length > 1 ? `${inv.versions.length}v` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const title = inv.statement ? `${inv.path} — ${inv.statement}` : inv.path;
      return `<button type="button" class="${cls} gateButton" data-action="open-artifact" data-path="${escapeHtml(inv.path)}" title="${escapeHtml(title)}">${glyphSpan(glyph)} ${escapeHtml(inv.id)} ${escapeHtml(inv.version)} · ${escapeHtml(inv.status)}${meta ? ` (${escapeHtml(meta)})` : ""}</button>`;
    })
    .join("");
  return `<section class="panelCard graphSpanFull" aria-labelledby="${ctx.prefix}-invariants-title"><div class="sectionHeader"><h3 id="${ctx.prefix}-invariants-title" class="sectionTitle">${ctx.label("invariantMatrix")}</h3><span class="sectionMeta">${proved}/${invariants.length}</span></div><div class="gateMatrix">${items}</div></section>`;
}

export function renderAdrDigest(adrs: readonly UiAdrDigest[], ctx: PhaseRenderContext): string {
  if (adrs.length === 0) {
    return "";
  }
  const items = adrs
    .map((adr) => {
      const statusPill = adr.status
        ? `<span class="stagePill">${escapeHtml(adr.status)}</span>`
        : "";
      const metaParts = [
        adr.date,
        adr.scope,
        adr.refs?.length ? `Refs: ${adr.refs.join(", ")}` : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
      const metaLine = metaParts
        ? `<code class="artifactPath">${escapeHtml(metaParts)}</code>`
        : "";
      return `<button type="button" class="artifactButton" data-action="open-artifact" data-path="${escapeHtml(adr.path)}"><div class="artifactTop"><span class="artifactLabel">${escapeHtml(adr.id)} · ${escapeHtml(adr.title)}</span>${statusPill}</div>${metaLine}</button>`;
    })
    .join("");
  return `<section class="panelCard graphSpanFull" aria-labelledby="${ctx.prefix}-adrs-title"><div class="sectionHeader"><h3 id="${ctx.prefix}-adrs-title" class="sectionTitle">${ctx.label("adrDigest")}</h3><span class="sectionMeta">${adrs.length}</span></div><div class="adrList">${items}</div></section>`;
}

export function renderWriteScopeMap(snap: WorkflowUiSnapshot, ctx: PhaseRenderContext): string {
  const unitsWithPaths = snap.handoffUnits.filter((u) => u.writePaths.length > 0);
  if (unitsWithPaths.length === 0 && snap.activeScopes.length === 0) {
    return "";
  }
  const lockedScopes = new Set(snap.activeScopes.map((s) => s.scope));
  const rows = unitsWithPaths
    .map((u) => {
      const paths = u.writePaths
        .map((p) => {
          const isLocked =
            lockedScopes.has(p)
            || snap.activeScopes.some((s) => p.startsWith(s.scope) || s.scope.startsWith(p));
          const lockTag = isLocked
            ? ` <span class="badge badgeWarning">${ctx.label("locked")}</span>`
            : "";
          const isFile = !p.endsWith("/") && !/[*?[\]{}]/.test(p);
          const pill = isFile
            ? `<button type="button" class="routePill scopeFileButton" data-action="open-artifact" data-path="${escapeHtml(p)}" title="${escapeHtml(p)}">${escapeHtml(p)}</button>`
            : `<code class="routePill">${escapeHtml(p)}</code>`;
          return `${pill}${lockTag}`;
        })
        .join("");
      const isActiveUnit = snap.unitId === u.id;
      return `<div class="scopeRow${isActiveUnit ? " scopeRowActive" : ""}"><strong class="scopeUnitId">${escapeHtml(u.id)}</strong><div class="scopePaths">${paths}</div></div>`;
    })
    .join("");
  return `<section class="panelCard graphSpanFull" aria-labelledby="${ctx.prefix}-scopes-title"><div class="sectionHeader"><h3 id="${ctx.prefix}-scopes-title" class="sectionTitle">${ctx.label("writeScopeMap")}</h3><span class="sectionMeta">${unitsWithPaths.length}</span></div><div class="scopeList">${rows}</div></section>`;
}

export function renderHandoffSummaryCard(
  snap: WorkflowUiSnapshot,
  ctx: PhaseRenderContext,
): string {
  if (!snap.handoffSummary) {
    return "";
  }
  const { summary, frCoverage, verifiedInvariants, deferredFrs, variant, strategies, fileCount } =
    snap.handoffSummary;
  const counts = [
    frCoverage.length && ctx.label("frCoverageCount", { count: frCoverage.length }),
    verifiedInvariants.length && ctx.label("invariantCount", { count: verifiedInvariants.length }),
    deferredFrs.length && ctx.label("deferredFrCount", { count: deferredFrs.length }),
    fileCount && fileCount > 1 ? `${fileCount} .impl files` : "",
  ].filter(Boolean);
  const metaTags = [variant, ...(strategies ?? [])]
    .filter((x): x is string => Boolean(x))
    .map((t) => `<span class="stagePill">${escapeHtml(t)}</span>`)
    .join("");
  const totalFrs = frCoverage.length + deferredFrs.length;
  const pct = totalFrs > 0 ? Math.round((frCoverage.length / totalFrs) * 100) : 0;
  const barHtml =
    totalFrs > 0
      ? `<div class="coverageBar" role="progressbar" aria-label="${ctx.label("frCoverageCount", { count: frCoverage.length })}" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><div class="coverageFill" style="transform:scaleX(${(pct / 100).toFixed(4)})"></div></div>`
      : "";
  const pillsHtml =
    frCoverage.length > 0 || deferredFrs.length > 0
      ? `<div class="coveragePills">${frCoverage.map((fr) => `<span class="badge badgeSuccess">${escapeHtml(fr)}</span>`).join("")}${deferredFrs.map((fr) => `<span class="badge badgeWarning">${escapeHtml(fr)}</span>`).join("")}</div>`
      : "";
  if (!summary && !counts.length && !metaTags) {
    return "";
  }
  return `<section class="panelCard graphSpanFull">${summary ? `<p class="alertDetail">${escapeHtml(summary)}</p>` : ""}${counts.length || metaTags ? `<p class="sectionMeta">${counts.join(" · ")}${metaTags ? ` ${metaTags}` : ""}</p>` : ""}${barHtml}${pillsHtml}</section>`;
}

export function renderWaveTasksSection(
  tasks: readonly UiWaveTask[],
  ctx: PhaseRenderContext,
  precomputedLayouts?: WorkflowUiSnapshot["precomputedLayouts"],
): string {
  const cards = tasks
    .map(function renderTaskCard(task) {
      const counts = [
        ctx.label("taskFilesCount", { count: task.artifactCount }),
        task.unitCount !== undefined
          ? ctx.label("taskUnitsCount", { count: task.unitCount })
          : null,
      ]
        .filter(Boolean)
        .join(" · ");
      let stageCls = "badge";
      if (task.stage === "Handoff" || task.stage === "Implementing") {
        stageCls = "badge badgeActive";
      } else if (task.stage === "Review") {
        stageCls = "badge badgeWarning";
      }
      const actions: string[] = [];
      if (task.hasContext) {
        const p = `${task.slotDir}/.context`;
        actions.push(
          `<button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(p)}" title="${escapeHtml(p)}">.context</button>`,
        );
      }
      const taskArtifacts: UiArtifactLink[] = [];
      if (task.hasContext) {
        const p = `${task.slotDir}/.context`;
        taskArtifacts.push({ kind: "context", label: ".context", path: p, exists: true, wave: 0 });
        actions.push(
          `<button type="button" class="commandChip" data-action="copy-command" data-copy-label="EXECUTE" data-copy-text="${escapeHtml(`EXECUTE ${task.slug}`)}" title="Copy: EXECUTE ${escapeHtml(task.slug)}">Copy: EXECUTE</button>`,
        );
      }
      if (task.hasReview) {
        const p = `${task.slotDir}/REVIEW.md`;
        taskArtifacts.push({ kind: "review", label: "REVIEW.md", path: p, exists: true, wave: 3 });
        actions.push(
          `<button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(p)}" title="${escapeHtml(p)}">REVIEW.md</button>`,
        );
      }
      if (task.handoffFiles.length > 0) {
        const latest = task.handoffFiles[task.handoffFiles.length - 1]!;
        const p = `${task.slotDir}/${latest}`;
        for (const hf of task.handoffFiles) {
          taskArtifacts.push({
            kind: "handoff",
            label: hf,
            path: `${task.slotDir}/${hf}`,
            exists: true,
            wave: 4,
          });
        }
        actions.push(
          `<button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(p)}" title="${escapeHtml(p)}">${escapeHtml(latest)}</button>`,
          `<button type="button" class="commandChip" data-action="copy-command" data-copy-label="IMPL" data-copy-text="${escapeHtml(`IMPL ${task.slug} ${latest}`)}" title="Copy: IMPL ${escapeHtml(task.slug)} ${escapeHtml(latest)}">Copy: IMPL</button>`,
        );
      }
      const actionsHtml =
        actions.length > 0 ? `<div class="taskCardActions">${actions.join("")}</div>` : "";
      const hasContextDiagram = Boolean(task.domainObjects && task.domainObjects.length > 0);
      const hasVerifiedProtocols = Boolean(task.protocols && task.protocols.length > 0);
      const taskScope = `task:${task.slug}`;
      const taskHealthHtml = hasContextDiagram
        ? renderProtocolHealthPill(extractContextDiagrams(task.domainObjects!).diagnostics, ctx)
        : "";
      let contextDiagramsHtml = "";
      if (hasContextDiagram) {
        const rendered = renderContextMachines(
          task.domainObjects!,
          ctx.message,
          precomputedLayouts,
          taskScope,
        );
        contextDiagramsHtml = hasVerifiedProtocols
          ? `<details class="protocolBlock contextUnverifiedBlock"><summary class="protocolSummary">${escapeHtml(ctx.message("contextExamples"))}</summary><div class="protocolBody">${rendered}</div></details>`
          : rendered;
      }
      const taskInsightsHtml = renderWaveInsightsSection(
        task,
        ctx.message,
        `${ctx.prefix}-task-${escapeHtml(task.slug)}`,
      );
      const taskTraceHtml = renderTraceabilityDiagram(
        task,
        ctx.message,
        `${ctx.prefix}-task-${escapeHtml(task.slug)}`,
        false,
        precomputedLayouts?.[traceabilityLayoutKey(taskScope)],
      );
      const taskArchHtml = task.architecture
        ? renderArchitectureDiagram(
            task.architecture,
            [],
            ctx.message,
            `${ctx.prefix}-task-${escapeHtml(task.slug)}`,
            false,
            taskArtifacts,
            precomputedLayouts?.[architectureLayoutKey(taskScope)],
          )
        : "";
      return `<article class="taskCard"><div class="taskCardTop"><span class="taskSlug">${escapeHtml(task.slug)}</span><span class="${stageCls}">${escapeHtml(task.stage)}</span></div>${task.problem ? `<p class="alertDetail">${escapeHtml(task.problem)}</p>` : ""}<div class="taskCardMeta"><code class="artifactPath">${escapeHtml(task.slotDir)}</code><span class="sectionMeta">${counts}</span></div>${taskHealthHtml}${contextDiagramsHtml}${taskTraceHtml}${taskArchHtml}${hasVerifiedProtocols ? renderProtocolVisualizer(task.protocols!, ctx.message, `${ctx.prefix}-task-${escapeHtml(task.slug)}`, task.observedTraces, precomputedLayouts, taskScope) : ""}${taskInsightsHtml}${actionsHtml}</article>`;
    })
    .join("");
  return `<section class="panelCard graphSpanFull" aria-labelledby="${ctx.prefix}-tasks-title"><div class="sectionHeader"><h3 id="${ctx.prefix}-tasks-title" class="sectionTitle">${ctx.label("projectTasks")}</h3><span class="sectionMeta">${tasks.length}</span></div><p class="graphHint">${ctx.label("projectTasksHint")}</p><div class="taskList">${cards}</div></section>`;
}

export function renderOrderedProtocols(
  snap: WorkflowUiSnapshot,
  vm: UiViewModel,
  ctx: PhaseRenderContext,
): string {
  if (!snap.protocols || snap.protocols.length === 0) {
    return "";
  }
  const selectedUnit = vm.selection.tag === "Unit" ? vm.selection.unitId : snap.unitId;
  const ordered = selectedUnit
    ? [...snap.protocols].sort(
        (a, b) =>
          (a.label.includes(` · ${selectedUnit} · `) ? 0 : 1)
          - (b.label.includes(` · ${selectedUnit} · `) ? 0 : 1),
      )
    : snap.protocols;
  return renderProtocolVisualizer(
    ordered,
    ctx.message,
    ctx.prefix,
    snap.observedTraces,
    snap.precomputedLayouts,
  );
}

export function renderProblemNotesHtml(text: string): string {
  const parts: string[] = [];
  let bullets: string[] = [];

  function flushBullets(): void {
    if (!bullets.length) {
      return;
    }
    parts.push(
      `<ul class="contextTraces">${bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul>`,
    );
    bullets = [];
  }

  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) {
      flushBullets();
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      bullets.push(trimmed.replace(/^[-*]\s+/, ""));
    } else if (/^#{3,4}\s+/.test(trimmed)) {
      flushBullets();
      parts.push(
        `<h4 class="guidePhaseHeading">${escapeHtml(trimmed.replace(/^#{3,4}\s+/, ""))}</h4>`,
      );
    } else {
      flushBullets();
      parts.push(`<p class="alertDetail">${escapeHtml(trimmed)}</p>`);
    }
  }
  flushBullets();
  return parts.join("");
}

/** Phase 1: Context (Scope & Domain) */
