// Pure Sugiyama + dummy-node + Brandes-Kopf-aligned SVG layout & routing engine (Zero DOM, Zero I/O, Zero Async).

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

export interface LayoutNode {
  readonly index: number;
  readonly label: string;
  readonly rank: number;
  readonly row: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface LayoutEdge {
  readonly from: number;
  readonly to: number;
  readonly trigger: string;
  readonly triggerLine1: string;
  readonly triggerLine2?: string;
  readonly triggerKind?: "request" | "fact" | "duplicate";
  readonly error?: string;
  readonly flags?: readonly string[];
  readonly isBack: boolean;
  readonly status?: "observed" | "expected" | "mismatch";
  readonly waypoints: readonly { readonly x: number; readonly y: number }[];
  readonly srcPortY: number;
  readonly dstPortY: number;
}

export interface ClusterBox {
  readonly name: string;
  readonly tone: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface RectBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function diagramLabel(value: string, columns = 28): string {
  let width = 0;
  let prefix = "";
  for (const char of value) {
    width += char.charCodeAt(0) > 255 ? 2 : 1;
    if (width > columns - 1) return escapeHtml(`${prefix}…`);
    prefix += char;
  }
  return escapeHtml(value);
}

function textColumns(value: string): number {
  let width = 0;
  for (const char of value) width += char.charCodeAt(0) > 255 ? 2 : 1;
  return width;
}

export function textWidth(value: string, columns = 28): number {
  return Math.min(columns, textColumns(value)) * 8.2 + 28;
}

export function computeStateNodeSpec(
  label: string,
  detail?: { readonly params?: string; readonly views: readonly string[]; readonly subs: readonly string[] }
): StateCompartmentLayout {
  const headerText = detail?.params ? `${label}(${detail.params})` : label;
  const lines: string[] = [];
  if (detail) {
    for (const v of detail.views.slice(0, 2)) lines.push(`entry / ${v}`);
    if (detail.views.length > 2) lines.push(`entry / +${detail.views.length - 2} more`);
    for (const s of detail.subs.slice(0, 2)) lines.push(`do / ${s}`);
    if (detail.subs.length > 2) lines.push(`do / +${detail.subs.length - 2} more`);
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
    ...lines.map((line) => Math.min(32, textColumns(line)) * 6.8 + 26)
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
  if (t.triggerKind === "fact" || t.flags?.includes("fact")) tagParts.push("FACT");
  if (t.triggerKind === "duplicate" || t.flags?.includes("duplicate")) tagParts.push("DUP");
  if (t.flags?.includes("noFx")) tagParts.push("NO-FX");
  const tagPrefix = tagParts.length > 0 ? `[${tagParts.join("·")}] ` : "";
  const labeledTrigger = t.trigger ? `${tagPrefix}${t.trigger}` : tagParts.length > 0 ? `[${tagParts.join("·")}]` : "";
  const second = t.error ? `/ Err: ${t.error}` : t.output ? `/ ${t.output}` : undefined;
  const line1 = labeledTrigger || second || "";
  const line2 = labeledTrigger && second ? second : undefined;
  const plainLine1 = t.trigger ?? (t.output ? `/ ${t.output}` : t.error ? `/ Err: ${t.error}` : "");
  const plainLine2 = t.trigger && second ? second : undefined;
  const trigger = plainLine2 ? `${plainLine1} ${plainLine2}` : plainLine1;
  return { trigger, line1, ...(line2 ? { line2 } : {}) };
}

export function domainToneClass(label: string): string {
  const dom = label.includes(".") ? label.slice(0, label.indexOf(".")) : label;
  let hash = 0;
  for (let i = 0; i < dom.length; i++) hash = (hash * 31 + dom.charCodeAt(i)) >>> 0;
  return `protocolTone-${hash % 4}`;
}

export function arrowHeadPoints(tipX: number, tipY: number, fromX: number, fromY: number, size = 7.5): string {
  const dx = tipX - fromX,
    dy = tipY - fromY,
    len = Math.hypot(dx, dy);
  const ux = len > 0.001 ? dx / len : 1,
    uy = len > 0.001 ? dy / len : 0;
  const bx = tipX - ux * size,
    by = tipY - uy * size,
    halfW = size * 0.52;
  const px = -uy * halfW,
    py = ux * halfW;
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
  t = 0.5
): { readonly x: number; readonly y: number } {
  const u = 1 - t;
  const tt = t * t,
    uu = u * u,
    uuu = uu * u,
    ttt = tt * t;
  return {
    x: uuu * x0 + 3 * uu * t * x1 + 3 * u * tt * x2 + ttt * x3,
    y: uuu * y0 + 3 * uu * t * y1 + 3 * u * tt * y2 + ttt * y3,
  };
}

export function smoothPolylinePath(pts: readonly { readonly x: number; readonly y: number }[]): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M ${round1(pts[0]!.x)} ${round1(pts[0]!.y)}`;
  if (pts.length === 2) {
    const a = pts[0]!,
      b = pts[1]!;
    if (Math.abs(a.y - b.y) < 1) return `M ${round1(a.x)} ${round1(a.y)} L ${round1(b.x)} ${round1(b.y)}`;
    const cx = (a.x + b.x) / 2;
    return `M ${round1(a.x)} ${round1(a.y)} C ${round1(cx)} ${round1(a.y)}, ${round1(cx)} ${round1(b.y)}, ${round1(b.x)} ${round1(b.y)}`;
  }
  const parts = [`M ${round1(pts[0]!.x)} ${round1(pts[0]!.y)}`];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    const c1x = p1.x + (p2.x - p0.x) / 6;
    const c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6;
    const c2y = p2.y - (p3.y - p1.y) / 6;
    parts.push(`C ${round1(c1x)} ${round1(c1y)}, ${round1(c2x)} ${round1(c2y)}, ${round1(p2.x)} ${round1(p2.y)}`);
  }
  return parts.join(" ");
}

export function roundedOrthogonalPath(pts: readonly { readonly x: number; readonly y: number }[], radius = 8): string {
  if (pts.length < 2) return smoothPolylinePath(pts);
  const parts = [`M ${round1(pts[0]!.x)} ${round1(pts[0]!.y)}`];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]!,
      cur = pts[i]!,
      next = pts[i + 1]!;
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
    parts.push(`L ${round1(ax)} ${round1(ay)} Q ${round1(cur.x)} ${round1(cur.y)} ${round1(bx)} ${round1(by)}`);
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

export function placeEdgeLabel(
  candidates: readonly { readonly x: number; readonly y: number }[],
  w: number,
  h: number,
  nodeBoxes: readonly RectBox[],
  placedLabels: RectBox[]
): { readonly x: number; readonly y: number } {
  let best = candidates[0] ?? { x: 0, y: 0 };
  let bestScore = Number.POSITIVE_INFINITY;
  const offsets = [0, -18, 18, -34, 34];
  for (let ci = 0; ci < candidates.length; ci++) {
    const base = candidates[ci]!;
    for (let oi = 0; oi < offsets.length; oi++) {
      const cy = base.y + offsets[oi]!;
      const box: RectBox = { x: base.x - w / 2, y: cy - h / 2, w, h };
      let score = ci * 8 + Math.abs(offsets[oi]!) * 0.6;
      for (const nb of nodeBoxes) score += boxesOverlap(box, nb, 6) * 20;
      for (const lb of placedLabels) score += boxesOverlap(box, lb, 4) * 35;
      if (score < bestScore) {
        bestScore = score;
        best = { x: base.x, y: cy };
        if (score === 0) break;
      }
    }
    if (bestScore === 0) break;
  }
  placedLabels.push({ x: best.x - w / 2, y: best.y - h / 2, w, h });
  return best;
}

export function renderEdgeLabelPill(cx: number, cy: number, line1: string, line2?: string, columns = 26): string {
  const w1 = Math.min(columns, textColumns(line1)) * 7.6 + 20;
  const w2 = line2 ? Math.min(columns, textColumns(line2)) * 7.0 + 20 : 0;
  const w = Math.max(48, Math.min(236, Math.max(w1, w2)));
  if (line2) {
    const h = 34;
    return `<g class="protocolEdgeLabelGroup"><rect class="protocolEdgeLabelBg" x="${round1(cx - w / 2)}" y="${round1(cy - h / 2)}" width="${round1(w)}" height="${h}" rx="9" /><text class="protocolEdgeLabel" x="${round1(cx)}" y="${round1(cy - 3.5)}" text-anchor="middle">${diagramLabel(line1, columns)}</text><text class="protocolEdgeLabelSub" x="${round1(cx)}" y="${round1(cy + 11.5)}" text-anchor="middle">${diagramLabel(line2, columns)}</text></g>`;
  }
  return `<g class="protocolEdgeLabelGroup"><rect class="protocolEdgeLabelBg" x="${round1(cx - w / 2)}" y="${round1(cy - 11)}" width="${round1(w)}" height="22" rx="11" /><text class="protocolEdgeLabel" x="${round1(cx)}" y="${round1(cy + 4)}" text-anchor="middle">${diagramLabel(line1, columns)}</text></g>`;
}

export function wrapDiagramFrame(title: string, scrollKey: string, svgMarkup: string, extraMeta?: string): string {
  const metaHtml = extraMeta ? `<span class="diagramMeta">${extraMeta}</span>` : "";
  return `<div class="diagramFrame" data-diagram-frame data-zoom="1"><div class="diagramToolbar"><span class="diagramToolbarMeta">${metaHtml}</span><div class="diagramControls" role="toolbar" aria-label="${escapeHtml(title)}"><button type="button" class="diagramBtn" data-diagram-action="zoom-out" title="Zoom out" aria-label="Zoom out">−</button><button type="button" class="diagramBtn" data-diagram-action="zoom-fit" title="Fit to width" aria-label="Fit to width">Fit</button><button type="button" class="diagramBtn" data-diagram-action="zoom-in" title="Zoom in" aria-label="Zoom in">+</button><button type="button" class="diagramBtn" data-diagram-action="expand" title="Toggle fullscreen" aria-label="Toggle fullscreen">⤢</button><button type="button" class="diagramBtn" data-diagram-action="copy-svg" title="Copy SVG" aria-label="Copy SVG">SVG</button></div></div><div class="protocolSvgWrap" tabindex="0" data-scroll-key="${escapeHtml(scrollKey)}" role="group" aria-label="${escapeHtml(title)}">${svgMarkup}</div></div>`;
}

// ── Sugiyama Layout with Dummy Nodes, Transpose & Brandes-Kopf Alignment ────

interface InternalNode {
  readonly id: number;
  readonly isDummy: boolean;
  readonly rank: number;
  readonly w: number;
  readonly h: number;
  row: number;
  y: number;
}

function countPairCrossings(
  leftLayer: readonly number[],
  rightLayer: readonly number[],
  succs: readonly (readonly number[])[]
): number {
  const posR = new Map<number, number>();
  rightLayer.forEach((id, i) => posR.set(id, i));
  const pairs: [number, number][] = [];
  leftLayer.forEach((u, lu) => {
    for (const v of succs[u]!) {
      const rv = posR.get(v);
      if (rv !== undefined) pairs.push([lu, rv]);
    }
  });
  let crossings = 0;
  for (let i = 0; i < pairs.length; i++) {
    const [a1, b1] = pairs[i]!;
    for (let j = i + 1; j < pairs.length; j++) {
      const [a2, b2] = pairs[j]!;
      if ((a1 < a2 && b1 > b2) || (a1 > a2 && b1 < b2)) crossings += 1;
    }
  }
  return crossings;
}

export function computeSugiyamaLayout(
  labels: readonly string[],
  transitions: readonly LayoutTransition[],
  mode: "state" | "relation",
  nodeSizes?: readonly NodeSizeSpec[]
): {
  readonly nodes: readonly LayoutNode[];
  readonly edges: readonly LayoutEdge[];
  readonly clusters: readonly ClusterBox[];
  readonly inDegree: readonly number[];
  readonly outNonSelf: readonly number[];
} {
  const n = labels.length;
  const indices = new Map(labels.map((label, i) => [label, i]));
  const seen = new Set<string>();
  const rawEdges: {
    from: number;
    to: number;
    trigger: string;
    line1: string;
    line2?: string;
    triggerKind?: "request" | "fact" | "duplicate";
    error?: string;
    flags?: readonly string[];
    status?: "observed" | "expected" | "mismatch";
  }[] = [];
  const adj: number[][] = Array.from({ length: n }, () => []);
  const inDegree = new Array<number>(n).fill(0);
  const outNonSelf = new Array<number>(n).fill(0);

  for (const t of transitions) {
    const from = indices.get(t.from);
    const to = indices.get(t.to);
    if (from === undefined || to === undefined) continue;
    const { trigger, line1, line2 } = formatTransitionLabels(t);
    const key = JSON.stringify([from, to, trigger]);
    if (seen.has(key)) continue;
    seen.add(key);
    rawEdges.push({
      from,
      to,
      trigger,
      line1,
      ...(line2 ? { line2 } : {}),
      ...(t.triggerKind ? { triggerKind: t.triggerKind } : {}),
      ...(t.error ? { error: t.error } : {}),
      ...(t.flags?.length ? { flags: t.flags } : {}),
      ...(t.status ? { status: t.status } : {}),
    });
    if (from !== to) {
      adj[from]!.push(to);
      inDegree[to]! += 1;
      outNonSelf[from]! += 1;
    }
  }

  // 1. Cycle removal via DFS
  const color = new Array<number>(n).fill(0);
  const backPairs = new Set<string>();
  const dfsOrder: number[] = [];
  for (let i = 0; i < n; i++) if (inDegree[i] === 0) dfsOrder.push(i);
  for (let i = 0; i < n; i++) if (inDegree[i]! > 0) dfsOrder.push(i);
  const dfs = (u: number): void => {
    color[u] = 1;
    for (const v of adj[u]!) {
      if (color[v] === 1) backPairs.add(`${u}:${v}`);
      else if (color[v] === 0) dfs(v);
    }
    color[u] = 2;
  };
  for (const start of dfsOrder) if (color[start] === 0) dfs(start);

  // 2. Longest-path rank assignment on DAG
  const dagSuccs: number[][] = Array.from({ length: n }, () => []);
  const dagIn = new Array<number>(n).fill(0);
  for (const e of rawEdges) {
    if (e.from === e.to || backPairs.has(`${e.from}:${e.to}`) || dagSuccs[e.from]!.includes(e.to)) continue;
    dagSuccs[e.from]!.push(e.to);
    dagIn[e.to]! += 1;
  }
  const rank = new Array<number>(n).fill(0);
  const queue: number[] = [];
  for (let i = 0; i < n; i++) if (dagIn[i] === 0) queue.push(i);
  for (let head = 0; head < queue.length; head++) {
    const u = queue[head]!;
    for (const v of dagSuccs[u]!) {
      if (rank[u]! + 1 > rank[v]!) rank[v] = rank[u]! + 1;
      if (--dagIn[v]! === 0) queue.push(v);
    }
  }
  const maxRank = Math.max(0, ...rank);

  // 3. Insert virtual dummy nodes for skip-rank forward edges
  const nodeH = mode === "relation" ? 48 : 38;
  const realWidths = labels.map((label, i) => {
    if (nodeSizes?.[i]) return nodeSizes[i]!.w;
    const dot = mode === "relation" ? label.indexOf(".") : -1;
    if (dot > 0 && dot < label.length - 1) {
      return Math.max(132, Math.max(textWidth(label.slice(0, dot), 20), textWidth(label.slice(dot + 1), 24)) + 10);
    }
    return Math.max(122, textWidth(label, 24));
  });

  const allNodes: InternalNode[] = labels.map((_, i) => ({
    id: i,
    isDummy: false,
    rank: rank[i]!,
    w: realWidths[i]!,
    h: nodeSizes?.[i]?.h ?? nodeH,
    row: 0,
    y: 0,
  }));
  const extPreds: number[][] = Array.from({ length: n }, () => []);
  const extSuccs: number[][] = Array.from({ length: n }, () => []);
  const edgeDummies = new Map<number, number[]>();

  rawEdges.forEach((e, idx) => {
    if (e.from === e.to || rank[e.to]! <= rank[e.from]!) return;
    const span = rank[e.to]! - rank[e.from]!;
    if (span === 1) {
      extSuccs[e.from]!.push(e.to);
      extPreds[e.to]!.push(e.from);
      return;
    }
    const chain: number[] = [];
    let prev = e.from;
    for (let r = rank[e.from]! + 1; r < rank[e.to]!; r++) {
      const dummyId = allNodes.length;
      allNodes.push({ id: dummyId, isDummy: true, rank: r, w: 12, h: 12, row: 0, y: 0 });
      extPreds.push([prev]);
      extSuccs.push([]);
      extSuccs[prev]!.push(dummyId);
      chain.push(dummyId);
      prev = dummyId;
    }
    extSuccs[prev]!.push(e.to);
    extPreds[e.to]!.push(prev);
    edgeDummies.set(idx, chain);
  });

  const layers: number[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const nd of allNodes) layers[nd.rank]!.push(nd.id);
  layers.forEach((layer) =>
    layer.forEach((id, row) => {
      allNodes[id]!.row = row;
    })
  );

  // 4. Crossing minimization: barycenter + adjacent-swap transpose
  const sortLayer = (layer: number[], nbrs: readonly (readonly number[])[]) => {
    if (layer.length <= 1) return;
    layer.sort((a, b) => {
      const na = nbrs[a]!,
        nb = nbrs[b]!;
      const avgA = na.length ? na.reduce((s, p) => s + allNodes[p]!.row, 0) / na.length : allNodes[a]!.row;
      const avgB = nb.length ? nb.reduce((s, p) => s + allNodes[p]!.row, 0) / nb.length : allNodes[b]!.row;
      return avgA !== avgB ? avgA - avgB : a - b;
    });
    layer.forEach((id, row) => {
      allNodes[id]!.row = row;
    });
  };

  for (let pass = 0; pass < 4; pass++) {
    for (let r = 1; r <= maxRank; r++) sortLayer(layers[r]!, extPreds);
    for (let r = maxRank - 1; r >= 0; r--) sortLayer(layers[r]!, extSuccs);
    // Transpose pass: swap adjacent nodes if crossings decrease
    for (let r = 0; r < maxRank; r++) {
      const layer = layers[r]!;
      const next = layers[r + 1]!;
      for (let i = 0; i < layer.length - 1; i++) {
        const before = countPairCrossings(layer, next, extSuccs);
        [layer[i], layer[i + 1]] = [layer[i + 1]!, layer[i]!];
        const after = countPairCrossings(layer, next, extSuccs);
        if (after < before) {
          allNodes[layer[i]!]!.row = i;
          allNodes[layer[i + 1]!]!.row = i + 1;
        } else {
          [layer[i], layer[i + 1]] = [layer[i + 1]!, layer[i]!];
        }
      }
    }
  }

  // 5. Horizontal rank positions & Brandes-Kopf-inspired vertical alignment
  const colWidths = layers.map((layer) => {
    const reals = layer.filter((id) => !allNodes[id]!.isDummy);
    return reals.length ? Math.max(...reals.map((id) => allNodes[id]!.w)) : 44;
  });
  const colGaps = layers.map(() => 64);
  for (const e of rawEdges) {
    if (e.from !== e.to && rank[e.to] === rank[e.from]! + 1 && e.line1) {
      const labelW = Math.max(textWidth(e.line1, 26), e.line2 ? textWidth(e.line2, 26) : 0);
      colGaps[rank[e.from]!] = Math.max(colGaps[rank[e.from]!]!, Math.min(228, labelW + 28));
    }
  }

  const colCenterX: number[] = [];
  let cursorX = mode === "state" ? 44 : 24;
  for (let r = 0; r <= maxRank; r++) {
    colCenterX.push(cursorX + colWidths[r]! / 2);
    cursorX += colWidths[r]! + (r < maxRank ? colGaps[r]! : 0);
  }

  const rowGap = mode === "relation" ? 48 : 42;
  const maxLayerH = Math.max(
    nodeH,
    ...layers.map((layer) => {
      let h = 0;
      layer.forEach((id, i) => {
        h += allNodes[id]!.h + (i > 0 ? rowGap : 0);
      });
      return h;
    })
  );

  // Initial balanced Y per layer
  for (let r = 0; r <= maxRank; r++) {
    const layer = layers[r]!;
    let layerH = 0;
    layer.forEach((id, i) => {
      layerH += allNodes[id]!.h + (i > 0 ? rowGap : 0);
    });
    let y = (maxLayerH - layerH) / 2;
    for (const id of layer) {
      allNodes[id]!.y = y + allNodes[id]!.h / 2;
      y += allNodes[id]!.h + rowGap;
    }
  }

  // Median-alignment relaxation (keeps main flow & dummy chains horizontally straight)
  const median = (vals: number[]): number => {
    const sorted = [...vals].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  };
  const relaxLayer = (layer: readonly number[], nbrs: readonly (readonly number[])[]) => {
    const desired = layer.map((id) => {
      const ns = nbrs[id]!;
      return ns.length ? median(ns.map((p) => allNodes[p]!.y)) : allNodes[id]!.y;
    });
    for (let i = 0; i < layer.length; i++) {
      const cur = allNodes[layer[i]!]!;
      let targetY = desired[i]!;
      if (i > 0) {
        const prev = allNodes[layer[i - 1]!]!;
        const minY = prev.y + prev.h / 2 + cur.h / 2 + (cur.isDummy && prev.isDummy ? 20 : rowGap);
        if (targetY < minY) targetY = minY;
      }
      cur.y = targetY;
    }
  };
  for (let iter = 0; iter < 3; iter++) {
    for (let r = 1; r <= maxRank; r++) relaxLayer(layers[r]!, extPreds);
    for (let r = maxRank - 1; r >= 0; r--) relaxLayer(layers[r]!, extSuccs);
  }

  const nodes: LayoutNode[] = labels.map((label, i) => ({
    index: i,
    label,
    rank: allNodes[i]!.rank,
    row: allNodes[i]!.row,
    x: colCenterX[allNodes[i]!.rank]!,
    y: allNodes[i]!.y,
    w: allNodes[i]!.w,
    h: allNodes[i]!.h,
  }));

  // 6. Distributed port assignment along left/right borders (sorted by neighbor Y)
  const outForwardByNode = new Map<number, number[]>();
  const inForwardByNode = new Map<number, number[]>();
  rawEdges.forEach((e, idx) => {
    if (e.from !== e.to && rank[e.to]! > rank[e.from]!) {
      (outForwardByNode.get(e.from) ?? outForwardByNode.set(e.from, []).get(e.from)!).push(idx);
      (inForwardByNode.get(e.to) ?? inForwardByNode.set(e.to, []).get(e.to)!).push(idx);
    }
  });
  const srcPortY = new Map<number, number>();
  const dstPortY = new Map<number, number>();
  for (const [nodeId, edgeIdxs] of outForwardByNode) {
    const nd = nodes[nodeId]!;
    edgeIdxs.sort((a, b) => nodes[rawEdges[a]!.to]!.y - nodes[rawEdges[b]!.to]!.y);
    const spread = Math.min(nd.h * 0.6, Math.max(0, (edgeIdxs.length - 1) * 10));
    edgeIdxs.forEach((eIdx, i) => {
      const off = edgeIdxs.length > 1 ? -spread / 2 + (spread * i) / (edgeIdxs.length - 1) : 0;
      srcPortY.set(eIdx, nd.y + off);
    });
  }
  for (const [nodeId, edgeIdxs] of inForwardByNode) {
    const nd = nodes[nodeId]!;
    edgeIdxs.sort((a, b) => nodes[rawEdges[a]!.from]!.y - nodes[rawEdges[b]!.from]!.y);
    const spread = Math.min(nd.h * 0.6, Math.max(0, (edgeIdxs.length - 1) * 10));
    edgeIdxs.forEach((eIdx, i) => {
      const off = edgeIdxs.length > 1 ? -spread / 2 + (spread * i) / (edgeIdxs.length - 1) : 0;
      dstPortY.set(eIdx, nd.y + off);
    });
  }

  const edges: LayoutEdge[] = rawEdges.map((e, idx) => {
    const chain = edgeDummies.get(idx) ?? [];
    const waypoints = chain.map((dId) => ({ x: colCenterX[allNodes[dId]!.rank]!, y: allNodes[dId]!.y }));
    return {
      from: e.from,
      to: e.to,
      trigger: e.trigger,
      triggerLine1: e.line1,
      ...(e.line2 ? { triggerLine2: e.line2 } : {}),
      ...(e.triggerKind ? { triggerKind: e.triggerKind } : {}),
      ...(e.error ? { error: e.error } : {}),
      ...(e.flags?.length ? { flags: e.flags } : {}),
      isBack: e.from !== e.to && rank[e.to]! < rank[e.from]!,
      ...(e.status ? { status: e.status } : {}),
      waypoints,
      srcPortY: srcPortY.get(idx) ?? nodes[e.from]!.y,
      dstPortY: dstPortY.get(idx) ?? nodes[e.to]!.y,
    };
  });

  // 7. Compound domain cluster bounding boxes for relation graphs
  const clusters: ClusterBox[] = [];
  if (mode === "relation") {
    const groups = new Map<string, LayoutNode[]>();
    for (const nd of nodes) {
      const dot = nd.label.indexOf(".");
      if (dot > 0 && dot < nd.label.length - 1) {
        const dom = nd.label.slice(0, dot);
        (groups.get(dom) ?? groups.set(dom, []).get(dom)!).push(nd);
      }
    }
    for (const [dom, members] of groups) {
      if (members.length < 2) continue;
      const x1 = Math.min(...members.map((m) => m.x - m.w / 2)) - 12;
      const y1 = Math.min(...members.map((m) => m.y - m.h / 2)) - 24;
      const x2 = Math.max(...members.map((m) => m.x + m.w / 2)) + 12;
      const y2 = Math.max(...members.map((m) => m.y + m.h / 2)) + 12;
      clusters.push({ name: dom, tone: domainToneClass(dom), x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
    }
  }

  return { nodes, edges, clusters, inDegree, outNonSelf };
}
