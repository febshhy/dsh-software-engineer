// Host-side asynchronous ELK layered orthogonal layout engine (0 transitive deps via `elkjs`).

import ELKImport, {
  type ElkExtendedEdge,
  type ELK as ElkInstance,
  type ElkNode,
  type ElkPoint,
} from "elkjs";
import type { ContextDomainObject } from "./context.js";
import { extractContextDiagrams } from "./context.render.js";
import type {
  UiArchitectureDigest,
  UiContextSummary,
  UiHandoffUnit,
  UiInvariantView,
  UiOverviewDigest,
  UiProtocolBlock,
  UiWaveTask,
} from "./core.js";
import {
  buildArchitectureGraphSpec,
  buildTraceabilityGraphSpec,
  type DiagramGraphSpec,
} from "./diagrams.js";
import type { PrecomputedEdgeRoute, PrecomputedGraphLayout } from "./extract.js";
import {
  architectureLayoutKey,
  cfsmLayoutKey,
  classifyStateRole,
  computeStateNodeSpec,
  contextCfsmLayoutKey,
  contextMachineLayoutKey,
  domainDepsLayoutKey,
  formatTransitionLabels,
  machineLayoutKey,
  mergedCfsmLayoutKey,
  type NodeSizeSpec,
  perDomainLayoutKey,
  protocolBlockKey,
  protocolTextLimit,
  round1,
  textWidth,
  traceabilityLayoutKey,
} from "./layout.js";
import {
  formatEffectTargetHint,
  mergeParsedProtocols,
  type ParsedProtocol,
  type ProtocolEffectLink,
  type ProtocolMachine,
  parseMessageProtocol,
} from "./protocol.js";
import {
  bundleEffectEdges,
  extractDomainDependencies,
  extractPerDomainModels,
} from "./protocol.views.js";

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
const MAX_PRECOMPUTED_LAYOUTS = 256;

export type ElkLayoutCache = Map<string, PrecomputedGraphLayout>;

export function createElkLayoutCache(): ElkLayoutCache {
  return new Map<string, PrecomputedGraphLayout>();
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

/** Run ELK layered orthogonal layout (with compound clusters) using a bounded LRU cache. */
export async function computeElkGraphLayout(
  labels: readonly string[],
  edges: readonly ElkEdgeSpec[],
  mode: "state" | "relation",
  cache?: ElkLayoutCache,
  nodeSizes?: readonly NodeSizeSpec[],
  initialIndex?: number,
  explicitClusters?: readonly ElkClusterSpec[],
): Promise<PrecomputedGraphLayout | null> {
  if (labels.length === 0 || labels.length > MAX_ELK_NODES || edges.length > MAX_ELK_EDGES) {
    return null;
  }
  const clusterSig = explicitClusters
    ? explicitClusters.map((c) => `${c.name}:${c.nodeIndices.join(",")}`).join(";")
    : "";
  const cacheKey = `${elkCacheKey(labels, edges, mode, nodeSizes)}|init=${initialIndex ?? ""}|cl=${clusterSig}`;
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
      } else if (role === "terminal") {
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

async function computeMachineElkLayout(
  m: ProtocolMachine,
  cache?: ElkLayoutCache,
): Promise<PrecomputedGraphLayout | null> {
  if (m.states.length === 0) {
    return null;
  }
  const idxMap = new Map(m.states.map((s, i) => [s, i]));
  const seen = new Set<string>();
  const edges: ElkEdgeSpec[] = [];
  for (const tr of m.transitions) {
    const from = idxMap.get(tr.from);
    const to = idxMap.get(tr.to);
    if (from === undefined || to === undefined) {
      continue;
    }
    const { trigger, line1, line2 } = formatTransitionLabels(tr);
    const key = JSON.stringify([from, to, trigger]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    edges.push({
      from,
      to,
      ...(line1 ? { label: line1 } : {}),
      ...(line2 ? { label2: line2 } : {}),
    });
  }
  const detailByName = new Map(m.stateDetails.map((d) => [d.name, d]));
  const nodeSizes = m.states.map((s) => computeStateNodeSpec(s, detailByName.get(s)));
  const explicitInit = m.initialState ? idxMap.get(m.initialState) : undefined;
  const initialIndex = explicitInit ?? (edges.length > 0 ? 0 : undefined);
  return computeElkGraphLayout(m.states, edges, "state", cache, nodeSizes, initialIndex);
}

async function computeEffectsElkLayout(
  effects: readonly ProtocolEffectLink[],
  cache?: ElkLayoutCache,
): Promise<PrecomputedGraphLayout | null> {
  const bundled = bundleEffectEdges(effects, formatEffectTargetHint);
  if (bundled.length === 0) {
    return null;
  }
  const objLabels = [...new Set(bundled.flatMap((l) => [l.from, l.to]))];
  const objIdx = new Map(objLabels.map((l, i) => [l, i]));
  const edges: ElkEdgeSpec[] = bundled.map((e) => ({
    from: objIdx.get(e.from)!,
    to: objIdx.get(e.to)!,
    label: e.label,
    ...(e.label2 ? { label2: `/ ${e.label2}` } : {}),
  }));
  return computeElkGraphLayout(objLabels, edges, "relation", cache);
}

async function computeDomainDepsElkLayout(
  effects: readonly ProtocolEffectLink[],
  cache?: ElkLayoutCache,
): Promise<PrecomputedGraphLayout | null> {
  const model = extractDomainDependencies(effects);
  if (!model) {
    return null;
  }
  const idx = new Map(model.labels.map((l, i) => [l, i]));
  const edges: ElkEdgeSpec[] = model.edges.map((e) => ({
    from: idx.get(e.from)!,
    to: idx.get(e.to)!,
    label: e.label,
    ...(e.label2 ? { label2: `/ ${e.label2}` } : {}),
  }));
  return computeElkGraphLayout(model.labels, edges, "relation", cache);
}

async function computeDiagramSpecElkLayout(
  spec: DiagramGraphSpec,
  cache?: ElkLayoutCache,
): Promise<PrecomputedGraphLayout | null> {
  const labels = spec.nodes.map((n) => n.label);
  const sizes = spec.nodes.map((n) => ({ w: n.w, h: n.h }));
  return computeElkGraphLayout(
    labels,
    spec.edges,
    "relation",
    cache,
    sizes,
    undefined,
    spec.clusters,
  );
}

export interface SnapshotLayoutInput {
  readonly protocols?: readonly UiProtocolBlock[];
  readonly contextDomainObjects?: readonly ContextDomainObject[];
  readonly contextSummary?: UiContextSummary;
  readonly overview?: UiOverviewDigest;
  readonly architecture?: UiArchitectureDigest;
  readonly invariants?: readonly UiInvariantView[];
  readonly handoffUnits?: readonly UiHandoffUnit[];
  readonly passedGates?: readonly string[];
  readonly tasks?: readonly UiWaveTask[];
}

/** Pre-compute ELK orthogonal layouts across protocol machines, merged CFSM, context diagrams, and idle tasks. */
export async function precomputeSnapshotLayouts(
  input: SnapshotLayoutInput,
  cache?: ElkLayoutCache,
): Promise<Readonly<Record<string, PrecomputedGraphLayout>>> {
  const layouts: Record<string, PrecomputedGraphLayout> = {};
  let budget = MAX_PRECOMPUTED_LAYOUTS;

  async function addProtocols(
    protocols: readonly UiProtocolBlock[],
    scope?: string,
  ): Promise<void> {
    const parsedEntries: { readonly block: UiProtocolBlock; readonly parsed: ParsedProtocol }[] =
      [];
    const validParsed: ParsedProtocol[] = [];
    for (const block of protocols) {
      if (block.text.length > protocolTextLimit(block.sourcePath)) {
        continue;
      }
      const parsed = parseMessageProtocol(block.text);
      parsedEntries.push({ block, parsed });
      if (parsed.machines.length > 0 && parsed.steps.length <= 2_048) {
        validParsed.push(parsed);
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
        const domKey = domainDepsLayoutKey("merged", scope);
        if (budget > 0 && !layouts[domKey]) {
          const domLayout = await computeDomainDepsElkLayout(merged.effects, cache);
          if (domLayout) {
            layouts[domKey] = domLayout;
            budget -= 1;
          }
        }
      }
    }
    for (const { block, parsed } of parsedEntries) {
      if (budget <= 0) {
        break;
      }
      const blockKey = protocolBlockKey(block.sourcePath, block.label);
      if (parsed.effects.length > 0 && budget > 0) {
        const cfsmKey = cfsmLayoutKey(blockKey);
        if (!layouts[cfsmKey]) {
          const cfsmLayout = await computeEffectsElkLayout(parsed.effects, cache);
          if (cfsmLayout) {
            layouts[cfsmKey] = cfsmLayout;
            budget -= 1;
          }
        }
        const domKey = domainDepsLayoutKey(blockKey, scope);
        if (budget > 0 && !layouts[domKey]) {
          const domLayout = await computeDomainDepsElkLayout(parsed.effects, cache);
          if (domLayout) {
            layouts[domKey] = domLayout;
            budget -= 1;
          }
        }
        for (const pm of extractPerDomainModels(parsed.effects)) {
          if (budget <= 0) {
            break;
          }
          const pKey = perDomainLayoutKey(blockKey, pm.domain, scope);
          if (layouts[pKey]) {
            continue;
          }
          const pLayout = await computeEffectsElkLayout(pm.effects, cache);
          if (pLayout) {
            layouts[pKey] = pLayout;
            budget -= 1;
          }
        }
      }
      for (const m of parsed.machines) {
        if (budget <= 0 || m.states.length === 0) {
          continue;
        }
        const mKey = machineLayoutKey(blockKey, m.name);
        if (layouts[mKey]) {
          continue;
        }
        const layout = await computeMachineElkLayout(m, cache);
        if (layout) {
          layouts[mKey] = layout;
          budget -= 1;
        }
      }
    }
  }

  async function addContext(
    domainObjects: readonly ContextDomainObject[],
    scope?: string,
  ): Promise<void> {
    if (budget <= 0 || domainObjects.length === 0) {
      return;
    }
    const extracted = extractContextDiagrams(domainObjects);
    if (extracted.overflow) {
      return;
    }
    for (const entry of extracted.cfsmEntries) {
      if (budget <= 0) {
        break;
      }
      const domKey = domainDepsLayoutKey(entry.key, scope);
      if (!layouts[domKey]) {
        const domLayout = await computeDomainDepsElkLayout(entry.effects, cache);
        if (domLayout) {
          layouts[domKey] = domLayout;
          budget -= 1;
        }
      }
      const cfsmKey = contextCfsmLayoutKey(entry.key, scope);
      if (budget > 0 && !layouts[cfsmKey]) {
        const layout = await computeEffectsElkLayout(entry.effects, cache);
        if (layout) {
          layouts[cfsmKey] = layout;
          budget -= 1;
        }
      }
      for (const pm of extractPerDomainModels(entry.effects)) {
        if (budget <= 0) {
          break;
        }
        const pKey = perDomainLayoutKey(entry.key, pm.domain, scope);
        if (layouts[pKey]) {
          continue;
        }
        const pLayout = await computeEffectsElkLayout(pm.effects, cache);
        if (pLayout) {
          layouts[pKey] = pLayout;
          budget -= 1;
        }
      }
    }
    for (const machine of extracted.scopes) {
      if (budget <= 0 || machine.states.length === 0) {
        continue;
      }
      const ctxKey = contextMachineLayoutKey(machine.name, scope);
      if (layouts[ctxKey]) {
        continue;
      }
      const layout = await computeMachineElkLayout(machine, cache);
      if (layout) {
        layouts[ctxKey] = layout;
        budget -= 1;
      }
    }
  }

  if (input.handoffUnits?.length && budget > 0) {
    const unitIds = input.handoffUnits.map((u) => u.id);
    const idIdx = new Map(unitIds.map((id, i) => [id, i]));
    const unitEdges: ElkEdgeSpec[] = [];
    for (const u of input.handoffUnits) {
      const to = idIdx.get(u.id);
      if (to === undefined) {
        continue;
      }
      for (const dep of u.dependsOn) {
        const from = idIdx.get(dep);
        if (from !== undefined) {
          unitEdges.push({ from, to });
        }
      }
    }
    const unitSizes = unitIds.map(() => ({ w: 112, h: 44 }));
    const unitLayout = await computeElkGraphLayout(unitIds, unitEdges, "state", cache, unitSizes);
    if (unitLayout) {
      layouts["unit-dag"] = unitLayout;
      budget -= 1;
    }
  }
  if (input.protocols?.length) {
    await addProtocols(input.protocols);
  }
  if (input.contextDomainObjects?.length) {
    await addContext(input.contextDomainObjects);
  }
  if (budget > 0) {
    const traceSpec = buildTraceabilityGraphSpec({
      ...(input.contextSummary ? { contextSummary: input.contextSummary } : {}),
      ...(input.overview ? { overview: input.overview } : {}),
      ...(input.architecture ? { architecture: input.architecture } : {}),
      ...(input.invariants ? { invariants: input.invariants } : {}),
      ...(input.handoffUnits ? { handoffUnits: input.handoffUnits } : {}),
      ...(input.passedGates ? { passedGates: input.passedGates } : {}),
    });
    if (traceSpec) {
      const traceLayout = await computeDiagramSpecElkLayout(traceSpec, cache);
      if (traceLayout) {
        layouts[traceabilityLayoutKey()] = traceLayout;
        budget -= 1;
      }
    }
  }
  if (input.architecture && budget > 0) {
    const archSpec = buildArchitectureGraphSpec(input.architecture, input.handoffUnits ?? []);
    if (archSpec) {
      const archLayout = await computeDiagramSpecElkLayout(archSpec, cache);
      if (archLayout) {
        layouts[architectureLayoutKey()] = archLayout;
        budget -= 1;
      }
    }
  }
  for (const task of input.tasks ?? []) {
    if (budget <= 0) {
      break;
    }
    const taskScope = `task:${task.slug}`;
    if (task.protocols?.length) {
      await addProtocols(task.protocols, taskScope);
    }
    if (task.domainObjects?.length) {
      await addContext(task.domainObjects, taskScope);
    }
    if (budget > 0) {
      const taskTraceSpec = buildTraceabilityGraphSpec(task);
      if (taskTraceSpec) {
        const taskTraceLayout = await computeDiagramSpecElkLayout(taskTraceSpec, cache);
        if (taskTraceLayout) {
          layouts[traceabilityLayoutKey(taskScope)] = taskTraceLayout;
          budget -= 1;
        }
      }
    }
    if (task.architecture && budget > 0) {
      const taskArchSpec = buildArchitectureGraphSpec(task.architecture, []);
      if (taskArchSpec) {
        const taskArchLayout = await computeDiagramSpecElkLayout(taskArchSpec, cache);
        if (taskArchLayout) {
          layouts[architectureLayoutKey(taskScope)] = taskArchLayout;
          budget -= 1;
        }
      }
    }
  }
  return layouts;
}
