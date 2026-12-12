import type {
  ActiveTab,
  Selection,
  UiArtifactLink,
  UiAttemptView,
  UiBandSummary,
  UiHandoffUnit,
  UiStateTag,
  WorkflowUiSnapshot,
} from "./core.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";

// Pure declarative workflow & unit dependency graph renderer (Zero DOM, Zero I/O).

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

function glyphNode(glyph: string): string {
  return `<span class="graphGlyph" aria-hidden="true">${escapeHtml(glyph)}</span>`;
}

export type BandVisualStatus = "done" | "running" | "failed" | "skipped" | "pending";

function resolveBandStatus(band: UiBandSummary, attempts: readonly UiAttemptView[]): {
  readonly status: BandVisualStatus;
  readonly activeCount: number;
  readonly bandAttempts: readonly UiAttemptView[];
} {
  const nodeSet = new Set(band.nodeIds);
  const roleSuffix = `.${band.band}`;
  const bandAttempts = attempts.filter((a) => nodeSet.has(a.nodeId) || a.role.endsWith(roleSuffix));
  const activeCount = bandAttempts.filter((a) => a.status === "running" || a.status === "reserved").length;
  if (band.skipReason) return { status: "skipped", activeCount: 0, bandAttempts };
  if (activeCount > 0) return { status: "running", activeCount, bandAttempts };
  const hasFail = bandAttempts.some((a) => !a.invalidated && (a.verdict === "FAIL" || a.result === "failed"));
  if (!band.completed && hasFail) return { status: "failed", activeCount: 0, bandAttempts };
  if (band.completed) return { status: "done", activeCount: 0, bandAttempts };
  return { status: "pending", activeCount: 0, bandAttempts };
}

function statusGlyphFor(status: BandVisualStatus): string {
  switch (status) {
    case "done": return "✓";
    case "running": return "◐";
    case "failed": return "✕";
    case "skipped": return "⊘";
    case "pending": return "○";
  }
}

export function renderLifecycleFlow(activeTab: ActiveTab, stateTag: UiStateTag | null, msg: MsgFn): string {
  const steps: ReadonlyArray<{
    readonly tab: ActiveTab;
    readonly title: string;
    readonly sub: string;
    readonly current: boolean;
  }> = [
    { tab: "Context", title: msg("phaseStepContext"), sub: msg("phaseSubContext"), current: activeTab === "Context" },
    {
      tab: "Execute",
      title: msg("phaseStepExecute"),
      sub: msg("phaseSubExecute"),
      current: activeTab === "Execute" || stateTag === "Pipeline" || stateTag === "WaitingSignOff",
    },
    {
      tab: "Impl",
      title: msg("phaseStepImpl"),
      sub: msg("phaseSubImpl"),
      current: activeTab === "Impl" || stateTag === "Impl" || stateTag === "Migration",
    },
  ];
  const nodes = steps
    .map((step, i) => {
      const arrow = i > 0 ? `<span class="lifecycleArrow" aria-hidden="true">→</span>` : "";
      const cls = `lifecycleNode${step.current ? " lifecycleNodeActive" : ""}`;
      return `${arrow}<button type="button" class="${cls}" data-action="select-tab" data-tab="${step.tab}" aria-current="${step.current ? "step" : "false"}"><span class="lifecycleTitle">${escapeHtml(step.title)}</span><span class="lifecycleSub">${escapeHtml(step.sub)}</span></button>`;
    })
    .join("");
  return `<section class="graphCard" aria-label="${escapeHtml(msg("lifecycleFlow"))}"><div class="graphHeader"><h3 class="graphTitle">${escapeHtml(msg("lifecycleFlow"))}</h3></div><div class="lifecycleFlow" role="group" aria-label="${escapeHtml(msg("lifecycleFlow"))}">${nodes}</div></section>`;
}

export function renderPipelineGraph(
  snap: WorkflowUiSnapshot,
  selection: Selection,
  msg: MsgFn,
  prefix: string,
  renderWorkerRow: (attempt: UiAttemptView) => string
): string {
  if (snap.bands.length === 0) return "";
  const waves = [...new Set(snap.bands.map((b) => b.wave))].sort((a, b) => a - b);
  const selectedBand = selection.tag === "Band" ? selection.band : null;

  const columns = waves
    .map((wave, colIdx) => {
      const waveBands = snap.bands.filter((b) => b.wave === wave);
      const waveDone = waveBands.filter((b) => b.completed).length;
      const isCurrentWave = snap.wave === wave && snap.stateTag === "Pipeline";
      const isSignOffAfter = snap.stateTag === "WaitingSignOff" && snap.afterWave === wave;

      const bandNodes = waveBands
        .map((band, rowIdx) => {
          const info = resolveBandStatus(band, snap.attempts);
          const isSelected = selectedBand === band.band;
          const connector = rowIdx > 0 ? `<span class="bandEdge" aria-hidden="true"></span>` : "";
          const meta = info.activeCount > 0
            ? `${info.activeCount}↻`
            : band.skipReason
              ? msg("statusSkipped")
              : `${band.nodeIds.length}`;
          return `${connector}<button type="button" class="graphNode graphNode-${info.status}${isSelected ? " graphNodeSelected" : ""}" data-action="select-band" data-band="${escapeHtml(band.band)}" aria-pressed="${isSelected ? "true" : "false"}" title="${escapeHtml(`${band.band} · ${msg("nodeCount", { count: band.nodeIds.length })}`)}"><span class="graphNodeTop">${glyphNode(statusGlyphFor(info.status))}<span class="graphNodeName">${escapeHtml(band.band)}</span></span><span class="graphNodeMeta">${escapeHtml(meta)}</span></button>`;
        })
        .join("");

      const signOffMarker = isSignOffAfter
        ? `<div class="signOffMarker" role="status">${glyphNode("⏸")}<span>${escapeHtml(msg("signOffGate"))}</span></div>`
        : "";

      const waveConnector = colIdx > 0
        ? `<div class="waveBridge" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" focusable="false"><path d="M2 12h18m-5-5 5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg></div>`
        : "";

      return `${waveConnector}<div class="waveCol${isCurrentWave ? " waveColActive" : ""}" data-wave="${wave}"><div class="waveColHeader"><span class="waveTag">W${wave}</span><span class="waveRatio">${waveDone}/${waveBands.length}</span></div><div class="waveColNodes" role="group" aria-label="${escapeHtml(msg("bandWave", { wave }))}">${bandNodes}</div>${signOffMarker}</div>`;
    })
    .join("");

  let inspector = "";
  if (selectedBand) {
    const band = snap.bands.find((b) => b.band === selectedBand);
    if (band) {
      const info = resolveBandStatus(band, snap.attempts);
      const statusText = msg(
        info.status === "done"
          ? "statusDone"
          : info.status === "running"
            ? "statusRunning"
            : info.status === "failed"
              ? "statusFailed"
              : info.status === "skipped"
                ? "statusSkipped"
                : "statusPending"
      );
      const badgeCls =
        info.status === "done" || info.status === "running"
          ? "badge badgeActive"
          : info.status === "failed"
            ? "badge badgeDanger"
            : info.status === "skipped"
              ? "badge badgeWarning"
              : "badge";
      const skipLine = band.skipReason
        ? `<p class="alertDetail">${escapeHtml(msg("bandSkipped", { reason: band.skipReason }))}</p>`
        : "";
      const nodesLine = band.nodeIds.length > 0
        ? `<div class="inspectorRow"><span class="inspectorLabel">${escapeHtml(msg("bandNodes"))}</span><div class="nodePillList">${band.nodeIds.map((id) => `<code class="routePill">${escapeHtml(id)}</code>`).join("")}</div></div>`
        : "";
      const preferredKinds: ReadonlyArray<UiArtifactLink["kind"]> =
        band.band === "W2_VERIFY" || band.band === "FVi" ? ["proof"]
        : band.band === "W2_DESIGN" || band.band === "W1_OVERVIEW" ? ["design"]
        : band.band === "W3_REVIEW" || band.band === "W3_FIX" ? ["review", "adr"]
        : band.band === "W4_HANDOFF" || band.band === "W4_VERIFY" ? ["handoff"]
        : band.band === "W0_CHALLENGE" || band.band === "W0_RESEARCH" ? ["output", "context"]
        : [];
      const waveArtifacts = snap.artifacts
        .filter((a) => a.wave === band.wave)
        .slice()
        .sort((a, b) => {
          const ap = preferredKinds.includes(a.kind) ? 0 : 1;
          const bp = preferredKinds.includes(b.kind) ? 0 : 1;
          return ap - bp;
        });
      const artifactsLine = waveArtifacts.length > 0
        ? `<div class="inspectorRow"><span class="inspectorLabel">${escapeHtml(msg("bandArtifacts"))} (${waveArtifacts.length})</span><div class="inspectorArtifacts">${waveArtifacts.map((a) => {
            const updated = snap.lastSignOffRewindAtMs !== undefined && a.mtimeMs !== undefined && a.mtimeMs > snap.lastSignOffRewindAtMs;
            const updatedTag = updated ? `<span class="badge badgeActive" data-updated-since-signoff="true">${escapeHtml(msg("updatedSinceSignOff"))}</span>` : "";
            return `<button type="button" class="artifactButton" data-action="open-artifact" data-path="${escapeHtml(a.path)}"${a.exists ? "" : " disabled"}><div class="artifactTop"><span class="artifactLabel">${escapeHtml(a.label)}</span><span class="artifactTags">${updatedTag}<span class="kindTag">${escapeHtml(a.kind)}</span></span></div><code class="artifactPath" title="${escapeHtml(a.path)}">${escapeHtml(a.path)}</code></button>`;
          }).join("")}</div></div>`
        : "";
      const attemptsBlock = info.bandAttempts.length > 0
        ? `<ul class="accordionList inspectorAttempts">${info.bandAttempts.slice(-6).map(renderWorkerRow).join("")}</ul>`
        : `<p class="alertDetail">${escapeHtml(msg("noBandAttempts"))}</p>`;

      inspector = `<section class="inspectorCard" aria-labelledby="${prefix}-band-inspector-title"><div class="inspectorHeader"><div class="inspectorTitleGroup"><h4 id="${prefix}-band-inspector-title" class="inspectorTitle">${escapeHtml(msg("bandInspector", { band: band.band }))}</h4><span class="${badgeCls}">${glyphNode(statusGlyphFor(info.status))} ${escapeHtml(statusText)}</span><span class="sectionMeta">${escapeHtml(msg("bandWave", { wave: band.wave }))}</span></div><button type="button" class="iconButton compactIcon" data-action="clear-selection" aria-label="${escapeHtml(msg("clearSelection"))}">${glyphNode("✕")}</button></div>${skipLine}${nodesLine}${artifactsLine}${attemptsBlock}</section>`;
    }
  }

  return `<section class="graphCard graphSpanFull" aria-labelledby="${prefix}-pipeline-graph-title"><div class="graphHeader"><h3 id="${prefix}-pipeline-graph-title" class="graphTitle">${escapeHtml(msg("workflowGraph"))}</h3><div class="graphLegend" aria-hidden="true"><span>✓ ${escapeHtml(msg("statusDone"))}</span><span>◐ ${escapeHtml(msg("statusRunning"))}</span><span>✕ ${escapeHtml(msg("statusFailed"))}</span></div></div><p class="graphHint">${escapeHtml(msg("graphHint"))}</p><div class="graphScroll" data-scroll-key="pipeline-graph"><div class="pipelineGraph">${columns}</div></div>${inspector}</section>`;
}

interface DagNodePos {
  readonly unit: UiHandoffUnit;
  readonly col: number;
  readonly row: number;
  readonly x: number;
  readonly y: number;
}

function computeUnitDagLayout(units: readonly UiHandoffUnit[]): {
  readonly positions: readonly DagNodePos[];
  readonly width: number;
  readonly height: number;
  readonly nodeW: number;
  readonly nodeH: number;
} {
  const byId = new Map<string, UiHandoffUnit>();
  for (const u of units) byId.set(u.id, u);

  const memo = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    if (memo.has(id)) return memo.get(id)!;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const u = byId.get(id);
    let maxDep = -1;
    if (u) {
      for (const dep of u.dependsOn) {
        if (byId.has(dep)) maxDep = Math.max(maxDep, depthOf(dep));
      }
    }
    visiting.delete(id);
    const col = maxDep + 1;
    memo.set(id, col);
    return col;
  };

  const columns = new Map<number, UiHandoffUnit[]>();
  for (const u of units) {
    const col = depthOf(u.id);
    const bucket = columns.get(col) ?? [];
    bucket.push(u);
    columns.set(col, bucket);
  }

  const nodeW = 104;
  const nodeH = 48;
  const gapX = 36;
  const gapY = 14;
  const padX = 10;
  const padY = 10;

  const sortedCols = [...columns.keys()].sort((a, b) => a - b);
  let maxRows = 1;
  for (const c of sortedCols) maxRows = Math.max(maxRows, columns.get(c)!.length);

  const positions: DagNodePos[] = [];
  for (const col of sortedCols) {
    const colUnits = columns.get(col)!;
    const colHeight = colUnits.length * nodeH + Math.max(0, colUnits.length - 1) * gapY;
    const totalHeight = maxRows * nodeH + Math.max(0, maxRows - 1) * gapY;
    const offsetY = Math.round((totalHeight - colHeight) / 2);
    colUnits.forEach((unit, row) => {
      positions.push({
        unit,
        col,
        row,
        x: padX + col * (nodeW + gapX),
        y: padY + offsetY + row * (nodeH + gapY),
      });
    });
  }

  const colCount = Math.max(1, sortedCols.length);
  const width = padX * 2 + colCount * nodeW + Math.max(0, colCount - 1) * gapX;
  const height = padY * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * gapY;
  return { positions, width, height, nodeW, nodeH };
}

function resolveUnitStatus(
  unit: UiHandoffUnit,
  unitIdx: number,
  snap: WorkflowUiSnapshot
): BandVisualStatus {
  const isActiveUnit = unit.id === snap.unitId;
  if (isActiveUnit) {
    if (snap.unitOutcome === "Committed") return "done";
    if (snap.unitOutcome === "Skipped") return "skipped";
    if (snap.failureSummary.lastFailedGate) return "failed";
    if (snap.requiredGates.length > 0 && snap.requiredGates.every((g) => snap.passedGates.includes(g))) {
      return "done";
    }
    return "running";
  }
  if (snap.handoffUnitIndex !== undefined && unitIdx >= 0 && unitIdx < snap.handoffUnitIndex) {
    return "done";
  }
  return "pending";
}

export function renderUnitDependencyGraph(
  snap: WorkflowUiSnapshot,
  selectedUnitId: string | undefined,
  msg: MsgFn,
  prefix: string
): { readonly html: string; readonly downstreamIds: readonly string[] } {
  if (snap.handoffUnits.length === 0) return { html: "", downstreamIds: [] };

  const layout = computeUnitDagLayout(snap.handoffUnits);
  const posById = new Map<string, DagNodePos>();
  for (const p of layout.positions) posById.set(p.unit.id, p);
  const indexById = new Map<string, number>();
  snap.handoffUnits.forEach((u, idx) => indexById.set(u.id, idx));

  const downstreamIds = selectedUnitId
    ? snap.handoffUnits.filter((u) => u.dependsOn.includes(selectedUnitId)).map((u) => u.id)
    : [];
  const selectedUnit = selectedUnitId ? snap.handoffUnits.find((u) => u.id === selectedUnitId) : undefined;
  const relatedIds = new Set<string>([
    ...(selectedUnitId ? [selectedUnitId] : []),
    ...(selectedUnit ? selectedUnit.dependsOn : []),
    ...downstreamIds,
  ]);

  const edgePaths: string[] = [];
  for (const target of layout.positions) {
    for (const depId of target.unit.dependsOn) {
      const source = posById.get(depId);
      if (!source) continue;
      const x1 = source.x + layout.nodeW;
      const y1 = source.y + layout.nodeH / 2;
      const x2 = target.x;
      const y2 = target.y + layout.nodeH / 2;
      const cpx = Math.round((x1 + x2) / 2);
      const isActiveEdge = selectedUnitId !== undefined && (target.unit.id === selectedUnitId || source.unit.id === selectedUnitId);
      const cls = isActiveEdge ? "dagEdge dagEdgeActive" : selectedUnitId ? "dagEdge dagEdgeDim" : "dagEdge";
      edgePaths.push(
        `<path class="${cls}" d="M ${x1} ${y1} C ${cpx} ${y1}, ${cpx} ${y2}, ${x2 - 4} ${y2}" marker-end="url(#${prefix}-arrow-${isActiveEdge ? "active" : "base"})"/>`
      );
    }
  }

  const svgOverlay = `<svg class="dagEdges" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" aria-hidden="true" focusable="false"><defs><marker id="${prefix}-arrow-base" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 7 4 L 0 7 z" class="dagArrowBase"/></marker><marker id="${prefix}-arrow-active" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 7 4 L 0 7 z" class="dagArrowActive"/></marker></defs>${edgePaths.join("")}</svg>`;

  const nodeButtons = layout.positions
    .map((pos) => {
      const u = pos.unit;
      const isActiveUnit = u.id === snap.unitId;
      const isSelected = u.id === selectedUnitId;
      const isRelated = relatedIds.has(u.id);
      const status = resolveUnitStatus(u, indexById.get(u.id) ?? -1, snap);
      const cls = [
        "dagNode",
        `graphNode-${status}`,
        isSelected ? "graphNodeSelected" : "",
        selectedUnitId && !isRelated ? "dagNodeDim" : "",
      ]
        .filter(Boolean)
        .join(" ");
      const meta = isActiveUnit && snap.requiredGates.length > 0
        ? `${snap.passedGates.length}/${snap.requiredGates.length}`
        : status === "done"
          ? msg("statusDone")
          : status === "skipped"
            ? msg("statusSkipped")
            : u.requiredGates.length > 0
              ? msg("gateCount", { count: u.requiredGates.length })
              : u.waveGroup !== undefined
                ? `G${u.waveGroup}`
                : "";
      return `<button type="button" class="${cls}" style="left:${pos.x}px;top:${pos.y}px;width:${layout.nodeW}px;height:${layout.nodeH}px" data-action="select-unit" data-unit="${escapeHtml(u.id)}" aria-pressed="${isSelected ? "true" : "false"}"><span class="graphNodeTop">${glyphNode(statusGlyphFor(status))}<span class="graphNodeName">${escapeHtml(u.id)}</span></span>${meta ? `<span class="graphNodeMeta">${escapeHtml(meta)}</span>` : ""}</button>`;
    })
    .join("");

  const html = `<section class="graphCard graphSpanFull" aria-labelledby="${prefix}-unit-graph-title"><div class="graphHeader"><h3 id="${prefix}-unit-graph-title" class="graphTitle">${escapeHtml(msg("unitGraph"))}</h3><span class="sectionMeta">${escapeHtml(`${snap.handoffUnits.length}`)}</span></div><p class="graphHint">${escapeHtml(msg("graphHint"))}</p><div class="graphScroll" data-scroll-key="unit-graph"><div class="dagCanvas" role="group" aria-label="${escapeHtml(msg("implementationUnits"))}" style="width:${layout.width}px;height:${layout.height}px">${svgOverlay}${nodeButtons}</div></div></section>`;
  return { html, downstreamIds };
}
