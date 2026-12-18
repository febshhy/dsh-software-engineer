import { parseProtocolLine } from "./protocol.syntax.js";
import type { ContextExample, UiProtocolBlock } from "./core.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";

// Pure declarative Message Protocol state-machine parser & renderer (Zero DOM, Zero I/O).

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

export interface ProtocolTransition {
  readonly from: string;
  readonly to: string;
  readonly trigger?: string;
  readonly output?: string;
}

export interface ParsedSubsystem {
  readonly name: string;
  readonly states: readonly string[];
  readonly transitions: readonly ProtocolTransition[];
  readonly errors: readonly string[];
  readonly initialState?: string;
}

export type ProtocolStepKind = "node" | "input" | "transition" | "error" | "effect" | "port" | "return" | "view" | "sub";

export interface ProtocolStep {
  readonly depth: number;
  readonly kind: ProtocolStepKind;
  readonly label: string;
  readonly subsystem?: string;
  readonly from?: string;
  readonly to?: string;
  readonly key?: string;
}

export interface ParsedProtocol {
  readonly subsystems: readonly ParsedSubsystem[];
  readonly steps: readonly ProtocolStep[];
}

interface MutableSubsystem {
  readonly name: string;
  readonly states: string[];
  readonly transitions: ProtocolTransition[];
  readonly errors: string[];
  initialState?: string;
}

function addUnique(list: string[], value: string): void {
  const trimmed = value.trim();
  if (trimmed && !list.includes(trimmed)) list.push(trimmed);
}

function getOrCreateSubsystem(map: Map<string, MutableSubsystem>, name: string): MutableSubsystem {
  const existing = map.get(name);
  if (existing) return existing;
  const created: MutableSubsystem = { name, states: [], transitions: [], errors: [] };
  map.set(name, created);
  return created;
}

const MAX_PROTOCOL_PARSE_CHARS = 65_536;
export type ProtocolToken =
  | { readonly kind: "address"; readonly name: string }
  | { readonly kind: "state"; readonly raw: string; readonly value: string }
  | { readonly kind: "input"; readonly raw: string; readonly trigger: string }
  | { readonly kind: "error"; readonly raw: string; readonly message: string }
  | { readonly kind: "effect"; readonly raw: string; readonly key?: string }
  | { readonly kind: "view" | "sub"; readonly raw: string }
  | { readonly kind: "port"; readonly raw: string }
  | { readonly kind: "plain"; readonly raw: string; readonly name: string }
  | { readonly kind: "return"; readonly raw: string };

const PLACEHOLDER_STATE_RE = /^(?:\?+|before|after|fromstate|tostate|state)$/i;

function isKnownName(value: string): boolean {
  return Boolean(value) && !PLACEHOLDER_STATE_RE.test(value.trim());
}

/** Project the shared syntax into display tokens, preserving input qualifiers. */
export function lexProtocolLine(line: string): readonly ProtocolToken[] {
  const parsed = parseProtocolLine(line, "preview");
  if (!parsed.ok) return [];
  const tokens: ProtocolToken[] = [];
  for (const { node, raw, kind, body, key } of parsed.segments) {
    if (node) tokens.push({ kind: "address", name: node });
    if (!raw) continue;
    switch (kind) {
      case "State": tokens.push({ kind: "state", raw, value: body }); break;
      case "In": case "Query": tokens.push({ kind: "input", raw, trigger: raw.slice(raw.indexOf(":") + 1).trim() }); break;
      case "Err": tokens.push({ kind: "error", raw, message: raw.slice(raw.indexOf(":") + 1).trim() }); break;
      case "Fx": tokens.push({ kind: "effect", raw, ...(key ? { key } : {}) }); break;
      case "View": case "Sub": tokens.push({ kind: kind === "View" ? "view" : "sub", raw }); break;
      case "Port": tokens.push({ kind: "port", raw }); break;
      case "Plain": tokens.push(isKnownName(body) && !raw.startsWith("[")
        ? { kind: "plain", raw, name: body }
        : { kind: "return", raw }); break;
    }
  }
  return tokens;
}

export function parseMessageProtocol(text: string): ParsedProtocol {
  if (!text || text.length > MAX_PROTOCOL_PARSE_CHARS) {
    return { subsystems: [], steps: [] };
  }
  const subsystems = new Map<string, MutableSubsystem>();
  const steps: ProtocolStep[] = [];
  // A child attaches to the tail of an inline chain, not its first address.
  const stack: { indent: number; depth: number; subsystem: MutableSubsystem; trigger: string; state: string; lastTx?: { from: string; to: string; trigger?: string; output?: string } }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    const parent = stack.at(-1);
    let depth = parent?.depth ?? 0, sub = parent?.subsystem, trigger = parent?.trigger ?? "", state = parent?.state ?? "";
    let lastTx = parent?.lastTx;
    const tokens = lexProtocolLine(line);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.kind === "address") {
        sub = getOrCreateSubsystem(subsystems, token.name);
        trigger = ""; state = sub.initialState ?? ""; lastTx = undefined;
        steps.push({ depth: depth++, subsystem: sub.name, kind: "node", label: `[${sub.name}]` });
        continue;
      }
      if (!sub) continue;
      if (token.kind === "state") {
        if (isKnownName(token.value)) {
          addUnique(sub.states, token.value);
          state = token.value.trim();
          if (!sub.initialState) sub.initialState = state;
        }
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: "transition" });
      } else if (token.kind === "input") {
        trigger = token.trigger; lastTx = undefined;
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: "input" });
      } else if (token.kind === "error") {
        addUnique(sub.errors, token.message);
        if (state && !lastTx) sub.transitions.push({ from: state, to: state, ...(trigger ? { trigger } : {}), output: `Err: ${token.message}` });
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: "error" });
      } else if (token.kind === "effect") {
        const fx = token.raw.slice(token.raw.indexOf(":") + 1).trim();
        if (lastTx && fx) lastTx.output = lastTx.output ? `${lastTx.output}, ${fx}` : fx;
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: "effect", ...(token.key ? { key: token.key } : {}) });
      } else if (token.kind === "view" || token.kind === "sub") {
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: token.kind });
      } else if (token.kind === "plain" && tokens[i + 1]?.kind === "plain") {
        while (i + 1 < tokens.length && tokens[i]!.kind === "plain" && tokens[i + 1]!.kind === "plain") {
          const fromTok = tokens[i] as Extract<ProtocolToken, { kind: "plain" }>, toTok = tokens[i + 1] as Extract<ProtocolToken, { kind: "plain" }>;
          addUnique(sub.states, fromTok.name); addUnique(sub.states, toTok.name);
          lastTx = { from: fromTok.name, to: toTok.name, ...(trigger ? { trigger } : {}) };
          sub.transitions.push(lastTx);
          state = toTok.name;
          steps.push({ depth: depth++, subsystem: sub.name, kind: "transition", from: fromTok.name, to: toTok.name, label: `${fromTok.raw} → ${toTok.raw}` });
          i++;
        }
      } else {
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: token.kind === "port" ? "port" : "return" });
      }
    }
    if (sub) stack.push({ indent, depth, subsystem: sub, trigger, state, ...(lastTx ? { lastTx } : {}) });
  }
  return { subsystems: [...subsystems.values()], steps };
}

// Reserve two columns for wide glyphs and never split a surrogate pair.
function diagramLabel(value: string, columns = 26): string {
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

function textWidth(value: string, columns = 26): number {
  return Math.min(columns, textColumns(value)) * 7.5 + 24;
}

function round1(value: number): number { return Math.round(value * 10) / 10; }

function domainToneClass(label: string): string {
  const dom = label.includes(".") ? label.slice(0, label.indexOf(".")) : label;
  let hash = 0;
  for (let i = 0; i < dom.length; i++) hash = (hash * 31 + dom.charCodeAt(i)) >>> 0;
  return `protocolTone-${hash % 4}`;
}

function arrowHeadPoints(tipX: number, tipY: number, fromX: number, fromY: number, size = 7.5): string {
  const dx = tipX - fromX, dy = tipY - fromY, len = Math.hypot(dx, dy);
  const ux = len > 0.001 ? dx / len : 1, uy = len > 0.001 ? dy / len : 0;
  const bx = tipX - ux * size, by = tipY - uy * size, halfW = size * 0.52;
  const px = -uy * halfW, py = ux * halfW;
  return `${round1(tipX)},${round1(tipY)} ${round1(bx + px)},${round1(by + py)} ${round1(bx - px)},${round1(by - py)}`;
}

function cubicMidpoint(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): { readonly x: number; readonly y: number } {
  return { x: 0.125 * x0 + 0.375 * x1 + 0.375 * x2 + 0.125 * x3, y: 0.125 * y0 + 0.375 * y1 + 0.375 * y2 + 0.125 * y3 };
}

function renderEdgeLabelPill(cx: number, cy: number, text: string, columns = 24): string {
  const w = Math.max(36, Math.min(200, Math.min(columns, textColumns(text)) * 6.8 + 14));
  return `<g class="protocolEdgeLabelGroup"><rect class="protocolEdgeLabelBg" x="${round1(cx - w / 2)}" y="${round1(cy - 9)}" width="${round1(w)}" height="18" rx="9" /><text class="protocolEdgeLabel" x="${round1(cx)}" y="${round1(cy + 3.5)}" text-anchor="middle">${diagramLabel(text, columns)}</text></g>`;
}

interface GraphEdge { readonly from: number; readonly to: number; readonly trigger: string; readonly isBack: boolean }
interface PositionedNode { readonly index: number; readonly label: string; readonly rank: number; readonly row: number; readonly x: number; readonly y: number; readonly w: number; readonly h: number }

function computeLayeredLayout(
  labels: readonly string[],
  transitions: readonly ProtocolTransition[],
  mode: "state" | "relation",
): {
  readonly nodes: readonly PositionedNode[];
  readonly edges: readonly GraphEdge[];
  readonly inDegree: readonly number[];
  readonly outNonSelf: readonly number[];
} {
  const n = labels.length;
  const indices = new Map(labels.map((label, i) => [label, i]));
  const seen = new Set<string>();
  const rawEdges: { from: number; to: number; trigger: string }[] = [];
  const adj: number[][] = Array.from({ length: n }, () => []);
  const inDegree = new Array<number>(n).fill(0);
  const outNonSelf = new Array<number>(n).fill(0);

  for (const t of transitions) {
    const from = indices.get(t.from);
    const to = indices.get(t.to);
    if (from === undefined || to === undefined) continue;
    const trigger = t.trigger && t.output ? `${t.trigger} / ${t.output}` : t.trigger ?? (t.output ? `/ ${t.output}` : "");
    const key = JSON.stringify([from, to, trigger]);
    if (seen.has(key)) continue;
    seen.add(key);
    rawEdges.push({ from, to, trigger });
    if (from !== to) {
      adj[from]!.push(to);
      inDegree[to]! += 1;
      outNonSelf[from]! += 1;
    }
  }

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

  const dagPreds: number[][] = Array.from({ length: n }, () => []);
  const dagSuccs: number[][] = Array.from({ length: n }, () => []);
  const dagIn = new Array<number>(n).fill(0);
  for (const e of rawEdges) {
    if (e.from === e.to || backPairs.has(`${e.from}:${e.to}`) || dagSuccs[e.from]!.includes(e.to)) continue;
    dagSuccs[e.from]!.push(e.to);
    dagPreds[e.to]!.push(e.from);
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
  const layers: number[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (let i = 0; i < n; i++) layers[rank[i]!]!.push(i);
  const rowOf = new Array<number>(n).fill(0);
  const sortLayer = (layer: number[], nbrs: number[][]) => {
    if (layer.length > 1) layer.sort((a, b) => {
      const na = nbrs[a]!, nb = nbrs[b]!;
      const avgA = na.length ? na.reduce((s, p) => s + rowOf[p]!, 0) / na.length : rowOf[a]!;
      const avgB = nb.length ? nb.reduce((s, p) => s + rowOf[p]!, 0) / nb.length : rowOf[b]!;
      return avgA !== avgB ? avgA - avgB : a - b;
    });
    layer.forEach((idx, row) => { rowOf[idx] = row; });
  };
  for (let pass = 0; pass < 2; pass++) {
    for (let r = 0; r <= maxRank; r++) sortLayer(layers[r]!, dagPreds);
    for (let r = maxRank; r >= 0; r--) sortLayer(layers[r]!, dagSuccs);
  }

  const nodeH = mode === "relation" ? 40 : 34;
  const widths = labels.map((label) => {
    const dot = mode === "relation" ? label.indexOf(".") : -1;
    if (dot > 0 && dot < label.length - 1) {
      return Math.max(118, Math.max(textWidth(label.slice(0, dot), 20), textWidth(label.slice(dot + 1), 24)) + 8);
    }
    return Math.max(108, textWidth(label, 24));
  });
  const colWidths = layers.map((layer) => (layer.length ? Math.max(...layer.map((idx) => widths[idx]!)) : 108));
  const colGaps = layers.map(() => 56);
  for (const e of rawEdges) {
    if (e.from !== e.to && rank[e.to] === rank[e.from]! + 1 && e.trigger) {
      colGaps[rank[e.from]!] = Math.max(colGaps[rank[e.from]!]!, Math.min(220, textWidth(e.trigger, 24) + 24));
    }
  }

  const rowPitch = nodeH + 44;
  const totalGraphH = (Math.max(1, ...layers.map((l) => l.length)) - 1) * rowPitch + nodeH;
  const colCenterX: number[] = [];
  let cursorX = mode === "state" ? 42 : 18;
  for (let r = 0; r <= maxRank; r++) {
    colCenterX.push(cursorX + colWidths[r]! / 2);
    cursorX += colWidths[r]! + (r < maxRank ? colGaps[r]! : 0);
  }
  const nodes: PositionedNode[] = new Array<PositionedNode>(n);
  for (let r = 0; r <= maxRank; r++) {
    const layer = layers[r]!;
    const offsetY = (totalGraphH - ((layer.length - 1) * rowPitch + nodeH)) / 2;
    layer.forEach((idx, row) => {
      nodes[idx] = { index: idx, label: labels[idx]!, rank: r, row, x: colCenterX[r]!, y: offsetY + row * rowPitch + nodeH / 2, w: widths[idx]!, h: nodeH };
    });
  }
  const edges: GraphEdge[] = rawEdges.map((e) => ({ ...e, isBack: e.from !== e.to && (e.to < e.from || rank[e.to]! < rank[e.from]!) }));
  return { nodes, edges, inDegree, outNonSelf };
}

const TERMINAL_STATE_RE = /(?:done|complet|clos|cancel|fail|reject|expir|archiv|delet|refund|paid|captur|settl|final|terminat|stop|abort)/i;
function renderDirectedGraphSvg(labels: readonly string[], transitions: readonly ProtocolTransition[], title: string, mode: "state" | "relation", initialState?: string): string {
  if (!labels.length) return "";
  const { nodes, edges, inDegree, outNonSelf } = computeLayeredLayout(labels, transitions, mode);

  // Count parallel / bidirectional edges between unordered node pairs for curve separation.
  const pairGroups = new Map<string, number[]>();
  const selfCounts = new Map<number, number>();
  edges.forEach((edge, idx) => {
    if (edge.from === edge.to) {
      selfCounts.set(edge.from, (selfCounts.get(edge.from) ?? 0) + 1);
      return;
    }
    const key = edge.from < edge.to ? `${edge.from}:${edge.to}` : `${edge.to}:${edge.from}`;
    const list = pairGroups.get(key) ?? [];
    list.push(idx);
    pairGroups.set(key, list);
  });

  // Track vertical bounds so nothing is ever clipped outside viewBox.
  let minY = Math.min(...nodes.map((nd) => nd.y - nd.h / 2));
  let maxY = Math.max(...nodes.map((nd) => nd.y + nd.h / 2));
  let minX = Math.min(...nodes.map((nd) => nd.x - nd.w / 2)) - (mode === "state" ? 30 : 0);
  let maxX = Math.max(...nodes.map((nd) => nd.x + nd.w / 2));

  const edgeSpecs: {
    readonly edge: GraphEdge;
    readonly d: string;
    readonly head: string;
    readonly labelX: number;
    readonly labelY: number;
  }[] = [];

  const selfSeen = new Map<number, number>();
  let backLane = 0;
  let skipLane = 0;

  edges.forEach((edge, idx) => {
    const src = nodes[edge.from]!;
    const dst = nodes[edge.to]!;

    if (edge.from === edge.to) {
      const k = selfSeen.get(edge.from) ?? 0;
      selfSeen.set(edge.from, k + 1);
      const yTop = src.y - src.h / 2;
      const spread = 14 + k * 6;
      const loopH = 38 + k * 24;
      const x1 = src.x - spread;
      const x2 = src.x + spread;
      const cx1 = src.x - spread - 14;
      const cx2 = src.x + spread + 14;
      const cy = yTop - loopH;
      const d = `M ${round1(x1)} ${round1(yTop)} C ${round1(cx1)} ${round1(cy)}, ${round1(cx2)} ${round1(cy)}, ${round1(x2)} ${round1(yTop - 1)}`;
      const head = arrowHeadPoints(x2, yTop - 1, cx2, cy);
      const mid = cubicMidpoint(x1, yTop, cx1, cy, cx2, cy, x2, yTop - 1);
      const labelY = mid.y - 6;
      minY = Math.min(minY, labelY - 12, cy);
      if (edge.trigger) {
        const hw = Math.min(200, textWidth(edge.trigger, 24)) / 2;
        minX = Math.min(minX, mid.x - hw);
        maxX = Math.max(maxX, mid.x + hw);
      }
      edgeSpecs.push({ edge, d, head, labelX: mid.x, labelY });
      return;
    }

    const pairKey = edge.from < edge.to ? `${edge.from}:${edge.to}` : `${edge.to}:${edge.from}`;
    const siblings = pairGroups.get(pairKey) ?? [idx];
    const sibIdx = siblings.indexOf(idx);
    const sibCount = siblings.length;
    const isForwardRank = dst.rank > src.rank;
    const isAdjacentRank = dst.rank === src.rank + 1;

    if (isForwardRank && isAdjacentRank) {
      const x1 = src.x + src.w / 2;
      const y1 = src.y;
      const x2 = dst.x - dst.w / 2;
      const y2 = dst.y;
      const span = Math.max(24, x2 - x1);
      const offset = sibCount > 1 ? (sibIdx - (sibCount - 1) / 2) * 30 : 0;
      const cx1 = x1 + span * 0.45;
      const cx2 = x2 - span * 0.45;
      const cy1 = y1 + offset;
      const cy2 = y2 + offset;
      const d = Math.abs(y1 - y2) < 1 && offset === 0
        ? `M ${round1(x1)} ${round1(y1)} L ${round1(x2 - 1)} ${round1(y2)}`
        : `M ${round1(x1)} ${round1(y1)} C ${round1(cx1)} ${round1(cy1)}, ${round1(cx2)} ${round1(cy2)}, ${round1(x2 - 1)} ${round1(y2)}`;
      const head = arrowHeadPoints(x2 - 1, y2, cx2, cy2);
      const mid = cubicMidpoint(x1, y1, cx1, cy1, cx2, cy2, x2 - 1, y2);
      const labelY = Math.abs(y1 - y2) < 1 && offset === 0 ? mid.y - 12 : mid.y;
      minY = Math.min(minY, labelY - 12, cy1, cy2);
      maxY = Math.max(maxY, labelY + 12, cy1, cy2);
      edgeSpecs.push({ edge, d, head, labelX: mid.x, labelY });
      return;
    }

    if (isForwardRank) {
      // Skip-rank forward edge: arc cleanly above intermediate nodes.
      const k = skipLane++;
      const x1 = src.x + src.w / 2;
      const y1 = src.y - 4;
      const x2 = dst.x - dst.w / 2;
      const y2 = dst.y - 4;
      const topMost = Math.min(src.y - src.h / 2, dst.y - dst.h / 2);
      const arcY = topMost - 34 - k * 26;
      const cx1 = x1 + (x2 - x1) * 0.25;
      const cx2 = x2 - (x2 - x1) * 0.25;
      const d = `M ${round1(x1)} ${round1(y1)} C ${round1(cx1)} ${round1(arcY)}, ${round1(cx2)} ${round1(arcY)}, ${round1(x2 - 1)} ${round1(y2)}`;
      const head = arrowHeadPoints(x2 - 1, y2, cx2, arcY);
      const mid = cubicMidpoint(x1, y1, cx1, arcY, cx2, arcY, x2 - 1, y2);
      minY = Math.min(minY, mid.y - 14, arcY);
      edgeSpecs.push({ edge, d, head, labelX: mid.x, labelY: mid.y });
      return;
    }

    // Back-edge or same-rank edge: arc smoothly underneath.
    if (src.rank === dst.rank) {
      const dir = dst.y > src.y ? 1 : -1;
      const x1 = src.x + src.w / 2;
      const y1 = src.y + dir * 4;
      const x2 = dst.x + dst.w / 2;
      const y2 = dst.y - dir * 4;
      const bulge = Math.max(src.x + src.w / 2, dst.x + dst.w / 2) + 34 + sibIdx * 20;
      const d = `M ${round1(x1)} ${round1(y1)} C ${round1(bulge)} ${round1(y1)}, ${round1(bulge)} ${round1(y2)}, ${round1(x2 + 1)} ${round1(y2)}`;
      const head = arrowHeadPoints(x2 + 1, y2, bulge, y2);
      const mid = cubicMidpoint(x1, y1, bulge, y1, bulge, y2, x2 + 1, y2);
      maxX = Math.max(maxX, bulge + 10, edge.trigger ? mid.x + textWidth(edge.trigger, 24) / 2 : bulge);
      edgeSpecs.push({ edge, d, head, labelX: mid.x, labelY: mid.y });
      return;
    }

    const k = backLane++;
    const x1 = src.x;
    const y1 = src.y + src.h / 2;
    const x2 = dst.x;
    const y2 = dst.y + dst.h / 2;
    const bottomMost = Math.max(maxY, y1, y2);
    const arcY = bottomMost + 30 + k * 24;
    const cx1 = x1 - (x1 - x2) * 0.15;
    const cx2 = x2 + (x1 - x2) * 0.15;
    const d = `M ${round1(x1)} ${round1(y1)} C ${round1(cx1)} ${round1(arcY)}, ${round1(cx2)} ${round1(arcY)}, ${round1(x2)} ${round1(y2 + 1)}`;
    const head = arrowHeadPoints(x2, y2 + 1, cx2, arcY);
    const mid = cubicMidpoint(x1, y1, cx1, arcY, cx2, arcY, x2, y2 + 1);
    maxY = Math.max(maxY, mid.y + 14, arcY);
    edgeSpecs.push({ edge, d, head, labelX: mid.x, labelY: mid.y });
  });

  const padX = 16, padY = 16, shiftX = padX - minX, shiftY = padY - minY;
  const width = Math.ceil(maxX - minX + padX * 2), height = Math.ceil(maxY - minY + padY * 2);

  // Translate SVG paths by wrapping in a single root transform? No — translate coordinates directly
  // so the first element inside <svg> is immediately <g><title>...</title> for clean markup.
  const translatePath = (d: string): string =>
    d.replace(/([MLC])\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:\s*,\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?))?/g,
      (_, cmd: string, a: string, b: string, c?: string, e?: string, f?: string, g?: string) => {
        const p1 = `${round1(Number(a) + shiftX)} ${round1(Number(b) + shiftY)}`;
        if (cmd === "C" && c !== undefined && e !== undefined && f !== undefined && g !== undefined) {
          return `C ${p1}, ${round1(Number(c) + shiftX)} ${round1(Number(e) + shiftY)}, ${round1(Number(f) + shiftX)} ${round1(Number(g) + shiftY)}`;
        }
        return `${cmd} ${p1}`;
      });

  const translatePoints = (pts: string): string =>
    pts.split(" ").map((pair) => {
      const [px, py] = pair.split(",");
      return `${round1(Number(px) + shiftX)},${round1(Number(py) + shiftY)}`;
    }).join(" ");

  const paths: string[] = [], edgeLabels: string[] = [], placedLabels: { x: number; y: number; w: number }[] = [];
  for (const spec of edgeSpecs) {
    const { from, to, trigger, isBack } = spec.edge, loop = from === to;
    const edgeMod = loop ? " protocolEdgeSelf" : isBack ? " protocolEdgeBack" : "", headMod = loop ? " protocolEdgeHeadSelf" : isBack ? " protocolEdgeHeadBack" : "";
    const description = `${labels[from]} → ${labels[to]}${trigger ? `: ${trigger}` : ""}`;
    paths.push(`<g><title>${escapeHtml(description)}</title><path class="protocolEdge${edgeMod}" d="${translatePath(spec.d)}" fill="none" stroke-linejoin="round" stroke-linecap="round" /><polygon class="protocolEdgeHead${headMod}" points="${translatePoints(spec.head)}" /></g>`);
    if (trigger) {
      const lx = spec.labelX + shiftX, lw = Math.min(200, textWidth(trigger, 24));
      let ly = spec.labelY + shiftY;
      for (let t = 0; t < 4 && placedLabels.some((p) => Math.abs(p.x - lx) < (p.w + lw) / 2 + 4 && Math.abs(p.y - ly) < 19); t++) ly = Math.max(10, Math.min(height - 10, ly + (t % 2 === 0 ? -20 : 20) * (Math.floor(t / 2) + 1)));
      placedLabels.push({ x: lx, y: ly, w: lw });
      edgeLabels.push(renderEdgeLabelPill(lx, ly, trigger));
    }
  }

  const initMarkers: string[] = [];
  const startSet = new Set<number>();
  if (mode === "state") {
    const explicit = initialState ? nodes.find((nd) => nd.label === initialState) : undefined;
    const roots = nodes.filter((nd) => nd.rank === 0);
    const chosen = explicit ? [explicit] : (edges.length > 0 && roots.length === 1 ? roots : []);
    for (const st of chosen) {
      startSet.add(st.index);
      const dotX = round1(st.x + shiftX - st.w / 2 - 22), dotY = round1(st.y + shiftY);
      const targetX = round1(st.x + shiftX - st.w / 2 - 1);
      initMarkers.push(`<g class="protocolInitMarker" aria-hidden="true"><circle class="protocolInitDot" cx="${dotX}" cy="${dotY}" r="4.5" /><path class="protocolInitEdge" d="M ${round1(dotX + 4.5)} ${dotY} L ${targetX} ${dotY}" fill="none" /><polygon class="protocolInitHead" points="${arrowHeadPoints(targetX, dotY, dotX, dotY, 6)}" /></g>`);
    }
  }

  const nodeMarkup = nodes.map((nd) => {
    const cx = round1(nd.x + shiftX), cy = round1(nd.y + shiftY);
    const left = round1(cx - nd.w / 2), top = round1(cy - nd.h / 2);

    if (mode === "relation") {
      const tone = domainToneClass(nd.label);
      const dot = nd.label.indexOf(".");
      if (dot > 0 && dot < nd.label.length - 1) {
        const dom = nd.label.slice(0, dot), obj = nd.label.slice(dot + 1);
        return `<g class="protocolSvgNode protocolRelationNode ${tone}"><title>${escapeHtml(nd.label)}</title><rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${nd.h}" rx="8" /><rect class="protocolNodeAccent" x="${left}" y="${top}" width="4" height="${nd.h}" rx="2" /><text class="protocolNodeDomain" x="${round1(cx + 2)}" y="${round1(cy - 4)}" text-anchor="middle">${diagramLabel(dom, 20)}</text><text class="protocolNodeTitle" x="${round1(cx + 2)}" y="${round1(cy + 12)}" text-anchor="middle">${diagramLabel(obj, 22)}</text></g>`;
      }
      return `<g class="protocolSvgNode protocolRelationNode ${tone}"><title>${escapeHtml(nd.label)}</title><rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${nd.h}" rx="8" /><rect class="protocolNodeAccent" x="${left}" y="${top}" width="4" height="${nd.h}" rx="2" /><text class="protocolNodeTitle" x="${round1(cx + 2)}" y="${round1(cy + 4)}" text-anchor="middle">${diagramLabel(nd.label, 22)}</text></g>`;
    }

    const isFinal = edges.length > 0 && outNonSelf[nd.index] === 0 && TERMINAL_STATE_RE.test(nd.label);
    const isErrState = /(?:error|fail|reject|cancel|abort|timeout|invalid|denied)/i.test(nd.label);
    const stateCls = isErrState ? " protocolStateError" : isFinal ? " protocolStateTerminal" : startSet.has(nd.index) ? " protocolStateStart" : "";
    const outerRing = isFinal
      ? `<rect class="protocolStateFinal" x="${round1(left - 3.5)}" y="${round1(top - 3.5)}" width="${round1(nd.w + 7)}" height="${round1(nd.h + 7)}" rx="${round1(nd.h / 2 + 3.5)}" fill="none" />`
      : "";
    return `<g class="protocolSvgNode${stateCls}"><title>${escapeHtml(nd.label)}</title>${outerRing}<rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${nd.h}" rx="${round1(nd.h / 2)}" /><text x="${cx}" y="${round1(cy + 4)}" text-anchor="middle">${diagramLabel(nd.label, 24)}</text></g>`;
  });

  return `<div class="protocolSvgWrap" tabindex="0" data-scroll-key="svg:${escapeHtml(title)}" role="group" aria-label="${escapeHtml(title)}"><svg class="protocolSvg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${paths.join("")}${initMarkers.join("")}${nodeMarkup.join("")}<g class="protocolSvgNode">${edgeLabels.join("")}</g></svg></div>`;
}

function renderStateDiagramSvg(sub: ParsedSubsystem, title = `${sub.name} state diagram`): string { return renderDirectedGraphSvg(sub.states, sub.transitions, title, "state", sub.initialState); }
function renderRelationGraphSvg(name: string, transitions: readonly ProtocolTransition[]): string { return renderDirectedGraphSvg([...new Set(transitions.flatMap((edge) => [edge.from, edge.to]))], transitions, name, "relation"); }

// Only nested calls imply communication. Adjacent top-level traces are independent.
function renderSequenceDiagram(key: string, steps: readonly ProtocolStep[], title: string, domains?: string, objects?: string): string {
  const links: ProtocolTransition[] = [];
  const lanes = new Map<string, number>();
  const portLanes = new Set<string>();
  const stack: { depth: number; name: string; owner: string }[] = [];
  const rows: { from: string; to: string; label: string; kind: "call" | "return" | "transition" | "error" | "view" | "sub" | "note" }[] = [];
  const branchStarts: number[] = [0];
  for (const [i, step] of steps.entries()) {
    if (!step.subsystem) continue;
    if (step.depth === 0 && step.kind === "node" && rows.length > branchStarts.at(-1)!) branchStarts.push(rows.length);
    while (stack.length && stack.at(-1)!.depth >= step.depth) stack.pop();
    const target = step.kind === "port" ? step.label : step.subsystem;
    if (!lanes.has(target)) lanes.set(target, lanes.size);
    if (step.kind === "port") portLanes.add(target);
    if (step.kind === "node" || step.kind === "port") {
      const parent = stack.at(-1)?.name;
      const owner = stack.at(-1)?.owner;
      if (owner && step.kind === "node" && owner !== target) links.push({ from: owner, to: target });
      stack.push({ depth: step.depth, name: target, owner: step.subsystem });
      if (!parent) continue;
      const next = steps[i + 1];
      const label = step.kind === "port" ? target :
        (next?.kind === "input" && next.subsystem === target ? next.label : step.label);
      rows.push({ from: parent, to: target, label, kind: "call" });
    } else if (step.kind === "return" && stack.at(-1)?.name !== target) {
      rows.push({ from: stack.at(-1)?.name ?? target, to: target, label: step.label, kind: "return" });
    } else if (!(step.kind === "input" && steps[i - 1]?.kind === "node" && stack.length > 1)) {
      const kind = step.kind === "transition" ? "transition" : step.kind === "error" ? "error" : step.kind === "view" ? "view" : step.kind === "sub" ? "sub" : "note";
      rows.push({ from: target, to: target, label: step.label, kind });
    }
  }
  if (lanes.size < 2 || !rows.some((row) => row.from !== row.to)) return "";
  const laneNames = [...lanes.keys()];
  const boxWidths = laneNames.map((name) => Math.max(118, Math.min(200, textWidth(name, 22))));
  const gapBetween = laneNames.map(() => 34);
  let leftPad = 20, rightPad = 20;
  for (const row of rows) {
    const a = lanes.get(row.from)!, b = lanes.get(row.to)!;
    if (a === b) {
      if (row.kind === "transition") {
        const half = Math.min(204, textWidth(`{${row.label.replace(/^State:\s*/, "")}}`, 24)) / 2;
        if (a === 0) leftPad = Math.max(leftPad, Math.ceil(half - boxWidths[0]! / 2 + 12));
        if (a === laneNames.length - 1) rightPad = Math.max(rightPad, Math.ceil(half - boxWidths[a]! / 2 + 12));
      } else {
        const need = Math.min(196, textWidth(row.label, 24) + 36);
        if (a + 1 < laneNames.length) {
          const avail = boxWidths[a]! / 2 + gapBetween[a]! + boxWidths[a + 1]! / 2 - 14;
          if (need > avail) gapBetween[a]! += need - avail;
        } else rightPad = Math.max(rightPad, Math.ceil(need - boxWidths[a]! / 2 + 12));
      }
      continue;
    }
    const left = Math.min(a, b), right = Math.max(a, b), need = Math.min(220, Math.max(120, textWidth(row.label, 24) + 22));
    let span = boxWidths[left]! / 2 + boxWidths[right]! / 2;
    for (let k = left; k < right; k++) span += gapBetween[k]! + (k > left ? boxWidths[k]! : 0);
    if (need > span) for (let k = left; k < right; k++) gapBetween[k]! += (need - span) / (right - left);
  }
  const centers: number[] = [];
  let cursorX = leftPad;
  for (let i = 0; i < laneNames.length; i++) { centers.push(cursorX + boxWidths[i]! / 2); cursorX += boxWidths[i]! + (i + 1 < laneNames.length ? gapBetween[i]! : 0); }
  const width = Math.ceil(cursorX + rightPad), headerTop = 10, headerH = 34, rowPitch = 46;
  const hasAlt = branchStarts.length > 1, firstRowY = headerTop + headerH + (hasAlt ? 34 : 22), showFooter = rows.length >= 3;
  const rowY = (i: number) => firstRowY + i * rowPitch + (hasAlt ? branchStarts.filter((s) => s > 0 && s <= i).length * 22 : 0);
  const lifelineEndY = rowY(rows.length - 1) + rowPitch + 8, height = lifelineEndY + (showFooter ? 38 : 14);
  const xOf = (name: string) => centers[lanes.get(name)!]!;

  // Compute per-call UML activation segments per lane.
  const segsByLane = new Map<string, { start: number; end: number }[]>();
  const openSeg = new Map<string, { start: number; end: number }>();
  const touch = (name: string, idx: number) => {
    const cur = openSeg.get(name);
    if (cur) cur.end = idx; else openSeg.set(name, { start: idx, end: idx });
  };
  rows.forEach((row, idx) => {
    touch(row.from, idx);
    if (row.from !== row.to && row.kind === "call") touch(row.to, idx);
    else if (row.from !== row.to && row.kind === "return") {
      const cur = openSeg.get(row.from);
      if (cur) { (segsByLane.get(row.from) ?? segsByLane.set(row.from, []).get(row.from)!).push(cur); openSeg.delete(row.from); }
      touch(row.to, idx);
    }
  });
  for (const [name, cur] of openSeg) (segsByLane.get(name) ?? segsByLane.set(name, []).get(name)!).push(cur);

  const lifelines = laneNames.map((name, idx) => {
    const cx = round1(centers[idx]!), w = round1(boxWidths[idx]!);
    const isPort = portLanes.has(name), tone = isPort ? "" : ` ${domainToneClass(name)}`;
    const cls = isPort ? "protocolSvgNode protocolSeqHeader protocolSeqPort" : `protocolSvgNode protocolSeqHeader${tone}`;
    const activation = (segsByLane.get(name) ?? []).map((seg) => `<rect class="protocolSeqActivation${isPort ? " protocolSeqPortActivation" : tone}" x="${round1(cx - 5)}" y="${round1(rowY(seg.start) - 8)}" width="10" height="${round1(Math.max(24, rowY(seg.end) - rowY(seg.start) + 28))}" rx="2" />`).join("");
    const footer = showFooter
      ? `<g class="${cls} protocolSeqFooter"><title>${escapeHtml(name)}</title><rect x="${round1(cx - w / 2)}" y="${lifelineEndY}" width="${w}" height="26" rx="6" /><text text-anchor="middle" x="${cx}" y="${lifelineEndY + 17}">${diagramLabel(name, 22)}</text></g>`
      : "";
    return `<path class="protocolEdge protocolSeqLifeline" stroke-dasharray="4 4" d="M ${cx} ${headerTop + headerH} V ${lifelineEndY}" />${activation}<g class="${cls}"><title>${escapeHtml(name)}</title><rect x="${round1(cx - w / 2)}" y="${headerTop}" width="${w}" height="${headerH}" rx="7" /><text text-anchor="middle" x="${cx}" y="${headerTop + 21}">${diagramLabel(name, 22)}</text></g>${footer}`;
  }).join("");

  const altFrame = hasAlt ? (() => {
    const x0 = 6, w = width - 12, y0 = firstRowY - 24, yEnd = lifelineEndY - 6;
    const parts = [`<rect class="protocolSeqAltFrame" x="${x0}" y="${y0}" width="${w}" height="${yEnd - y0}" rx="6" fill="none" /><path class="protocolSeqAltTab" d="M ${x0} ${y0} H ${x0 + 38} L ${x0 + 46} ${y0 + 10} V ${y0 + 18} H ${x0} Z" /><text class="protocolSeqAltTabText" x="${x0 + 19}" y="${y0 + 13}" text-anchor="middle">alt</text>`];
    branchStarts.forEach((start, bi) => {
      const end = branchStarts[bi + 1] ?? rows.length;
      const slice = rows.slice(start, end);
      const unhappy = slice.some((r) => r.kind === "error" || (r.kind === "transition" && /(?:error|fail|reject|cancel|abort|timeout|denied)/i.test(r.label)));
      const head = slice.find((r) => r.kind === "error")?.label ?? slice.find((r) => r.kind === "call" || r.kind === "note")?.label ?? `branch ${bi + 1}`;
      const guard = `[${unhappy ? "unhappy" : "happy"}: ${head.replace(/^(?:In|Query):\s*/, "")}]`;
      const gy = bi === 0 ? y0 + 13 : rowY(start) - 18;
      if (bi > 0) parts.push(`<path class="protocolSeqAltDivider" stroke-dasharray="6 4" d="M ${x0} ${gy - 12} H ${x0 + w}" fill="none" />`);
      parts.push(`<text class="protocolSeqAltGuard${unhappy ? " protocolSeqAltUnhappy" : ""}" x="${bi === 0 ? x0 + 54 : x0 + 10}" y="${gy}">${diagramLabel(guard, 44)}</text>`);
    });
    return `<g class="protocolSeqAlt">${parts.join("")}</g>`;
  })() : "";

  const messages = rows.map(({ from, to, label, kind }, i) => {
    const a = xOf(from), b = xOf(to), y = rowY(i);
    if (a === b) {
      if (kind === "transition") {
        const display = `{${label.replace(/^State:\s*/, "")}}`, w = Math.max(92, Math.min(204, textWidth(display, 24)));
        return `<g class="protocolSvgNode protocolSeqState protocolSeqInvariant"><title>${escapeHtml(label)}</title><rect x="${round1(a - w / 2)}" y="${round1(y - 2)}" width="${round1(w)}" height="26" rx="13" /><text text-anchor="middle" x="${round1(a)}" y="${round1(y + 15)}">${diagramLabel(display, 24)}</text></g>`;
      }
      if (kind === "view" || kind === "sub") {
        const w = Math.max(88, Math.min(184, textWidth(label, 24)));
        return `<g class="protocolSvgNode ${kind === "view" ? "protocolSeqView" : "protocolSeqSub"}"><title>${escapeHtml(label)}</title><rect x="${round1(a + 12)}" y="${round1(y - 2)}" width="${round1(w)}" height="26" rx="4" /><text text-anchor="start" x="${round1(a + 20)}" y="${round1(y + 15)}">${diagramLabel(label, 24)}</text></g>`;
      }
      const x1 = round1(a + 5), x2 = round1(a + 22), y1 = round1(y + 4), y2 = round1(y + 20), isErr = kind === "error";
      const edgeCls = isErr ? "protocolEdge protocolEdgeBack" : "protocolEdge protocolEdgeSelf", headCls = isErr ? "protocolEdgeHead protocolEdgeHeadBack" : "protocolEdgeHead protocolEdgeHeadSelf";
      return `<g class="protocolSeqMessage ${isErr ? "protocolSeqError" : "protocolSeqNote"}"><title>${escapeHtml(label)}</title><path class="${edgeCls}" d="M ${x1} ${y1} H ${x2} V ${y2} H ${x1}" fill="none" /><polygon class="${headCls}" points="${arrowHeadPoints(x1, y2, x2, y2, 6.5)}" />${renderEdgeLabelPill(x2 + 6 + Math.min(168, textWidth(label, 24)) / 2, y + 12, label, 24)}</g>`;
    }
    const dir = Math.sign(b - a);
    const startX = round1(a + dir * 5), endX = round1(b - dir * 5), arrowY = round1(y + 20);
    const isPortCall = portLanes.has(to) && kind !== "return";
    const edgeCls = kind === "return" ? "protocolEdge protocolEdgeBack protocolEdgeReturn" : isPortCall ? "protocolEdge protocolEdgePort" : "protocolEdge";
    const headCls = kind === "return" ? "protocolEdgeHead protocolEdgeHeadBack protocolEdgeHeadReturn" : isPortCall ? "protocolEdgeHead protocolEdgeHeadPort" : "protocolEdgeHead";
    const dash = kind === "return" ? ` stroke-dasharray="5 3"` : "";
    const head = arrowHeadPoints(endX, arrowY, startX, arrowY, 7.5);
    return `<g class="protocolSeqMessage"><title>${escapeHtml(label)}</title><path class="${edgeCls}"${dash} d="M ${startX} ${arrowY} H ${endX}" fill="none" /><polygon class="${headCls}" points="${head}" />${renderEdgeLabelPill((startX + endX) / 2, y + 6, label, 24)}</g>`;
  }).join("");

  const graph = (name: string | undefined, transitions: ProtocolTransition[]) => {
    if (!name || !transitions.length) return "";
    const svg = renderRelationGraphSvg(name, transitions);
    return `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="${name === domains ? "domains" : "objects"}:${key}">${escapeHtml(name)}</summary>${svg}</details>`;
  };
  const domainLinks = links.map(({ from, to }) => ({ from: from.split(".")[0]!, to: to.split(".")[0]! }))
    .filter(edge => edge.from !== edge.to);
  return graph(domains, domainLinks) + graph(objects, links) + `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="sequence:${key}">${escapeHtml(title)}</summary><div class="protocolSvgWrap" tabindex="0" data-scroll-key="seq:${key}" role="group" aria-label="${escapeHtml(title)}"><svg class="protocolSvg" role="img" aria-label="${escapeHtml(title)}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${altFrame}${lifelines}${messages}</svg></div></details>`;
}

// Context is evidence, not a design. Parse examples independently so an input or
// effect can never leak from one requirement into another object's transitions.
export function renderContextMachines(examples: readonly ContextExample[], msg: MsgFn): string {
  const scopes = new Map<string, MutableSubsystem>();
  const notes = new Map<string, Set<string>>();
  const sequences: string[] = [];
  let budget = 256;
  for (const { id, acceptance } of examples) {
    for (const [index, text] of [...new Set(acceptance)].entries()) {
      const parsed = parseMessageProtocol(text);
      budget -= parsed.steps.length;
      if (budget < 0) return `<p class="graphHint">${escapeHtml(msg("protocolFallback"))}</p>`;
      const title = `${msg("sequenceDiagram")} · ${id} #${index + 1}`;
      sequences.push(renderSequenceDiagram(`context:${escapeHtml(id)}:${index}`, parsed.steps, title));
      for (const sub of parsed.subsystems) {
        const scope = getOrCreateSubsystem(scopes, sub.name);
        if (sub.initialState && !scope.initialState) scope.initialState = sub.initialState;
        for (const state of sub.states) addUnique(scope.states, state);
        scope.transitions.push(...sub.transitions);
        const labels = notes.get(sub.name) ?? new Set<string>();
        const trace = parsed.steps.filter(s => s.subsystem === sub.name && s.kind !== "node")
          .map(s => s.label).join(" → ");
        if (trace) labels.add(`${id} · ${trace}`);
        notes.set(sub.name, labels);
      }
    }
  }
  const domains = new Map<string, string[]>();
  const heading = msg("contextExamples");
  for (const scope of scopes.values()) {
    if (!notes.get(scope.name)?.size) continue;
    const split = scope.name.indexOf(".");
    const domain = scope.name.slice(0, split);
    const object = scope.name.slice(split + 1);
    const cards = domains.get(domain) ?? [];
    const traces = [...notes.get(scope.name)!].map(note => `<li>${escapeHtml(note)}</li>`).join("");
    const svg = renderStateDiagramSvg(scope, `${heading} · ${scope.name}`);
    cards.push(`<div class="protocolMachine"><div class="protocolMachineName">${escapeHtml(object)}</div>${svg}<ul class="contextTraces">${traces}</ul></div>`);
    domains.set(domain, cards);
  }
  if (!domains.size) return "";
  const groups = [...domains].map(([name, cards]) => `<section class="protocolMachines"><strong class="sectionTitle">${escapeHtml(name)}</strong>${cards.join("")}</section>`);
  return `<div class="protocolList"><span class="graphHint">${escapeHtml(heading)}</span>${groups.join("")}${sequences.join("")}</div>`;
}

function renderSubsystemCard(sub: ParsedSubsystem, key: string): string {
  const errorsHtml = sub.errors.length > 0 ? `<div class="protocolErrors">${sub.errors.map((e) => `<span class="badge badgeDanger">Err: ${escapeHtml(e)}</span>`).join("")}</div>` : "";
  return `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="machine:${key}:${escapeHtml(sub.name)}">${escapeHtml(sub.name)}</summary>${renderStateDiagramSvg(sub)}${errorsHtml}</details>`;
}

function renderProtocolStep(step: ProtocolStep): string {
  const indentPx = Math.min(6, step.depth) * 14;
  const portMode = step.kind === "port" ? (/\.\blive\b/.test(step.label) ? `<span class="stagePill">LIVE</span>` : /\.\bfake\b/.test(step.label) ? `<span class="stagePill">FAKE</span>` : "") : "";
  return `<li class="protocolStep protocolStep-${step.kind}" style="padding-left:${indentPx}px"><span class="protocolStepText">${escapeHtml(step.label)}</span>${portMode}</li>`;
}

export function renderProtocolVisualizer(protocols: readonly UiProtocolBlock[], msg: MsgFn, prefix: string): string {
  if (protocols.length === 0) return "";
  const items = protocols.map((block, index) => {
    const key = escapeHtml(JSON.stringify([block.sourcePath, block.label]));
    // Match the observer's input budget even for externally supplied snapshots.
    // Never draw a partial graph: missing edges could imply a different protocol.
    const limit = block.sourcePath.endsWith(".impl") ? 16_384 : 4_000;
    const parsed = block.text.length <= limit ? parseMessageProtocol(block.text) : undefined;
    if (!parsed?.subsystems.length || parsed.steps.length > 256) {
      const source = block.text.length > limit ? block.sourcePath : block.text;
      return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary" data-focus-key="protocol:${key}">${escapeHtml(block.label)}</summary><div class="protocolBody"><p>${escapeHtml(msg("protocolFallback"))}</p><pre class="protocolFlow">${escapeHtml(source)}</pre><button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div></details>`;
    }
    const transitionCount = parsed.subsystems.reduce((sum, s) => sum + s.transitions.length, 0);
    const machines = parsed.subsystems.filter(s => s.states.length || s.errors.length);
    const machinesHtml = machines.length > 0
      ? `<div class="protocolMachines">${machines.map(sub => renderSubsystemCard(sub, key)).join("")}</div>`
      : "";
    const flowHtml = parsed.steps.length > 0
      ? `<details><summary data-focus-key="trace:${key}">${escapeHtml(msg("protocolTrace"))}</summary><ul class="protocolFlow">${parsed.steps.map(renderProtocolStep).join("")}</ul></details>`
      : "";
    const meta = msg("protocolMeta", { subsystems: parsed.subsystems.length, transitions: transitionCount });
    return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary" data-focus-key="protocol:${key}"><span class="protocolTitle">${escapeHtml(block.label)}</span><span class="sectionMeta">${escapeHtml(meta)}</span></summary><div class="protocolBody"><div class="protocolSourceRow"><code class="artifactPath" title="${escapeHtml(block.sourcePath)}">${escapeHtml(block.sourcePath)}</code><button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div>${machinesHtml}${renderSequenceDiagram(key, parsed.steps, msg("sequenceDiagram"), msg("domainLinks"), msg("objectLinks"))}${flowHtml}</div></details>`;
  }).join("");
  return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-protocol-title"><div class="sectionHeader"><h3 id="${prefix}-protocol-title" class="sectionTitle">${escapeHtml(msg("protocolVisualizer"))}</h3><span class="sectionMeta">${protocols.length}</span></div><p class="graphHint">${escapeHtml(msg("protocolHint"))}</p><div class="protocolList">${items}</div></section>`;
}
