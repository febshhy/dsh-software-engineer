import {
  parseProtocolAst,
  parseProtocolLine,
  type ProtocolAst,
  type ProtocolAstNode,
  type ProtocolFlag,
} from "./protocol.syntax.js";
import type { UiObservedTrace, UiProtocolBlock } from "./core.js";
import type { PrecomputedGraphLayout } from "./extract.js";
import {
  arrowHeadPoints,
  computeSugiyamaLayout,
  cubicPoint,
  diagramLabel,
  domainToneClass,
  placeEdgeLabel,
  renderEdgeLabelPill,
  round1,
  roundedOrthogonalPath,
  smoothPolylinePath,
  textWidth,
  wrapDiagramFrame,
  type LayoutEdge,
  type LayoutTransition,
  type RectBox,
} from "./layout.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";

// Pure declarative Message Protocol state-machine & sequence renderer (Zero DOM, Zero I/O).

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

export interface ProtocolTransition {
  readonly from: string;
  readonly to: string;
  readonly trigger?: string;
  readonly output?: string;
  readonly flags?: readonly ProtocolFlag[];
  readonly status?: "observed" | "expected" | "mismatch";
}

export interface ParsedSubsystem {
  readonly name: string;
  readonly states: readonly string[];
  readonly transitions: readonly ProtocolTransition[];
  readonly errors: readonly string[];
  readonly initialState?: string;
}

export type ProtocolStepKind = "node" | "input" | "query" | "transition" | "error" | "effect" | "port" | "return" | "view" | "sub";

export interface ProtocolStep {
  readonly depth: number;
  readonly kind: ProtocolStepKind;
  readonly label: string;
  readonly subsystem?: string;
  readonly from?: string;
  readonly to?: string;
  readonly key?: string;
  readonly flags?: readonly ProtocolFlag[];
}

export interface ParsedProtocol {
  readonly subsystems: readonly ParsedSubsystem[];
  readonly steps: readonly ProtocolStep[];
  readonly ast?: ProtocolAst;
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
  const ast = parseProtocolAst(text, "preview");
  const subsystems = new Map<string, MutableSubsystem>();
  const steps: ProtocolStep[] = [];

  const isPlainState = (n: ProtocolAstNode): boolean =>
    n.kind === "Plain" && isKnownName(n.body) && !n.raw.startsWith("[");

  interface TxRecord { from: string; to: string; trigger?: string; output?: string; flags?: readonly ProtocolFlag[] }

  const walk = (
    node: ProtocolAstNode,
    depth: number,
    curSub: MutableSubsystem | undefined,
    curTrigger: string,
    curState: string,
    txBox: { lastTx?: TxRecord },
  ): void => {
    let sub = curSub, trigger = curTrigger, state = curState, d = depth;
    const flagProp = node.flags.length > 0 ? { flags: node.flags } : {};

    if (node.node) {
      sub = getOrCreateSubsystem(subsystems, node.node);
      trigger = "";
      state = sub.initialState ?? "";
      txBox = {};
      steps.push({ depth: d++, subsystem: sub.name, kind: "node", label: `[${sub.name}]` });
    }
    if (!sub) {
      for (const ch of node.children) walk(ch, d, sub, trigger, state, txBox);
      return;
    }

    if (node.raw) {
      if (node.kind === "State") {
        if (isKnownName(node.body)) {
          addUnique(sub.states, node.body);
          state = node.body.trim();
          if (!sub.initialState) sub.initialState = state;
        }
        steps.push({ depth: d++, subsystem: sub.name, label: node.raw, kind: "transition", ...flagProp });
      } else if (node.kind === "In" || node.kind === "Query") {
        trigger = node.raw.slice(node.raw.indexOf(":") + 1).trim();
        txBox = {};
        steps.push({ depth: d++, subsystem: sub.name, label: node.raw, kind: node.kind === "Query" ? "query" : "input", ...flagProp });
      } else if (node.kind === "Err") {
        const message = node.raw.slice(node.raw.indexOf(":") + 1).trim();
        addUnique(sub.errors, message);
        if (state && !txBox.lastTx) sub.transitions.push({ from: state, to: state, ...(trigger ? { trigger } : {}), output: `Err: ${message}`, ...flagProp });
        steps.push({ depth: d++, subsystem: sub.name, label: node.raw, kind: "error", ...flagProp });
      } else if (node.kind === "Fx") {
        const fxBody = node.raw.slice(node.raw.indexOf(":") + 1).trim();
        const fx = node.key ? `Fx(${node.key}): ${fxBody}` : fxBody;
        if (txBox.lastTx && fx) txBox.lastTx.output = txBox.lastTx.output ? `${txBox.lastTx.output}, ${fx}` : fx;
        steps.push({ depth: d++, subsystem: sub.name, label: node.raw, kind: "effect", ...(node.key ? { key: node.key } : {}), ...flagProp });
      } else if (node.kind === "View" || node.kind === "Sub") {
        steps.push({ depth: d++, subsystem: sub.name, label: node.raw, kind: node.kind === "View" ? "view" : "sub", ...flagProp });
      } else if (isPlainState(node) && node.children.length === 1 && !node.children[0]!.node && isPlainState(node.children[0]!)) {
        let cur: ProtocolAstNode = node;
        while (cur.children.length === 1 && !cur.children[0]!.node && isPlainState(cur.children[0]!)) {
          const nextNode: ProtocolAstNode = cur.children[0]!;
          const mergedFlags = [...new Set([...cur.flags, ...nextNode.flags])].sort();
          addUnique(sub.states, cur.body);
          addUnique(sub.states, nextNode.body);
          const tx: TxRecord = { from: cur.body, to: nextNode.body, ...(trigger ? { trigger } : {}), ...(mergedFlags.length ? { flags: mergedFlags } : {}) };
          txBox.lastTx = tx;
          sub.transitions.push(tx);
          state = nextNode.body;
          steps.push({ depth: d++, subsystem: sub.name, kind: "transition", from: cur.body, to: nextNode.body, label: `${cur.raw} → ${nextNode.raw}`, ...(mergedFlags.length ? { flags: mergedFlags } : {}) });
          cur = nextNode;
        }
        for (const grand of cur.children) walk(grand, d, sub, trigger, state, txBox);
        return;
      } else {
        steps.push({ depth: d++, subsystem: sub.name, label: node.raw, kind: node.kind === "Port" ? "port" : "return", ...flagProp });
      }
    }

    for (const ch of node.children) walk(ch, d, sub, trigger, state, txBox);
  };

  for (const root of ast.roots) walk(root, 0, undefined, "", "", {});
  return { subsystems: [...subsystems.values()], steps, ast };
}

function transitionSignature(sub: string, tr: ProtocolTransition): string {
  return `${sub}|${tr.from}|${tr.to}|${tr.trigger ?? ""}`;
}

function annotateObservedSubsystems(
  subsystems: readonly ParsedSubsystem[],
  observed: ParsedProtocol | undefined,
): { readonly subsystems: readonly ParsedSubsystem[]; readonly matched: number; readonly total: number } {
  if (!observed) return { subsystems, matched: 0, total: 0 };
  const obsSet = new Set<string>();
  for (const s of observed.subsystems) {
    for (const tr of s.transitions) obsSet.add(transitionSignature(s.name, tr));
  }
  let matched = 0;
  let total = 0;
  const annotated = subsystems.map((sub) => ({
    ...sub,
    transitions: sub.transitions.map((tr) => {
      total += 1;
      const hit = obsSet.has(transitionSignature(sub.name, tr));
      if (hit) matched += 1;
      return { ...tr, status: (hit ? "observed" : "expected") as "observed" | "expected" };
    }),
  }));
  return { subsystems: annotated, matched, total };
}

const TERMINAL_STATE_RE = /(?:done|complet|clos|cancel|fail|reject|expir|archiv|delet|refund|paid|captur|settl|final|terminat|stop|abort)/i;

function renderDirectedGraphSvg(
  labels: readonly string[],
  transitions: readonly LayoutTransition[],
  title: string,
  mode: "state" | "relation",
  initialState?: string,
  extraMeta?: string,
  precomputed?: PrecomputedGraphLayout,
): string {
  if (!labels.length) return "";
  const baseLayout = computeSugiyamaLayout(labels, transitions, mode);
  const useElk = Boolean(precomputed && precomputed.nodes.length === labels.length);
  const nodes = useElk
    ? baseLayout.nodes.map((nd, i) => ({
        ...nd,
        x: precomputed!.nodes[i]!.x,
        y: precomputed!.nodes[i]!.y,
        w: precomputed!.nodes[i]!.w,
        h: precomputed!.nodes[i]!.h,
      }))
    : baseLayout.nodes;
  const edges = baseLayout.edges;
  const clusters = useElk && precomputed?.clusters?.length
    ? precomputed.clusters.map((c) => ({ ...c, tone: domainToneClass(c.name) }))
    : baseLayout.clusters;
  const outNonSelf = baseLayout.outNonSelf;
  const elkRoutes = new Map<string, readonly { readonly x: number; readonly y: number }[]>();
  if (useElk && precomputed) {
    for (const r of precomputed.edges) {
      const k = `${r.from}:${r.to}`;
      if (!elkRoutes.has(k) && r.points.length >= 2) elkRoutes.set(k, r.points);
    }
  }

  const pairGroups = new Map<string, number[]>();
  edges.forEach((edge, idx) => {
    if (edge.from === edge.to) return;
    const key = edge.from < edge.to ? `${edge.from}:${edge.to}` : `${edge.to}:${edge.from}`;
    (pairGroups.get(key) ?? pairGroups.set(key, []).get(key)!).push(idx);
  });

  let minY = Math.min(...nodes.map((nd) => nd.y - nd.h / 2), ...clusters.map((c) => c.y));
  let maxY = Math.max(...nodes.map((nd) => nd.y + nd.h / 2), ...clusters.map((c) => c.y + c.h));
  let minX = Math.min(...nodes.map((nd) => nd.x - nd.w / 2), ...clusters.map((c) => c.x)) - (mode === "state" ? 30 : 0);
  let maxX = Math.max(...nodes.map((nd) => nd.x + nd.w / 2), ...clusters.map((c) => c.x + c.w));

  const edgeSpecs: {
    readonly edge: LayoutEdge;
    readonly d: string;
    readonly head: string;
    readonly candidates: readonly { readonly x: number; readonly y: number }[];
  }[] = [];

  const selfSeen = new Map<number, number>();
  let backLane = 0;

  edges.forEach((edge, idx) => {
    const src = nodes[edge.from]!;
    const dst = nodes[edge.to]!;

    if (edge.from === edge.to) {
      const k = selfSeen.get(edge.from) ?? 0;
      selfSeen.set(edge.from, k + 1);
      const yTop = src.y - src.h / 2;
      const spread = 14 + k * 6;
      const loopH = 38 + k * 24;
      const x1 = src.x - spread, x2 = src.x + spread;
      const cx1 = x1 - 14, cx2 = x2 + 14, cy = yTop - loopH;
      const d = `M ${round1(x1)} ${round1(yTop)} C ${round1(cx1)} ${round1(cy)}, ${round1(cx2)} ${round1(cy)}, ${round1(x2)} ${round1(yTop - 1)}`;
      const head = arrowHeadPoints(x2, yTop - 1, cx2, cy);
      const mid = cubicPoint(x1, yTop, cx1, cy, cx2, cy, x2, yTop - 1, 0.5);
      minY = Math.min(minY, mid.y - 20, cy);
      if (edge.triggerLine1) {
        const hw = Math.min(216, textWidth(edge.triggerLine1, 26)) / 2;
        minX = Math.min(minX, mid.x - hw);
        maxX = Math.max(maxX, mid.x + hw);
      }
      edgeSpecs.push({ edge, d, head, candidates: [{ x: mid.x, y: mid.y - 8 }] });
      return;
    }

    const elkPts = useElk ? elkRoutes.get(`${edge.from}:${edge.to}`) : undefined;
    if (elkPts && elkPts.length >= 2) {
      const d = roundedOrthogonalPath(elkPts, 6);
      const prev = elkPts[elkPts.length - 2]!;
      const last = elkPts[elkPts.length - 1]!;
      const head = arrowHeadPoints(last.x, last.y, prev.x, prev.y);
      let bestMid = { x: (elkPts[0]!.x + last.x) / 2, y: (elkPts[0]!.y + last.y) / 2 };
      let bestLen = -1;
      for (let i = 0; i < elkPts.length - 1; i++) {
        const a = elkPts[i]!, b = elkPts[i + 1]!;
        const segLen = Math.hypot(b.x - a.x, b.y - a.y);
        if (segLen > bestLen) {
          bestLen = segLen;
          bestMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        }
      }
      for (const p of elkPts) {
        minX = Math.min(minX, p.x - 10);
        maxX = Math.max(maxX, p.x + 10);
        minY = Math.min(minY, p.y - 14);
        maxY = Math.max(maxY, p.y + 14);
      }
      edgeSpecs.push({ edge, d, head, candidates: [bestMid] });
      return;
    }

    const pairKey = edge.from < edge.to ? `${edge.from}:${edge.to}` : `${edge.to}:${edge.from}`;
    const siblings = pairGroups.get(pairKey) ?? [idx];
    const sibIdx = siblings.indexOf(idx);
    const sibCount = siblings.length;
    const isForwardRank = dst.rank > src.rank;

    if (isForwardRank && edge.waypoints.length === 0) {
      const x1 = src.x + src.w / 2, y1 = edge.srcPortY;
      const x2 = dst.x - dst.w / 2, y2 = edge.dstPortY;
      const span = Math.max(28, x2 - x1);
      const offset = sibCount > 1 ? (sibIdx - (sibCount - 1) / 2) * 28 : 0;
      const cx1 = x1 + span * 0.45, cx2 = x2 - span * 0.45;
      const cy1 = y1 + offset, cy2 = y2 + offset;
      const straight = Math.abs(y1 - y2) < 1 && offset === 0;
      const d = straight
        ? `M ${round1(x1)} ${round1(y1)} L ${round1(x2 - 1)} ${round1(y2)}`
        : `M ${round1(x1)} ${round1(y1)} C ${round1(cx1)} ${round1(cy1)}, ${round1(cx2)} ${round1(cy2)}, ${round1(x2 - 1)} ${round1(y2)}`;
      const head = arrowHeadPoints(x2 - 1, y2, straight ? x1 : cx2, straight ? y1 : cy2);
      const p50 = cubicPoint(x1, y1, cx1, cy1, cx2, cy2, x2 - 1, y2, 0.5);
      const p35 = cubicPoint(x1, y1, cx1, cy1, cx2, cy2, x2 - 1, y2, 0.35);
      const p65 = cubicPoint(x1, y1, cx1, cy1, cx2, cy2, x2 - 1, y2, 0.65);
      const yLift = straight ? -14 : 0;
      minY = Math.min(minY, p50.y + yLift - 16, cy1, cy2);
      maxY = Math.max(maxY, p50.y + yLift + 16, cy1, cy2);
      edgeSpecs.push({
        edge, d, head,
        candidates: [{ x: p50.x, y: p50.y + yLift }, { x: p35.x, y: p35.y + yLift }, { x: p65.x, y: p65.y + yLift }],
      });
      return;
    }

    if (isForwardRank && edge.waypoints.length > 0) {
      // Routed cleanly through dummy-node channels (no blind overhead arcs).
      const pts = [
        { x: src.x + src.w / 2, y: edge.srcPortY },
        ...edge.waypoints,
        { x: dst.x - dst.w / 2 - 1, y: edge.dstPortY },
      ];
      const d = smoothPolylinePath(pts);
      const prev = pts[pts.length - 2]!;
      const last = pts[pts.length - 1]!;
      const head = arrowHeadPoints(last.x, last.y, prev.x, prev.y);
      const midPt = pts[Math.floor(pts.length / 2)]!;
      const earlyPt = pts[1]!;
      for (const p of pts) {
        minY = Math.min(minY, p.y - 16);
        maxY = Math.max(maxY, p.y + 16);
      }
      edgeSpecs.push({ edge, d, head, candidates: [midPt, earlyPt] });
      return;
    }

    if (src.rank === dst.rank) {
      const dir = dst.y > src.y ? 1 : -1;
      const x1 = src.x + src.w / 2, y1 = src.y + dir * 4;
      const x2 = dst.x + dst.w / 2, y2 = dst.y - dir * 4;
      const bulge = Math.max(src.x + src.w / 2, dst.x + dst.w / 2) + 34 + sibIdx * 20;
      const d = `M ${round1(x1)} ${round1(y1)} C ${round1(bulge)} ${round1(y1)}, ${round1(bulge)} ${round1(y2)}, ${round1(x2 + 1)} ${round1(y2)}`;
      const head = arrowHeadPoints(x2 + 1, y2, bulge, y2);
      const mid = cubicPoint(x1, y1, bulge, y1, bulge, y2, x2 + 1, y2, 0.5);
      maxX = Math.max(maxX, bulge + 14, edge.triggerLine1 ? mid.x + textWidth(edge.triggerLine1, 26) / 2 : bulge);
      edgeSpecs.push({ edge, d, head, candidates: [mid] });
      return;
    }

    const k = backLane++;
    const x1 = src.x, y1 = src.y + src.h / 2;
    const x2 = dst.x, y2 = dst.y + dst.h / 2;
    const bottomMost = Math.max(maxY, y1, y2);
    const arcY = bottomMost + 32 + k * 26;
    const cx1 = x1 - (x1 - x2) * 0.15, cx2 = x2 + (x1 - x2) * 0.15;
    const d = `M ${round1(x1)} ${round1(y1)} C ${round1(cx1)} ${round1(arcY)}, ${round1(cx2)} ${round1(arcY)}, ${round1(x2)} ${round1(y2 + 1)}`;
    const head = arrowHeadPoints(x2, y2 + 1, cx2, arcY);
    const mid = cubicPoint(x1, y1, cx1, arcY, cx2, arcY, x2, y2 + 1, 0.5);
    maxY = Math.max(maxY, mid.y + 18, arcY);
    edgeSpecs.push({ edge, d, head, candidates: [mid] });
  });

  const padX = 20, padY = 20, shiftX = padX - minX, shiftY = padY - minY;
  const width = Math.ceil(maxX - minX + padX * 2), height = Math.ceil(maxY - minY + padY * 2);

  const translatePath = (d: string): string =>
    d.replace(/([MLCQ])\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)(?:(?:\s*,\s*|\s+)(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?))?)?/g,
      (_, cmd: string, a: string, b: string, c?: string, e?: string, f?: string, g?: string) => {
        const p1 = `${round1(Number(a) + shiftX)} ${round1(Number(b) + shiftY)}`;
        if (cmd === "C" && c !== undefined && e !== undefined && f !== undefined && g !== undefined) {
          return `C ${p1}, ${round1(Number(c) + shiftX)} ${round1(Number(e) + shiftY)}, ${round1(Number(f) + shiftX)} ${round1(Number(g) + shiftY)}`;
        }
        if (cmd === "Q" && c !== undefined && e !== undefined) {
          return `Q ${p1} ${round1(Number(c) + shiftX)} ${round1(Number(e) + shiftY)}`;
        }
        return `${cmd} ${p1}`;
      });

  const translatePoints = (pts: string): string =>
    pts.split(" ").map((pair) => {
      const [px, py] = pair.split(",");
      return `${round1(Number(px) + shiftX)},${round1(Number(py) + shiftY)}`;
    }).join(" ");

  const nodeBoxes: RectBox[] = nodes.map((nd) => ({
    x: nd.x + shiftX - nd.w / 2,
    y: nd.y + shiftY - nd.h / 2,
    w: nd.w,
    h: nd.h,
  }));

  const clusterMarkup = clusters.map((c) => {
    const cx = round1(c.x + shiftX), cy = round1(c.y + shiftY);
    return `<g class="protocolCluster ${c.tone}"><rect x="${cx}" y="${cy}" width="${round1(c.w)}" height="${round1(c.h)}" rx="10" /><text class="protocolClusterLabel" x="${round1(cx + 10)}" y="${round1(cy + 14)}">${diagramLabel(c.name, 26)}</text></g>`;
  }).join("");

  const paths: string[] = [];
  const edgeLabels: string[] = [];
  const placedLabels: RectBox[] = [];

  for (const spec of edgeSpecs) {
    const { from, to, trigger, triggerLine1, triggerLine2, isBack, status } = spec.edge;
    const loop = from === to;
    const statusCls = status === "observed" ? " protocolEdgeObserved" : status === "expected" ? " protocolEdgeExpected" : status === "mismatch" ? " protocolEdgeMismatch" : "";
    const edgeMod = `${loop ? " protocolEdgeSelf" : isBack ? " protocolEdgeBack" : ""}${statusCls}`;
    const headMod = `${loop ? " protocolEdgeHeadSelf" : isBack ? " protocolEdgeHeadBack" : ""}${statusCls}`;
    const description = `${labels[from]} → ${labels[to]}${trigger ? `: ${trigger}` : ""}${status ? ` [${status}]` : ""}`;
    const translatedD = translatePath(spec.d);
    paths.push(`<g><title>${escapeHtml(description)}</title><path class="edgeHitTarget" data-graph-edge data-edge-from="${from}" data-edge-to="${to}" d="${translatedD}" fill="none" /><path class="protocolEdge${edgeMod}" d="${translatedD}" fill="none" stroke-linejoin="round" stroke-linecap="round" /><polygon class="protocolEdgeHead${headMod}" points="${translatePoints(spec.head)}" /></g>`);
    if (triggerLine1) {
      const shiftedCandidates = spec.candidates.map((c) => ({ x: c.x + shiftX, y: c.y + shiftY }));
      const lw = Math.max(40, Math.min(216, Math.max(textWidth(triggerLine1, 26), triggerLine2 ? textWidth(triggerLine2, 26) : 0)));
      const lh = triggerLine2 ? 30 : 18;
      const pos = placeEdgeLabel(shiftedCandidates, lw, lh, nodeBoxes, placedLabels);
      edgeLabels.push(`<g data-graph-edge-label data-edge-from="${from}" data-edge-to="${to}">${renderEdgeLabelPill(pos.x, pos.y, triggerLine1, triggerLine2)}</g>`);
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
        return `<g class="protocolSvgNode protocolRelationNode ${tone}" data-graph-node="${nd.index}" data-protocol-symbol="${escapeHtml(nd.label)}" tabindex="0"><title>${escapeHtml(nd.label)}</title><rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${nd.h}" rx="8" /><rect class="protocolNodeAccent" x="${left}" y="${top}" width="4" height="${nd.h}" rx="2" /><text class="protocolNodeDomain" x="${round1(cx + 2)}" y="${round1(cy - 4)}" text-anchor="middle">${diagramLabel(dom, 20)}</text><text class="protocolNodeTitle" x="${round1(cx + 2)}" y="${round1(cy + 12)}" text-anchor="middle">${diagramLabel(obj, 22)}</text></g>`;
      }
      return `<g class="protocolSvgNode protocolRelationNode ${tone}" data-graph-node="${nd.index}" data-protocol-symbol="${escapeHtml(nd.label)}" tabindex="0"><title>${escapeHtml(nd.label)}</title><rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${nd.h}" rx="8" /><rect class="protocolNodeAccent" x="${left}" y="${top}" width="4" height="${nd.h}" rx="2" /><text class="protocolNodeTitle" x="${round1(cx + 2)}" y="${round1(cy + 4)}" text-anchor="middle">${diagramLabel(nd.label, 22)}</text></g>`;
    }

    const isFinal = edges.length > 0 && outNonSelf[nd.index] === 0 && TERMINAL_STATE_RE.test(nd.label);
    const isErrState = /(?:error|fail|reject|cancel|abort|timeout|invalid|denied)/i.test(nd.label);
    const stateCls = isErrState ? " protocolStateError" : isFinal ? " protocolStateTerminal" : startSet.has(nd.index) ? " protocolStateStart" : "";
    const outerRing = isFinal
      ? `<rect class="protocolStateFinal" x="${round1(left - 3.5)}" y="${round1(top - 3.5)}" width="${round1(nd.w + 7)}" height="${round1(nd.h + 7)}" rx="${round1(nd.h / 2 + 3.5)}" fill="none" />`
      : "";
    return `<g class="protocolSvgNode${stateCls}" data-graph-node="${nd.index}" data-protocol-symbol="${escapeHtml(nd.label)}" tabindex="0"><title>${escapeHtml(nd.label)}</title>${outerRing}<rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${nd.h}" rx="${round1(nd.h / 2)}" /><text x="${cx}" y="${round1(cy + 4)}" text-anchor="middle">${diagramLabel(nd.label, 24)}</text></g>`;
  });

  const meta = [useElk ? "ELK" : "", extraMeta ?? ""].filter(Boolean).join(" · ") || undefined;
  const svg = `<svg class="protocolSvg" data-interactive-graph${useElk ? ' data-layout-engine="elk"' : ""} viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${clusterMarkup}${paths.join("")}${initMarkers.join("")}${nodeMarkup.join("")}<g class="protocolSvgNode">${edgeLabels.join("")}</g></svg>`;
  return wrapDiagramFrame(title, `svg:${title}`, svg, meta);
}

export function renderStateDiagramSvg(sub: ParsedSubsystem, title = `${sub.name} state diagram`, extraMeta?: string, precomputed?: PrecomputedGraphLayout): string {
  return renderDirectedGraphSvg(sub.states, sub.transitions, title, "state", sub.initialState, extraMeta, precomputed);
}

function renderRelationGraphSvg(name: string, transitions: readonly ProtocolTransition[]): string {
  return renderDirectedGraphSvg([...new Set(transitions.flatMap((edge) => [edge.from, edge.to]))], transitions, name, "relation");
}

// Only nested calls imply communication. Adjacent top-level traces are independent.
export function renderSequenceDiagram(key: string, steps: readonly ProtocolStep[], title: string, domains?: string, objects?: string, observedSteps?: readonly ProtocolStep[]): string {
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
      const label = step.kind === "port" ? target : ((next?.kind === "input" || next?.kind === "query") && next.subsystem === target ? next.label : step.label);
      rows.push({ from: parent, to: target, label, kind: "call" });
    } else if (step.kind === "return" && stack.at(-1)?.name !== target) {
      rows.push({ from: stack.at(-1)?.name ?? target, to: target, label: step.label, kind: "return" });
    } else if (!((step.kind === "input" || step.kind === "query") && steps[i - 1]?.kind === "node" && stack.length > 1)) {
      const kind = step.kind === "transition" ? "transition" : step.kind === "error" ? "error" : step.kind === "view" ? "view" : step.kind === "sub" ? "sub" : "note";
      rows.push({ from: target, to: target, label: step.label, kind });
    }
  }
  if (lanes.size < 2 || !rows.some((row) => row.from !== row.to)) return "";
  const laneNames = [...lanes.keys()];
  const boxWidths = laneNames.map((name) => Math.max(122, Math.min(204, textWidth(name, 22))));
  const gapBetween = laneNames.map(() => 36);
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
    const left = Math.min(a, b), right = Math.max(a, b), need = Math.min(232, Math.max(128, textWidth(row.label, 24) + 36));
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
    return `<path class="protocolEdge protocolSeqLifeline" stroke-dasharray="4 4" d="M ${cx} ${headerTop + headerH} V ${lifelineEndY}" />${activation}<g class="${cls}" data-graph-node="${idx}" data-protocol-symbol="${escapeHtml(name)}" tabindex="0"><title>${escapeHtml(name)}</title><rect x="${round1(cx - w / 2)}" y="${headerTop}" width="${w}" height="${headerH}" rx="7" /><text text-anchor="middle" x="${cx}" y="${headerTop + 21}">${diagramLabel(name, 22)}</text></g>${footer}`;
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

  const observedCallSet = observedSteps
    ? new Set(observedSteps.filter((s) => s.subsystem).map((s) => `${s.subsystem}|${s.label}`))
    : undefined;

  let stepNum = 0;
  const messages = rows.map(({ from, to, label, kind }, i) => {
    const fromIdx = lanes.get(from)!, toIdx = lanes.get(to)!;
    const a = xOf(from), b = xOf(to), y = rowY(i);
    if (a === b) {
      if (kind === "transition") {
        const display = `{${label.replace(/^State:\s*/, "")}}`, w = Math.max(92, Math.min(204, textWidth(display, 24)));
        return `<g class="protocolSvgNode protocolSeqState protocolSeqInvariant" data-graph-edge data-edge-from="${fromIdx}" data-edge-to="${toIdx}"><title>${escapeHtml(label)}</title><rect x="${round1(a - w / 2)}" y="${round1(y - 2)}" width="${round1(w)}" height="26" rx="13" /><text text-anchor="middle" x="${round1(a)}" y="${round1(y + 15)}">${diagramLabel(display, 24)}</text></g>`;
      }
      if (kind === "view" || kind === "sub") {
        const w = Math.max(88, Math.min(184, textWidth(label, 24)));
        return `<g class="protocolSvgNode ${kind === "view" ? "protocolSeqView" : "protocolSeqSub"}" data-graph-edge data-edge-from="${fromIdx}" data-edge-to="${toIdx}"><title>${escapeHtml(label)}</title><rect x="${round1(a + 12)}" y="${round1(y - 2)}" width="${round1(w)}" height="26" rx="4" /><text text-anchor="start" x="${round1(a + 20)}" y="${round1(y + 15)}">${diagramLabel(label, 24)}</text></g>`;
      }
      const x1 = round1(a + 5), x2 = round1(a + 22), y1 = round1(y + 4), y2 = round1(y + 20), isErr = kind === "error";
      const edgeCls = isErr ? "protocolEdge protocolEdgeBack" : "protocolEdge protocolEdgeSelf", headCls = isErr ? "protocolEdgeHead protocolEdgeHeadBack" : "protocolEdgeHead protocolEdgeHeadSelf";
      return `<g class="protocolSeqMessage ${isErr ? "protocolSeqError" : "protocolSeqNote"}" data-graph-edge data-edge-from="${fromIdx}" data-edge-to="${toIdx}"><title>${escapeHtml(label)}</title><path class="${edgeCls}" d="M ${x1} ${y1} H ${x2} V ${y2} H ${x1}" fill="none" /><polygon class="${headCls}" points="${arrowHeadPoints(x1, y2, x2, y2, 6.5)}" />${renderEdgeLabelPill(x2 + 6 + Math.min(168, textWidth(label, 24)) / 2, y + 12, label, undefined, 24)}</g>`;
    }
    stepNum += 1;
    const dir = Math.sign(b - a);
    const startX = round1(a + dir * 5), endX = round1(b - dir * 5), arrowY = round1(y + 20);
    const isPortCall = portLanes.has(to) && kind !== "return";
    const obsCls = observedCallSet
      ? (observedCallSet.has(`${to}|${label}`) || observedCallSet.has(`${from}|${label}`) ? " protocolEdgeObserved" : " protocolEdgeExpected")
      : "";
    const edgeCls = `${kind === "return" ? "protocolEdge protocolEdgeBack protocolEdgeReturn" : isPortCall ? "protocolEdge protocolEdgePort" : "protocolEdge"}${obsCls}`;
    const headCls = `${kind === "return" ? "protocolEdgeHead protocolEdgeHeadBack protocolEdgeHeadReturn" : isPortCall ? "protocolEdgeHead protocolEdgeHeadPort" : "protocolEdgeHead"}${obsCls}`;
    const dash = kind === "return" ? ` stroke-dasharray="5 3"` : "";
    const head = arrowHeadPoints(endX, arrowY, startX, arrowY, 7.5);
    const badgeX = round1(startX + dir * 13);
    const stepBadge = `<circle class="protocolSeqStepNumBg" cx="${badgeX}" cy="${arrowY}" r="7.5" /><text class="protocolSeqStepNum" x="${badgeX}" y="${round1(arrowY + 3)}" text-anchor="middle">${stepNum}</text>`;
    return `<g class="protocolSeqMessage" data-graph-edge data-edge-from="${fromIdx}" data-edge-to="${toIdx}"><title>${escapeHtml(label)}</title><path class="edgeHitTarget" d="M ${startX} ${arrowY} H ${endX}" fill="none" /><path class="${edgeCls}"${dash} d="M ${startX} ${arrowY} H ${endX}" fill="none" /><polygon class="${headCls}" points="${head}" />${stepBadge}${renderEdgeLabelPill((startX + endX) / 2, y + 6, label, undefined, 24)}</g>`;
  }).join("");

  const graph = (name: string | undefined, transitions: ProtocolTransition[]) => {
    if (!name || !transitions.length) return "";
    const svg = renderRelationGraphSvg(name, transitions);
    return `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="${name === domains ? "domains" : "objects"}:${key}">${escapeHtml(name)}</summary>${svg}</details>`;
  };
  const domainLinks = links.map(({ from, to }) => ({ from: from.split(".")[0]!, to: to.split(".")[0]! })).filter((edge) => edge.from !== edge.to);
  const seqSvg = `<svg class="protocolSvg" data-interactive-graph role="img" aria-label="${escapeHtml(title)}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${altFrame}${lifelines}${messages}</svg>`;
  return graph(domains, domainLinks) + graph(objects, links) + `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="sequence:${key}">${escapeHtml(title)}</summary>${wrapDiagramFrame(title, `seq:${key}`, seqSvg, `${laneNames.length} lanes · ${stepNum} calls`)}</details>`;
}

function renderSubsystemCard(sub: ParsedSubsystem, key: string, observedMeta?: string, precomputed?: PrecomputedGraphLayout): string {
  const errorsHtml = sub.errors.length > 0 ? `<div class="protocolErrors">${sub.errors.map((e) => `<span class="badge badgeDanger">Err: ${escapeHtml(e)}</span>`).join("")}</div>` : "";
  return `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="machine:${key}:${escapeHtml(sub.name)}">${escapeHtml(sub.name)}</summary>${renderStateDiagramSvg(sub, `${sub.name} state diagram`, observedMeta, precomputed)}${errorsHtml}</details>`;
}

function renderProtocolStep(step: ProtocolStep): string {
  const indentPx = Math.min(6, step.depth) * 14;
  const portMode = step.kind === "port" ? (/\.\blive\b/.test(step.label) ? `<span class="stagePill">LIVE</span>` : /\.\bfake\b/.test(step.label) ? `<span class="stagePill">FAKE</span>` : "") : "";
  const sym = step.subsystem ? ` data-protocol-symbol="${escapeHtml(step.subsystem)}"` : "";
  return `<li class="protocolStep protocolStep-${step.kind}"${sym} style="padding-left:${indentPx}px"><span class="protocolStepText">${escapeHtml(step.label)}</span>${portMode}</li>`;
}

export function renderProtocolVisualizer(
  protocols: readonly UiProtocolBlock[],
  msg: MsgFn,
  prefix: string,
  observedTraces?: readonly UiObservedTrace[],
  precomputedLayouts?: Readonly<Record<string, PrecomputedGraphLayout>>,
): string {
  if (protocols.length === 0) return "";
  const observedByFlow = new Map<string, ParsedProtocol>();
  for (const ot of observedTraces ?? []) {
    const parsedObs = parseMessageProtocol(ot.trace);
    if (parsedObs.subsystems.length > 0) observedByFlow.set(ot.flowId, parsedObs);
  }
  const items = protocols.map((block, index) => {
    const key = escapeHtml(JSON.stringify([block.sourcePath, block.label]));
    const limit = block.sourcePath.endsWith(".impl") ? 16_384 : 4_000;
    const parsed = block.text.length <= limit ? parseMessageProtocol(block.text) : undefined;
    if (!parsed?.subsystems.length || parsed.steps.length > 256) {
      const source = block.text.length > limit ? block.sourcePath : block.text;
      return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary" data-focus-key="protocol:${key}">${escapeHtml(block.label)}</summary><div class="protocolBody"><p>${escapeHtml(msg("protocolFallback"))}</p><pre class="protocolFlow">${escapeHtml(source)}</pre><button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div></details>`;
    }
    const flowId = block.label.split(" · ").at(-1)?.trim();
    const obsParsed = flowId ? observedByFlow.get(flowId) : undefined;
    const overlay = annotateObservedSubsystems(parsed.subsystems, obsParsed);
    const observedBadge = obsParsed
      ? `<span class="badge ${overlay.matched === overlay.total && overlay.total > 0 ? "badgeSuccess" : "badgeWarning"}">${escapeHtml(msg("observedMatch", { matched: overlay.matched, total: overlay.total }))}</span>`
      : "";
    const observedMeta = obsParsed ? `${overlay.matched}/${overlay.total} observed` : undefined;
    const transitionCount = overlay.subsystems.reduce((sum, s) => sum + s.transitions.length, 0);
    const machines = overlay.subsystems.filter((s) => s.states.length || s.errors.length);
    const machinesHtml = machines.length > 0
      ? `<div class="protocolMachines">${machines.map((sub) => renderSubsystemCard(sub, key, observedMeta, precomputedLayouts?.[`${sub.name} state diagram`])).join("")}</div>`
      : "";
    const flowHtml = parsed.steps.length > 0
      ? `<details><summary data-focus-key="trace:${key}">${escapeHtml(msg("protocolTrace"))}</summary><ul class="protocolFlow">${parsed.steps.map(renderProtocolStep).join("")}</ul></details>`
      : "";
    const meta = msg("protocolMeta", { subsystems: overlay.subsystems.length, transitions: transitionCount });
    return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary" data-focus-key="protocol:${key}"><span class="protocolTitle">${escapeHtml(block.label)}</span><span class="sectionMeta">${observedBadge}${escapeHtml(meta)}</span></summary><div class="protocolBody"><div class="protocolSourceRow"><code class="artifactPath" title="${escapeHtml(block.sourcePath)}">${escapeHtml(block.sourcePath)}</code><button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div>${machinesHtml}${renderSequenceDiagram(key, parsed.steps, msg("sequenceDiagram"), msg("domainLinks"), msg("objectLinks"), obsParsed?.steps)}${flowHtml}</div></details>`;
  }).join("");
  return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-protocol-title"><div class="sectionHeader"><h3 id="${prefix}-protocol-title" class="sectionTitle">${escapeHtml(msg("protocolVisualizer"))}</h3><span class="sectionMeta">${protocols.length}</span></div><p class="graphHint">${escapeHtml(msg("protocolHint"))}</p><div class="protocolList">${items}</div></section>`;
}
