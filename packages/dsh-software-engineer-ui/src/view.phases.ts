import { extractContextDiagrams, renderContextMachines } from "./context.render.js";
import type { UiArtifactLink, WorkflowUiSnapshot } from "./core.js";
import {
  renderArchitectureDiagram,
  renderRevisionDeltaCard,
  renderTimelineAndTelemetry,
  renderTraceabilityDiagram,
  renderWaveInsightsSection,
} from "./diagrams.js";
import {
  renderPipelineGraph,
  renderUnitDependencyGraph,
  summarizeAttemptTelemetry,
} from "./graph.js";
import { architectureLayoutKey, traceabilityLayoutKey } from "./layout.js";
import { escapeHtml } from "./messages.js";
import { lintParsedProtocol, parseMessageProtocol } from "./protocol.js";
import {
  glyphSpan,
  type MsgFn,
  type MsgKey,
  type PhaseRenderContext,
  type PhaseWorkspaceSlices,
  renderAdrDigest,
  renderGateMatrix,
  renderHandoffSummaryCard,
  renderImplCoverageCard,
  renderInvariantsMatrix,
  renderOrderedProtocols,
  renderProblemNotesHtml,
  renderProtocolHealthPill,
  renderWaveTasksSection,
  renderWorkerRow,
  renderWorkersSection,
  renderWriteScopeMap,
  WAVE_GROUP_KEYS,
} from "./view.phases.sections.js";
import type { UiViewModel } from "./viewmodel.js";

export {
  glyphSpan,
  type MsgFn,
  type MsgKey,
  type PhaseRenderContext,
  type PhaseWorkspaceSlices,
  renderGateMatrix,
  renderWorkerRow,
};

export function renderContextPhase(
  snap: WorkflowUiSnapshot | null,
  ctx: PhaseRenderContext,
): PhaseWorkspaceSlices {
  if (!snap) {
    return {
      primary: `<section class="emptyState graphSpanFull"><p class="alertDetail">${ctx.label("empty")}</p><button type="button" class="commandChip" data-action="open-guide">${ctx.label("commandGuide")}</button></section>`,
      visual: "",
      secondary: "",
    };
  }
  const isIdleTaskListing =
    snap.stateTag === "Idle"
    && snap.attempts.length === 0
    && snap.bands.length === 0
    && Boolean(snap.tasks && snap.tasks.length > 0);
  if (isIdleTaskListing) {
    return {
      primary: renderWaveTasksSection(snap.tasks!, ctx, snap.precomputedLayouts),
      visual: "",
      secondary: "",
    };
  }
  const primaryParts: string[] = [];
  const visualParts: string[] = [];
  const cs = snap.contextSummary;
  if (cs) {
    if (cs.problem) {
      primaryParts.push(
        `<section class="panelCard panelFocal"><div class="sectionHeader"><h3 class="sectionTitle">${ctx.label("contextScope")}</h3></div>${renderProblemNotesHtml(cs.problem)}</section>`,
      );
    }
    if (cs.domainObjects.length > 0) {
      const extracted = extractContextDiagrams(cs.domainObjects);
      const healthHtml = renderProtocolHealthPill(extracted.diagnostics, ctx);
      if (healthHtml) {
        primaryParts.push(healthHtml);
      }
      visualParts.push(
        renderContextMachines(cs.domainObjects, ctx.message, snap.precomputedLayouts),
      );
    }
  }
  const insightsHtml = renderWaveInsightsSection(snap, ctx.message, ctx.prefix);
  if (!primaryParts.length && !visualParts.length && !insightsHtml) {
    return {
      primary: `<section class="emptyState graphSpanFull"><p class="alertDetail">${ctx.label("phaseEmptyContext")}</p><button type="button" class="commandChip" data-action="open-guide">${ctx.label("commandGuide")}</button></section>`,
      visual: "",
      secondary: "",
    };
  }
  return { primary: primaryParts.join(""), visual: visualParts.join(""), secondary: insightsHtml };
}

/** Phase 2: Execute (Exploration & Design) */
export function renderExecutePhase(
  snap: WorkflowUiSnapshot | null,
  vm: UiViewModel,
  ctx: PhaseRenderContext,
): PhaseWorkspaceSlices {
  if (!snap) {
    return {
      primary: `<section class="emptyState graphSpanFull"><p class="alertDetail">${ctx.label("phaseEmptyExecute")}</p></section>`,
      visual: "",
      secondary: "",
    };
  }
  const primaryParts: string[] = [];
  const visualParts: string[] = [];
  const secondaryParts: string[] = [];

  if (snap.stateTag === "Pipeline" && snap.lastRewind) {
    primaryParts.push(
      `<div class="alert alertWarning graphSpanFull" role="status"><p class="alertDetail">${glyphSpan("↺")} ${ctx.label("rewoundToWave", { wave: snap.lastRewind.wave, reason: snap.lastRewind.reason })}</p></div>`,
    );
  }
  const deltaHtml = renderRevisionDeltaCard(snap, ctx.message);
  if (deltaHtml) {
    primaryParts.push(deltaHtml);
  }
  if (snap.protocols?.length) {
    const allDiags = snap.protocols.flatMap((p) =>
      lintParsedProtocol(parseMessageProtocol(p.text), {
        isTestTrace: p.sourcePath.endsWith(".impl"),
      }),
    );
    const healthHtml = renderProtocolHealthPill(allDiags, ctx);
    if (healthHtml) {
      primaryParts.push(healthHtml);
    }
  }
  const handoffCard = renderHandoffSummaryCard(snap, ctx);
  if (handoffCard) {
    primaryParts.push(handoffCard);
  }
  if (snap.bands.length > 0) {
    primaryParts.push(
      renderPipelineGraph(snap, vm.selection, ctx.message, ctx.prefix, (a) =>
        renderWorkerRow(a, ctx),
      ),
    );
  }

  const protoHtml = renderOrderedProtocols(snap, vm, ctx);
  if (protoHtml) {
    visualParts.push(protoHtml);
  }
  const traceHtml = renderTraceabilityDiagram(
    snap,
    ctx.message,
    ctx.prefix,
    true,
    snap.precomputedLayouts?.[traceabilityLayoutKey()],
  );
  if (traceHtml) {
    visualParts.push(traceHtml);
  }
  if (snap.architecture) {
    const archHtml = renderArchitectureDiagram(
      snap.architecture,
      snap.handoffUnits,
      ctx.message,
      ctx.prefix,
      true,
      snap.artifacts,
      snap.precomputedLayouts?.[architectureLayoutKey()],
    );
    if (archHtml) {
      visualParts.push(archHtml);
    }
  }

  const insightsHtml = renderWaveInsightsSection(snap, ctx.message, ctx.prefix);
  if (insightsHtml) {
    secondaryParts.push(insightsHtml);
  }
  const telemetryHtml = renderTimelineAndTelemetry(
    snap.timeline,
    snap.gateMetrics,
    ctx.message,
    ctx.prefix,
  );
  if (telemetryHtml) {
    secondaryParts.push(telemetryHtml);
  }
  if (snap.invariants && snap.invariants.length > 0) {
    secondaryParts.push(renderInvariantsMatrix(snap.invariants, ctx));
  }
  if (snap.adrs && snap.adrs.length > 0) {
    secondaryParts.push(renderAdrDigest(snap.adrs, ctx));
  }
  if (snap.handoffUnits.length > 0 || snap.activeScopes.length > 0) {
    const scopeHtml = renderWriteScopeMap(snap, ctx);
    if (scopeHtml) {
      secondaryParts.push(scopeHtml);
    }
  }
  if (snap.attempts.length > 0) {
    secondaryParts.push(renderWorkersSection(snap.attempts, ctx));
  }

  if (!primaryParts.length && !visualParts.length && !secondaryParts.length) {
    const emptyKey = snap.stateTag === "Pipeline" ? "preparing" : "phaseEmptyExecute";
    return {
      primary: `<section class="emptyState graphSpanFull" role="status"><p class="alertDetail">${ctx.label(emptyKey)}</p></section>`,
      visual: "",
      secondary: "",
    };
  }
  return {
    primary: primaryParts.join(""),
    visual: visualParts.join(""),
    secondary: secondaryParts.join(""),
  };
}

/** Phase 3: Impl (Real Coding & Gates) */
export function renderImplPhase(
  snap: WorkflowUiSnapshot | null,
  vm: UiViewModel,
  ctx: PhaseRenderContext,
): PhaseWorkspaceSlices {
  if (!snap) {
    return {
      primary: `<section class="emptyState graphSpanFull"><p class="alertDetail">${ctx.label("phaseEmptyImpl")}</p></section>`,
      visual: "",
      secondary: "",
    };
  }
  const primaryParts: string[] = [];
  const visualParts: string[] = [];
  const secondaryParts: string[] = [];

  const handoffCard = renderHandoffSummaryCard(snap, ctx);
  if (handoffCard) {
    primaryParts.push(handoffCard);
  }

  if (snap.handoffFile) {
    const current = snap.handoffUnitIndex !== undefined ? snap.handoffUnitIndex + 1 : undefined;
    const total = snap.handoffUnits.length;
    const progress =
      current !== undefined && total > 0
        ? ctx.label("handoffProgress", { file: snap.handoffFile, current, total })
        : escapeHtml(snap.handoffFile);
    const continuationKeys = {
      NextUnit: "continuationNextUnit",
      NextImplFile: "continuationNextImplFile",
      Final: "continuationFinal",
    } as const;
    const contKey = snap.continuation ? continuationKeys[snap.continuation] : undefined;
    const contPill = contKey ? `<span class="stagePill">${ctx.label(contKey)}</span>` : "";
    const nextFileMatch = /^\.(\d+)\.impl$/.exec(snap.handoffFile);
    const nextImplFile = nextFileMatch
      ? `.${String(Number(nextFileMatch[1]) + 1).padStart(2, "0")}.impl`
      : undefined;
    const slotSlug = snap.slotDir?.replace(/^\.wave\//, "").replace(/\/+$/, "");
    const nextImplChip =
      snap.continuation === "NextImplFile" && slotSlug && nextImplFile
        ? `<button type="button" class="commandChip" data-action="copy-command" data-copy-label="IMPL" data-copy-text="${escapeHtml(`IMPL ${slotSlug} ${nextImplFile}`)}" title="Copy: IMPL ${escapeHtml(slotSlug)} ${escapeHtml(nextImplFile)}">Copy: IMPL ${escapeHtml(nextImplFile)}</button>`
        : "";
    const handoffPath = snap.slotDir ? `${snap.slotDir}/${snap.handoffFile}` : undefined;
    const progressEl = handoffPath
      ? `<button type="button" class="stagePill slotLink" data-action="open-artifact" data-path="${escapeHtml(handoffPath)}" title="${escapeHtml(handoffPath)}">${progress}</button>`
      : `<span class="sectionMeta">${progress}</span>`;
    primaryParts.push(
      `<div class="bandRow graphSpanFull">${progressEl}${contPill}${nextImplChip}</div>`,
    );
  }

  if (snap.handoffUnits.length > 0) {
    const selectedUnit = vm.selection.tag === "Unit" ? vm.selection.unitId : snap.unitId;
    const unitGraph = renderUnitDependencyGraph(snap, selectedUnit, ctx.message, ctx.prefix);
    visualParts.push(unitGraph.html);
    const unit = snap.handoffUnits.find((u) => u.id === selectedUnit);
    if (unit) {
      const downstreamLine =
        unitGraph.downstreamIds.length > 0
          ? `<p class="alertDetail">${ctx.label("downstreamDeps")}: ${escapeHtml(unitGraph.downstreamIds.join(", "))}</p>`
          : "";
      const contractLines = [
        unit.frIds?.length
          ? `<p class="alertDetail">FRs: ${escapeHtml(unit.frIds.join(", "))}</p>`
          : "",
        unit.invariantSlugs?.length
          ? `<p class="alertDetail">Invariants: ${escapeHtml(unit.invariantSlugs.join(", "))}</p>`
          : "",
        unit.domainShapes?.length
          ? `<p class="alertDetail">Domain shapes: ${escapeHtml(unit.domainShapes.join(", "))}</p>`
          : "",
        unit.errorTypes?.length
          ? `<p class="alertDetail">Errors: ${escapeHtml(unit.errorTypes.join(", "))}</p>`
          : "",
        unit.portDeps?.length
          ? `<p class="alertDetail">Ports: ${escapeHtml(unit.portDeps.join(", "))}</p>`
          : "",
        unit.codePaths?.length || unit.testPaths?.length
          ? `<p class="alertDetail">Code (${unit.codePaths?.length ?? 0}) ∥ Tests (${unit.testPaths?.length ?? 0})</p>`
          : "",
        unit.protocolReason
          ? `<p class="alertDetail">Protocol: ${escapeHtml(unit.protocolReason)}</p>`
          : "",
        unit.requirements?.length
          ? `<details class="unitListDetails"><summary>Requirements (${unit.requirements.length})</summary><ul class="contextTraces">${unit.requirements.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul></details>`
          : "",
        unit.testCases?.length
          ? `<details class="unitListDetails"><summary>Test cases (${unit.testCases.length})</summary><ul class="contextTraces">${unit.testCases.map((tc) => `<li>${escapeHtml(tc)}</li>`).join("")}</ul></details>`
          : "",
        unit.gateCriteria && Object.keys(unit.gateCriteria).length > 0
          ? `<details class="unitListDetails"><summary>Gate criteria (${Object.keys(unit.gateCriteria).length})</summary><ul class="contextTraces">${Object.entries(
              unit.gateCriteria,
            )
              .map(
                ([g, items]) =>
                  `<li><strong>${escapeHtml(g)}</strong>: ${escapeHtml(items.join("; "))}</li>`,
              )
              .join("")}</ul></details>`
          : "",
      ]
        .filter(Boolean)
        .join("");
      const unitTitle = unit.slug
        ? `${ctx.label("unit", { id: unit.id })} · ${escapeHtml(unit.slug)}`
        : ctx.label("unit", { id: unit.id });
      const unitAttempts = snap.attempts.filter(
        (a) => a.nodeId === unit.id || a.role.startsWith("Ui.") || a.role.startsWith("GATE_"),
      );
      const unitTel = summarizeAttemptTelemetry(unitAttempts);
      const telLine =
        unitTel.retries > 0
          ? `<p class="alertDetail" data-unit-telemetry>Retries: ${unitTel.retries}${unitTel.escalated ? " · escalated" : ""}</p>`
          : "";
      const contractBox = contractLines
        ? `<div class="unitContractGrid">${contractLines}</div>`
        : "";
      primaryParts.push(
        `<section class="inspectorCard panelFocal"><h3 class="inspectorTitle">${unitTitle}</h3>${telLine}${contractBox}<p class="alertDetail">${ctx.label("dependencies")}: ${escapeHtml(unit.dependsOn.join(", ") || ctx.message("none"))}</p>${downstreamLine}<p class="alertDetail">${ctx.label("requiredGates")}: ${escapeHtml(unit.requiredGates.join(", ") || ctx.message("unspecified"))}</p><p class="alertDetail">${ctx.label("writePaths")}: ${escapeHtml(unit.writePaths.join(", ") || ctx.message("unspecified"))}</p></section>`,
      );
    }
  }

  if (vm.selection.tag !== "Unit" || vm.selection.unitId === snap.unitId) {
    const gatesHtml = renderGateMatrix(snap, ctx);
    if (gatesHtml) {
      primaryParts.push(gatesHtml);
    }
  } else {
    primaryParts.push(
      `<p class="alertDetail">${ctx.label("otherUnit", { unit: snap.unitId ?? ctx.message("activeUnit") })}</p>`,
    );
  }

  const coverageHtml = renderImplCoverageCard(snap, ctx);
  if (coverageHtml) {
    primaryParts.push(coverageHtml);
  }

  const protoHtml = renderOrderedProtocols(snap, vm, ctx);
  if (protoHtml) {
    visualParts.push(protoHtml);
  }

  const traceHtml = renderTraceabilityDiagram(
    snap,
    ctx.message,
    ctx.prefix,
    true,
    snap.precomputedLayouts?.[traceabilityLayoutKey()],
  );
  if (traceHtml) {
    secondaryParts.push(traceHtml);
  }
  if (snap.architecture) {
    const archHtml = renderArchitectureDiagram(
      snap.architecture,
      snap.handoffUnits,
      ctx.message,
      ctx.prefix,
      true,
      snap.artifacts,
      snap.precomputedLayouts?.[architectureLayoutKey()],
    );
    if (archHtml) {
      secondaryParts.push(archHtml);
    }
  }
  const insightsHtml = renderWaveInsightsSection(snap, ctx.message, ctx.prefix);
  if (insightsHtml) {
    secondaryParts.push(insightsHtml);
  }
  const telemetryHtml = renderTimelineAndTelemetry(
    snap.timeline,
    snap.gateMetrics,
    ctx.message,
    ctx.prefix,
  );
  if (telemetryHtml) {
    secondaryParts.push(telemetryHtml);
  }
  if (snap.handoffUnits.length > 0 || snap.activeScopes.length > 0) {
    const scopeHtml = renderWriteScopeMap(snap, ctx);
    if (scopeHtml) {
      secondaryParts.push(scopeHtml);
    }
  }
  if (snap.invariants && snap.invariants.length > 0) {
    secondaryParts.push(renderInvariantsMatrix(snap.invariants, ctx));
  }
  if (snap.adrs && snap.adrs.length > 0) {
    secondaryParts.push(renderAdrDigest(snap.adrs, ctx));
  }
  if (snap.attempts.length > 0) {
    secondaryParts.push(renderWorkersSection(snap.attempts, ctx));
  }

  if (!primaryParts.length && !visualParts.length && !secondaryParts.length) {
    return {
      primary: `<section class="emptyState graphSpanFull" role="status"><p class="alertDetail">${ctx.label("phaseEmptyImpl")}</p></section>`,
      visual: "",
      secondary: "",
    };
  }
  return {
    primary: primaryParts.join(""),
    visual: visualParts.join(""),
    secondary: secondaryParts.join(""),
  };
}

/** Files View: Wave-grouped artifacts with search filter */
export function renderFilesPhase(
  snap: WorkflowUiSnapshot | null,
  ctx: PhaseRenderContext,
): PhaseWorkspaceSlices {
  let artifacts = snap?.artifacts ?? [];
  if (snap && artifacts.length === 0 && snap.tasks && snap.tasks.length > 0) {
    const taskArtifacts: UiArtifactLink[] = [];
    for (const task of snap.tasks) {
      if (task.hasContext) {
        taskArtifacts.push({
          kind: "context",
          label: `${task.slug} · .context`,
          path: `${task.slotDir}/.context`,
          exists: true,
          wave: 0,
        });
      }
      if (task.hasReview) {
        taskArtifacts.push({
          kind: "review",
          label: `${task.slug} · REVIEW.md`,
          path: `${task.slotDir}/REVIEW.md`,
          exists: true,
          wave: 3,
        });
      }
      for (const hf of task.handoffFiles) {
        taskArtifacts.push({
          kind: "handoff",
          label: `${task.slug} · ${hf}`,
          path: `${task.slotDir}/${hf}`,
          exists: true,
          wave: 4,
        });
      }
    }
    artifacts = taskArtifacts;
  }
  if (artifacts.length === 0) {
    return {
      primary: `<section class="emptyState graphSpanFull"><p class="alertDetail">${ctx.label("noArtifacts")}</p></section>`,
      visual: "",
      secondary: "",
    };
  }
  const rewindAtMs = snap?.lastSignOffRewindAtMs;
  const updatedCount =
    rewindAtMs === undefined
      ? 0
      : artifacts.filter((a) => a.mtimeMs !== undefined && a.mtimeMs > rewindAtMs).length;
  const updated = updatedCount
    ? `<span class="sectionMeta" data-updated-count="${updatedCount}">${ctx.label("updatedFilesBanner", { count: updatedCount })}</span>`
    : "";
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
    if (!items || items.length === 0) {
      continue;
    }
    const heading =
      key === "other" ? ctx.label("waveGroupOther") : ctx.label(WAVE_GROUP_KEYS[key]!);
    const buttons = items
      .map((a) => {
        const isUpdated =
          rewindAtMs !== undefined && a.mtimeMs !== undefined && a.mtimeMs > rewindAtMs;
        const updatedTag = isUpdated
          ? `<span class="badge badgeActive" data-updated-since-signoff="true">${ctx.label("updatedSinceSignOff")}</span>`
          : "";
        return `<button type="button" class="artifactButton" data-action="open-artifact" data-path="${escapeHtml(a.path)}"${a.exists ? "" : " disabled"}><span class="artifactLabel">${escapeHtml(a.label)}</span>${a.exists ? "" : `<span class="sectionMeta">${ctx.label("unavailable")}</span>`}${updatedTag}<code class="artifactPath" title="${escapeHtml(a.path)}">${escapeHtml(a.path)}</code></button>`;
      })
      .join("");
    sections.push(
      `<details open class="panelCard graphSpanFull" data-wave-group="${key}"><summary data-focus-key="files-${key}">${heading} <span class="sectionMeta waveGroupCount" data-wave-group-count="${key}">(${items.length})</span></summary>${buttons}</details>`,
    );
  }
  return {
    primary: `<div class="fileFilterBar graphSpanFull"><input type="search" class="fileFilter" data-file-filter data-focus-key="file-filter" aria-label="${ctx.label("filterFiles")}" placeholder="${ctx.label("filterFiles")}"><span class="fileFilterMeta" data-file-filter-count aria-live="polite">${artifacts.length}</span><button type="button" class="iconButton compactIcon fileFilterClear" data-file-filter-clear aria-label="${ctx.label("clearFilter")}" hidden>${glyphSpan("✕")}</button></div>${updated}`,
    visual: `${sections.join("")}<div class="emptyState graphSpanFull" role="status" data-no-matches hidden><p class="alertDetail">${ctx.label("noMatches")}</p><button type="button" class="commandChip" data-file-filter-clear>${ctx.label("clearFilter")}</button></div>`,
    secondary: "",
  };
}
