import type { PrecomputedEdgeRoute, PrecomputedGraphLayout } from "./extract.js";
import {
  arrowHeadPoints,
  classifyStateRole,
  computeStateNodeSpec,
  createSpatialGridIndex,
  cubicPoint,
  type DiagramLegendItem,
  diagramLabel,
  domainToneClass,
  formatTransitionLabels,
  type LayoutTransition,
  measureEdgeLabelPill,
  placeEdgeLabel,
  type RectBox,
  renderEdgeLabelPill,
  round1,
  roundedOrthogonalPath,
  type StateCompartmentLayout,
  wrapDiagramFrame,
} from "./layout.js";
import { escapeHtml } from "./messages.js";
import type { ProtocolEffectLink, ProtocolMachine, ProtocolState } from "./protocol.fsm.js";
import type { ProtocolDiagnostic } from "./protocol.lint.js";
import { renderCausalEffectGraphView } from "./protocol.views.js";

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

interface DirectedGraphOptions {
  readonly diagnostics?: readonly ProtocolDiagnostic[];
  readonly externalNodes?: ReadonlySet<string>;
  readonly portNodes?: ReadonlySet<string>;
  readonly bundledDetails?: ReadonlyMap<string, readonly string[]>;
}

function renderDirectedGraphSvg(
  labels: readonly string[],
  transitions: readonly LayoutTransition[],
  title: string,
  mode: "state" | "relation",
  initialState?: string,
  extraMeta?: string,
  precomputed?: PrecomputedGraphLayout,
  stateDetails?: readonly ProtocolState[],
  options?: DirectedGraphOptions,
): string {
  if (!labels.length || !precomputed || precomputed.nodes.length !== labels.length) {
    return "";
  }
  const stateDetailByName = stateDetails
    ? new Map(stateDetails.map((s) => [s.name, s]))
    : undefined;
  const stateSpecs: readonly StateCompartmentLayout[] | undefined =
    mode === "state"
      ? labels.map((lbl) => computeStateNodeSpec(lbl, stateDetailByName?.get(lbl)))
      : undefined;
  const nodes = labels.map((label, index) => ({
    index,
    label,
    x: precomputed.nodes[index]!.x,
    y: precomputed.nodes[index]!.y,
    w: precomputed.nodes[index]!.w,
    h: precomputed.nodes[index]!.h,
  }));
  const clusters = (precomputed.clusters ?? []).map((c) => ({
    ...c,
    tone: domainToneClass(c.name),
  }));

  const indices = new Map(labels.map((label, i) => [label, i]));
  const seen = new Set<string>();
  const inDegree = new Array<number>(labels.length).fill(0);
  const outNonSelf = new Array<number>(labels.length).fill(0);
  const edges: ResolvedEdge[] = [];
  for (const t of transitions) {
    const from = indices.get(t.from);
    const to = indices.get(t.to);
    if (from === undefined || to === undefined) {
      continue;
    }
    const { trigger, line1, line2 } = formatTransitionLabels(t);
    const key = JSON.stringify([from, to, line1, line2 ?? ""]);
    if (seen.has(key)) {
      continue;
    }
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
    if (r.points.length < 2) {
      continue;
    }
    const k = `${r.from}:${r.to}`;
    (elkRoutes.get(k) ?? elkRoutes.set(k, []).get(k)!).push(r);
  }

  let minY = Math.min(...nodes.map((nd) => nd.y - nd.h / 2), ...clusters.map((c) => c.y));
  let maxY = Math.max(...nodes.map((nd) => nd.y + nd.h / 2), ...clusters.map((c) => c.y + c.h));
  let minX =
    Math.min(...nodes.map((nd) => nd.x - nd.w / 2), ...clusters.map((c) => c.x))
    - (mode === "state" ? 30 : 0);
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
        const hw = measureEdgeLabelPill(edge.triggerLine1, edge.triggerLine2).w / 2;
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
    if (!elkPts || elkPts.length < 2) {
      continue;
    }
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

  function renderShiftedEdgeGeometry(geom: EdgeGeometry): {
    readonly d: string;
    readonly head: string;
  } {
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
  const labelGrid = createSpatialGridIndex();
  for (const nb of nodeBoxes) {
    labelGrid.insert(nb, 6, 20);
  }

  const clusterMarkup = clusters
    .map((c) => {
      const cx = round1(c.x + shiftX);
      const cy = round1(c.y + shiftY);
      return `<g class="protocolCluster ${c.tone}"><rect x="${cx}" y="${cy}" width="${round1(c.w)}" height="${round1(c.h)}" rx="10" /><text class="protocolClusterLabel" x="${round1(cx + 10)}" y="${round1(cy + 14)}">${diagramLabel(c.name, 26)}</text></g>`;
    })
    .join("");

  const nodeDiags = new Map<string, ProtocolDiagnostic[]>();
  for (const d of options?.diagnostics ?? []) {
    if (mode === "state") {
      if (d.state) {
        (nodeDiags.get(d.state) ?? nodeDiags.set(d.state, []).get(d.state)!).push(d);
      }
      continue;
    }
    (nodeDiags.get(d.node) ?? nodeDiags.set(d.node, []).get(d.node)!).push(d);
    const dot = d.node.indexOf(".");
    if (dot > 0) {
      const dom = d.node.slice(0, dot);
      (nodeDiags.get(dom) ?? nodeDiags.set(dom, []).get(dom)!).push(d);
    }
  }
  let hasDiagHighlight = false;

  const paths: string[] = [];
  const edgeLabels: string[] = [];
  const placedLabels: RectBox[] = [];

  for (const spec of edgeSpecs) {
    const {
      from,
      to,
      trigger,
      triggerLine1,
      triggerLine2,
      triggerKind,
      error,
      flags,
      isBack,
      status,
    } = spec.edge;
    const loop = from === to;
    const isErrEdge = Boolean(error);
    const isFactEdge = triggerKind === "fact" || Boolean(flags?.includes("fact"));
    const isDupEdge = triggerKind === "duplicate" || Boolean(flags?.includes("duplicate"));
    if (status === "mismatch") {
      hasDiagHighlight = true;
    }
    const edgeStatusClasses: Record<string, string> = {
      observed: " protocolEdgeObserved",
      expected: " protocolEdgeExpected",
      mismatch: " protocolEdgeMismatch",
    };
    const statusCls = (status && edgeStatusClasses[status]) || "";

    function resolveEdgeKindClass(): string {
      if (isErrEdge) {
        return " protocolEdgeError";
      }
      if (isDupEdge) {
        return " protocolEdgeDup";
      }
      if (isFactEdge) {
        return " protocolEdgeFact";
      }
      return "";
    }

    const kindCls = resolveEdgeKindClass();
    let loopOrBackEdge = "";
    if (loop) {
      loopOrBackEdge = " protocolEdgeSelf";
    } else if (isBack) {
      loopOrBackEdge = " protocolEdgeBack";
    }
    let loopOrBackHead = "";
    if (loop) {
      loopOrBackHead = " protocolEdgeHeadSelf";
    } else if (isBack) {
      loopOrBackHead = " protocolEdgeHeadBack";
    }
    const edgeMod = `${loopOrBackEdge}${kindCls}${statusCls}`;
    const headMod = `${loopOrBackHead}${isErrEdge ? " protocolEdgeHeadError" : ""}${statusCls}`;
    const pathKind =
      isErrEdge || isDupEdge || loop || isBack || status === "mismatch" ? "error" : "happy";
    const bundled = options?.bundledDetails?.get(`${labels[from]}\0${labels[to]}`);
    const description = bundled?.length
      ? `${labels[from]} → ${labels[to]}\n${bundled.join("\n")}`
      : `${labels[from]} → ${labels[to]}${trigger ? `: ${trigger}` : ""}${status ? ` [${status}]` : ""}`;
    const detailsAttr = escapeHtml(bundled?.length ? bundled.join(" | ") : description);
    const { d: translatedD, head } = renderShiftedEdgeGeometry(spec.geom);
    paths.push(
      `<g data-edge-kind="${pathKind}"><title>${escapeHtml(description)}</title><path class="edgeHitTarget" data-graph-edge data-edge-from="${from}" data-edge-to="${to}" data-edge-kind="${pathKind}" data-edge-details="${detailsAttr}" d="${translatedD}" fill="none" /><path class="protocolEdge${edgeMod}" d="${translatedD}" fill="none" stroke-linejoin="round" stroke-linecap="round" /><polygon class="protocolEdgeHead${headMod}" points="${head}" /></g>`,
    );
    if (triggerLine1) {
      const shiftedCandidates = spec.candidates.map((c) => ({ x: c.x + shiftX, y: c.y + shiftY }));
      const { w: lw, h: lh } = measureEdgeLabelPill(triggerLine1, triggerLine2);
      const pos = placeEdgeLabel(shiftedCandidates, lw, lh, nodeBoxes, placedLabels, labelGrid);
      viewMinX = Math.min(viewMinX, Math.floor(pos.x - lw / 2 - 12));
      viewMaxX = Math.max(viewMaxX, Math.ceil(pos.x + lw / 2 + 12));
      viewMinY = Math.min(viewMinY, Math.floor(pos.y - lh / 2 - 10));
      viewMaxY = Math.max(viewMaxY, Math.ceil(pos.y + lh / 2 + 10));
      edgeLabels.push(
        `<g data-graph-edge-label data-edge-from="${from}" data-edge-to="${to}" data-edge-kind="${pathKind}">${renderEdgeLabelPill(pos.x, pos.y, triggerLine1, triggerLine2)}</g>`,
      );
    }
  }

  const initMarkers: string[] = [];
  const startSet = new Set<number>();
  if (mode === "state") {
    function selectInitialNodes(): typeof nodes {
      const explicit = initialState ? nodes.find((nd) => nd.label === initialState) : undefined;
      if (explicit) {
        return [explicit];
      }
      if (edges.length === 0) {
        return [];
      }
      const roots = nodes.filter((nd) => inDegree[nd.index] === 0);
      if (roots.length === 1) {
        return roots;
      }
      if (roots.length === 0 && nodes[0]) {
        return [nodes[0]];
      }
      return [];
    }

    const chosen = selectInitialNodes();
    for (const st of chosen) {
      startSet.add(st.index);
      const dotX = round1(st.x + shiftX - st.w / 2 - 22);
      const dotY = round1(st.y + shiftY);
      const targetX = round1(st.x + shiftX - st.w / 2 - 1);
      initMarkers.push(
        `<g class="protocolInitMarker" aria-hidden="true"><circle class="protocolInitDot" cx="${dotX}" cy="${dotY}" r="4.5" /><path class="protocolInitEdge" d="M ${round1(dotX + 4.5)} ${dotY} L ${targetX} ${dotY}" fill="none" /><polygon class="protocolInitHead" points="${arrowHeadPoints(targetX, dotY, dotX, dotY, 6)}" /></g>`,
      );
    }
  }

  const nodeMarkup = nodes.map(function renderGraphNode(nd) {
    const cx = round1(nd.x + shiftX);
    const cy = round1(nd.y + shiftY);
    const left = round1(cx - nd.w / 2);
    const top = round1(cy - nd.h / 2);
    const diags = nodeDiags.get(nd.label) ?? [];
    const hasErrDiag = diags.some((d) => d.severity === "error");
    const hasWarnDiag = diags.length > 0;
    if (hasWarnDiag) {
      hasDiagHighlight = true;
    }
    let diagCls = "";
    if (hasErrDiag) {
      diagCls = " protocolNodeError";
    } else if (hasWarnDiag) {
      diagCls = " protocolNodeWarn";
    }
    const diagAttr = hasWarnDiag
      ? ` data-node-diagnostics="${escapeHtml(diags.map((d) => d.message).join(" | "))}"`
      : "";
    const diagBadge = hasWarnDiag
      ? `<circle class="${hasErrDiag ? "protocolDiagDotErr" : "protocolDiagDotWarn"}" cx="${round1(left + nd.w - 6)}" cy="${round1(top + 6)}" r="4.5" />`
      : "";

    if (mode === "relation") {
      const tone = domainToneClass(nd.label);
      const isPort = Boolean(options?.portNodes?.has(nd.label));
      const isExt = Boolean(options?.externalNodes?.has(nd.label));
      const extCls = isExt ? " protocolExternalNode" : "";
      const dot = nd.label.indexOf(".");
      const tip = [nd.label, ...diags.map((d) => `[${d.severity}] ${d.message}`)].join("\n");
      if (!isPort && dot > 0 && dot < nd.label.length - 1) {
        const dom = nd.label.slice(0, dot);
        const obj = nd.label.slice(dot + 1);
        return `<g class="protocolSvgNode protocolRelationNode${extCls}${diagCls} ${tone}" data-graph-node="${nd.index}" data-protocol-symbol="${escapeHtml(nd.label)}"${diagAttr} tabindex="0"><title>${escapeHtml(tip)}</title><rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${nd.h}" rx="8" /><rect class="protocolNodeAccent" x="${left}" y="${top}" width="4" height="${nd.h}" rx="2" /><text class="protocolNodeDomain" x="${round1(cx + 2)}" y="${round1(cy - 4)}" text-anchor="middle">${diagramLabel(dom, 20)}</text><text class="protocolNodeTitle" x="${round1(cx + 2)}" y="${round1(cy + 12)}" text-anchor="middle">${diagramLabel(obj, 22)}</text>${diagBadge}</g>`;
      }
      const portCls = isPort ? " protocolPortNode" : "";
      const subText = isPort
        ? `<text class="protocolNodeDomain" x="${round1(cx + 2)}" y="${round1(cy - 4)}" text-anchor="middle">Port</text>`
        : "";
      const titleY = isPort ? round1(cy + 12) : round1(cy + 4);
      return `<g class="protocolSvgNode protocolRelationNode${portCls}${extCls}${diagCls} ${tone}" data-graph-node="${nd.index}" data-protocol-symbol="${escapeHtml(nd.label)}"${diagAttr} tabindex="0"><title>${escapeHtml(tip)}</title><rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${nd.h}" rx="8" /><rect class="protocolNodeAccent" x="${left}" y="${top}" width="4" height="${nd.h}" rx="2" />${subText}<text class="protocolNodeTitle" x="${round1(cx + 2)}" y="${titleY}" text-anchor="middle">${diagramLabel(nd.label, 22)}</text>${diagBadge}</g>`;
    }

    const role = classifyStateRole(nd.label, {
      isStart: startSet.has(nd.index),
      hasEdges: edges.length > 0,
      outNonSelf: outNonSelf[nd.index] ?? 0,
    });
    const stateDiags = diags;
    const stateHasErr = stateDiags.some((d) => d.severity === "error");
    const stateHasWarn = stateDiags.length > 0;
    let stateDiagCls = "";
    if (stateHasErr) {
      stateDiagCls = " protocolNodeError";
    } else if (stateHasWarn) {
      stateDiagCls = " protocolNodeWarn";
    }
    const stateDiagAttr = stateHasWarn
      ? ` data-node-diagnostics="${escapeHtml(stateDiags.map((d) => d.message).join(" | "))}"`
      : "";
    const stateDiagBadge = stateHasWarn
      ? `<circle class="${stateHasErr ? "protocolDiagDotErr" : "protocolDiagDotWarn"}" cx="${round1(left + nd.w - 6)}" cy="${round1(top + 6)}" r="4.5" />`
      : "";
    const stateRoleClasses: Record<string, string> = {
      error: " protocolStateError",
      terminal: " protocolStateTerminal",
      start: " protocolStateStart",
    };
    const stateCls = stateRoleClasses[role] ?? "";
    const spec = stateSpecs?.[nd.index];
    const hasCompartments = Boolean(spec && spec.compartmentLines.length > 0);
    const rx = hasCompartments ? 10 : round1(nd.h / 2);
    const isTerminalNode =
      role === "terminal"
      || (role === "error" && edges.length > 0 && (outNonSelf[nd.index] ?? 0) === 0);
    const outerRing = isTerminalNode
      ? `<rect class="protocolStateFinal" x="${round1(left - 3.5)}" y="${round1(top - 3.5)}" width="${round1(nd.w + 7)}" height="${round1(nd.h + 7)}" rx="${round1(rx + 3.5)}" fill="none" />`
      : "";
    const detail = stateDetailByName?.get(nd.label);
    const degAttrs = ` data-in-deg="${inDegree[nd.index] ?? 0}" data-out-deg="${outNonSelf[nd.index] ?? 0}"`;
    const headerText =
      spec?.headerText ?? (detail?.params ? `${nd.label}(${detail.params})` : nd.label);
    const titleLines = [headerText];
    for (const v of detail?.views ?? []) {
      titleLines.push(`entry / View: ${v}`);
    }
    for (const s of detail?.subs ?? []) {
      titleLines.push(`do / Sub: ${s}`);
    }
    for (const d of stateDiags) {
      titleLines.push(`[${d.severity}] ${d.message}`);
    }
    if (hasCompartments && spec) {
      const divY = round1(top + 26);
      const compLines = spec.compartmentLines
        .map(
          (line, idx) =>
            `<text class="protocolStateCompartment" x="${round1(left + 10)}" y="${round1(divY + 14 + idx * 15)}">${diagramLabel(line, 32)}</text>`,
        )
        .join("");
      return `<g class="protocolSvgNode protocolStateBox${stateCls}${stateDiagCls}" data-graph-node="${nd.index}"${degAttrs} data-protocol-symbol="${escapeHtml(nd.label)}"${stateDiagAttr} tabindex="0"><title>${escapeHtml(titleLines.join("\n"))}</title>${outerRing}<rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${round1(nd.h)}" rx="${rx}" /><text class="protocolStateHeader" x="${cx}" y="${round1(top + 17)}" text-anchor="middle">${diagramLabel(headerText, 26)}</text><line class="protocolStateDivider" x1="${round1(left + 1)}" y1="${divY}" x2="${round1(left + nd.w - 1)}" y2="${divY}" />${compLines}${stateDiagBadge}</g>`;
    }
    return `<g class="protocolSvgNode${stateCls}${stateDiagCls}" data-graph-node="${nd.index}"${degAttrs} data-protocol-symbol="${escapeHtml(nd.label)}"${stateDiagAttr} tabindex="0"><title>${escapeHtml(titleLines.join("\n"))}</title>${outerRing}<rect x="${left}" y="${top}" width="${round1(nd.w)}" height="${round1(nd.h)}" rx="${rx}" /><text x="${cx}" y="${round1(cy + 4)}" text-anchor="middle">${diagramLabel(headerText, 26)}</text>${stateDiagBadge}</g>`;
  });

  const width = Math.ceil(viewMaxX - viewMinX);
  const height = Math.ceil(viewMaxY - viewMinY);
  const meta = ["ELK", extraMeta ?? ""].filter(Boolean).join(" · ");
  const legend: DiagramLegendItem[] = [];
  if (mode === "state") {
    if (startSet.size > 0) {
      legend.push({ kind: "start", label: "Start" });
    }
    if (
      nodes.some(
        (nd) =>
          classifyStateRole(nd.label, {
            isStart: startSet.has(nd.index),
            hasEdges: edges.length > 0,
            outNonSelf: outNonSelf[nd.index] ?? 0,
          }) === "terminal",
      )
    ) {
      legend.push({ kind: "terminal", label: "Terminal" });
    }
    if (
      edges.some(
        (e) =>
          !e.error
          && e.triggerKind !== "fact"
          && e.triggerKind !== "duplicate"
          && e.from !== e.to
          && !e.isBack,
      )
    ) {
      legend.push({ kind: "request", label: "Request" });
    }
    if (edges.some((e) => e.triggerKind === "fact" || e.flags?.includes("fact"))) {
      legend.push({ kind: "fact", label: "Fact" });
    }
    if (edges.some((e) => Boolean(e.error))) {
      legend.push({ kind: "error", label: "Err" });
    }
    if (edges.some((e) => e.from === e.to)) {
      legend.push({ kind: "self", label: "Self / Dup" });
    }
    if (edges.some((e) => e.isBack)) {
      legend.push({ kind: "back", label: "Back" });
    }
    if (edges.some((e) => e.status === "observed")) {
      legend.push({ kind: "observed", label: "Observed" });
    }
    if (edges.some((e) => e.status === "expected")) {
      legend.push({ kind: "expected", label: "Expected" });
    }
  } else if (nodes.some((nd) => Boolean(options?.portNodes?.has(nd.label)))) {
    legend.push({ kind: "request", label: "Fx / Message" }, { kind: "port", label: "Port" });
  }
  if (hasDiagHighlight) {
    legend.push({ kind: "warning", label: "Warning" });
  }
  const hasErrPaths = edges.some(
    (e) => Boolean(e.error) || e.from === e.to || e.isBack || e.status === "mismatch",
  );
  const svg = `<svg class="protocolSvg" data-interactive-graph data-layout-engine="elk" viewBox="${viewMinX} ${viewMinY} ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${clusterMarkup}${paths.join("")}${initMarkers.join("")}${nodeMarkup.join("")}<g class="protocolSvgNode">${edgeLabels.join("")}</g></svg>`;
  return wrapDiagramFrame(title, `svg:${title}`, svg, meta, legend, {
    showPathFilter: hasErrPaths,
    showLabelToggle: edgeLabels.length > 0,
  });
}

export function renderStateDiagramSvg(
  machine: ProtocolMachine,
  title = `${machine.name} state diagram`,
  extraMeta?: string,
  precomputed?: PrecomputedGraphLayout,
  diagnostics?: readonly ProtocolDiagnostic[],
): string {
  const machineDiags = diagnostics?.filter((d) => d.node === machine.name);
  return renderDirectedGraphSvg(
    machine.states,
    machine.transitions,
    title,
    "state",
    machine.initialState,
    extraMeta,
    precomputed,
    machine.stateDetails,
    machineDiags?.length ? { diagnostics: machineDiags } : undefined,
  );
}

export function renderRelationGraphSvg(
  labels: readonly string[],
  transitions: readonly LayoutTransition[],
  title: string,
  extraMeta: string,
  precomputed?: PrecomputedGraphLayout,
  options?: DirectedGraphOptions,
): string {
  return renderDirectedGraphSvg(
    labels,
    transitions,
    title,
    "relation",
    undefined,
    extraMeta,
    precomputed,
    undefined,
    options,
  );
}

/** Render a CFSM Causal Effect Graph (machines clustered by domain + leaf ports + bundled Fx edges). */
export function renderCausalEffectGraphSvg(
  key: string,
  effects: readonly ProtocolEffectLink[],
  title: string,
  precomputed?: PrecomputedGraphLayout,
  diagnostics?: readonly ProtocolDiagnostic[],
): string {
  return renderCausalEffectGraphView(
    key,
    effects,
    title,
    renderRelationGraphSvg,
    precomputed,
    diagnostics,
  );
}
