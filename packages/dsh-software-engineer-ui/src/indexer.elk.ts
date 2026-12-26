// Host-side snapshot ELK layout precomputation orchestrator.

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
import type { PrecomputedGraphLayout } from "./extract.js";
import {
  computeElkGraphLayout,
  createElkLayoutCache,
  type ElkClusterSpec,
  type ElkEdgeSpec,
  type ElkLayoutCache,
} from "./indexer.elk.engine.js";
import {
  architectureLayoutKey,
  cfsmLayoutKey,
  computeStateNodeSpec,
  contextCfsmLayoutKey,
  contextMachineLayoutKey,
  domainDepsLayoutKey,
  formatTransitionLabels,
  machineLayoutKey,
  mergedCfsmLayoutKey,
  perDomainLayoutKey,
  protocolBlockKey,
  protocolTextLimit,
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
  collectPortNodes,
  extractDomainDependencies,
  extractPerDomainModels,
} from "./protocol.views.js";

export {
  computeElkGraphLayout,
  createElkLayoutCache,
  type ElkClusterSpec,
  type ElkEdgeSpec,
  type ElkLayoutCache,
};

const MAX_PRECOMPUTED_LAYOUTS = 256;

async function computeMachineElkLayout(
  m: ProtocolMachine,
  cache?: ElkLayoutCache,
): Promise<PrecomputedGraphLayout | null> {
  if (m.states.length === 0) {
    return null;
  }
  const idxMap = new Map(m.states.map((s, i) => [s, i]));
  const seen = new Set<string>();
  const inDegree = new Array<number>(m.states.length).fill(0);
  const edges: ElkEdgeSpec[] = [];
  for (const tr of m.transitions) {
    const from = idxMap.get(tr.from);
    const to = idxMap.get(tr.to);
    if (from === undefined || to === undefined) {
      continue;
    }
    const { line1, line2 } = formatTransitionLabels(tr);
    const key = JSON.stringify([from, to, line1, line2 ?? ""]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (from !== to) {
      inDegree[to]! += 1;
    }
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
  let initialIndex: number | undefined = explicitInit;
  if (initialIndex === undefined && edges.length > 0) {
    const roots = m.states.map((_, i) => i).filter((i) => inDegree[i] === 0);
    if (roots.length === 1) {
      initialIndex = roots[0];
    } else if (roots.length === 0) {
      initialIndex = 0;
    }
  }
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
  return computeElkGraphLayout(
    objLabels,
    edges,
    "relation",
    cache,
    undefined,
    undefined,
    undefined,
    collectPortNodes(effects),
  );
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
  return computeElkGraphLayout(
    model.labels,
    edges,
    "relation",
    cache,
    undefined,
    undefined,
    undefined,
    model.portNodes,
  );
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
        const cfsmKey = cfsmLayoutKey(blockKey, scope);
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
        const mKey = machineLayoutKey(blockKey, m.name, scope);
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
