// Host-side asynchronous ELK layered orthogonal layout engine (0 transitive deps via `elkjs`).

import ELKImport, { type ELK as ElkInstance, type ElkExtendedEdge, type ElkNode, type ElkPoint } from "elkjs";
import type { ContextDomainObject, ContextExample } from "./context.js";
import { extractContextDiagrams } from "./context.render.js";
import type { PrecomputedEdgeRoute, PrecomputedGraphLayout } from "./extract.js";
import type { UiHandoffUnit, UiProtocolBlock, UiWaveTask } from "./core.js";
import {
  cfsmLayoutKey,
  computeStateNodeSpec,
  contextCfsmLayoutKey,
  contextMachineLayoutKey,
  formatTransitionLabels,
  machineLayoutKey,
  mergedCfsmLayoutKey,
  protocolBlockKey,
  protocolTextLimit,
  round1,
  textWidth,
  type NodeSizeSpec,
} from "./layout.js";
import {
  mergeParsedProtocols,
  parseMessageProtocol,
  type ParsedProtocol,
  type ProtocolEffectLink,
  type ProtocolMachine,
} from "./protocol.js";

type ElkCtor = new () => ElkInstance;
const ElkConstructor = (
  typeof ELKImport === "function" ? ELKImport : (ELKImport as unknown as { default: ElkCtor }).default
) as ElkCtor;
const elk: ElkInstance = new ElkConstructor();
const MAX_ELK_NODES = 48;
const MAX_ELK_EDGES = 96;
const MAX_ELK_CACHE_ENTRIES = 128;
const MAX_PRECOMPUTED_LAYOUTS = 96;

export type ElkLayoutCache = Map<string, PrecomputedGraphLayout>;

export function createElkLayoutCache(): ElkLayoutCache {
  return new Map<string, PrecomputedGraphLayout>();
}

function elkCacheKey(
  labels: readonly string[],
  edges: readonly ElkEdgeSpec[],
  mode: "state" | "relation",
  nodeSizes?: readonly NodeSizeSpec[]
): string {
  const sizes = nodeSizes ? nodeSizes.map((s) => `${Math.round(s.w)}x${Math.round(s.h)}`).join(",") : "";
  return `${mode}|${labels.join("\0")}|${sizes}|${edges.map((e) => `${e.from}>${e.to}:${e.label ?? ""}/${e.label2 ?? ""}`).join(",")}`;
}

export interface ElkEdgeSpec {
  readonly from: number;
  readonly to: number;
  readonly label?: string;
  readonly label2?: string;
}

/** Run ELK layered orthogonal layout (with compound domain clusters in relation mode) using a bounded LRU cache. */
export async function computeElkGraphLayout(
  labels: readonly string[],
  edges: readonly ElkEdgeSpec[],
  mode: "state" | "relation",
  cache?: ElkLayoutCache,
  nodeSizes?: readonly NodeSizeSpec[],
  initialIndex?: number
): Promise<PrecomputedGraphLayout | null> {
  if (labels.length === 0 || labels.length > MAX_ELK_NODES || edges.length > MAX_ELK_EDGES) return null;
  const cacheKey = `${elkCacheKey(labels, edges, mode, nodeSizes)}|init=${initialIndex ?? ""}`;
  const cached = cache?.get(cacheKey);
  if (cached && cache) {
    cache.delete(cacheKey);
    cache.set(cacheKey, cached);
    return cached;
  }
  const defaultH = mode === "relation" ? 48 : 38;
  const dims = labels.map((label, i) => {
    if (nodeSizes?.[i]) return nodeSizes[i]!;
    const dot = mode === "relation" ? label.indexOf(".") : -1;
    if (dot > 0 && dot < label.length - 1) {
      return {
        w: Math.max(132, Math.max(textWidth(label.slice(0, dot), 20), textWidth(label.slice(dot + 1), 24)) + 10),
        h: defaultH,
      };
    }
    return { w: Math.max(116, textWidth(label, 24)), h: defaultH };
  });

  const nonSelfEdges = edges.filter(
    (e) => e.from !== e.to && e.from >= 0 && e.from < labels.length && e.to >= 0 && e.to < labels.length
  );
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
      children: idxs.map((i) => ({ id: `n${i}`, width: dims[i]!.w, height: dims[i]!.h })),
    });
  }
  labels.forEach((_, i) => {
    if (!clustered.has(i)) {
      children.push({
        id: `n${i}`,
        width: dims[i]!.w,
        height: dims[i]!.h,
        ...(mode === "state" && initialIndex === i
          ? { layoutOptions: { "elk.layered.layering.layerConstraint": "FIRST" } }
          : {}),
      });
    }
  });

  const elkEdges: ElkExtendedEdge[] = nonSelfEdges.map((e, i) => {
    const labelW = e.label
      ? Math.max(48, Math.min(220, Math.max(textWidth(e.label, 26), e.label2 ? textWidth(e.label2, 26) : 0)))
      : 0;
    const labelH = e.label ? (e.label2 ? 34 : 22) : 0;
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
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
      "elk.layered.edgeLabels.sideSelection": "SMART_UP",
      "elk.spacing.nodeNode": "30",
      "elk.spacing.edgeEdge": "14",
      "elk.spacing.edgeLabel": "8",
      "elk.layered.spacing.nodeNodeBetweenLayers": "76",
      "elk.layered.spacing.edgeNodeBetweenLayers": "24",
      "elk.layered.spacing.edgeEdgeBetweenLayers": "14",
      "elk.padding": "[top=18,left=24,bottom=18,right=24]",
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
        if (re.id && !collectedEdges.has(re.id)) collectedEdges.set(re.id, { edge: re, ox, oy });
      }
      for (const ch of parent.children ?? []) {
        const x = ox + (ch.x ?? 0);
        const y = oy + (ch.y ?? 0);
        const w = ch.width ?? 116;
        const h = ch.height ?? defaultH;
        if (ch.id.startsWith("c:")) {
          clusters.push({ name: ch.id.slice(2), x: round1(x), y: round1(y), w: round1(w), h: round1(h) });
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
    if (positionedNodes.some((n) => !n)) return null;

    const edgeRoutes: PrecomputedEdgeRoute[] = [];
    for (let i = 0; i < nonSelfEdges.length; i++) {
      const spec = nonSelfEdges[i]!;
      const hit = collectedEdges.get(`e${i}`);
      const sec = hit?.edge.sections?.[0];
      if (!hit || !sec) continue;
      const { ox, oy } = hit;
      const pts = [
        { x: round1(sec.startPoint.x + ox), y: round1(sec.startPoint.y + oy) },
        ...(sec.bendPoints ?? []).map((p: ElkPoint) => ({ x: round1(p.x + ox), y: round1(p.y + oy) })),
        { x: round1(sec.endPoint.x + ox), y: round1(sec.endPoint.y + oy) },
      ];
      const lbl = hit.edge.labels?.[0];
      const labelPos =
        lbl && typeof lbl.x === "number" && typeof lbl.y === "number"
          ? { x: round1(lbl.x + ox + (lbl.width ?? 0) / 2), y: round1(lbl.y + oy + (lbl.height ?? 0) / 2) }
          : undefined;
      edgeRoutes.push({ from: spec.from, to: spec.to, points: pts, ...(labelPos ? { labelPos } : {}) });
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
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(cacheKey, layout);
    }
    return layout;
  } catch {
    return null;
  }
}

async function computeMachineElkLayout(
  m: ProtocolMachine,
  cache?: ElkLayoutCache
): Promise<PrecomputedGraphLayout | null> {
  if (m.states.length === 0) return null;
  const idxMap = new Map(m.states.map((s, i) => [s, i]));
  const seen = new Set<string>();
  const edges: ElkEdgeSpec[] = [];
  for (const tr of m.transitions) {
    const from = idxMap.get(tr.from);
    const to = idxMap.get(tr.to);
    if (from === undefined || to === undefined) continue;
    const { trigger, line1, line2 } = formatTransitionLabels(tr);
    const key = JSON.stringify([from, to, trigger]);
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ from, to, ...(line1 ? { label: line1 } : {}), ...(line2 ? { label2: line2 } : {}) });
  }
  const nodeSizes = m.states.map((s) =>
    computeStateNodeSpec(
      s,
      m.stateDetails.find((d) => d.name === s)
    )
  );
  const explicitInit = m.initialState ? idxMap.get(m.initialState) : undefined;
  const initialIndex = explicitInit ?? (edges.length > 0 ? 0 : undefined);
  return computeElkGraphLayout(m.states, edges, "state", cache, nodeSizes, initialIndex);
}

async function computeEffectsElkLayout(
  effects: readonly ProtocolEffectLink[],
  cache?: ElkLayoutCache
): Promise<PrecomputedGraphLayout | null> {
  const transitions: { from: string; to: string; label: string; label2?: string }[] = [];
  for (const fx of effects) {
    const target = fx.toNode ?? fx.port;
    if (!target) continue;
    const label = fx.key ? `Fx(${fx.key}): ${fx.intent}` : fx.intent;
    const portHint =
      fx.toNode && fx.port
        ? `via ${fx.port}${fx.portAnnotations?.length ? ` (${fx.portAnnotations.join(", ")})` : ""}`
        : undefined;
    transitions.push({ from: fx.fromNode, to: target, label, ...(portHint ? { label2: portHint } : {}) });
  }
  if (transitions.length === 0) return null;
  const objLabels = [...new Set(transitions.flatMap((l) => [l.from, l.to]))];
  const objIdx = new Map(objLabels.map((l, i) => [l, i]));
  const seen = new Set<string>();
  const edges: ElkEdgeSpec[] = [];
  for (const t of transitions) {
    const from = objIdx.get(t.from)!;
    const to = objIdx.get(t.to)!;
    const trigger = t.label2 ? `${t.label} / ${t.label2}` : t.label;
    const key = JSON.stringify([from, to, trigger]);
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ from, to, label: t.label, ...(t.label2 ? { label2: `/ ${t.label2}` } : {}) });
  }
  return computeElkGraphLayout(objLabels, edges, "relation", cache);
}

export interface SnapshotLayoutInput {
  readonly protocols?: readonly UiProtocolBlock[];
  readonly contextExamples?: readonly ContextExample[];
  readonly contextDomainObjects?: readonly ContextDomainObject[];
  readonly handoffUnits?: readonly UiHandoffUnit[];
  readonly tasks?: readonly UiWaveTask[];
}

/** Pre-compute ELK orthogonal layouts across protocol machines, merged CFSM, context diagrams, and idle tasks. */
export async function precomputeSnapshotLayouts(
  input: SnapshotLayoutInput,
  cache?: ElkLayoutCache
): Promise<Readonly<Record<string, PrecomputedGraphLayout>>> {
  const layouts: Record<string, PrecomputedGraphLayout> = {};
  let budget = MAX_PRECOMPUTED_LAYOUTS;

  async function addProtocols(protocols: readonly UiProtocolBlock[], scope?: string): Promise<void> {
    const validParsed: ParsedProtocol[] = [];
    for (const block of protocols) {
      if (budget <= 0) break;
      if (block.text.length > protocolTextLimit(block.sourcePath)) continue;
      const parsed = parseMessageProtocol(block.text);
      if (parsed.machines.length > 0 && parsed.steps.length <= 256) validParsed.push(parsed);
      const blockKey = protocolBlockKey(block.sourcePath, block.label);
      for (const m of parsed.machines) {
        if (budget <= 0 || m.states.length === 0) continue;
        const mKey = machineLayoutKey(blockKey, m.name);
        if (layouts[mKey]) continue;
        const layout = await computeMachineElkLayout(m, cache);
        if (layout) {
          layouts[mKey] = layout;
          budget -= 1;
        }
      }
      if (parsed.effects.length > 0 && budget > 0) {
        const cfsmKey = cfsmLayoutKey(blockKey);
        if (!layouts[cfsmKey]) {
          const cfsmLayout = await computeEffectsElkLayout(parsed.effects, cache);
          if (cfsmLayout) {
            layouts[cfsmKey] = cfsmLayout;
            budget -= 1;
          }
        }
      }
    }
    const mergedKey = mergedCfsmLayoutKey(scope);
    if (validParsed.length > 1 && budget > 0 && !layouts[mergedKey]) {
      const merged = mergeParsedProtocols(validParsed);
      if (merged.effects.length > 0) {
        const mergedLayout = await computeEffectsElkLayout(merged.effects, cache);
        if (mergedLayout) {
          layouts[mergedKey] = mergedLayout;
          budget -= 1;
        }
      }
    }
  }

  async function addContext(
    examples: readonly ContextExample[],
    domainObjects: readonly ContextDomainObject[],
    scope?: string
  ): Promise<void> {
    if (budget <= 0 || (examples.length === 0 && domainObjects.length === 0)) return;
    const extracted = extractContextDiagrams(examples, domainObjects);
    if (extracted.overflow) return;
    for (const machine of extracted.scopes) {
      if (budget <= 0 || machine.states.length === 0) continue;
      const ctxKey = contextMachineLayoutKey(machine.name, scope);
      if (layouts[ctxKey]) continue;
      const layout = await computeMachineElkLayout(machine, cache);
      if (layout) {
        layouts[ctxKey] = layout;
        budget -= 1;
      }
    }
    for (const entry of extracted.cfsmEntries) {
      if (budget <= 0) break;
      const cfsmKey = contextCfsmLayoutKey(entry.key, scope);
      if (layouts[cfsmKey]) continue;
      const layout = await computeEffectsElkLayout(entry.effects, cache);
      if (layout) {
        layouts[cfsmKey] = layout;
        budget -= 1;
      }
    }
  }

  if (input.protocols?.length) await addProtocols(input.protocols);
  if (input.contextExamples?.length || input.contextDomainObjects?.length) {
    await addContext(input.contextExamples ?? [], input.contextDomainObjects ?? []);
  }
  if (input.handoffUnits?.length && budget > 0) {
    const unitIds = input.handoffUnits.map((u) => u.id);
    const idIdx = new Map(unitIds.map((id, i) => [id, i]));
    const unitEdges: ElkEdgeSpec[] = [];
    for (const u of input.handoffUnits) {
      const to = idIdx.get(u.id);
      if (to === undefined) continue;
      for (const dep of u.dependsOn) {
        const from = idIdx.get(dep);
        if (from !== undefined) unitEdges.push({ from, to });
      }
    }
    const unitSizes = unitIds.map(() => ({ w: 112, h: 44 }));
    const unitLayout = await computeElkGraphLayout(unitIds, unitEdges, "state", cache, unitSizes);
    if (unitLayout) {
      layouts["unit-dag"] = unitLayout;
      budget -= 1;
    }
  }
  for (const task of input.tasks ?? []) {
    if (budget <= 0) break;
    const taskScope = `task:${task.slug}`;
    if (task.protocols?.length) await addProtocols(task.protocols, taskScope);
    if (task.examples?.length || task.domainObjects?.length) {
      await addContext(task.examples ?? [], task.domainObjects ?? [], taskScope);
    }
  }
  return layouts;
}
