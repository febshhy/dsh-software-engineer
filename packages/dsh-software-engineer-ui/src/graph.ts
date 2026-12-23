import type { Selection, UiAttemptView, UiBandSummary, UiHandoffUnit, WorkflowUiSnapshot } from "./core.js";
import { roundedOrthogonalPath, round1 } from "./layout.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";

// Pure declarative workflow & unit dependency graph renderer (Zero DOM, Zero I/O).

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

function glyphNode(glyph: string): string {
  return `<span class="graphGlyph" aria-hidden="true">${escapeHtml(glyph)}</span>`;
}

export type BandVisualStatus = "done" | "running" | "failed" | "skipped" | "pending";

function resolveBandStatus(
  band: UiBandSummary,
  attempts: readonly UiAttemptView[]
): {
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

const BAND_SUBTITLES: Readonly<Record<string, string>> = {
  Ci: "Explore",
  RCi: "Critique",
  REFS: "Refs",
  RSi: "Research",
  DESIGN_CORE: "Core",
  APP_DESIGN: "App",
  FVi: "Proofs",
  Si: "Surfaces",
  HARNESS: "Harness",
  AFVi: "App FV",
  Pi: "Review",
  REVIEW: "Synthesis",
  ADR_WRITER: "ADRs",
  IMPL_PROMPT: "Handoff",
};

function statusGlyphFor(status: BandVisualStatus): string {
  switch (status) {
    case "done":
      return "✓";
    case "running":
      return "◐";
    case "failed":
      return "✕";
    case "skipped":
      return "⊘";
    case "pending":
      return "○";
  }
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
    .map(function renderWaveColumn(wave, colIdx) {
      const waveBands = snap.bands.filter((b) => b.wave === wave);
      const waveDone = waveBands.filter((b) => b.completed).length;
      const isCurrentWave = snap.wave === wave && snap.stateTag === "Pipeline";
      const isSignOffAfter = snap.stateTag === "WaitingSignOff" && snap.afterWave === wave;

      const bandNodes = waveBands
        .map((band, rowIdx) => {
          const info = resolveBandStatus(band, snap.attempts);
          const isSelected = selectedBand === band.band;
          const connector = rowIdx > 0 ? `<span class="bandEdge" aria-hidden="true"></span>` : "";
          const subtitle = BAND_SUBTITLES[band.band];
          const meta =
            info.activeCount > 0
              ? `${info.activeCount}↻`
              : band.skipReason
                ? msg("statusSkipped")
                : subtitle
                  ? `${subtitle} · ${band.nodeIds.length}`
                  : `${band.nodeIds.length}`;
          return `${connector}<button type="button" class="graphNode graphNode-${info.status}${isSelected ? " graphNodeSelected" : ""}" data-action="select-band" data-band="${escapeHtml(band.band)}" aria-pressed="${isSelected ? "true" : "false"}" title="${escapeHtml(`${band.band} · ${msg("nodeCount", { count: band.nodeIds.length })}`)}"><span class="graphNodeTop">${glyphNode(statusGlyphFor(info.status))}<span class="graphNodeName">${escapeHtml(band.band)}</span></span><span class="graphNodeMeta">${escapeHtml(meta)}</span></button>`;
        })
        .join("");

      const signOffMarker = isSignOffAfter
        ? `<div class="signOffMarker" role="status">${glyphNode("⏸")}<span>${escapeHtml(msg("signOffGate"))}</span></div>`
        : "";

      const waveConnector =
        colIdx > 0
          ? `<div class="waveBridge" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" focusable="false"><path d="M2 12h18m-5-5 5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg></div>`
          : "";

      const wavePct = waveBands.length > 0 ? Math.round((waveDone / waveBands.length) * 100) : 0;
      const waveProgress = `<div class="waveProgressBar" aria-hidden="true"><div class="waveProgressFill" style="width:${wavePct}%"></div></div>`;
      return `${waveConnector}<div class="waveCol${isCurrentWave ? " waveColActive" : ""}" data-wave="${wave}"><div class="waveColHeader"><span class="waveTag">W${wave}</span><span class="waveRatio">${waveDone}/${waveBands.length}</span></div>${waveProgress}<div class="waveColNodes" role="group" aria-label="${escapeHtml(msg("bandWave", { wave }))}">${bandNodes}</div>${signOffMarker}</div>`;
    })
    .join("");

  let inspector = "";
  if (selectedBand) {
    const band = snap.bands.find((b) => b.band === selectedBand);
    if (band) {
      const info = resolveBandStatus(band, snap.attempts);
      const STATUS_KEYS: Readonly<Record<string, MsgKey>> = {
        done: "statusDone",
        running: "statusRunning",
        failed: "statusFailed",
        skipped: "statusSkipped",
      };
      const statusText = msg(STATUS_KEYS[info.status] ?? "statusPending");
      const STATUS_BADGE_CLASSES: Readonly<Record<BandVisualStatus, string>> = {
        done: "badge badgeSuccess",
        running: "badge badgeActive",
        failed: "badge badgeDanger",
        skipped: "badge badgeWarning",
        pending: "badge",
      };
      const badgeCls = STATUS_BADGE_CLASSES[info.status];
      const skipLine = band.skipReason
        ? `<p class="alertDetail">${escapeHtml(msg("bandSkipped", { reason: band.skipReason }))}</p>`
        : "";
      const nodesLine =
        band.nodeIds.length > 0
          ? `<div class="inspectorRow"><span class="inspectorLabel">${escapeHtml(msg("bandNodes"))}</span><div class="nodePillList">${band.nodeIds.map((id) => `<code class="routePill">${escapeHtml(id)}</code>`).join("")}</div></div>`
          : "";
      const waveArtifacts = snap.artifacts.filter((a) => a.wave === band.wave);
      const artifactsLine =
        waveArtifacts.length > 0
          ? `<div class="inspectorRow"><span class="inspectorLabel">${escapeHtml(msg("bandArtifacts"))} (${waveArtifacts.length})</span><div class="inspectorArtifacts">${waveArtifacts
              .map((a) => {
                const updated =
                  snap.lastSignOffRewindAtMs !== undefined &&
                  a.mtimeMs !== undefined &&
                  a.mtimeMs > snap.lastSignOffRewindAtMs;
                const updatedTag = updated
                  ? `<span class="badge badgeActive" data-updated-since-signoff="true">${escapeHtml(msg("updatedSinceSignOff"))}</span>`
                  : "";
                return `<button type="button" class="artifactButton" data-action="open-artifact" data-path="${escapeHtml(a.path)}"${a.exists ? "" : " disabled"}><div class="artifactTop"><span class="artifactLabel">${escapeHtml(a.label)}</span>${a.exists ? "" : `<span class="sectionMeta">${escapeHtml(msg("unavailable"))}</span>`}<span class="artifactTags">${updatedTag}<span class="kindTag">${escapeHtml(a.kind)}</span></span></div><code class="artifactPath" title="${escapeHtml(a.path)}">${escapeHtml(a.path)}</code></button>`;
              })
              .join("")}</div></div>`
          : "";
      const attemptsBlock =
        info.bandAttempts.length > 0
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
  function depthOf(id: string): number {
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
  }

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

function computeCriticalPath(units: readonly UiHandoffUnit[]): {
  readonly nodes: ReadonlySet<string>;
  readonly edges: ReadonlySet<string>;
} {
  const byId = new Map(units.map((u) => [u.id, u]));
  const memo = new Map<string, { readonly len: number; readonly prev?: string }>();
  const visiting = new Set<string>();
  function longest(id: string): { readonly len: number; readonly prev?: string } {
    if (memo.has(id)) return memo.get(id)!;
    if (visiting.has(id)) return { len: 1 };
    visiting.add(id);
    const u = byId.get(id);
    let bestLen = 1;
    let bestPrev: string | undefined;
    if (u) {
      for (const dep of u.dependsOn) {
        if (!byId.has(dep)) continue;
        const cand = longest(dep).len + 1;
        if (cand > bestLen) {
          bestLen = cand;
          bestPrev = dep;
        }
      }
    }
    visiting.delete(id);
    const res = { len: bestLen, ...(bestPrev ? { prev: bestPrev } : {}) };
    memo.set(id, res);
    return res;
  }
  let tail: string | undefined;
  let maxLen = 1;
  for (const u of units) {
    const r = longest(u.id);
    if (r.len > maxLen) {
      maxLen = r.len;
      tail = u.id;
    }
  }
  const nodes = new Set<string>();
  const edges = new Set<string>();
  if (tail && maxLen > 1) {
    let cur: string | undefined = tail;
    while (cur) {
      nodes.add(cur);
      const prev: string | undefined = memo.get(cur)?.prev;
      if (prev) edges.add(`${prev}->${cur}`);
      cur = prev;
    }
  }
  return { nodes, edges };
}

export function renderUnitDependencyGraph(
  snap: WorkflowUiSnapshot,
  selectedUnitId: string | undefined,
  msg: MsgFn,
  prefix: string
): { readonly html: string; readonly downstreamIds: readonly string[] } {
  if (snap.handoffUnits.length === 0) return { html: "", downstreamIds: [] };

  const preUnit = snap.precomputedLayouts?.["unit-dag"];
  const useElk = Boolean(preUnit && preUnit.nodes.length === snap.handoffUnits.length);
  const baseLayout = computeUnitDagLayout(snap.handoffUnits);
  const layout =
    useElk && preUnit
      ? {
          positions: snap.handoffUnits.map((unit, i) => ({
            unit,
            col: 0,
            row: 0,
            x: Math.round(preUnit.nodes[i]!.x - preUnit.nodes[i]!.w / 2),
            y: Math.round(preUnit.nodes[i]!.y - preUnit.nodes[i]!.h / 2),
          })),
          width: preUnit.width,
          height: preUnit.height,
          nodeW: baseLayout.nodeW,
          nodeH: baseLayout.nodeH,
        }
      : baseLayout;
  const elkEdgeMap = new Map<string, readonly { readonly x: number; readonly y: number }[]>();
  if (useElk && preUnit) {
    for (const e of preUnit.edges) {
      const fromId = snap.handoffUnits[e.from]?.id;
      const toId = snap.handoffUnits[e.to]?.id;
      if (fromId && toId && e.points.length >= 2) elkEdgeMap.set(`${fromId}->${toId}`, e.points);
    }
  }
  const critical = computeCriticalPath(snap.handoffUnits);
  const posById = new Map<string, DagNodePos>();
  for (const p of layout.positions) posById.set(p.unit.id, p);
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
  let skipGutter = 0;
  for (const target of layout.positions) {
    for (const depId of target.unit.dependsOn) {
      const source = posById.get(depId);
      if (!source) continue;
      const x1 = source.x + layout.nodeW;
      const y1 = source.y + layout.nodeH / 2;
      const x2 = target.x;
      const y2 = target.y + layout.nodeH / 2;
      const isActiveEdge =
        selectedUnitId !== undefined && (target.unit.id === selectedUnitId || source.unit.id === selectedUnitId);
      const isCritical = critical.edges.has(`${source.unit.id}->${target.unit.id}`);
      const cls = isActiveEdge
        ? "dagEdge dagEdgeActive"
        : selectedUnitId
          ? "dagEdge dagEdgeDim"
          : isCritical
            ? "dagEdge dagEdgeCritical"
            : "dagEdge";
      const marker = isActiveEdge || (!selectedUnitId && isCritical) ? "active" : "base";
      const elkPts = elkEdgeMap.get(`${source.unit.id}->${target.unit.id}`);
      let d: string;
      if (elkPts && elkPts.length >= 2) {
        d = roundedOrthogonalPath(elkPts, 6);
      } else if (target.col - source.col > 1) {
        const laneY = Math.max(4, Math.min(source.y, target.y) - 8 - (skipGutter++ % 3) * 6);
        d = roundedOrthogonalPath(
          [
            { x: x1, y: y1 },
            { x: x1 + 14, y: y1 },
            { x: x1 + 14, y: laneY },
            { x: x2 - 14, y: laneY },
            { x: x2 - 14, y: y2 },
            { x: x2 - 4, y: y2 },
          ],
          6
        );
      } else {
        const cpx = Math.round((x1 + x2) / 2);
        d = `M ${round1(x1)} ${round1(y1)} C ${cpx} ${round1(y1)}, ${cpx} ${round1(y2)}, ${round1(x2 - 4)} ${round1(y2)}`;
      }
      edgePaths.push(
        `<path class="${cls}"${isCritical ? ' data-critical="true"' : ""} d="${d}" marker-end="url(#${prefix}-arrow-${marker})"/>`
      );
    }
  }

  // Optional wave-group swimlane boxes when waveGroup metadata is present
  const groupBoxes: string[] = [];
  const byGroup = new Map<number, DagNodePos[]>();
  for (const p of layout.positions) {
    if (p.unit.waveGroup !== undefined) {
      (byGroup.get(p.unit.waveGroup) ?? byGroup.set(p.unit.waveGroup, []).get(p.unit.waveGroup)!).push(p);
    }
  }
  if (byGroup.size > 1) {
    for (const [grp, members] of byGroup) {
      const gx1 = Math.min(...members.map((m) => m.x)) - 6;
      const gy1 = Math.min(...members.map((m) => m.y)) - 6;
      const gx2 = Math.max(...members.map((m) => m.x + layout.nodeW)) + 6;
      const gy2 = Math.max(...members.map((m) => m.y + layout.nodeH)) + 6;
      groupBoxes.push(
        `<rect class="dagGroupBox" x="${gx1}" y="${gy1}" width="${gx2 - gx1}" height="${gy2 - gy1}" rx="8" /><text class="dagGroupLabel" x="${gx1 + 6}" y="${gy1 + 10}">G${grp}</text>`
      );
    }
  }

  const svgOverlay = `<svg class="dagEdges"${useElk ? ' data-layout-engine="elk"' : ""} width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" aria-hidden="true" focusable="false"><defs><marker id="${prefix}-arrow-base" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 7 4 L 0 7 z" class="dagArrowBase"/></marker><marker id="${prefix}-arrow-active" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 7 4 L 0 7 z" class="dagArrowActive"/></marker></defs>${groupBoxes.join("")}${edgePaths.join("")}</svg>`;

  function formatUnitNodeMeta(u: UiHandoffUnit, isActiveUnit: boolean, status: string | null): string {
    if (isActiveUnit && snap.requiredGates.length > 0) return `${snap.passedGates.length}/${snap.requiredGates.length}`;
    if (status === "done") return msg("statusDone");
    if (status === "skipped") return msg("statusSkipped");
    if (u.requiredGates.length > 0) return msg("gateCount", { count: u.requiredGates.length });
    return u.waveGroup !== undefined ? `G${u.waveGroup}` : "";
  }

  const nodeButtons = layout.positions
    .map(function renderUnitNodeButton(pos) {
      const u = pos.unit;
      const isActiveUnit = u.id === snap.unitId;
      const isSelected = u.id === selectedUnitId;
      const isRelated = relatedIds.has(u.id);
      const isCritical = !selectedUnitId && critical.nodes.has(u.id);
      const explicitOutcome = snap.unitStatuses?.[u.id] ?? (isActiveUnit ? snap.unitOutcome : undefined);
      const status =
        explicitOutcome === "Committed"
          ? "done"
          : explicitOutcome === "Skipped"
            ? "skipped"
            : explicitOutcome === "Active"
              ? "running"
              : null;
      const cls = [
        "dagNode",
        status ? `graphNode-${status}` : "",
        isSelected ? "graphNodeSelected" : "",
        isCritical ? "dagNodeCritical" : "",
        selectedUnitId && !isRelated ? "dagNodeDim" : "",
      ]
        .filter(Boolean)
        .join(" ");
      const meta = formatUnitNodeMeta(u, isActiveUnit, status);
      return `<button type="button" class="${cls}" style="left:${pos.x}px;top:${pos.y}px;width:${layout.nodeW}px;height:${layout.nodeH}px" data-action="select-unit" data-unit="${escapeHtml(u.id)}" aria-pressed="${isSelected ? "true" : "false"}"><span class="graphNodeTop">${status ? glyphNode(statusGlyphFor(status)) : ""}<span class="graphNodeName">${escapeHtml(u.id)}</span></span>${meta ? `<span class="graphNodeMeta">${escapeHtml(meta)}</span>` : ""}</button>`;
    })
    .join("");

  const criticalBadge =
    critical.nodes.size > 1
      ? `<span class="sectionMeta">${escapeHtml(msg("criticalPathCount", { count: critical.nodes.size }))}</span>`
      : "";
  const html = `<section class="graphCard graphSpanFull" aria-labelledby="${prefix}-unit-graph-title"><div class="graphHeader"><h3 id="${prefix}-unit-graph-title" class="graphTitle">${escapeHtml(msg("unitGraph"))}</h3><span class="sectionMeta">${escapeHtml(`${snap.handoffUnits.length}`)}${criticalBadge ? ` · ${criticalBadge}` : ""}</span></div><p class="graphHint">${escapeHtml(msg("graphHint"))}</p><div class="graphScroll" data-scroll-key="unit-graph"><div class="dagCanvas" role="group" aria-label="${escapeHtml(msg("implementationUnits"))}" style="width:${layout.width}px;height:${layout.height}px">${svgOverlay}${nodeButtons}</div></div></section>`;
  return { html, downstreamIds };
}
