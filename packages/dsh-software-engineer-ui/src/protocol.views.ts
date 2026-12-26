// Pure edge-bundling, Cross-Domain Dependency Map, and Per-Domain Focused View helpers (Zero DOM, Zero I/O, Zero Async).

import type { PrecomputedGraphLayout } from "./extract.js";
import {
  arrowHeadPoints,
  type DiagramLegendItem,
  diagramLabel,
  domainDepsLayoutKey,
  domainToneClass,
  type LayoutTransition,
  measureEdgeLabelPill,
  perDomainLayoutKey,
  renderEdgeLabelPill,
  round1,
  textWidth,
  wrapDiagramFrame,
} from "./layout.js";
import { escapeHtml } from "./messages.js";
import type { ProtocolEffectLink, ProtocolMachine } from "./protocol.fsm.js";
import type { ProtocolDiagnostic } from "./protocol.lint.js";

/** Collect parsed leaf port symbols directly from ProtocolEffectLink.port (parse, don't guess). */
export function collectPortNodes(effects: readonly ProtocolEffectLink[]): ReadonlySet<string> {
  const ports = new Set<string>();
  for (const fx of effects) {
    if (fx.port) {
      ports.add(fx.port);
    }
  }
  return ports;
}

export function formatEffectTargetHint(fx: ProtocolEffectLink): string | undefined {
  const parts: string[] = [];
  if (fx.toNode && fx.port) {
    parts.push(
      `via ${fx.port}${fx.portAnnotations?.length ? ` (${fx.portAnnotations.join(", ")})` : ""}`,
    );
  }
  if (fx.toNode && fx.toInput) {
    const kindTags: Record<string, string> = { fact: " (Fact)", duplicate: " (dup)" };
    const kindTag = (fx.toInputKind && kindTags[fx.toInputKind]) || "";
    parts.push(`In: ${fx.toInput}${kindTag}`);
  }
  return parts.length > 0 ? parts.join(" → ") : undefined;
}

export interface BundledEffectEdge {
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly label2?: string;
  readonly details: readonly string[];
  readonly count: number;
  readonly hasWarning?: boolean;
}

export interface DomainGraphModel {
  readonly labels: readonly string[];
  readonly edges: readonly BundledEffectEdge[];
  readonly portNodes: ReadonlySet<string>;
}

export interface PerDomainGraphModel {
  readonly domain: string;
  readonly effects: readonly ProtocolEffectLink[];
  readonly externalNodes: readonly string[];
  readonly portNodes: ReadonlySet<string>;
}

export function domainOfNode(label: string, portNodes?: ReadonlySet<string>): string {
  if (portNodes?.has(label)) {
    return label;
  }
  const dot = label.indexOf(".");
  return dot > 0 && dot < label.length - 1 ? label.slice(0, dot) : label;
}

/** Bundle parallel Fx edges sharing the same (from, to) pair to eliminate spaghetti in dense CFSMs. */
export function bundleEffectEdges(
  effects: readonly ProtocolEffectLink[],
  formatHint: (fx: ProtocolEffectLink) => string | undefined,
  diagnostics?: readonly ProtocolDiagnostic[],
): readonly BundledEffectEdge[] {
  const warnTargets = new Set<string>();
  for (const d of diagnostics ?? []) {
    if (d.code === "unspecified-reception" && d.fromNode) {
      warnTargets.add(`${d.fromNode}->${d.node}`);
    }
  }
  const groups = new Map<
    string,
    {
      readonly from: string;
      readonly to: string;
      readonly intents: string[];
      readonly hints: string[];
      readonly details: string[];
      hasWarning: boolean;
    }
  >();

  for (const fx of effects) {
    const target = fx.toNode ?? fx.port;
    if (!target) {
      continue;
    }
    const key = `${fx.fromNode}\0${target}`;
    const label = fx.key ? `Fx(${fx.key}): ${fx.intent}` : fx.intent;
    const hint = formatHint(fx);
    const full = hint ? `${label} / ${hint}` : label;
    let group = groups.get(key);
    if (!group) {
      group = {
        from: fx.fromNode,
        to: target,
        intents: [],
        hints: [],
        details: [],
        hasWarning: warnTargets.has(`${fx.fromNode}->${target}`),
      };
      groups.set(key, group);
    }
    if (!group.details.includes(full)) {
      group.intents.push(label);
      if (hint) {
        group.hints.push(hint);
      }
      group.details.push(full);
    }
  }

  const out: BundledEffectEdge[] = [];
  for (const g of groups.values()) {
    if (g.details.length === 1) {
      out.push({
        from: g.from,
        to: g.to,
        label: g.intents[0]!,
        ...(g.hints[0] ? { label2: g.hints[0] } : {}),
        details: g.details,
        count: 1,
        ...(g.hasWarning ? { hasWarning: true } : {}),
      });
      continue;
    }
    const preview = g.intents.slice(0, 2).join(", ");
    const suffix = g.intents.length > 2 ? ` (+${g.intents.length - 2})` : "";
    out.push({
      from: g.from,
      to: g.to,
      label: `${g.details.length} msgs`,
      label2: `${preview}${suffix}`,
      details: g.details,
      count: g.details.length,
      ...(g.hasWarning ? { hasWarning: true } : {}),
    });
  }
  return out;
}

/** Extract a macro Cross-Domain Dependency Graph (Domain -> Domain / Port) when >= 2 domains interact. */
export function extractDomainDependencies(
  effects: readonly ProtocolEffectLink[],
  diagnostics?: readonly ProtocolDiagnostic[],
): DomainGraphModel | null {
  const portNodes = collectPortNodes(effects);
  const warnPairs = new Set<string>();
  for (const d of diagnostics ?? []) {
    if (d.code === "unspecified-reception" && d.fromNode) {
      warnPairs.add(`${domainOfNode(d.fromNode, portNodes)}->${domainOfNode(d.node, portNodes)}`);
    }
  }

  const groups = new Map<
    string,
    {
      readonly from: string;
      readonly to: string;
      readonly labels: string[];
      readonly details: string[];
      hasWarning: boolean;
    }
  >();
  const domainSet = new Set<string>();

  for (const fx of effects) {
    const target = fx.toNode ?? fx.port;
    if (!target) {
      continue;
    }
    const fromDom = domainOfNode(fx.fromNode, portNodes);
    const toDom = domainOfNode(target, portNodes);
    if (!portNodes.has(fromDom)) {
      domainSet.add(fromDom);
    }
    if (!portNodes.has(toDom)) {
      domainSet.add(toDom);
    }
    if (fromDom === toDom) {
      continue;
    }
    const key = `${fromDom}\0${toDom}`;
    const detail = `${fx.fromNode} → ${target}: ${fx.intent}${fx.toInput ? ` (In: ${fx.toInput})` : ""}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        from: fromDom,
        to: toDom,
        labels: [],
        details: [],
        hasWarning: warnPairs.has(`${fromDom}->${toDom}`),
      };
      groups.set(key, g);
    }
    if (!g.details.includes(detail)) {
      g.labels.push(fx.toInput ?? fx.intent);
      g.details.push(detail);
    }
  }

  if (domainSet.size < 2 || groups.size === 0) {
    return null;
  }
  const edges: BundledEffectEdge[] = [];
  for (const g of groups.values()) {
    const preview = g.labels.slice(0, 2).join(", ");
    const suffix = g.labels.length > 2 ? ` (+${g.labels.length - 2})` : "";
    edges.push({
      from: g.from,
      to: g.to,
      label: g.details.length === 1 ? g.labels[0]! : `${g.details.length} msgs`,
      ...(g.details.length > 1 ? { label2: `${preview}${suffix}` } : {}),
      details: g.details,
      count: g.details.length,
      ...(g.hasWarning ? { hasWarning: true } : {}),
    });
  }
  const labels = [...new Set(edges.flatMap((e) => [e.from, e.to]))];
  return { labels, edges, portNodes };
}

/** Extract per-domain focused slices (internal objects + 1-hop external boundary stubs) when >= 2 domains exist. */
export function extractPerDomainModels(
  effects: readonly ProtocolEffectLink[],
): readonly PerDomainGraphModel[] {
  const portNodes = collectPortNodes(effects);
  const domainEffects = new Map<string, ProtocolEffectLink[]>();
  const allDomains = new Set<string>();

  for (const fx of effects) {
    const target = fx.toNode ?? fx.port;
    if (!target) {
      continue;
    }
    const fromDom = domainOfNode(fx.fromNode, portNodes);
    const toDom = domainOfNode(target, portNodes);
    if (!portNodes.has(fromDom)) {
      allDomains.add(fromDom);
      (domainEffects.get(fromDom) ?? domainEffects.set(fromDom, []).get(fromDom)!).push(fx);
    }
    if (!portNodes.has(toDom) && toDom !== fromDom) {
      allDomains.add(toDom);
      (domainEffects.get(toDom) ?? domainEffects.set(toDom, []).get(toDom)!).push(fx);
    }
  }

  if (allDomains.size < 2) {
    return [];
  }
  const models: PerDomainGraphModel[] = [];
  for (const domain of [...allDomains].sort()) {
    const list = domainEffects.get(domain) ?? [];
    if (list.length === 0) {
      continue;
    }
    const external = new Set<string>();
    for (const fx of list) {
      const target = fx.toNode ?? fx.port;
      if (domainOfNode(fx.fromNode, portNodes) !== domain) {
        external.add(fx.fromNode);
      }
      if (target && domainOfNode(target, portNodes) !== domain) {
        external.add(target);
      }
    }
    models.push({ domain, effects: list, externalNodes: [...external], portNodes });
  }
  return models;
}

export type RelationGraphRenderer = (
  labels: readonly string[],
  transitions: readonly LayoutTransition[],
  title: string,
  extraMeta: string,
  precomputed?: PrecomputedGraphLayout,
  options?: {
    readonly diagnostics?: readonly ProtocolDiagnostic[];
    readonly externalNodes?: ReadonlySet<string>;
    readonly portNodes?: ReadonlySet<string>;
    readonly bundledDetails?: ReadonlyMap<string, readonly string[]>;
  },
) => string;

export function renderCausalEffectGraphView(
  key: string,
  effects: readonly ProtocolEffectLink[],
  title: string,
  renderRelation: RelationGraphRenderer,
  precomputed?: PrecomputedGraphLayout,
  diagnostics?: readonly ProtocolDiagnostic[],
): string {
  const bundled = bundleEffectEdges(effects, formatEffectTargetHint, diagnostics);
  if (bundled.length === 0) {
    return "";
  }
  const transitions: LayoutTransition[] = [];
  const bundledDetails = new Map<string, readonly string[]>();
  for (const e of bundled) {
    transitions.push({
      from: e.from,
      to: e.to,
      trigger: e.label,
      ...(e.label2 ? { output: e.label2 } : {}),
      ...(e.hasWarning ? { status: "mismatch" } : {}),
    });
    bundledDetails.set(`${e.from}\0${e.to}`, e.details);
  }
  const labels = [...new Set(bundled.flatMap((edge) => [edge.from, edge.to]))];
  const portNodes = collectPortNodes(effects);
  const svg = renderRelation(
    labels,
    transitions,
    title,
    `${labels.length} nodes · ${bundled.length} links (${effects.length} fx)`,
    precomputed,
    { ...(diagnostics?.length ? { diagnostics } : {}), portNodes, bundledDetails },
  );
  if (!svg) {
    return "";
  }
  return `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="cfsm:${escapeHtml(key)}">${escapeHtml(title)}</summary>${svg}</details>`;
}

export function renderDomainDependencyGraphSvg(
  key: string,
  effects: readonly ProtocolEffectLink[],
  title: string,
  renderRelation: RelationGraphRenderer,
  precomputedLayouts?: Readonly<Record<string, PrecomputedGraphLayout>>,
  layoutScope?: string,
  diagnostics?: readonly ProtocolDiagnostic[],
): string {
  const model = extractDomainDependencies(effects, diagnostics);
  if (!model) {
    return "";
  }
  const transitions: LayoutTransition[] = [];
  const bundledDetails = new Map<string, readonly string[]>();
  for (const e of model.edges) {
    transitions.push({
      from: e.from,
      to: e.to,
      trigger: e.label,
      ...(e.label2 ? { output: e.label2 } : {}),
      ...(e.hasWarning ? { status: "mismatch" } : {}),
    });
    bundledDetails.set(`${e.from}\0${e.to}`, e.details);
  }
  const svg = renderRelation(
    model.labels,
    transitions,
    title,
    `${model.labels.length} domains · ${model.edges.length} links`,
    precomputedLayouts?.[domainDepsLayoutKey(key, layoutScope)],
    { ...(diagnostics?.length ? { diagnostics } : {}), portNodes: model.portNodes, bundledDetails },
  );
  if (!svg) {
    return "";
  }
  return `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="domdeps:${escapeHtml(key)}">${escapeHtml(title)}</summary>${svg}</details>`;
}

export function renderPerDomainGraphsSvg(
  parentKey: string,
  effects: readonly ProtocolEffectLink[],
  formatHint: (fx: ProtocolEffectLink) => string | undefined,
  renderRelation: RelationGraphRenderer,
  precomputedLayouts?: Readonly<Record<string, PrecomputedGraphLayout>>,
  layoutScope?: string,
  diagnostics?: readonly ProtocolDiagnostic[],
): string {
  const models = extractPerDomainModels(effects);
  if (models.length === 0) {
    return "";
  }
  const cards: string[] = [];
  for (const m of models) {
    const bundled = bundleEffectEdges(m.effects, formatHint, diagnostics);
    if (bundled.length === 0) {
      continue;
    }
    const labels = [...new Set(bundled.flatMap((e) => [e.from, e.to]))];
    const transitions: LayoutTransition[] = [];
    const bundledDetails = new Map<string, readonly string[]>();
    for (const e of bundled) {
      transitions.push({
        from: e.from,
        to: e.to,
        trigger: e.label,
        ...(e.label2 ? { output: e.label2 } : {}),
        ...(e.hasWarning ? { status: "mismatch" } : {}),
      });
      bundledDetails.set(`${e.from}\0${e.to}`, e.details);
    }
    const title = `Domain focus · ${m.domain}`;
    const svg = renderRelation(
      labels,
      transitions,
      title,
      `${labels.length} nodes · ${bundled.length} links (${m.externalNodes.length} external)`,
      precomputedLayouts?.[perDomainLayoutKey(parentKey, m.domain, layoutScope)],
      {
        ...(diagnostics?.length ? { diagnostics } : {}),
        externalNodes: new Set(m.externalNodes),
        portNodes: m.portNodes,
        bundledDetails,
      },
    );
    if (svg) {
      cards.push(
        `<details class="protocolMachine"><summary class="protocolMachineName" data-focus-key="perdom:${escapeHtml(parentKey)}:${escapeHtml(m.domain)}">${escapeHtml(title)}</summary>${svg}</details>`,
      );
    }
  }
  return cards.join("");
}

/** Render a UML Sequence Diagram from chronological cross-participant Fx/In and Query interactions. */
export function renderSequenceDiagramSvg(
  key: string,
  effects: readonly ProtocolEffectLink[],
  title: string,
  machines?: readonly ProtocolMachine[],
): string {
  interface SeqMsg {
    readonly from: string;
    readonly to: string;
    readonly label: string;
    readonly kind: "request" | "port" | "fact";
  }
  const messages: SeqMsg[] = [];
  const portNodes = new Set<string>(collectPortNodes(effects));
  for (const fx of effects) {
    if (messages.length >= 48) {
      break;
    }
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
      continue;
    }
    if (fx.toNode) {
      const label = fx.toInput ? `${fxLabel} → ${fx.toInput}` : fxLabel;
      messages.push({
        from: fx.fromNode,
        to: fx.toNode,
        label,
        kind: fx.toInputKind === "fact" ? "fact" : "request",
      });
      continue;
    }
    if (fx.port) {
      messages.push({ from: fx.fromNode, to: fx.port, label: fxLabel, kind: "port" });
    }
  }
  for (const m of machines ?? []) {
    for (const q of m.queries) {
      if (messages.length >= 48 || !q.port) {
        break;
      }
      portNodes.add(q.port);
      messages.push({ from: m.name, to: q.port, label: `Query: ${q.query}`, kind: "port" });
      if (q.returns && messages.length < 48) {
        messages.push({ from: q.port, to: m.name, label: q.returns, kind: "fact" });
      }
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
  if (participants.length < 2 || visibleMsgs.length === 0) {
    return "";
  }

  const colW = 168;
  const padX = 24;
  const padY = 16;
  const headH = 44;
  const rowH = 42;
  const topY = padY + headH + 18;
  const botY = topY + visibleMsgs.length * rowH + 16;
  let maxRightX = padX * 2 + participants.length * colW;
  for (let idx = 0; idx < visibleMsgs.length; idx++) {
    const m = visibleMsgs[idx]!;
    const fi = pIndex.get(m.from)!;
    const ti = pIndex.get(m.to)!;
    if (fi === ti) {
      const x1 = padX + fi * colW + colW / 2;
      const pillW = measureEdgeLabelPill(`${idx + 1}. ${m.label}`, undefined, 24).w;
      maxRightX = Math.max(maxRightX, x1 + 54 + pillW / 2 + 12);
    }
  }
  const width = Math.ceil(maxRightX);
  const height = botY + headH + padY;

  const lifelines = participants
    .map((name, i) => {
      const cx = round1(padX + i * colW + colW / 2);
      const boxW = Math.min(colW - 16, Math.max(116, textWidth(name, 20)));
      const left = round1(cx - boxW / 2);
      const isPort = portNodes.has(name);
      const tone = domainToneClass(name);
      const dot = !isPort ? name.indexOf(".") : -1;

      function box(y: number): string {
        let sub = `<text class="protocolNodeTitle" x="${cx}" y="${round1(y + 26)}" text-anchor="middle">${diagramLabel(name, 20)}</text>`;
        if (isPort) {
          sub = `<text class="protocolNodeDomain" x="${cx}" y="${round1(y + 15)}" text-anchor="middle">Port</text><text class="protocolNodeTitle" x="${cx}" y="${round1(y + 31)}" text-anchor="middle">${diagramLabel(name, 20)}</text>`;
        } else if (dot > 0 && dot < name.length - 1) {
          sub = `<text class="protocolNodeDomain" x="${cx}" y="${round1(y + 15)}" text-anchor="middle">${diagramLabel(name.slice(0, dot), 18)}</text><text class="protocolNodeTitle" x="${cx}" y="${round1(y + 31)}" text-anchor="middle">${diagramLabel(name.slice(dot + 1), 20)}</text>`;
        }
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
      const seqEdgeCls: Record<string, string> = {
        port: " protocolEdgePort",
        fact: " protocolEdgeFact",
      };
      const seqHeadCls: Record<string, string> = {
        port: " protocolEdgeHeadPort",
        fact: " protocolEdgeHeadReturn",
      };
      const edgeCls = seqEdgeCls[m.kind] ?? "";
      const headCls = seqHeadCls[m.kind] ?? "";
      const numbered = `${idx + 1}. ${m.label}`;
      const details = escapeHtml(`${m.from} → ${m.to}: ${m.label}`);
      if (fi === ti) {
        const d = `M ${x1} ${y - 8} H ${round1(x1 + 36)} V ${y + 10} H ${round1(x1 + 2)}`;
        const head = arrowHeadPoints(x1 + 2, y + 10, x1 + 36, y + 10, 6.5);
        return `<g><title>${escapeHtml(`${numbered} (${m.from})`)}</title><path class="edgeHitTarget" data-graph-edge data-edge-from="${fi}" data-edge-to="${ti}" data-edge-details="${details}" d="${d}" fill="none" /><path class="protocolEdge protocolEdgeSelf" d="${d}" fill="none" /><polygon class="protocolEdgeHead protocolEdgeHeadSelf" points="${head}" /><g data-graph-edge-label data-edge-from="${fi}" data-edge-to="${ti}">${renderEdgeLabelPill(x1 + 54, y - 10, numbered, undefined, 24)}</g></g>`;
      }
      const dir = x2 > x1 ? 1 : -1;
      const tipX = round1(x2 - dir * 3);
      const d = `M ${x1} ${y} L ${tipX} ${y}`;
      const head = arrowHeadPoints(tipX, y, x1, y, 6.5);
      const midX = round1((x1 + x2) / 2);
      return `<g><title>${escapeHtml(`${numbered}: ${m.from} → ${m.to}`)}</title><path class="edgeHitTarget" data-graph-edge data-edge-from="${fi}" data-edge-to="${ti}" data-edge-details="${details}" d="${d}" fill="none" /><path class="protocolEdge${edgeCls}" d="${d}" fill="none" /><polygon class="protocolEdgeHead${headCls}" points="${head}" /><g data-graph-edge-label data-edge-from="${fi}" data-edge-to="${ti}">${renderEdgeLabelPill(midX, y - 13, numbered, undefined, 28)}</g></g>`;
    })
    .join("");

  const legend: DiagramLegendItem[] = [{ kind: "request", label: "Message" }];
  if (visibleMsgs.some((m) => m.kind === "port")) {
    legend.push({ kind: "port", label: "Port" });
  }
  if (visibleMsgs.some((m) => m.kind === "fact")) {
    legend.push({ kind: "fact", label: "Fact" });
  }
  const svg = `<svg class="protocolSvg" data-interactive-graph data-layout-engine="sequence" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${lifelines}${arrows}</svg>`;
  const frame = wrapDiagramFrame(
    title,
    `seq:${key}`,
    svg,
    `Sequence · ${participants.length} lifelines · ${visibleMsgs.length} msgs`,
    legend,
    { showLabelToggle: true },
  );
  return `<details class="protocolMachine"><summary class="protocolMachineName" data-focus-key="seq:${escapeHtml(key)}">${escapeHtml(title)}</summary>${frame}</details>`;
}
