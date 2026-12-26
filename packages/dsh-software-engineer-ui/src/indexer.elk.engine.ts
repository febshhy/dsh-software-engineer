// Host-side asynchronous ELK layered orthogonal layout engine (0 transitive deps via `elkjs`).

import ELKImport, {
  type ElkExtendedEdge,
  type ELK as ElkInstance,
  type ElkNode,
  type ElkPoint,
} from "elkjs";
import type { PrecomputedEdgeRoute, PrecomputedGraphLayout } from "./extract.js";
import { classifyStateRole, type NodeSizeSpec, round1, textWidth } from "./layout.js";

type ElkCtor = new () => ElkInstance;
const ElkConstructor = (
  typeof ELKImport === "function"
    ? ELKImport
    : (ELKImport as unknown as { default: ElkCtor }).default
) as ElkCtor;
const elk: ElkInstance = new ElkConstructor();
const MAX_ELK_NODES = 128;
const MAX_ELK_EDGES = 384;
const MAX_ELK_CACHE_ENTRIES = 128;

export type ElkLayoutCache = Map<string, PrecomputedGraphLayout>;

export function createElkLayoutCache(): ElkLayoutCache {
  return new Map<string, PrecomputedGraphLayout>();
}

export interface ElkEdgeSpec {
  readonly from: number;
  readonly to: number;
  readonly label?: string;
  readonly label2?: string;
}

export interface ElkClusterSpec {
  readonly name: string;
  readonly nodeIndices: readonly number[];
}

function elkCacheKey(
  labels: readonly string[],
  edges: readonly ElkEdgeSpec[],
  mode: "state" | "relation",
  nodeSizes?: readonly NodeSizeSpec[],
): string {
  const sizes = nodeSizes
    ? nodeSizes.map((s) => `${Math.round(s.w)}x${Math.round(s.h)}`).join(",")
    : "";
  return `${mode}|${labels.join("\0")}|${sizes}|${edges.map((e) => `${e.from}>${e.to}:${e.label ?? ""}/${e.label2 ?? ""}`).join(",")}`;
}

/** Run ELK layered orthogonal layout (with compound clusters) using a bounded LRU cache. */
export async function computeElkGraphLayout(
  labels: readonly string[],
  edges: readonly ElkEdgeSpec[],
  mode: "state" | "relation",
  cache?: ElkLayoutCache,
  nodeSizes?: readonly NodeSizeSpec[],
  initialIndex?: number,
  explicitClusters?: readonly ElkClusterSpec[],
  portNodes?: ReadonlySet<string>,
): Promise<PrecomputedGraphLayout | null> {
  if (labels.length === 0 || labels.length > MAX_ELK_NODES || edges.length > MAX_ELK_EDGES) {
    return null;
  }
  const clusterSig = explicitClusters
    ? explicitClusters.map((c) => `${c.name}:${c.nodeIndices.join(",")}`).join(";")
    : "";
  const portSig = portNodes && portNodes.size > 0 ? [...portNodes].sort().join(",") : "";
  const cacheKey = `${elkCacheKey(labels, edges, mode, nodeSizes)}|init=${initialIndex ?? ""}|cl=${clusterSig}|pt=${portSig}`;
  const cached = cache?.get(cacheKey);
  if (cached && cache) {
    cache.delete(cacheKey);
    cache.set(cacheKey, cached);
    return cached;
  }
  const defaultH = mode === "relation" ? 48 : 38;
  const dims = labels.map((label, i) => {
    if (nodeSizes?.[i]) {
      return nodeSizes[i]!;
    }
    const dot = mode === "relation" ? label.indexOf(".") : -1;
    if (dot > 0 && dot < label.length - 1) {
      return {
        w: Math.max(
          132,
          Math.max(textWidth(label.slice(0, dot), 20), textWidth(label.slice(dot + 1), 24)) + 10,
        ),
        h: defaultH,
      };
    }
    return { w: Math.max(116, textWidth(label, 24)), h: defaultH };
  });

  const nonSelfEdges = edges.filter(
    (e) =>
      e.from !== e.to && e.from >= 0 && e.from < labels.length && e.to >= 0 && e.to < labels.length,
  );
  const selfLoopCount = new Array<number>(labels.length).fill(0);
  const outNonSelfCount = new Array<number>(labels.length).fill(0);
  for (const e of edges) {
    if (e.from < 0 || e.from >= labels.length || e.to < 0 || e.to >= labels.length) {
      continue;
    }
    if (e.from === e.to) {
      selfLoopCount[e.from]! += 1;
    } else {
      outNonSelfCount[e.from]! += 1;
    }
  }
  const children: ElkNode[] = [];
  const clusterMap = new Map<string, number[]>();

  if (explicitClusters && explicitClusters.length > 0) {
    for (const cl of explicitClusters) {
      if (cl.nodeIndices.length > 0) {
        clusterMap.set(cl.name, [...cl.nodeIndices]);
      }
    }
  } else if (mode === "relation") {
    labels.forEach((lbl, i) => {
      if (portNodes?.has(lbl)) {
        return;
      }
      const dot = lbl.indexOf(".");
      if (dot > 0 && dot < lbl.length - 1) {
        const dom = lbl.slice(0, dot);
        (clusterMap.get(dom) ?? clusterMap.set(dom, []).get(dom)!).push(i);
      }
    });
  }

  function buildNodeOptions(i: number): Record<string, string> | undefined {
    const opts: Record<string, string> = {};
    const loops = selfLoopCount[i] ?? 0;
    if (loops > 0) {
      const topPad = Math.min(140, 44 + loops * 24);
      opts["elk.margins"] = `[top=${topPad},left=8,bottom=0,right=8]`;
    }
    if (mode === "state") {
      const role = classifyStateRole(labels[i]!, {
        isStart: initialIndex === i,
        hasEdges: nonSelfEdges.length > 0,
        outNonSelf: outNonSelfCount[i] ?? 0,
      });
      if (initialIndex === i) {
        opts["elk.layered.layering.layerConstraint"] = "FIRST";
      } else if (
        role === "terminal"
        || (role === "error" && nonSelfEdges.length > 0 && (outNonSelfCount[i] ?? 0) === 0)
      ) {
        opts["elk.layered.layering.layerConstraint"] = "LAST";
      }
    }
    return Object.keys(opts).length > 0 ? opts : undefined;
  }

  const clustered = new Set<number>();
  const minClusterSize = explicitClusters && explicitClusters.length > 0 ? 1 : 2;
  for (const [dom, idxs] of clusterMap) {
    if (idxs.length < minClusterSize) {
      continue;
    }
    for (const i of idxs) {
      clustered.add(i);
    }
    children.push({
      id: `c:${dom}`,
      layoutOptions: {
        "elk.padding": "[top=34,left=18,bottom=18,right=18]",
        "elk.spacing.nodeNode": "28",
        "elk.layered.spacing.nodeNodeBetweenLayers": "72",
      },
      children: idxs.map((i) => {
        const nodeOpts = buildNodeOptions(i);
        return {
          id: `n${i}`,
          width: dims[i]!.w,
          height: dims[i]!.h,
          ...(nodeOpts ? { layoutOptions: nodeOpts } : {}),
        };
      }),
    });
  }
  labels.forEach((_, i) => {
    if (clustered.has(i)) {
      return;
    }
    const nodeOpts = buildNodeOptions(i);
    children.push({
      id: `n${i}`,
      width: dims[i]!.w,
      height: dims[i]!.h,
      ...(nodeOpts ? { layoutOptions: nodeOpts } : {}),
    });
  });

  const elkEdges: ElkExtendedEdge[] = nonSelfEdges.map((e, i) => {
    const labelW = e.label
      ? Math.max(
          48,
          Math.min(220, Math.max(textWidth(e.label, 26), e.label2 ? textWidth(e.label2, 26) : 0)),
        )
      : 0;
    let labelH = 0;
    if (e.label) {
      labelH = e.label2 ? 34 : 22;
    }
    return {
      id: `e${i}`,
      sources: [`n${e.from}`],
      targets: [`n${e.to}`],
      ...(e.label
        ? {
            labels: [
              {
                text: e.label2 ? `${e.label} ${e.label2}` : e.label,
                width: labelW,
                height: labelH,
                layoutOptions: { "elk.edgeLabels.placement": "CENTER" },
              },
            ],
          }
        : {}),
    };
  });

  const graph: ElkNode = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.aspectRatio": mode === "relation" ? "1.5" : "1.8",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.layered.thoroughness": "10",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
      "elk.layered.edgeLabels.sideSelection": "SMART_UP",
      "elk.layered.edgeLabels.centerLabelPlacementStrategy": "SPACE_EFFICIENT_LAYER",
      "elk.spacing.nodeNode": mode === "relation" ? "36" : "34",
      "elk.spacing.edgeEdge": "18",
      "elk.spacing.edgeLabel": "10",
      "elk.layered.spacing.nodeNodeBetweenLayers": mode === "relation" ? "96" : "88",
      "elk.layered.spacing.edgeNodeBetweenLayers": "28",
      "elk.layered.spacing.edgeEdgeBetweenLayers": "18",
      "elk.padding": "[top=22,left=28,bottom=22,right=28]",
    },
    children,
    edges: elkEdges,
  };

  try {
    const res = await elk.layout(graph);
    const positionedNodes = new Array<{
      readonly label: string;
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
    }>(labels.length);
    const clusters: {
      readonly name: string;
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
    }[] = [];
    const collectedEdges = new Map<
      string,
      { readonly edge: ElkExtendedEdge; readonly ox: number; readonly oy: number }
    >();

    function collect(parent: ElkNode, ox: number, oy: number): void {
      for (const re of parent.edges ?? []) {
        if (re.id && !collectedEdges.has(re.id)) {
          collectedEdges.set(re.id, { edge: re, ox, oy });
        }
      }
      for (const ch of parent.children ?? []) {
        const x = ox + (ch.x ?? 0);
        const y = oy + (ch.y ?? 0);
        const w = ch.width ?? 116;
        const h = ch.height ?? defaultH;
        if (ch.id.startsWith("c:")) {
          clusters.push({
            name: ch.id.slice(2),
            x: round1(x),
            y: round1(y),
            w: round1(w),
            h: round1(h),
          });
          collect(ch, x, y);
        } else if (ch.id.startsWith("n")) {
          const idx = Number(ch.id.slice(1));
          if (Number.isInteger(idx) && idx >= 0 && idx < labels.length) {
            positionedNodes[idx] = {
              label: labels[idx]!,
              x: round1(x + w / 2),
              y: round1(y + h / 2),
              w: round1(w),
              h: round1(h),
            };
          }
        }
      }
    }

    collect(res, 0, 0);
    if (positionedNodes.some((n) => !n)) {
      return null;
    }

    const edgeRoutes: PrecomputedEdgeRoute[] = [];
    for (let i = 0; i < nonSelfEdges.length; i++) {
      const spec = nonSelfEdges[i]!;
      const hit = collectedEdges.get(`e${i}`);
      const sec = hit?.edge.sections?.[0];
      if (!hit || !sec) {
        continue;
      }
      const { ox, oy } = hit;
      const pts = [
        { x: round1(sec.startPoint.x + ox), y: round1(sec.startPoint.y + oy) },
        ...(sec.bendPoints ?? []).map((p: ElkPoint) => ({
          x: round1(p.x + ox),
          y: round1(p.y + oy),
        })),
        { x: round1(sec.endPoint.x + ox), y: round1(sec.endPoint.y + oy) },
      ];
      const lbl = hit.edge.labels?.[0];
      const labelPos =
        lbl && typeof lbl.x === "number" && typeof lbl.y === "number"
          ? {
              x: round1(lbl.x + ox + (lbl.width ?? 0) / 2),
              y: round1(lbl.y + oy + (lbl.height ?? 0) / 2),
            }
          : undefined;
      edgeRoutes.push({
        from: spec.from,
        to: spec.to,
        points: pts,
        ...(labelPos ? { labelPos } : {}),
      });
    }

    const layout: PrecomputedGraphLayout = {
      engine: "elk",
      width: Math.ceil(res.width ?? 320),
      height: Math.ceil(res.height ?? 120),
      nodes: positionedNodes,
      edges: edgeRoutes,
      ...(clusters.length > 0 ? { clusters } : {}),
    };
    if (cache) {
      if (cache.size >= MAX_ELK_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) {
          cache.delete(oldest);
        }
      }
      cache.set(cacheKey, layout);
    }
    return layout;
  } catch {
    return null;
  }
}
