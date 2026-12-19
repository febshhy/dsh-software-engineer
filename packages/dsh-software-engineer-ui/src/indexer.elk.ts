// Host-side asynchronous ELK layered orthogonal layout engine (0 transitive deps via `elkjs`).

import ELKImport, { type ELK as ElkInstance, type ElkNode, type ElkPoint } from "elkjs";
import type { PrecomputedEdgeRoute, PrecomputedGraphLayout } from "./extract.js";
import type { UiProtocolBlock } from "./core.js";
import { parseMessageProtocol } from "./protocol.js";
import { round1, textWidth } from "./layout.js";

type ElkCtor = new () => ElkInstance;
const ElkConstructor = (typeof ELKImport === "function" ? ELKImport : (ELKImport as unknown as { default: ElkCtor }).default) as ElkCtor;
const elk: ElkInstance = new ElkConstructor();
const MAX_ELK_NODES = 48;
const MAX_ELK_EDGES = 96;

export interface ElkEdgeSpec {
  readonly from: number;
  readonly to: number;
  readonly label?: string;
}

/** Run ELK layered orthogonal layout (with compound domain clusters in relation mode). */
export async function computeElkGraphLayout(
  labels: readonly string[],
  edges: readonly ElkEdgeSpec[],
  mode: "state" | "relation",
): Promise<PrecomputedGraphLayout | null> {
  if (labels.length === 0 || labels.length > MAX_ELK_NODES || edges.length > MAX_ELK_EDGES) return null;
  const nodeH = mode === "relation" ? 42 : 34;
  const widths = labels.map((label) => {
    const dot = mode === "relation" ? label.indexOf(".") : -1;
    if (dot > 0 && dot < label.length - 1) {
      return Math.max(122, Math.max(textWidth(label.slice(0, dot), 20), textWidth(label.slice(dot + 1), 24)) + 8);
    }
    return Math.max(112, textWidth(label, 24));
  });

  const nonSelfEdges = edges.filter((e) => e.from !== e.to && e.from >= 0 && e.from < labels.length && e.to >= 0 && e.to < labels.length);
  const children: ElkNode[] = [];
  const clusterMap = new Map<string, number[]>();

  if (mode === "relation") {
    labels.forEach((lbl, i) => {
      const dot = lbl.indexOf(".");
      if (dot > 0 && dot < lbl.length - 1) {
        const dom = lbl.slice(0, dot);
        (clusterMap.get(dom) ?? clusterMap.set(dom, []).get(dom)!).push(i);
      }
    });
  }

  const clustered = new Set<number>();
  for (const [dom, idxs] of clusterMap) {
    if (idxs.length < 2) continue;
    for (const i of idxs) clustered.add(i);
    children.push({
      id: `c:${dom}`,
      layoutOptions: {
        "elk.padding": "[top=26,left=12,bottom=12,right=12]",
        "elk.spacing.nodeNode": "22",
      },
      children: idxs.map((i) => ({ id: `n${i}`, width: widths[i]!, height: nodeH })),
    });
  }
  labels.forEach((_, i) => {
    if (!clustered.has(i)) children.push({ id: `n${i}`, width: widths[i]!, height: nodeH });
  });

  const graph: ElkNode = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
      "elk.spacing.nodeNode": "28",
      "elk.layered.spacing.nodeNodeBetweenLayers": "68",
      "elk.layered.spacing.edgeNodeBetweenLayers": "24",
      "elk.padding": "[top=18,left=24,bottom=18,right=24]",
    },
    children,
    edges: nonSelfEdges.map((e, i) => ({
      id: `e${i}`,
      sources: [`n${e.from}`],
      targets: [`n${e.to}`],
    })),
  };

  try {
    const res = await elk.layout(graph);
    const positionedNodes = new Array<{ readonly label: string; readonly x: number; readonly y: number; readonly w: number; readonly h: number }>(labels.length);
    const clusters: { readonly name: string; readonly x: number; readonly y: number; readonly w: number; readonly h: number }[] = [];

    const collect = (parent: ElkNode, ox: number, oy: number): void => {
      for (const ch of parent.children ?? []) {
        const x = ox + (ch.x ?? 0);
        const y = oy + (ch.y ?? 0);
        const w = ch.width ?? 112;
        const h = ch.height ?? nodeH;
        if (ch.id.startsWith("c:")) {
          clusters.push({ name: ch.id.slice(2), x: round1(x), y: round1(y), w: round1(w), h: round1(h) });
          collect(ch, x, y);
        } else if (ch.id.startsWith("n")) {
          const idx = Number(ch.id.slice(1));
          if (Number.isInteger(idx) && idx >= 0 && idx < labels.length) {
            positionedNodes[idx] = { label: labels[idx]!, x: round1(x + w / 2), y: round1(y + h / 2), w: round1(w), h: round1(h) };
          }
        }
      }
    };
    collect(res, 0, 0);
    if (positionedNodes.some((n) => !n)) return null;

    const edgeRoutes: PrecomputedEdgeRoute[] = [];
    const resEdges = res.edges ?? [];
    for (let i = 0; i < nonSelfEdges.length; i++) {
      const spec = nonSelfEdges[i]!;
      const re = resEdges[i];
      const sec = re?.sections?.[0];
      if (!sec) continue;
      const pts = [
        { x: round1(sec.startPoint.x), y: round1(sec.startPoint.y) },
        ...(sec.bendPoints ?? []).map((p: ElkPoint) => ({ x: round1(p.x), y: round1(p.y) })),
        { x: round1(sec.endPoint.x), y: round1(sec.endPoint.y) },
      ];
      edgeRoutes.push({ from: spec.from, to: spec.to, points: pts });
    }

    return {
      engine: "elk",
      width: Math.ceil(res.width ?? 320),
      height: Math.ceil(res.height ?? 120),
      nodes: positionedNodes,
      edges: edgeRoutes,
      ...(clusters.length > 0 ? { clusters } : {}),
    };
  } catch {
    return null;
  }
}

/** Pre-compute ELK orthogonal layouts for state machines and relation graphs in protocol blocks. */
export async function precomputeProtocolLayouts(
  protocols: readonly UiProtocolBlock[],
): Promise<Readonly<Record<string, PrecomputedGraphLayout>>> {
  const layouts: Record<string, PrecomputedGraphLayout> = {};
  let budget = 24;
  for (const block of protocols) {
    if (budget <= 0) break;
    const limit = block.sourcePath.endsWith(".impl") ? 16_384 : 4_000;
    if (block.text.length > limit) continue;
    const parsed = parseMessageProtocol(block.text);
    for (const sub of parsed.subsystems) {
      if (budget <= 0 || sub.states.length < 2 || sub.transitions.length === 0) continue;
      const title = `${sub.name} state diagram`;
      if (layouts[title]) continue;
      const idxMap = new Map(sub.states.map((s, i) => [s, i]));
      const edges: ElkEdgeSpec[] = [];
      for (const tr of sub.transitions) {
        const from = idxMap.get(tr.from);
        const to = idxMap.get(tr.to);
        if (from !== undefined && to !== undefined) edges.push({ from, to });
      }
      const layout = await computeElkGraphLayout(sub.states, edges, "state");
      if (layout) {
        layouts[title] = layout;
        budget -= 1;
      }
    }
    // Also pre-compute ELK relation graphs (domain & object links with compound clusters)
    const links: { from: string; to: string }[] = [];
    const stack: { depth: number; owner: string }[] = [];
    for (const step of parsed.steps) {
      if (!step.subsystem) continue;
      while (stack.length && stack.at(-1)!.depth >= step.depth) stack.pop();
      if (step.kind === "node") {
        const owner = stack.at(-1)?.owner;
        if (owner && owner !== step.subsystem) links.push({ from: owner, to: step.subsystem });
        stack.push({ depth: step.depth, owner: step.subsystem });
      }
    }
    if (links.length > 0 && budget > 0) {
      const key = JSON.stringify([block.sourcePath, block.label]).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
      const objLabels = [...new Set(links.flatMap((l) => [l.from, l.to]))];
      const objIdx = new Map(objLabels.map((l, i) => [l, i]));
      const objLayout = await computeElkGraphLayout(objLabels, links.map((l) => ({ from: objIdx.get(l.from)!, to: objIdx.get(l.to)! })), "relation");
      if (objLayout) { layouts[`objects:${key}`] = objLayout; budget -= 1; }
      const domLinks = links.map((l) => ({ from: l.from.split(".")[0]!, to: l.to.split(".")[0]! })).filter((l) => l.from !== l.to);
      if (domLinks.length > 0 && budget > 0) {
        const domLabels = [...new Set(domLinks.flatMap((l) => [l.from, l.to]))];
        const domIdx = new Map(domLabels.map((l, i) => [l, i]));
        const domLayout = await computeElkGraphLayout(domLabels, domLinks.map((l) => ({ from: domIdx.get(l.from)!, to: domIdx.get(l.to)! })), "relation");
        if (domLayout) { layouts[`domains:${key}`] = domLayout; budget -= 1; }
      }
    }
  }
  return layouts;
}
