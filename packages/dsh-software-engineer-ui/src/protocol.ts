import type { ProtocolFlag } from "./protocol.syntax.js";
import {
  computeProtocolCoverage,
  lintParsedProtocol,
  mergeParsedProtocols,
  parseMessageProtocol,
  type ParsedProtocol,
  type ProtocolCoverage,
  type ProtocolDiagnostic,
  type ProtocolEffectLink,
  type ProtocolMachine,
  type ProtocolQuery,
  type ProtocolState,
  type ProtocolStep,
  type ProtocolStepKind,
  type ProtocolTransition,
} from "./protocol.fsm.js";
import type { UiObservedTrace, UiProtocolBlock } from "./core.js";
import type { PrecomputedEdgeRoute, PrecomputedGraphLayout } from "./extract.js";
import {
  arrowHeadPoints,
  cfsmLayoutKey,
  computeStateNodeSpec,
  cubicPoint,
  diagramLabel,
  domainToneClass,
  formatTransitionLabels,
  machineLayoutKey,
  mergedCfsmLayoutKey,
  placeEdgeLabel,
  protocolBlockKey,
  protocolTextLimit,
  renderEdgeLabelPill,
  round1,
  roundedOrthogonalPath,
  textWidth,
  wrapDiagramFrame,
  type DiagramLegendItem,
  type LayoutTransition,
  type RectBox,
  type StateCompartmentLayout,
} from "./layout.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";

export {
  computeProtocolCoverage,
  lintParsedProtocol,
  mergeParsedProtocols,
  parseMessageProtocol,
  type ParsedProtocol,
  type ProtocolCoverage,
  type ProtocolDiagnostic,
  type ProtocolEffectLink,
  type ProtocolMachine,
  type ProtocolQuery,
  type ProtocolState,
  type ProtocolStep,
  type ProtocolStepKind,
  type ProtocolTransition,
};

// Pure declarative Message Protocol state-machine & sequence renderer (Zero DOM, Zero I/O).

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

function transitionSignature(sub: string, tr: ProtocolTransition): string {
  return `${sub}|${tr.from}|${tr.to}|${tr.trigger ?? ""}`;
}

function annotateObservedMachines(
  machines: readonly ProtocolMachine[],
  observed: ParsedProtocol | undefined
): { readonly machines: readonly ProtocolMachine[]; readonly matched: number; readonly total: number } {
  if (!observed) return { machines, matched: 0, total: 0 };
  const obsSet = new Set<string>();
  for (const m of observed.machines) {
    for (const tr of m.transitions) obsSet.add(transitionSignature(m.name, tr));
  }
  let matched = 0;
  let total = 0;
  const annotated = machines.map((machine) => ({
    ...machine,
    transitions: machine.transitions.map((tr) => {
      total += 1;
      const hit = obsSet.has(transitionSignature(machine.name, tr));
      if (hit) matched += 1;
      return { ...tr, status: (hit ? "observed" : "expected") as "observed" | "expected" };
    }),
  }));
  return { machines: annotated, matched, total };
}

const TERMINAL_STATE_RE =
  /(?:done|complet|clos|cancel|fail|reject|expir|archiv|delet|refund|paid|captur|settl|final|terminat|stop|abort)/i;

interface ResolvedEdge {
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
}

function renderDirectedGraphSvg(
  labels: readonly string[],
  transitions: readonly LayoutTransition[],
  title: string,
  mode: "state" | "relation",
  initialState?: string,
  extraMeta?: string,
  precomputed?: PrecomputedGraphLayout,
  stateDetails?: readonly ProtocolState[]
): string {
  if (!labels.length || !precomputed || precomputed.nodes.length !== labels.length) return "";
  const stateSpecs: readonly StateCompartmentLayout[] | undefined =
    mode === "state"
      ? labels.map((lbl) =>
          computeStateNodeSpec(
            lbl,
            stateDetails?.find((s) => s.name === lbl)
          )
        )
      : undefined;
  const nodes = labels.map((label, index) => ({
    index,
    label,
    x: precomputed.nodes[index]!.x,
    y: precomputed.nodes[index]!.y,
    w: precomputed.nodes[index]!.w,
    h: precomputed.nodes[index]!.h,
  }));
  const clusters = (precomputed.clusters ?? []).map((c) => ({ ...c, tone: domainToneClass(c.name) }));

  const indices = new Map(labels.map((label, i) => [label, i]));
  const seen = new Set<string>();
  const inDegree = new Array<number>(labels.length).fill(0);
  const outNonSelf = new Array<number>(labels.length).fill(0);
  const edges: ResolvedEdge[] = [];
  for (const t of transitions) {
    const from = indices.get(t.from);
    const to = indices.get(t.to);
    if (from === undefined || to === undefined) continue;
    const { trigger, line1, line2 } = formatTransitionLabels(t);
    const key = JSON.stringify([from, to, trigger]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (from !== to) {
      inDegree[to]! += 1;
      outNonSelf[from]! += 1;
    }
    edges.push({
      from,
      to,
      trigger,
      triggerLine1: line1,
      ...(line2 ? { triggerLine2: line2 } : {}),
      ...(t.triggerKind ? { triggerKind: t.triggerKind } : {}),
      ...(t.error ? { error: t.error } : {}),
      ...(t.flags?.length ? { flags: t.flags } : {}),
      isBack: from !== to && nodes[to]!.x < nodes[from]!.x,
      ...(t.status ? { status: t.status } : {}),
    });
  }

  const elkRoutes = new Map<string, PrecomputedEdgeRoute[]>();
  for (const r of precomputed.edges) {
    if (r.points.length < 2) continue;
    const k = `${r.from}:${r.to}`;
    (elkRoutes.get(k) ?? elkRoutes.set(k, []).get(k)!).push(r);
  }

  let minY = Math.min(...nodes.map((nd) => nd.y - nd.h / 2), ...clusters.map((c) => c.y));
  let maxY = Math.max(...nodes.map((nd) => nd.y + nd.h / 2), ...clusters.map((c) => c.y + c.h));
  let minX = Math.min(...nodes.map((nd) => nd.x - nd.w / 2), ...clusters.map((c) => c.x)) - (mode === "state" ? 30 : 0);
  let maxX = Math.max(...nodes.map((nd) => nd.x + nd.w / 2), ...clusters.map((c) => c.x + c.w));

  type EdgeGeometry =
    | {
        readonly kind: "self";
        readonly x1: number;
        readonly y1: number;
        readonly cx1: number;
        readonly cx2: number;
        readonly cy: number;
        readonly x2: number;
        readonly y2: number;
      }
    | {
        readonly kind: "poly";
        readonly pts: readonly { readonly x: number; readonly y: number }[];
      };

  const edgeSpecs: {
    readonly edge: ResolvedEdge;
    readonly geom: EdgeGeometry;
    readonly candidates: readonly { readonly x: number; readonly y: number }[];
  }[] = [];

  const selfSeen = new Map<number, number>();

  for (const edge of edges) {
    const src = nodes[edge.from]!;

    if (edge.from === edge.to) {
      const k = selfSeen.get(edge.from) ?? 0;
      selfSeen.set(edge.from, k + 1);
      const yTop = src.y - src.h / 2;
      const spread = 14 + k * 6;
      const loopH = 38 + k * 24;
      const x1 = src.x - spread;
      const x2 = src.x + spread;
      const cx1 = x1 - 14;
      const cx2 = x2 + 14;
      const cy = yTop - loopH;
      const mid = cubicPoint(x1, yTop, cx1, cy, cx2, cy, x2, yTop - 1, 0.5);
      minY = Math.min(minY, mid.y - 20, cy);
      if (edge.triggerLine1) {
        const hw = Math.min(216, textWidth(edge.triggerLine1, 26)) / 2;
        minX = Math.min(minX, mid.x - hw);
        maxX = Math.max(maxX, mid.x + hw);
      }
      edgeSpecs.push({
        edge,
        geom: { kind: "self", x1, y1: yTop, cx1, cx2, cy, x2, y2: yTop - 1 },
        candidates: [{ x: mid.x, y: mid.y - 8 }],
      });
      continue;
    }

    const elkRoute = elkRoutes.get(`${edge.from}:${edge.to}`)?.shift();
    const elkPts = elkRoute?.points;
    if (!elkPts || elkPts.length < 2) continue;
    const last = elkPts[elkPts.length - 1]!;
    let bestMid = { x: (elkPts[0]!.x + last.x) / 2, y: (elkPts[0]!.y + last.y) / 2 };
    let bestLen = -1;
    for (let i = 0; i < elkPts.length - 1; i++) {
      const a = elkPts[i]!;
      const b = elkPts[i + 1]!;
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
    const candidates = elkRoute?.labelPos ? [elkRoute.labelPos, bestMid] : [bestMid];
    if (elkRoute?.labelPos) {
      minX = Math.min(minX, elkRoute.labelPos.x - 40);
      maxX = Math.max(maxX, elkRoute.labelPos.x + 40);
      minY = Math.min(minY, elkRoute.labelPos.y - 18);
      maxY = Math.max(maxY, elkRoute.labelPos.y + 18);
    }
    edgeSpecs.push({ edge, geom: { kind: "poly", pts: elkPts }, candidates });
  }

  const padX = 20;
  const padY = 20;
  const shiftX = padX - minX;
  const shiftY = padY - minY;
  let viewMinX = 0;
  let viewMinY = 0;
  let viewMaxX = Math.ceil(maxX - minX + padX * 2);
  let viewMaxY = Math.ceil(maxY - minY + padY * 2);

  function renderShiftedEdgeGeometry(geom: EdgeGeometry): { readonly d: string; readonly head: string } {
    if (geom.kind === "self") {
      const sx1 = geom.x1 + shiftX;
      const sy1 = geom.y1 + shiftY;
      const scx1 = geom.cx1 + shiftX;
      const scx2 = geom.cx2 + shiftX;
      const scy = geom.cy + shiftY;
      const sx2 = geom.x2 + shiftX;
      const sy2 = geom.y2 + shiftY;
      return {
        d: `M ${round1(sx1)} ${round1(sy1)} C ${round1(scx1)} ${round1(scy)}, ${round1(scx2)} ${round1(scy)}, ${round1(sx2)} ${round1(sy2)}`,
        head: arrowHeadPoints(sx2, sy2, scx2, scy),
      };
    }
    const shifted = geom.pts.map((p) => ({ x: p.x + shiftX, y: p.y + shiftY }));
    const prev = shifted[shifted.length - 2]!;
    const tip = shifted[shifted.length - 1]!;
    return {
      d: roundedOrthogonalPath(shifted, 6),
      head: arrowHeadPoints(tip.x, tip.y, prev.x, prev.y),
    };
  }

  const nodeBoxes: RectBox[] = nodes.map((nd) => ({
    x: nd.x + shiftX - nd.w / 2,
    y: nd.y + shiftY - nd.h / 2,
    w: nd.w,
    h: nd.h,
  }));

  const clusterMarkup = clusters
    .map((c) => {
      const cx = round1(c.x + shiftX);
      const cy = round1(c.y + shiftY);
      return `<g class="protocolCluster ${c.tone}"><rect x="${cx}" y="${cy}" width="${round1(c.w)}" height="${round1(c.h)}" rx="10" /><text class="protocolClusterLabel" x="${round1(cx + 10)}" y="${round1(cy + 14)}">${diagramLabel(c.name, 26)}</text></g>`;
    })
    .join("");

  const paths: string[] = [];
  const edgeLabels: string[] = [];
  const placedLabels: RectBox[] = [];

  for (const spec of edgeSpecs) {
    const { from, to, trigger, triggerLine1, triggerLine2, triggerKind, error, flags, isBack, status } = spec.edge;
    const loop = from === to;
    const isErrEdge = Boolean(error);
    const isFactEdge = triggerKind === "fact" || Boolean(flags?.includes("fact"));
    const isDupEdge = triggerKind === "duplicate" || Boolean(flags?.includes("duplicate"));
    const statusCls =
      status === "observed"
        ? " protocolEdgeObserved"
        : status === "expected"
          ? " protocolEdgeExpected"
          : status === "mismatch"
            ? " protocolEdgeMismatch"
            : "";
    const kindCls = isErrEdge
      ? " protocolEdgeError"
      : isDupEdge
        ? " protocolEdgeDup"
        : isFactEdge
          ? " protocolEdgeFact"
          : "";
    const edgeMod = `${loop ? " protocolEdgeSelf" : isBack ? " protocolEdgeBack" : ""}${kindCls}${statusCls}`;
    const headMod = `${loop ? " protocolEdgeHeadSelf" : isBack ? " protocolEdgeHeadBack" : ""}${isErrEdge ? " protocolEdgeHeadError" : ""}${statusCls}`;
    const description = `${labels[from]} → ${labels[to]}${trigger ? `: ${trigger}` : ""}${status ? ` [${status}]` : ""}`;
    const { d: translatedD, head } = renderShiftedEdgeGeometry(spec.geom);
    paths.push(
      `<g><title>${escapeHtml(description)}</title><path class="edgeHitTarget" data-graph-edge data-edge-from="${from}" data-edge-to="${to}" d="${translatedD}" fill="none" /><path class="protocolEdge${edgeMod}" d="${translatedD}" fill="none" stroke-linejoin="round" stroke-linecap="round" /><polygon class="protocolEdgeHead${headMod}" points="${head}" /></g>`
    );
    if (triggerLine1) {
      const shiftedCandidates = spec.candidates.map((c) => ({ x: c.x + shiftX, y: c.y + shiftY }));
      const lw = Math.max(
        40,
        Math.min(216, Math.max(textWidth(triggerLine1, 26), triggerLine2 ? textWidth(triggerLine2, 26) : 0))
      );
      const lh = triggerLine2 ? 30 : 18;
      const pos = placeEdgeLabel(shiftedCandidates, lw, lh, nodeBoxes, placedLabels);
      viewMinX = Math.min(viewMinX, Math.floor(pos.x - lw / 2 - 12));
      viewMaxX = Math.max(viewMaxX, Math.ceil(pos.x + lw / 2 + 12));
      viewMinY = Math.min(viewMinY, Math.floor(pos.y - lh / 2 - 10));
      viewMaxY = Math.max(viewMaxY, Math.ceil(pos.y + lh / 2 + 10));
      edgeLabels.push(
        `<g data-graph-edge-label data-edge-from="${from}" data-edge-to="${to}">${renderEdgeLabelPill(pos.x, pos.y, triggerLine1, triggerLine2)}</g>`
      );
    }
  }

  const initMarkers: string[] = [];
  const startSet = new Set<number>();
  if (mode === "state") {
    function selectInitialNodes(): typeof nodes {
      const explicit = initialState ? nodes.find((nd) => nd.label === initialState) : undefined;
      if (explicit) return [explicit];
      if (edges.length === 0) return [];
      const roots = nodes.filter((nd) => inDegree[nd.index] === 0);
      if (roots.length === 1) return roots;
      if (roots.length === 0 && nodes[0]) return [nodes[0]];
      return [];
    }
    const chosen = selectInitialNodes();
    for (const st of chosen) {
      startSet.add(st.index);
      const dotX = round1(st.x + shiftX - st.w / 2 - 22);
      const dotY = round1(st.y + shiftY);
      const targetX = round1(st.x + shiftX - st.w / 2 - 1);
      initMarkers.push(
        `<g class="protocolInitMarker" aria-hidden="true"><circle class="protocolInitDot" cx="${dotX}" cy="${dotY}" r="4.5" /><path class="protocolInitEdge" d="M ${round1(dotX + 4.5)} ${dotY} L ${targetX} ${dotY}" fill="none" /><polygon class="protocolInitHead" points="${arrowHeadPoints(targetX, dotY, dotX, dotY, 6)}" /></g>`
      );
    }
  }

  const nodeMarkup = nodes.map(function renderGraphNode(nd) {
    const cx = round1(nd.x + shiftX);
    const cy = round1(nd.y + shiftY);
    const left = round1(cx - nd.w / 2);
    const top = round1(cy - nd.h / 2);

    if (mode === "relation") {
      const tone = domainToneClass(nd.label);
      const isPort = /^[a-z]/.test(nd.label) && nd.label.includes(".");
      const dot = nd.label.indexOf(".");
      if (!isPort && dot > 0 && dot < nd.label.length - 1) {
        const dom = nd.label.slice(0, dot);
        const obj = nd.label.slice(dot + 1);
        return `<g class="protocolSvgNode protocolRelationNode ${tone}" data-graph-node="${nd.index}" data-protocol-symbol="${escapeHtml(nd.label)}" tabindex="0"><title>${escapeHtml(nd.label)}</title><rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${nd.h}" rx="8" /><rect class="protocolNodeAccent" x="${left}" y="${top}" width="4" height="${nd.h}" rx="2" /><text class="protocolNodeDomain" x="${round1(cx + 2)}" y="${round1(cy - 4)}" text-anchor="middle">${diagramLabel(dom, 20)}</text><text class="protocolNodeTitle" x="${round1(cx + 2)}" y="${round1(cy + 12)}" text-anchor="middle">${diagramLabel(obj, 22)}</text></g>`;
      }
      const portCls = isPort ? " protocolPortNode" : "";
      const subText = isPort
        ? `<text class="protocolNodeDomain" x="${round1(cx + 2)}" y="${round1(cy - 4)}" text-anchor="middle">Port</text>`
        : "";
      const titleY = isPort ? round1(cy + 12) : round1(cy + 4);
      return `<g class="protocolSvgNode protocolRelationNode${portCls} ${tone}" data-graph-node="${nd.index}" data-protocol-symbol="${escapeHtml(nd.label)}" tabindex="0"><title>${escapeHtml(nd.label)}</title><rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${nd.h}" rx="8" /><rect class="protocolNodeAccent" x="${left}" y="${top}" width="4" height="${nd.h}" rx="2" />${subText}<text class="protocolNodeTitle" x="${round1(cx + 2)}" y="${titleY}" text-anchor="middle">${diagramLabel(nd.label, 22)}</text></g>`;
    }

    const isFinal = edges.length > 0 && outNonSelf[nd.index] === 0 && TERMINAL_STATE_RE.test(nd.label);
    const isErrState = /(?:error|fail|reject|cancel|abort|timeout|invalid|denied)/i.test(nd.label);
    const stateCls = isErrState
      ? " protocolStateError"
      : isFinal
        ? " protocolStateTerminal"
        : startSet.has(nd.index)
          ? " protocolStateStart"
          : "";
    const spec = stateSpecs?.[nd.index];
    const hasCompartments = Boolean(spec && spec.compartmentLines.length > 0);
    const rx = hasCompartments ? 10 : round1(nd.h / 2);
    const outerRing = isFinal
      ? `<rect class="protocolStateFinal" x="${round1(left - 3.5)}" y="${round1(top - 3.5)}" width="${round1(nd.w + 7)}" height="${round1(nd.h + 7)}" rx="${round1(rx + 3.5)}" fill="none" />`
      : "";
    const detail = stateDetails?.find((s) => s.name === nd.label);
    const headerText = spec?.headerText ?? (detail?.params ? `${nd.label}(${detail.params})` : nd.label);
    const titleLines = [headerText];
    for (const v of detail?.views ?? []) titleLines.push(`entry / View: ${v}`);
    for (const s of detail?.subs ?? []) titleLines.push(`do / Sub: ${s}`);
    if (hasCompartments && spec) {
      const divY = round1(top + 26);
      const compLines = spec.compartmentLines
        .map(
          (line, idx) =>
            `<text class="protocolStateCompartment" x="${round1(left + 10)}" y="${round1(divY + 14 + idx * 15)}">${diagramLabel(line, 32)}</text>`
        )
        .join("");
      return `<g class="protocolSvgNode protocolStateBox${stateCls}" data-graph-node="${nd.index}" data-protocol-symbol="${escapeHtml(nd.label)}" tabindex="0"><title>${escapeHtml(titleLines.join("\n"))}</title>${outerRing}<rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${round1(nd.h)}" rx="${rx}" /><text class="protocolStateHeader" x="${cx}" y="${round1(top + 17)}" text-anchor="middle">${diagramLabel(headerText, 26)}</text><line class="protocolStateDivider" x1="${round1(left + 1)}" y1="${divY}" x2="${round1(left + nd.w - 1)}" y2="${divY}" />${compLines}</g>`;
    }
    return `<g class="protocolSvgNode${stateCls}" data-graph-node="${nd.index}" data-protocol-symbol="${escapeHtml(nd.label)}" tabindex="0"><title>${escapeHtml(titleLines.join("\n"))}</title>${outerRing}<rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${round1(nd.h)}" rx="${rx}" /><text x="${cx}" y="${round1(cy + 4)}" text-anchor="middle">${diagramLabel(headerText, 26)}</text></g>`;
  });

  const width = Math.ceil(viewMaxX - viewMinX);
  const height = Math.ceil(viewMaxY - viewMinY);
  const meta = ["ELK", extraMeta ?? ""].filter(Boolean).join(" · ");
  const legend: DiagramLegendItem[] = [];
  if (mode === "state") {
    if (startSet.size > 0) legend.push({ kind: "start", label: "Start" });
    if (nodes.some((nd) => edges.length > 0 && outNonSelf[nd.index] === 0 && TERMINAL_STATE_RE.test(nd.label))) {
      legend.push({ kind: "terminal", label: "Terminal" });
    }
    if (
      edges.some(
        (e) => !e.error && e.triggerKind !== "fact" && e.triggerKind !== "duplicate" && e.from !== e.to && !e.isBack
      )
    ) {
      legend.push({ kind: "request", label: "Request" });
    }
    if (edges.some((e) => e.triggerKind === "fact" || e.flags?.includes("fact")))
      legend.push({ kind: "fact", label: "Fact" });
    if (edges.some((e) => Boolean(e.error))) legend.push({ kind: "error", label: "Err" });
    if (edges.some((e) => e.from === e.to)) legend.push({ kind: "self", label: "Self / Dup" });
    if (edges.some((e) => e.isBack)) legend.push({ kind: "back", label: "Back" });
    if (edges.some((e) => e.status === "observed")) legend.push({ kind: "observed", label: "Observed" });
    if (edges.some((e) => e.status === "expected")) legend.push({ kind: "expected", label: "Expected" });
  } else if (nodes.some((nd) => /^[a-z]/.test(nd.label) && nd.label.includes("."))) {
    legend.push({ kind: "request", label: "Fx / Message" }, { kind: "port", label: "Port" });
  }
  const svg = `<svg class="protocolSvg" data-interactive-graph data-layout-engine="elk" viewBox="${viewMinX} ${viewMinY} ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${clusterMarkup}${paths.join("")}${initMarkers.join("")}${nodeMarkup.join("")}<g class="protocolSvgNode">${edgeLabels.join("")}</g></svg>`;
  return wrapDiagramFrame(title, `svg:${title}`, svg, meta, legend);
}

export function renderStateDiagramSvg(
  machine: ProtocolMachine,
  title = `${machine.name} state diagram`,
  extraMeta?: string,
  precomputed?: PrecomputedGraphLayout
): string {
  return renderDirectedGraphSvg(
    machine.states,
    machine.transitions,
    title,
    "state",
    machine.initialState,
    extraMeta,
    precomputed,
    machine.stateDetails
  );
}

export function formatEffectTargetHint(fx: ProtocolEffectLink): string | undefined {
  const parts: string[] = [];
  if (fx.toNode && fx.port) {
    parts.push(`via ${fx.port}${fx.portAnnotations?.length ? ` (${fx.portAnnotations.join(", ")})` : ""}`);
  }
  if (fx.toNode && fx.toInput) {
    const kindTag = fx.toInputKind === "fact" ? " (Fact)" : fx.toInputKind === "duplicate" ? " (dup)" : "";
    parts.push(`In: ${fx.toInput}${kindTag}`);
  }
  return parts.length > 0 ? parts.join(" → ") : undefined;
}

/** Render a CFSM Causal Effect Graph (machines clustered by domain + leaf ports + directed Fx edges). */
export function renderCausalEffectGraphSvg(
  key: string,
  effects: readonly ProtocolEffectLink[],
  title: string,
  precomputed?: PrecomputedGraphLayout
): string {
  const transitions: LayoutTransition[] = [];
  for (const fx of effects) {
    const target = fx.toNode ?? fx.port;
    if (!target) continue;
    const trigger = fx.key ? `Fx(${fx.key}): ${fx.intent}` : fx.intent;
    const targetHint = formatEffectTargetHint(fx);
    transitions.push({
      from: fx.fromNode,
      to: target,
      trigger,
      ...(targetHint ? { output: targetHint } : {}),
    });
  }
  if (transitions.length === 0) return "";
  const labels = [...new Set(transitions.flatMap((edge) => [edge.from, edge.to]))];
  const svg = renderDirectedGraphSvg(
    labels,
    transitions,
    title,
    "relation",
    undefined,
    `${labels.length} nodes · ${transitions.length} fx`,
    precomputed
  );
  if (!svg) return "";
  return `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="cfsm:${key}">${escapeHtml(title)}</summary>${svg}</details>`;
}

/** Render a UML Sequence Diagram from chronological cross-participant Fx/In interactions. */
export function renderSequenceDiagramSvg(key: string, effects: readonly ProtocolEffectLink[], title: string): string {
  interface SeqMsg {
    readonly from: string;
    readonly to: string;
    readonly label: string;
    readonly kind: "request" | "port" | "fact";
  }
  const messages: SeqMsg[] = [];
  for (const fx of effects) {
    if (messages.length >= 48) break;
    const fxLabel = fx.key ? `Fx(${fx.key}): ${fx.intent}` : fx.intent;
    if (fx.port && fx.toNode) {
      messages.push({ from: fx.fromNode, to: fx.port, label: fxLabel, kind: "port" });
      if (messages.length < 48) {
        const retLabel = fx.toInput ? `In: ${fx.toInput}` : "feedback";
        messages.push({
          from: fx.port,
          to: fx.toNode,
          label: retLabel,
          kind: fx.toInputKind === "fact" ? "fact" : "request",
        });
      }
    } else if (fx.toNode) {
      const label = fx.toInput ? `${fxLabel} → ${fx.toInput}` : fxLabel;
      messages.push({
        from: fx.fromNode,
        to: fx.toNode,
        label,
        kind: fx.toInputKind === "fact" ? "fact" : "request",
      });
    } else if (fx.port) {
      messages.push({ from: fx.fromNode, to: fx.port, label: fxLabel, kind: "port" });
    }
  }
  const participants: string[] = [];
  const pIndex = new Map<string, number>();
  for (const m of messages) {
    for (const p of [m.from, m.to]) {
      if (!pIndex.has(p) && participants.length < 16) {
        pIndex.set(p, participants.length);
        participants.push(p);
      }
    }
  }
  const visibleMsgs = messages.filter((m) => pIndex.has(m.from) && pIndex.has(m.to));
  if (participants.length < 2 || visibleMsgs.length === 0) return "";

  const colW = 168;
  const padX = 24;
  const padY = 16;
  const headH = 44;
  const rowH = 42;
  const topY = padY + headH + 18;
  const botY = topY + visibleMsgs.length * rowH + 16;
  const width = padX * 2 + participants.length * colW;
  const height = botY + headH + padY;

  const lifelines = participants
    .map((name, i) => {
      const cx = round1(padX + i * colW + colW / 2);
      const boxW = Math.min(colW - 16, Math.max(116, textWidth(name, 20)));
      const left = round1(cx - boxW / 2);
      const isPort = /^[a-z]/.test(name) && name.includes(".");
      const tone = domainToneClass(name);
      const dot = !isPort ? name.indexOf(".") : -1;
      function box(y: number): string {
        const sub = isPort
          ? `<text class="protocolNodeDomain" x="${cx}" y="${round1(y + 15)}" text-anchor="middle">Port</text><text class="protocolNodeTitle" x="${cx}" y="${round1(y + 31)}" text-anchor="middle">${diagramLabel(name, 20)}</text>`
          : dot > 0 && dot < name.length - 1
            ? `<text class="protocolNodeDomain" x="${cx}" y="${round1(y + 15)}" text-anchor="middle">${diagramLabel(name.slice(0, dot), 18)}</text><text class="protocolNodeTitle" x="${cx}" y="${round1(y + 31)}" text-anchor="middle">${diagramLabel(name.slice(dot + 1), 20)}</text>`
            : `<text class="protocolNodeTitle" x="${cx}" y="${round1(y + 26)}" text-anchor="middle">${diagramLabel(name, 20)}</text>`;
        return `<rect x="${left}" y="${round1(y)}" width="${round1(boxW)}" height="${headH}" rx="8" /><rect class="protocolNodeAccent" x="${left}" y="${round1(y)}" width="3.5" height="${headH}" rx="2" />${sub}`;
      }
      return `<g class="protocolSvgNode protocolRelationNode${isPort ? " protocolPortNode" : ""} ${tone}" data-graph-node="${i}" data-protocol-symbol="${escapeHtml(name)}" tabindex="0"><title>${escapeHtml(name)}</title><line class="seqLifeline" x1="${cx}" y1="${padY + headH}" x2="${cx}" y2="${botY}" />${box(padY)}${box(botY)}</g>`;
    })
    .join("");

  const arrows = visibleMsgs
    .map((m, idx) => {
      const fi = pIndex.get(m.from)!;
      const ti = pIndex.get(m.to)!;
      const x1 = round1(padX + fi * colW + colW / 2);
      const x2 = round1(padX + ti * colW + colW / 2);
      const y = round1(topY + idx * rowH + 14);
      const edgeCls = m.kind === "port" ? " protocolEdgePort" : m.kind === "fact" ? " protocolEdgeFact" : "";
      const headCls = m.kind === "port" ? " protocolEdgeHeadPort" : m.kind === "fact" ? " protocolEdgeHeadReturn" : "";
      const numbered = `${idx + 1}. ${m.label}`;
      if (fi === ti) {
        const d = `M ${x1} ${y - 8} H ${round1(x1 + 36)} V ${y + 10} H ${round1(x1 + 2)}`;
        const head = arrowHeadPoints(x1 + 2, y + 10, x1 + 36, y + 10, 6.5);
        return `<g><title>${escapeHtml(`${numbered} (${m.from})`)}</title><path class="edgeHitTarget" data-graph-edge data-edge-from="${fi}" data-edge-to="${ti}" d="${d}" fill="none" /><path class="protocolEdge protocolEdgeSelf" d="${d}" fill="none" /><polygon class="protocolEdgeHead protocolEdgeHeadSelf" points="${head}" /><g data-graph-edge-label data-edge-from="${fi}" data-edge-to="${ti}">${renderEdgeLabelPill(x1 + 54, y - 10, numbered, undefined, 24)}</g></g>`;
      }
      const dir = x2 > x1 ? 1 : -1;
      const tipX = round1(x2 - dir * 3);
      const d = `M ${x1} ${y} L ${tipX} ${y}`;
      const head = arrowHeadPoints(tipX, y, x1, y, 6.5);
      const midX = round1((x1 + x2) / 2);
      return `<g><title>${escapeHtml(`${numbered}: ${m.from} → ${m.to}`)}</title><path class="edgeHitTarget" data-graph-edge data-edge-from="${fi}" data-edge-to="${ti}" d="${d}" fill="none" /><path class="protocolEdge${edgeCls}" d="${d}" fill="none" /><polygon class="protocolEdgeHead${headCls}" points="${head}" /><g data-graph-edge-label data-edge-from="${fi}" data-edge-to="${ti}">${renderEdgeLabelPill(midX, y - 13, numbered, undefined, 28)}</g></g>`;
    })
    .join("");

  const legend: DiagramLegendItem[] = [{ kind: "request", label: "Message" }];
  if (visibleMsgs.some((m) => m.kind === "port")) legend.push({ kind: "port", label: "Port" });
  if (visibleMsgs.some((m) => m.kind === "fact")) legend.push({ kind: "fact", label: "Fact" });
  const svg = `<svg class="protocolSvg" data-interactive-graph data-layout-engine="sequence" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${lifelines}${arrows}</svg>`;
  const frame = wrapDiagramFrame(
    title,
    `seq:${key}`,
    svg,
    `Sequence · ${participants.length} lifelines · ${visibleMsgs.length} msgs`,
    legend
  );
  return `<details class="protocolMachine"><summary class="protocolMachineName" data-focus-key="seq:${key}">${escapeHtml(title)}</summary>${frame}</details>`;
}

function renderMachineCard(
  machine: ProtocolMachine,
  key: string,
  observedMeta?: string,
  precomputed?: PrecomputedGraphLayout
): string {
  const mooreChips = machine.stateDetails.flatMap((s) => [
    ...s.views.map((v) => `<span class="badge">${escapeHtml(s.name)} · View: ${escapeHtml(v)}</span>`),
    ...s.subs.map((sub) => `<span class="badge">${escapeHtml(s.name)} · Sub: ${escapeHtml(sub)}</span>`),
  ]);
  const queryChips = machine.queries.map((q) => {
    const via = q.port ? ` → ${q.port}` : "";
    const ret = q.returns ? ` → ${q.returns}` : "";
    return `<span class="badge">Query: ${escapeHtml(q.query)}${escapeHtml(via)}${escapeHtml(ret)}</span>`;
  });
  const errorChips = machine.errors.map((e) => `<span class="badge badgeDanger">Err: ${escapeHtml(e)}</span>`);
  const allChips = [...mooreChips, ...queryChips, ...errorChips];
  const footerHtml = allChips.length > 0 ? `<div class="protocolErrors">${allChips.join("")}</div>` : "";
  const svg = renderStateDiagramSvg(machine, `${machine.name} state diagram`, observedMeta, precomputed);
  if (!svg && !footerHtml) return "";
  return `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="machine:${key}:${escapeHtml(machine.name)}">${escapeHtml(machine.name)}</summary>${svg}${footerHtml}</details>`;
}

const PROTOCOL_FLAG_PILLS: Readonly<Partial<Record<ProtocolFlag, string>>> = {
  fact: "FACT",
  duplicate: "DUP",
  noFx: "NO-FX",
};

function renderProtocolStep(step: ProtocolStep): string {
  const indentPx = Math.min(6, step.depth) * 14;
  const pills: string[] = [];
  if (step.kind === "port") {
    if (/\.\blive\b/.test(step.label)) pills.push(`<span class="stagePill">LIVE</span>`);
    else if (/\.\bfake\b/.test(step.label)) pills.push(`<span class="stagePill">FAKE</span>`);
  }
  for (const f of step.flags ?? []) {
    const label = PROTOCOL_FLAG_PILLS[f];
    if (label) pills.push(`<span class="stagePill">${label}</span>`);
  }
  const sym = step.subsystem ? ` data-protocol-symbol="${escapeHtml(step.subsystem)}"` : "";
  return `<li class="protocolStep protocolStep-${step.kind}"${sym} style="padding-left:${indentPx}px"><span class="protocolStepText">${escapeHtml(step.label)}</span>${pills.join("")}</li>`;
}

function renderDiagnosticsHtml(diags: readonly ProtocolDiagnostic[]): string {
  if (diags.length === 0) return "";
  return `<div class="protocolErrors">${diags.map((d) => `<span class="badge ${d.severity === "error" ? "badgeDanger" : "badgeWarning"}" title="${escapeHtml(d.code)}">${escapeHtml(d.node)}: ${escapeHtml(d.message)}</span>`).join("")}</div>`;
}

export function renderProtocolVisualizer(
  protocols: readonly UiProtocolBlock[],
  msg: MsgFn,
  prefix: string,
  observedTraces?: readonly UiObservedTrace[],
  precomputedLayouts?: Readonly<Record<string, PrecomputedGraphLayout>>,
  layoutScope?: string
): string {
  if (protocols.length === 0) return "";
  const observedByFlow = new Map<string, ParsedProtocol>();
  for (const ot of observedTraces ?? []) {
    const parsedObs = parseMessageProtocol(ot.trace);
    if (parsedObs.machines.length > 0) observedByFlow.set(ot.flowId, parsedObs);
  }
  const parsedBlocks: { readonly block: UiProtocolBlock; readonly parsed: ParsedProtocol | undefined }[] =
    protocols.map((block) => {
      const parsed =
        block.text.length <= protocolTextLimit(block.sourcePath) ? parseMessageProtocol(block.text) : undefined;
      return { block, parsed };
    });

  const validParsed = parsedBlocks
    .map((b) => b.parsed)
    .filter((p): p is ParsedProtocol => Boolean(p && p.machines.length > 0 && p.steps.length <= 2_048));
  const mergedSystem = validParsed.length > 1 ? mergeParsedProtocols(validParsed) : undefined;
  const mergedGraphHtml =
    mergedSystem && mergedSystem.effects.length > 0
      ? renderCausalEffectGraphSvg(
          `merged:${escapeHtml(prefix)}`,
          mergedSystem.effects,
          `System CFSM · ${msg("objectLinks")}`,
          precomputedLayouts?.[mergedCfsmLayoutKey(layoutScope)]
        )
      : "";

  const items = parsedBlocks
    .map(function renderProtocolBlockItem({ block, parsed }, index) {
      const key = protocolBlockKey(block.sourcePath, block.label);
      const limit = protocolTextLimit(block.sourcePath);
      if (!parsed?.machines.length || parsed.steps.length > 2_048) {
        const source = block.text.length > limit ? block.sourcePath : block.text;
        return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary" data-focus-key="protocol:${key}">${escapeHtml(block.label)}</summary><div class="protocolBody"><p>${escapeHtml(msg("protocolFallback"))}</p><pre class="protocolFlow">${escapeHtml(source)}</pre><button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div></details>`;
      }
      const flowId = block.label.split(" · ").at(-1)?.trim();
      const obsParsed = flowId ? observedByFlow.get(flowId) : undefined;
      const overlay = annotateObservedMachines(parsed.machines, obsParsed);
      const cov = obsParsed ? computeProtocolCoverage(parsed, obsParsed) : undefined;
      const observedBadge = cov
        ? `<span class="badge ${cov.matchedTransitions === cov.totalTransitions && cov.totalTransitions > 0 ? "badgeSuccess" : "badgeWarning"}">${escapeHtml(msg("observedMatch", { matched: cov.matchedTransitions, total: cov.totalTransitions }))} · ${cov.visitedStates}/${cov.totalStates}S</span>`
        : "";
      const observedMeta = cov ? `${cov.matchedTransitions}/${cov.totalTransitions} observed` : undefined;
      const transitionCount = overlay.machines.reduce((sum, s) => sum + s.transitions.length, 0);
      const machines = overlay.machines.filter((s) => s.states.length || s.errors.length || s.queries.length);
      const machinesHtml =
        machines.length > 0
          ? `<div class="protocolMachines">${machines.map((m) => renderMachineCard(m, key, observedMeta, precomputedLayouts?.[machineLayoutKey(key, m.name)])).join("")}</div>`
          : "";
      const cfsmHtml = renderCausalEffectGraphSvg(
        key,
        parsed.effects,
        msg("objectLinks"),
        precomputedLayouts?.[cfsmLayoutKey(key)]
      );
      const seqHtml = renderSequenceDiagramSvg(key, parsed.effects, msg("sequenceDiagram"));
      const diagsHtml = renderDiagnosticsHtml(
        lintParsedProtocol(parsed, { isTestTrace: block.sourcePath.endsWith(".impl") })
      );
      const flowHtml =
        parsed.steps.length > 0
          ? `<details><summary data-focus-key="trace:${key}">${escapeHtml(msg("protocolTrace"))}</summary><ul class="protocolFlow">${parsed.steps.map(renderProtocolStep).join("")}</ul></details>`
          : "";
      const meta = msg("protocolMeta", { subsystems: overlay.machines.length, transitions: transitionCount });
      return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary" data-focus-key="protocol:${key}"><span class="protocolTitle">${escapeHtml(block.label)}</span><span class="sectionMeta">${observedBadge}${escapeHtml(meta)}</span></summary><div class="protocolBody"><div class="protocolSourceRow"><code class="artifactPath" title="${escapeHtml(block.sourcePath)}">${escapeHtml(block.sourcePath)}</code><button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div>${diagsHtml}${machinesHtml}${cfsmHtml}${seqHtml}${flowHtml}</div></details>`;
    })
    .join("");
  return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-protocol-title"><div class="sectionHeader"><h3 id="${prefix}-protocol-title" class="sectionTitle">${escapeHtml(msg("protocolVisualizer"))}</h3><span class="sectionMeta">${protocols.length}</span></div><p class="graphHint">${escapeHtml(msg("protocolHint"))}</p>${mergedGraphHtml}<div class="protocolList">${items}</div></section>`;
}
