import type { UiProtocolBlock } from "./core.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";

// Pure declarative Message Protocol state-machine parser & renderer (Zero DOM, Zero I/O).

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

export interface ProtocolTransition {
  readonly from: string;
  readonly to: string;
  readonly trigger?: string;
}

export interface ParsedSubsystem {
  readonly name: string;
  readonly states: readonly string[];
  readonly transitions: readonly ProtocolTransition[];
  readonly errors: readonly string[];
}

export type ProtocolStepKind = "node" | "input" | "transition" | "error" | "effect" | "port" | "view" | "sub";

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

export function parseMessageProtocol(text: string): ParsedProtocol {
  const subsystems = new Map<string, MutableSubsystem>();
  const steps: ProtocolStep[] = [];
  const scopeStack: Array<{ depth: number; subsystem: string; trigger?: string }> = [];

  const currentScope = () => scopeStack[scopeStack.length - 1];

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    const indentMatch = rawLine.match(/^(\s*)/);
    const indent = indentMatch?.[1]?.length ?? 0;
    const depth = Math.floor(indent / 2);

    while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1]!.depth > depth) {
      scopeStack.pop();
    }

    const cleaned = rawLine.trim().replace(/^→\s*/, "");
    if (!cleaned) continue;

    // 1. Subsystem boundary: [Subsystem.Node] ...
    const nodeMatch = cleaned.match(/^\[([A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+)\](.*)$/);
    if (nodeMatch) {
      const subName = nodeMatch[1]!;
      const rest = (nodeMatch[2] ?? "").trim();
      const sub = getOrCreateSubsystem(subsystems, subName);
      if (currentScope()?.depth === depth) scopeStack.pop();
      scopeStack.push({ depth, subsystem: subName });
      steps.push({ depth, kind: "node", subsystem: subName, label: `[${subName}]` });

      if (rest) {
        const stateMatch = rest.match(/^State:\s*(.+)$/);
        if (stateMatch) {
          addUnique(sub.states, stateMatch[1]!);
          steps.push({ depth: depth + 1, kind: "transition", subsystem: subName, label: `State: ${stateMatch[1]!.trim()}` });
          continue;
        }
        // Inline chain like: In: Submit -> Err: EmptyOrder  OR  In: Reserve -> Available -> Reserved
        const segments = rest.split(/\s*->\s*/).map((s) => s.trim()).filter(Boolean);
        let activeTrigger: string | undefined;
        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i]!;
          if (seg.startsWith("In:") || seg.startsWith("Query:")) {
            activeTrigger = seg.replace(/^(?:In|Query):\s*/, "").trim();
            scopeStack[scopeStack.length - 1]!.trigger = activeTrigger;
            steps.push({ depth: depth + 1, kind: "input", subsystem: subName, label: seg });
          } else if (seg.startsWith("Err:")) {
            const reason = seg.replace(/^Err:\s*/, "").trim();
            addUnique(sub.errors, reason);
            steps.push({ depth: depth + 1, kind: "error", subsystem: subName, label: seg });
          } else if (!rest.startsWith("Query:") && i + 1 < segments.length && !segments[i + 1]!.startsWith("Err:") && !segments[i + 1]!.startsWith("Fx")) {
            const from = seg;
            const to = segments[i + 1]!;
            addUnique(sub.states, from);
            addUnique(sub.states, to);
            sub.transitions.push({ from, to, ...(activeTrigger ? { trigger: activeTrigger } : {}) });
            steps.push({ depth: depth + 1, kind: "transition", subsystem: subName, from, to, label: `${from} → ${to}` });
            i += 1;
          } else {
            steps.push({ depth: depth + 1, kind: "port", subsystem: subName, label: seg });
          }
        }
      }
      continue;
    }

    const activeSubName = currentScope()?.subsystem;
    const activeSub = activeSubName ? getOrCreateSubsystem(subsystems, activeSubName) : undefined;

    // 2. View / Sub
    if (cleaned.startsWith("View:")) {
      steps.push({ depth, kind: "view", ...(activeSubName ? { subsystem: activeSubName } : {}), label: cleaned });
      continue;
    }
    if (cleaned.startsWith("Sub:")) {
      steps.push({ depth, kind: "sub", ...(activeSubName ? { subsystem: activeSubName } : {}), label: cleaned });
      continue;
    }

    // 3. In: Request | Fact
    if (cleaned.startsWith("In:") || cleaned.startsWith("Query:")) {
      const trigger = cleaned.replace(/^(?:In|Query):\s*/, "").trim();
      if (currentScope()) currentScope()!.trigger = trigger;
      steps.push({ depth, kind: "input", ...(activeSubName ? { subsystem: activeSubName } : {}), label: cleaned });
      continue;
    }

    // 4. Err: Reason
    if (cleaned.startsWith("Err:")) {
      const reason = cleaned.replace(/^Err:\s*/, "").trim();
      if (activeSub) addUnique(activeSub.errors, reason);
      steps.push({ depth, kind: "error", ...(activeSubName ? { subsystem: activeSubName } : {}), label: cleaned });
      continue;
    }

    // 5. Fx(key?): Intent [-> port | [Other.Node] ...]
    const fxMatch = cleaned.match(/^Fx(?:\(([^)]+)\))?:\s*(.+)$/);
    if (fxMatch) {
      const key = fxMatch[1]?.trim();
      const body = fxMatch[2]!.trim();
      const parts = body.split(/\s*->\s*/).map((s) => s.trim()).filter(Boolean);
      const intent = parts[0] ?? body;
      steps.push({
        depth,
        kind: "effect",
        ...(activeSubName ? { subsystem: activeSubName } : {}),
        ...(key ? { key } : {}),
        label: key ? `Fx(${key}): ${intent}` : `Fx: ${intent}`,
      });
      for (let i = 1; i < parts.length; i += 1) {
        const hop = parts[i]!;
        const hopNode = hop.match(/^\[([A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+)\](.*)$/);
        if (hopNode) {
          const targetName = hopNode[1]!;
          const targetSub = getOrCreateSubsystem(subsystems, targetName);
          scopeStack.push({ depth: depth + 1, subsystem: targetName });
          const hopRest = (hopNode[2] ?? "").trim();
          steps.push({ depth: depth + 1, kind: "node", subsystem: targetName, label: `[${targetName}]${hopRest ? ` ${hopRest}` : ""}` });
          if (i + 2 < parts.length && !parts[i + 1]!.startsWith("Err:")) {
            const from = parts[i + 1]!;
            const to = parts[i + 2]!;
            addUnique(targetSub.states, from);
            addUnique(targetSub.states, to);
            targetSub.transitions.push({ from, to, ...(hopRest ? { trigger: hopRest.replace(/^In:\s*/, "") } : {}) });
            steps.push({ depth: depth + 2, kind: "transition", subsystem: targetName, from, to, label: `${from} → ${to}` });
            i += 2;
          }
        } else {
          steps.push({ depth: depth + 1, kind: "port", ...(activeSubName ? { subsystem: activeSubName } : {}), label: hop });
        }
      }
      continue;
    }

    // 6. State transition: S -> S'
    const transMatch = cleaned.match(/^([^->]+?)\s*->\s*(.+)$/);
    if (transMatch) {
      const from = transMatch[1]!.trim();
      const to = transMatch[2]!.trim();
      if (activeSub) {
        addUnique(activeSub.states, from);
        addUnique(activeSub.states, to);
        activeSub.transitions.push({
          from,
          to,
          ...(currentScope()?.trigger ? { trigger: currentScope()!.trigger! } : {}),
        });
      }
      steps.push({
        depth,
        kind: "transition",
        ...(activeSubName ? { subsystem: activeSubName } : {}),
        from,
        to,
        label: `${from} → ${to}`,
      });
      continue;
    }

    // 7. Leaf port / adapter call
    steps.push({ depth, kind: "port", ...(activeSubName ? { subsystem: activeSubName } : {}), label: cleaned });
  }

  return {
    subsystems: [...subsystems.values()],
    steps,
  };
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

function textWidth(value: string): number {
  const columns = Array.from(value).reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? 2 : 1), 0);
  return Math.min(26, columns) * 8 + 24;
}

function renderStateDiagramSvg(sub: ParsedSubsystem, title = `${sub.name} state diagram`): string {
  if (!sub.states.length) return "";
  const indices = new Map(sub.states.map((state, i) => [state, i]));
  const widths = sub.states.map((state) => Math.max(108, textWidth(state)));
  const gaps = sub.states.map(() => 36);
  const seen = new Set<string>();
  const straight = new Set<number>();
  const edges: { from: number; to: number; trigger: string; lane: number }[] = [];
  let above = 0;
  let below = 0;
  for (const transition of sub.transitions) {
    const from = indices.get(transition.from);
    const to = indices.get(transition.to);
    if (from === undefined || to === undefined) continue;
    const trigger = transition.trigger ?? "";
    const key = JSON.stringify([from, to, trigger]);
    if (seen.has(key)) continue;
    seen.add(key);
    // Keep the first forward chain inline; separate branches and returns vertically.
    let lane = 0;
    if (to === from + 1 && !straight.has(from)) {
      straight.add(from);
      gaps[from] = Math.max(36, textWidth(trigger));
    } else if (to < from) {
      lane = ++below;
    } else {
      lane = -(++above);
      if (from === to) widths[from] = Math.max(widths[from]!, textWidth(trigger));
    }
    edges.push({ from, to, trigger, lane });
  }

  let cursor = 8;
  const centers = widths.map((width, i) => {
    const center = cursor + width / 2;
    cursor += width + gaps[i]!;
    return center;
  });
  const width = cursor - gaps[gaps.length - 1]! + 8;
  const cy = 36 + above * 32;
  const height = cy + 36 + below * 32;
  const paths: string[] = [];
  const labels: string[] = [];
  for (const { from, to, trigger, lane } of edges) {
    const loop = from === to;
    const direction = Math.sign(lane);
    const x1 = centers[from]! + (lane ? -18 : widths[from]! / 2);
    const x2 = centers[to]! + (lane ? 18 : -widths[to]! / 2);
    const y = cy + direction * 15;
    const track = y + lane * 32;
    const path = lane ? `M ${x1} ${y} V ${track} H ${x2} V ${y + direction * 6}` : `M ${x1} ${cy} H ${x2 - 6}`;
    const head = lane
      ? `${x2},${y} ${x2 - 4},${y + direction * 7} ${x2 + 4},${y + direction * 7}`
      : `${x2},${cy} ${x2 - 7},${cy - 4} ${x2 - 7},${cy + 4}`;
    const description = `${sub.states[from]} → ${sub.states[to]}${trigger ? `: ${trigger}` : ""}`;
    paths.push(`<g><title>${escapeHtml(description)}</title><path class="protocolEdge${loop ? " protocolEdgeSelf" : ""}" d="${path}" fill="none" stroke-linejoin="round" /><polygon class="protocolEdgeHead" points="${head}" /></g>`);
    if (trigger) {
      labels.push(`<text x="${(x1 + x2) / 2}" y="${track + (lane > 0 ? 15 : -6)}" text-anchor="middle">${diagramLabel(trigger)}</text>`);
    }
  }
  const nodes = sub.states.map((state, i) => {
    const x = centers[i]!;
    const w = widths[i]!;
    return `<g class="protocolSvgNode"><title>${escapeHtml(state)}</title><rect x="${x - w / 2}" y="${cy - 15}" width="${w}" height="30" rx="15" /><text x="${x}" y="${cy + 4}" text-anchor="middle">${diagramLabel(state)}</text></g>`;
  });
  return `<div class="protocolSvgWrap"><svg class="protocolSvg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${paths.join("")}<g class="protocolSvgNode">${labels.join("")}</g>${nodes.join("")}</svg></div>`;
}

// Only nested calls imply communication. Adjacent top-level traces are independent.
function renderSequenceDiagram(steps: readonly ProtocolStep[], title: string, domains: string, objects: string): string {
  const links: ProtocolTransition[] = [];
  const lanes = new Map<string, number>();
  const stack: { depth: number; name: string; owner: string }[] = [];
  const rows: { from: string; to: string; label: string }[] = [];
  for (const [i, step] of steps.entries()) {
    if (!step.subsystem) continue;
    while (stack.length && stack.at(-1)!.depth >= step.depth) stack.pop();
    const target = step.kind === "port" ? step.label : step.subsystem;
    if (!lanes.has(target)) lanes.set(target, lanes.size);
    if (step.kind === "node" || step.kind === "port") {
      const parent = stack.at(-1)?.name;
      const owner = stack.at(-1)?.owner;
      if (owner && step.kind === "node" && owner !== target) links.push({ from: owner, to: target });
      stack.push({ depth: step.depth, name: target, owner: step.subsystem });
      if (!parent) continue;
      const next = steps[i + 1];
      const inline = step.label.slice(target.length + 2).trim();
      const label = step.kind === "port" ? target : inline ||
        (next?.kind === "input" && next.subsystem === target ? next.label : step.label);
      rows.push({ from: parent, to: target, label });
    } else if (!(step.kind === "input" && steps[i - 1]?.kind === "node" && stack.length > 1)) {
      rows.push({ from: target, to: target, label: step.label });
    }
  }
  if (!rows.length) return "";
  const pitch = 204;
  const width = pitch * lanes.size;
  const height = 58 + rows.length * 50;
  const x = (name: string) => (lanes.get(name)! + 0.5) * pitch;
  const note = (cx: number, y: number, label: string) => {
    return `<g class="protocolSvgNode"><title>${escapeHtml(label)}</title><rect x="${cx - 92}" y="${y}" width="184" height="26" rx="6"/><text text-anchor="middle" x="${cx}" y="${y + 17}">${diagramLabel(label, 23)}</text></g>`;
  };
  const heads = [...lanes.keys()].map(name =>
    `<path class="protocolEdge" stroke-dasharray="4 4" d="M${x(name)} 32 V${height}"/>${note(x(name), 6, name)}`
  ).join("");
  const messages = rows.map(({ from, to, label }, i) => {
    const a = x(from);
    const b = x(to);
    const y = 48 + i * 50;
    if (a === b) return note(a, y, label);
    const back = b + Math.sign(a - b) * 8;
    return `${note((a + b) / 2, y, label)}<path class="protocolEdge" d="M${a} ${y + 34} H${b}"/><polygon class="protocolEdgeHead" points="${b},${y + 34} ${back},${y + 29} ${back},${y + 39}"/>`;
  }).join("");
  const graph = (name: string, transitions: ProtocolTransition[]) => {
    if (!transitions.length) return "";
    const states = [...new Set(transitions.flatMap(edge => [edge.from, edge.to]))];
    const svg = renderStateDiagramSvg({ name, states, transitions, errors: [] }, name);
    return `<div class="protocolMachine"><div class="protocolMachineName">${escapeHtml(name)}</div>${svg}</div>`;
  };
  const domainLinks = links.map(({ from, to }) => ({ from: from.split(".")[0]!, to: to.split(".")[0]! }))
    .filter(edge => edge.from !== edge.to);
  return graph(domains, domainLinks) + graph(objects, links) + `<div class="protocolMachine"><div class="protocolMachineName">${escapeHtml(title)}</div><div class="protocolSvgWrap"><svg class="protocolSvg" role="img" aria-label="${escapeHtml(title)}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${heads}${messages}</svg></div></div>`;
}

function renderSubsystemCard(sub: ParsedSubsystem): string {
  const diagramHtml = renderStateDiagramSvg(sub);
  const errorsHtml = sub.errors.length > 0
    ? `<div class="protocolErrors">${sub.errors.map((e) => `<span class="badge badgeDanger">Err: ${escapeHtml(e)}</span>`).join("")}</div>`
    : "";
  return `<div class="protocolMachine"><div class="protocolMachineName">${escapeHtml(sub.name)}</div>${diagramHtml}${errorsHtml}</div>`;
}

function renderProtocolStep(step: ProtocolStep): string {
  const indentPx = Math.min(6, step.depth) * 14;
  const portMode = step.kind === "port"
    ? /\.\blive\b/.test(step.label)
      ? `<span class="stagePill">LIVE</span>`
      : /\.\bfake\b/.test(step.label)
        ? `<span class="stagePill">FAKE</span>`
        : ""
    : "";
  return `<li class="protocolStep protocolStep-${step.kind}" style="padding-left:${indentPx}px"><span class="protocolStepText">${escapeHtml(step.label)}</span>${portMode}</li>`;
}

export function renderProtocolVisualizer(
  protocols: readonly UiProtocolBlock[],
  msg: MsgFn,
  prefix: string
): string {
  if (protocols.length === 0) return "";
  const items = protocols.map((block, index) => {
    // Match the observer's input budget even for externally supplied snapshots.
    // Never draw a partial graph: missing edges could imply a different protocol.
    const limit = 4_000;
    const parsed = block.text.length <= limit ? parseMessageProtocol(block.text) : undefined;
    if (!parsed?.subsystems.length || parsed.steps.length > 256) {
      const source = block.text.length > limit ? block.sourcePath : block.text;
      return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary">${escapeHtml(block.label)}</summary><div class="protocolBody"><p>${escapeHtml(msg("protocolFallback"))}</p><pre class="protocolFlow">${escapeHtml(source)}</pre><button type="button" class="linkButton" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div></details>`;
    }
    const transitionCount = parsed.subsystems.reduce((sum, s) => sum + s.transitions.length, 0);
    const machines = parsed.subsystems.filter(s => s.states.length || s.errors.length);
    const machinesHtml = machines.length > 0
      ? `<div class="protocolMachines">${machines.map(renderSubsystemCard).join("")}</div>`
      : "";
    const flowHtml = parsed.steps.length > 0
      ? `<details><summary>${escapeHtml(msg("protocolTrace"))}</summary><ul class="protocolFlow">${parsed.steps.map(renderProtocolStep).join("")}</ul></details>`
      : "";
    const meta = msg("protocolMeta", { subsystems: parsed.subsystems.length, transitions: transitionCount });
    return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary"><span class="protocolTitle">${escapeHtml(block.label)}</span><span class="sectionMeta">${escapeHtml(meta)}</span></summary><div class="protocolBody"><div class="protocolSourceRow"><code class="artifactPath" title="${escapeHtml(block.sourcePath)}">${escapeHtml(block.sourcePath)}</code><button type="button" class="linkButton" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div>${machinesHtml}${renderSequenceDiagram(parsed.steps, msg("sequenceDiagram"), msg("domainLinks"), msg("objectLinks"))}${flowHtml}</div></details>`;
  }).join("");
  return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-protocol-title"><div class="sectionHeader"><h3 id="${prefix}-protocol-title" class="sectionTitle">${escapeHtml(msg("protocolVisualizer"))}</h3><span class="sectionMeta">${protocols.length}</span></div><p class="graphHint">${escapeHtml(msg("protocolHint"))}</p><div class="protocolList">${items}</div></section>`;
}
