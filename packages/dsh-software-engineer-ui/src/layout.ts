// Pure SVG diagram primitives for ELK-positioned FSM & CFSM graphs (Zero DOM, Zero I/O, Zero Async).

import { escapeHtml } from "./messages.js";

export interface LayoutTransition {
  readonly from: string;
  readonly to: string;
  readonly trigger?: string;
  readonly triggerKind?: "request" | "fact" | "duplicate";
  readonly error?: string;
  readonly output?: string;
  readonly flags?: readonly string[];
  readonly status?: "observed" | "expected" | "mismatch";
}

export interface NodeSizeSpec {
  readonly w: number;
  readonly h: number;
}

export interface StateCompartmentLayout extends NodeSizeSpec {
  readonly headerText: string;
  readonly compartmentLines: readonly string[];
}

export interface RectBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export type StateRole = "start" | "terminal" | "error" | "dead-end" | "normal";

const TERMINAL_STEMS =
  "done|complet|clos|cancel|fail|reject|expir|archiv|delet|refund|paid|captur|settl|final|terminat|stop|abort".split(
    "|",
  );
const ERROR_STEMS = "error|fail|reject|cancel|abort|timeout|invalid|denied".split("|");

function stateWords(label: string): readonly string[] {
  return label
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

function hasAnyStem(label: string, stems: readonly string[]): boolean {
  const words = stateWords(label);
  return words.some((word) => stems.some((stem) => word.startsWith(stem)));
}

/** Single source of truth for state classification shared by ELK layer constraints and SVG rendering. */
export function classifyStateRole(
  label: string,
  info: {
    readonly isStart: boolean;
    readonly hasEdges: boolean;
    readonly outNonSelf: number;
    readonly isTerminal?: boolean;
  },
): StateRole {
  if (hasAnyStem(label, ERROR_STEMS)) {
    return "error";
  }
  if (info.isTerminal) {
    return "terminal";
  }
  if (info.hasEdges && info.outNonSelf === 0) {
    return hasAnyStem(label, TERMINAL_STEMS) ? "terminal" : "dead-end";
  }
  return info.isStart ? "start" : "normal";
}

export interface BoundsAccumulator {
  readonly includePoint: (x: number, y: number, padX?: number, padY?: number) => void;
  readonly includeBox: (
    x: number,
    y: number,
    w: number,
    h: number,
    padX?: number,
    padY?: number,
  ) => void;
  readonly bounds: () => {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  };
}

/** Monotonic bounding-box accumulator ensuring every painted SVG element fits strictly inside viewBox. */
export function createBoundsAccumulator(): BoundsAccumulator {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  return {
    includePoint(x, y, padX = 0, padY = padX) {
      minX = Math.min(minX, x - padX);
      maxX = Math.max(maxX, x + padX);
      minY = Math.min(minY, y - padY);
      maxY = Math.max(maxY, y + padY);
    },
    includeBox(x, y, w, h, padX = 0, padY = padX) {
      minX = Math.min(minX, x - padX);
      maxX = Math.max(maxX, x + w + padX);
      minY = Math.min(minY, y - padY);
      maxY = Math.max(maxY, y + h + padY);
    },
    bounds() {
      return Number.isFinite(minX)
        ? { minX, minY, maxX, maxY }
        : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    },
  };
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function protocolTextLimit(_sourcePath: string): number {
  return 32_768;
}

export function protocolBlockKey(sourcePath: string, label: string): string {
  return JSON.stringify([sourcePath, label]);
}

export function machineLayoutKey(blockKey: string, machineName: string, scope?: string): string {
  return scope
    ? `machine:${scope}:${blockKey}:${machineName}`
    : `machine:${blockKey}:${machineName}`;
}

export function cfsmLayoutKey(key: string, scope?: string): string {
  return scope ? `cfsm:${scope}:${key}` : `cfsm:${key}`;
}

export function mergedCfsmLayoutKey(scope?: string): string {
  return scope ? `cfsm:merged:${scope}` : "cfsm:merged";
}

export function contextMachineLayoutKey(scopeName: string, scope?: string): string {
  return scope ? `ctx:${scope}:${scopeName}` : `ctx:${scopeName}`;
}

export function contextCfsmLayoutKey(entryKey: string, scope?: string): string {
  return scope ? `cfsm:${scope}:${entryKey}` : `cfsm:${entryKey}`;
}

export function domainDepsLayoutKey(key: string, scope?: string): string {
  return scope ? `domdeps:${scope}:${key}` : `domdeps:${key}`;
}

export function perDomainLayoutKey(parentKey: string, domain: string, scope?: string): string {
  return scope ? `perdom:${scope}:${parentKey}:${domain}` : `perdom:${parentKey}:${domain}`;
}

export function traceabilityLayoutKey(scope?: string): string {
  return scope ? `traceability:${scope}` : "traceability";
}

export function architectureLayoutKey(scope?: string): string {
  return scope ? `architecture:${scope}` : "architecture";
}

export function diagramLabel(value: string, columns = 28): string {
  let width = 0;
  let prefix = "";
  for (const char of value) {
    width += char.charCodeAt(0) > 255 ? 2 : 1;
    if (width > columns - 1) {
      return escapeHtml(`${prefix}…`);
    }
    prefix += char;
  }
  return escapeHtml(value);
}

function textColumns(value: string): number {
  let width = 0;
  for (const char of value) {
    width += char.charCodeAt(0) > 255 ? 2 : 1;
  }
  return width;
}

export function textWidth(value: string, columns = 28): number {
  return Math.min(columns, textColumns(value)) * 8.2 + 28;
}

export function computeStateNodeSpec(
  label: string,
  detail?: {
    readonly params?: string;
    readonly views: readonly string[];
    readonly subs: readonly string[];
  },
): StateCompartmentLayout {
  const headerText = detail?.params ? `${label}(${detail.params})` : label;
  const lines: string[] = [];
  if (detail) {
    for (const v of detail.views.slice(0, 2)) {
      lines.push(`entry / ${v}`);
    }
    if (detail.views.length > 2) {
      lines.push(`entry / +${detail.views.length - 2} more`);
    }
    for (const s of detail.subs.slice(0, 2)) {
      lines.push(`do / ${s}`);
    }
    if (detail.subs.length > 2) {
      lines.push(`do / +${detail.subs.length - 2} more`);
    }
  }
  if (lines.length === 0) {
    return {
      w: Math.max(116, Math.min(240, textWidth(headerText, 26))),
      h: 38,
      headerText,
      compartmentLines: [],
    };
  }
  const maxLineW = Math.max(
    textWidth(headerText, 26),
    ...lines.map((line) => Math.min(32, textColumns(line)) * 6.8 + 26),
  );
  return {
    w: Math.max(148, Math.min(256, maxLineW)),
    h: 30 + lines.length * 15 + 8,
    headerText,
    compartmentLines: lines,
  };
}

export function formatTransitionLabels(t: LayoutTransition): {
  readonly trigger: string;
  readonly line1: string;
  readonly line2?: string;
} {
  const tagParts: string[] = [];
  if (t.triggerKind === "fact" || t.flags?.includes("fact")) {
    tagParts.push("FACT");
  }
  if (t.triggerKind === "duplicate" || t.flags?.includes("duplicate")) {
    tagParts.push("DUP");
  }
  if (t.flags?.includes("noFx")) {
    tagParts.push("NO-FX");
  }
  const tagPrefix = tagParts.length > 0 ? `[${tagParts.join("·")}] ` : "";
  let labeledTrigger = "";
  if (t.trigger) {
    labeledTrigger = `${tagPrefix}${t.trigger}`;
  } else if (tagParts.length > 0) {
    labeledTrigger = `[${tagParts.join("·")}]`;
  }
  let second: string | undefined;
  if (t.error) {
    second = `/ Err: ${t.error}`;
  } else if (t.output) {
    second = `/ ${t.output}`;
  }
  const line1 = labeledTrigger || second || "";
  const line2 = labeledTrigger && second ? second : undefined;
  let plainFallback = "";
  if (t.output) {
    plainFallback = `/ ${t.output}`;
  } else if (t.error) {
    plainFallback = `/ Err: ${t.error}`;
  }
  const plainLine1 = t.trigger ?? plainFallback;
  const plainLine2 = t.trigger && second ? second : undefined;
  const trigger = plainLine2 ? `${plainLine1} ${plainLine2}` : plainLine1;
  return { trigger, line1, ...(line2 ? { line2 } : {}) };
}

export function domainToneClass(label: string): string {
  const dom = label.includes(".") ? label.slice(0, label.indexOf(".")) : label;
  let hash = 0;
  for (let i = 0; i < dom.length; i++) {
    hash = (hash * 31 + dom.charCodeAt(i)) >>> 0;
  }
  return `protocolTone-${hash % 4}`;
}

export function arrowHeadPoints(
  tipX: number,
  tipY: number,
  fromX: number,
  fromY: number,
  size = 7.5,
): string {
  const dx = tipX - fromX;
  const dy = tipY - fromY;
  const len = Math.hypot(dx, dy);
  const ux = len > 0.001 ? dx / len : 1;
  const uy = len > 0.001 ? dy / len : 0;
  const bx = tipX - ux * size;
  const by = tipY - uy * size;
  const halfW = size * 0.52;
  const px = -uy * halfW;
  const py = ux * halfW;
  return `${round1(tipX)},${round1(tipY)} ${round1(bx + px)},${round1(by + py)} ${round1(bx - px)},${round1(by - py)}`;
}

export function cubicPoint(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
  t = 0.5,
): { readonly x: number; readonly y: number } {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * x0 + 3 * uu * t * x1 + 3 * u * tt * x2 + ttt * x3,
    y: uuu * y0 + 3 * uu * t * y1 + 3 * u * tt * y2 + ttt * y3,
  };
}

export function roundedOrthogonalPath(
  pts: readonly { readonly x: number; readonly y: number }[],
  radius = 8,
): string {
  if (pts.length === 0) {
    return "";
  }
  if (pts.length === 1) {
    return `M ${round1(pts[0]!.x)} ${round1(pts[0]!.y)}`;
  }
  const parts = [`M ${round1(pts[0]!.x)} ${round1(pts[0]!.y)}`];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]!;
    const cur = pts[i]!;
    const next = pts[i + 1]!;
    const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    const d2 = Math.hypot(next.x - cur.x, next.y - cur.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 0.5) {
      parts.push(`L ${round1(cur.x)} ${round1(cur.y)}`);
      continue;
    }
    const ax = cur.x - ((cur.x - prev.x) / d1) * r;
    const ay = cur.y - ((cur.y - prev.y) / d1) * r;
    const bx = cur.x + ((next.x - cur.x) / d2) * r;
    const by = cur.y + ((next.y - cur.y) / d2) * r;
    parts.push(
      `L ${round1(ax)} ${round1(ay)} Q ${round1(cur.x)} ${round1(cur.y)} ${round1(bx)} ${round1(by)}`,
    );
  }
  const last = pts[pts.length - 1]!;
  parts.push(`L ${round1(last.x)} ${round1(last.y)}`);
  return parts.join(" ");
}

function boxesOverlap(a: RectBox, b: RectBox, pad = 4): number {
  const ox = Math.min(a.x + a.w, b.x + b.w + pad) - Math.max(a.x, b.x - pad);
  const oy = Math.min(a.y + a.h, b.y + b.h + pad) - Math.max(a.y, b.y - pad);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

const SPATIAL_CELL_SIZE = 96;

interface SpatialBoxEntry {
  readonly box: RectBox;
  readonly pad: number;
  readonly weight: number;
}

export interface SpatialGridIndex {
  readonly insert: (box: RectBox, pad: number, weight: number) => void;
  readonly overlapScore: (box: RectBox) => number;
}

export function createSpatialGridIndex(cellSize = SPATIAL_CELL_SIZE): SpatialGridIndex {
  const cells = new Map<string, SpatialBoxEntry[]>();

  function cellRange(box: RectBox, pad: number): readonly [number, number, number, number] {
    return [
      Math.floor((box.x - pad) / cellSize),
      Math.floor((box.x + box.w + pad) / cellSize),
      Math.floor((box.y - pad) / cellSize),
      Math.floor((box.y + box.h + pad) / cellSize),
    ];
  }

  return {
    insert(box, pad, weight) {
      const entry: SpatialBoxEntry = { box, pad, weight };
      const [x0, x1, y0, y1] = cellRange(box, pad);
      for (let gx = x0; gx <= x1; gx++) {
        for (let gy = y0; gy <= y1; gy++) {
          const key = `${gx},${gy}`;
          const list = cells.get(key);
          if (list) {
            list.push(entry);
          } else {
            cells.set(key, [entry]);
          }
        }
      }
    },
    overlapScore(box) {
      const [x0, x1, y0, y1] = cellRange(box, 6);
      const seen = new Set<SpatialBoxEntry>();
      let score = 0;
      for (let gx = x0; gx <= x1; gx++) {
        for (let gy = y0; gy <= y1; gy++) {
          const list = cells.get(`${gx},${gy}`);
          if (!list) {
            continue;
          }
          for (const entry of list) {
            if (seen.has(entry)) {
              continue;
            }
            seen.add(entry);
            score += boxesOverlap(box, entry.box, entry.pad) * entry.weight;
          }
        }
      }
      return score;
    },
  };
}

export function placeEdgeLabel(
  candidates: readonly { readonly x: number; readonly y: number }[],
  w: number,
  h: number,
  nodeBoxes: readonly RectBox[],
  placedLabels: RectBox[],
  spatialGrid?: SpatialGridIndex,
): { readonly x: number; readonly y: number } {
  let grid = spatialGrid;
  if (!grid && nodeBoxes.length + placedLabels.length > 24) {
    grid = createSpatialGridIndex();
    for (const nb of nodeBoxes) {
      grid.insert(nb, 6, 20);
    }
    for (const lb of placedLabels) {
      grid.insert(lb, 4, 35);
    }
  }
  let best = candidates[0] ?? { x: 0, y: 0 };
  let bestScore = Number.POSITIVE_INFINITY;
  const offsets = [0, -18, 18, -34, 34];
  for (let ci = 0; ci < candidates.length; ci++) {
    const base = candidates[ci]!;
    for (let oi = 0; oi < offsets.length; oi++) {
      const cy = base.y + offsets[oi]!;
      const box: RectBox = { x: base.x - w / 2, y: cy - h / 2, w, h };
      let score = ci * 8 + Math.abs(offsets[oi]!) * 0.6;
      if (grid) {
        score += grid.overlapScore(box);
      } else {
        for (const nb of nodeBoxes) {
          score += boxesOverlap(box, nb, 6) * 20;
        }
        for (const lb of placedLabels) {
          score += boxesOverlap(box, lb, 4) * 35;
        }
      }
      if (score < bestScore) {
        bestScore = score;
        best = { x: base.x, y: cy };
        if (score === 0) {
          break;
        }
      }
    }
    if (bestScore === 0) {
      break;
    }
  }
  const placed: RectBox = { x: best.x - w / 2, y: best.y - h / 2, w, h };
  placedLabels.push(placed);
  if (spatialGrid) {
    spatialGrid.insert(placed, 4, 35);
  }
  return best;
}

export function measureEdgeLabelPill(
  line1: string,
  line2?: string,
  columns = 26,
): { readonly w: number; readonly h: number } {
  const w1 = Math.min(columns, textColumns(line1)) * 7.6 + 20;
  const w2 = line2 ? Math.min(columns, textColumns(line2)) * 7.0 + 20 : 0;
  const w = Math.max(48, Math.min(236, Math.max(w1, w2)));
  return { w, h: line2 ? 34 : 22 };
}

export function renderEdgeLabelPill(
  cx: number,
  cy: number,
  line1: string,
  line2?: string,
  columns = 26,
): string {
  const { w, h } = measureEdgeLabelPill(line1, line2, columns);
  if (line2) {
    return `<g class="protocolEdgeLabelGroup"><rect class="protocolEdgeLabelBg" x="${round1(cx - w / 2)}" y="${round1(cy - h / 2)}" width="${round1(w)}" height="${h}" rx="9" /><text class="protocolEdgeLabel" x="${round1(cx)}" y="${round1(cy - 3.5)}" text-anchor="middle">${diagramLabel(line1, columns)}</text><text class="protocolEdgeLabelSub" x="${round1(cx)}" y="${round1(cy + 11.5)}" text-anchor="middle">${diagramLabel(line2, columns)}</text></g>`;
  }
  return `<g class="protocolEdgeLabelGroup"><rect class="protocolEdgeLabelBg" x="${round1(cx - w / 2)}" y="${round1(cy - h / 2)}" width="${round1(w)}" height="${h}" rx="11" /><text class="protocolEdgeLabel" x="${round1(cx)}" y="${round1(cy + 4)}" text-anchor="middle">${diagramLabel(line1, columns)}</text></g>`;
}

export interface DiagramLegendItem {
  readonly kind:
    | "start"
    | "terminal"
    | "request"
    | "fact"
    | "error"
    | "self"
    | "back"
    | "port"
    | "observed"
    | "expected"
    | "warning";
  readonly label: string;
}

export function renderDiagramLegend(items: readonly DiagramLegendItem[]): string {
  if (items.length === 0) {
    return "";
  }
  const chips = items
    .map(
      (it) =>
        `<span class="diagramLegendItem"><span class="diagramLegendSwatch diagramLegend-${it.kind}" aria-hidden="true"></span>${escapeHtml(it.label)}</span>`,
    )
    .join("");
  return `<div class="diagramLegend" aria-label="Diagram legend">${chips}</div>`;
}

export function wrapDiagramFrame(
  title: string,
  scrollKey: string,
  svgMarkup: string,
  extraMeta?: string,
  legendItems?: readonly DiagramLegendItem[],
  options?: { readonly showPathFilter?: boolean; readonly showLabelToggle?: boolean },
): string {
  const metaHtml = extraMeta ? `<span class="diagramMeta">${extraMeta}</span>` : "";
  const titleHtml = `<span class="diagramToolbarTitle" title="${escapeHtml(title)}">${escapeHtml(title)}</span>`;
  const hintHtml = `<span class="diagramToolbarHint">Drag pan · / search · F fullscreen · Esc close</span>`;
  const searchHtml = `<input type="search" class="diagramSearchInput" data-diagram-search placeholder="Search nodes (/)" aria-label="Search nodes in diagram" />`;
  const warnBtnHtml = `<button type="button" class="diagramBtn diagramWarnBtn" tabindex="-1" data-diagram-action="next-warning" hidden title="Jump to next warning (])" aria-label="Jump to next warning">⚠</button>`;
  const filterBtn = options?.showPathFilter
    ? `<button type="button" class="diagramBtn" tabindex="-1" data-diagram-action="cycle-filter" title="Filter paths (All / Happy / Errors)" aria-label="Filter diagram paths">All</button>`
    : "";
  const labelsBtn = options?.showLabelToggle
    ? `<button type="button" class="diagramBtn" tabindex="-1" data-diagram-action="toggle-labels" aria-pressed="true" title="Toggle edge labels (always vs hover)" aria-label="Toggle edge labels">Labels</button>`
    : "";
  const legendHtml = legendItems?.length ? renderDiagramLegend(legendItems) : "";
  const key = escapeHtml(scrollKey);
  return `<div class="diagramFrame" data-diagram-frame data-diagram-key="${key}" data-zoom="1" data-fitted="auto" data-path-filter="all"><div class="diagramToolbar"><span class="diagramToolbarMeta">${titleHtml}${metaHtml}</span><div class="diagramControls" role="toolbar" aria-label="${escapeHtml(title)}">${hintHtml}${searchHtml}${warnBtnHtml}${filterBtn}${labelsBtn}<button type="button" class="diagramBtn" tabindex="0" data-diagram-action="zoom-out" aria-keyshortcuts="-" title="Zoom out (−)" aria-label="Zoom out">−</button><button type="button" class="diagramBtn diagramZoomValue" tabindex="-1" data-diagram-action="zoom-reset" data-diagram-zoom-label aria-keyshortcuts="1" title="Reset zoom to 100% (1)">100%</button><button type="button" class="diagramBtn" tabindex="-1" data-diagram-action="zoom-in" aria-keyshortcuts="+" title="Zoom in (+)" aria-label="Zoom in">+</button><button type="button" class="diagramBtn" tabindex="-1" data-diagram-action="zoom-fit" aria-pressed="false" aria-keyshortcuts="0" title="Fit diagram to frame (0)" aria-label="Fit diagram to frame">Fit</button><button type="button" class="diagramBtn" tabindex="-1" data-diagram-action="expand" aria-pressed="false" aria-keyshortcuts="f" title="Expand diagram (F)" aria-label="Expand diagram">⤢</button><button type="button" class="diagramBtn" tabindex="-1" data-diagram-action="copy-svg" title="Copy SVG" aria-label="Copy SVG">SVG</button></div></div><div class="diagramFilterBar" data-diagram-domain-bar hidden></div><div class="diagramStage"><div class="protocolSvgWrap" tabindex="0" data-scroll-key="${key}" role="group" aria-label="${escapeHtml(title)}">${svgMarkup}</div><div class="diagramMinimap" data-diagram-minimap hidden aria-hidden="true"></div></div><div class="diagramInspector" data-diagram-inspector hidden role="status" aria-live="polite"></div>${legendHtml}</div>`;
}
