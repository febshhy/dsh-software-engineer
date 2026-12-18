import type { ContextExample, UiProtocolBlock } from "./core.js";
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

export type ProtocolStepKind = "node" | "input" | "transition" | "error" | "effect" | "port" | "return" | "view" | "sub";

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

const MAX_PROTOCOL_PARSE_CHARS = 65_536;
const PORT_IDENT = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;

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

function bareName(value: string): string {
  return value.replace(/(?: \([^()]*\))+$/, "").trim();
}

function isKnownName(value: string): boolean {
  return Boolean(value) && !/^\?+$/.test(value);
}

/** Scan a single protocol line into arrow-separated segments (`->` or `→`), respecting `()` and `[]`. */
function scanArrowSegments(trimmed: string): string[] {
  let start = 0;
  if (trimmed.startsWith("→")) {
    start = 1;
  } else if (trimmed.startsWith("->")) {
    start = 2;
  }
  while (start < trimmed.length && /\s/.test(trimmed[start]!)) start++;

  const segments: string[] = [];
  let segStart = start;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let pos = start; pos < trimmed.length; pos++) {
    const ch = trimmed[pos]!;
    if (ch === "(") {
      parenDepth++;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth--;
    } else if (ch === "[") {
      bracketDepth++;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth--;
    } else if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === "→") {
        const part = trimmed.slice(segStart, pos).trim();
        if (part) segments.push(part);
        segStart = pos + 1;
      } else if (ch === "-" && trimmed[pos + 1] === ">") {
        const part = trimmed.slice(segStart, pos).trim();
        if (part) segments.push(part);
        pos++;
        segStart = pos + 1;
      }
    }
  }

  const tail = trimmed.slice(segStart).trim();
  if (tail) segments.push(tail);
  return segments;
}

/** Lex a single Message Protocol line into typed tokens. */
export function lexProtocolLine(line: string): readonly ProtocolToken[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  const tokens: ProtocolToken[] = [];
  for (const segment of scanArrowSegments(trimmed)) {
    let label = segment;
    const address = /^\[([\w.-]+\.[\w.-]+)\]\s*(.*)$/.exec(label);
    if (address) {
      tokens.push({ kind: "address", name: address[1]! });
      label = address[2]!.trim();
    }
    if (!label) continue;
    const fx = /^Fx(?:\(([^)]+)\))?\s*:/.exec(label);
    if (/^State\s*:/.test(label)) {
      tokens.push({ kind: "state", raw: label, value: bareName(label.replace(/^State\s*:\s*/, "")) });
    } else if (/^(In|Query)\s*:/.test(label)) {
      tokens.push({ kind: "input", raw: label, trigger: label.replace(/^(In|Query)\s*:\s*/, "").trim() });
    } else if (/^Err\s*:/.test(label)) {
      tokens.push({ kind: "error", raw: label, message: label.replace(/^Err\s*:\s*/, "") });
    } else if (fx) {
      tokens.push({ kind: "effect", raw: label, ...(fx[1] ? { key: fx[1] } : {}) });
    } else if (/^(View|Sub)\s*:/.test(label)) {
      tokens.push({ kind: label.startsWith("View") ? "view" : "sub", raw: label });
    } else {
      const bare = bareName(label);
      if (PORT_IDENT.test(bare)) {
        tokens.push({ kind: "port", raw: label });
      } else if (isKnownName(bare) && !label.startsWith("[")) {
        tokens.push({ kind: "plain", raw: label, name: bare });
      } else {
        tokens.push({ kind: "return", raw: label });
      }
    }
  }
  return tokens;
}

export function parseMessageProtocol(text: string): ParsedProtocol {
  if (!text || text.length > MAX_PROTOCOL_PARSE_CHARS) {
    return { subsystems: [], steps: [] };
  }
  const subsystems = new Map<string, MutableSubsystem>();
  const steps: ProtocolStep[] = [];
  // A child attaches to the tail of an inline chain, not its first address.
  const stack: { indent: number; depth: number; subsystem: MutableSubsystem; trigger: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    const parent = stack.at(-1);
    let depth = parent?.depth ?? 0;
    let sub = parent?.subsystem;
    let trigger = parent?.trigger ?? "";
    const tokens = lexProtocolLine(line);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.kind === "address") {
        sub = getOrCreateSubsystem(subsystems, token.name);
        trigger = "";
        steps.push({ depth: depth++, subsystem: sub.name, kind: "node", label: `[${sub.name}]` });
        continue;
      }
      if (!sub) continue;
      if (token.kind === "state") {
        if (isKnownName(token.value)) addUnique(sub.states, token.value);
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: "transition" });
      } else if (token.kind === "input") {
        // Unlike state annotations, input qualifiers distinguish different edges.
        trigger = token.trigger;
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: "input" });
      } else if (token.kind === "error") {
        addUnique(sub.errors, token.message);
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: "error" });
      } else if (token.kind === "effect") {
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: "effect", ...(token.key ? { key: token.key } : {}) });
      } else if (token.kind === "view" || token.kind === "sub") {
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: token.kind });
      } else if (token.kind === "plain" && tokens[i + 1]?.kind === "plain") {
        while (i + 1 < tokens.length && tokens[i]!.kind === "plain" && tokens[i + 1]!.kind === "plain") {
          const fromTok = tokens[i] as Extract<ProtocolToken, { kind: "plain" }>;
          const toTok = tokens[i + 1] as Extract<ProtocolToken, { kind: "plain" }>;
          addUnique(sub.states, fromTok.name);
          addUnique(sub.states, toTok.name);
          sub.transitions.push({ from: fromTok.name, to: toTok.name, ...(trigger ? { trigger } : {}) });
          steps.push({
            depth: depth++,
            subsystem: sub.name,
            kind: "transition",
            from: fromTok.name,
            to: toTok.name,
            label: `${fromTok.raw} → ${toTok.raw}`,
          });
          i++;
        }
      } else {
        steps.push({ depth: depth++, subsystem: sub.name, label: token.raw, kind: token.kind === "port" ? "port" : "return" });
      }
    }
    if (sub) stack.push({ indent, depth, subsystem: sub, trigger });
  }
  return { subsystems: [...subsystems.values()], steps };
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
    const back = to < from;
    const edgeMod = loop ? " protocolEdgeSelf" : back ? " protocolEdgeBack" : "";
    const headMod = loop ? " protocolEdgeHeadSelf" : back ? " protocolEdgeHeadBack" : "";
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
    paths.push(`<g><title>${escapeHtml(description)}</title><path class="protocolEdge${edgeMod}" d="${path}" fill="none" stroke-linejoin="round" /><polygon class="protocolEdgeHead${headMod}" points="${head}" /></g>`);
    if (trigger) {
      labels.push(`<text x="${(x1 + x2) / 2}" y="${track + (lane > 0 ? 15 : -6)}" text-anchor="middle">${diagramLabel(trigger)}</text>`);
    }
  }
  const nodes = sub.states.map((state, i) => {
    const x = centers[i]!;
    const w = widths[i]!;
    return `<g class="protocolSvgNode"><title>${escapeHtml(state)}</title><rect x="${x - w / 2}" y="${cy - 15}" width="${w}" height="30" rx="15" /><text x="${x}" y="${cy + 4}" text-anchor="middle">${diagramLabel(state)}</text></g>`;
  });
  return `<div class="protocolSvgWrap" tabindex="0" data-scroll-key="svg:${escapeHtml(title)}" role="group" aria-label="${escapeHtml(title)}"><svg class="protocolSvg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${paths.join("")}<g class="protocolSvgNode">${labels.join("")}</g>${nodes.join("")}</svg></div>`;
}

// Only nested calls imply communication. Adjacent top-level traces are independent.
function renderSequenceDiagram(key: string, steps: readonly ProtocolStep[], title: string, domains?: string, objects?: string): string {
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
      const label = step.kind === "port" ? target :
        (next?.kind === "input" && next.subsystem === target ? next.label : step.label);
      rows.push({ from: parent, to: target, label });
    } else if (step.kind === "return" && stack.at(-1)?.name !== target) {
      rows.push({ from: stack.at(-1)?.name ?? target, to: target, label: step.label });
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
  const graph = (name: string | undefined, transitions: ProtocolTransition[]) => {
    if (!name || !transitions.length) return "";
    const states = [...new Set(transitions.flatMap(edge => [edge.from, edge.to]))];
    const svg = renderStateDiagramSvg({ name, states, transitions, errors: [] }, name);
    return `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="${name === domains ? "domains" : "objects"}:${key}">${escapeHtml(name)}</summary>${svg}</details>`;
  };
  const domainLinks = links.map(({ from, to }) => ({ from: from.split(".")[0]!, to: to.split(".")[0]! }))
    .filter(edge => edge.from !== edge.to);
  return graph(domains, domainLinks) + graph(objects, links) + `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="sequence:${key}">${escapeHtml(title)}</summary><div class="protocolSvgWrap" tabindex="0" data-scroll-key="seq:${key}" role="group" aria-label="${escapeHtml(title)}"><svg class="protocolSvg" role="img" aria-label="${escapeHtml(title)}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${heads}${messages}</svg></div></details>`;
}

// Context is evidence, not a design. Parse examples independently so an input or
// effect can never leak from one requirement into another object's transitions.
export function renderContextMachines(examples: readonly ContextExample[], msg: MsgFn): string {
  const scopes = new Map<string, MutableSubsystem>();
  const notes = new Map<string, Set<string>>();
  const sequences: string[] = [];
  let budget = 256;
  for (const { id, acceptance } of examples) {
    for (const [index, text] of [...new Set(acceptance)].entries()) {
      const parsed = parseMessageProtocol(text);
      budget -= parsed.steps.length;
      if (budget < 0) return `<p class="graphHint">${escapeHtml(msg("protocolFallback"))}</p>`;
      const title = `${msg("sequenceDiagram")} · ${id} #${index + 1}`;
      sequences.push(renderSequenceDiagram(`context:${escapeHtml(id)}:${index}`, parsed.steps, title));
      for (const sub of parsed.subsystems) {
        const scope = getOrCreateSubsystem(scopes, sub.name);
        for (const state of sub.states) addUnique(scope.states, state);
        scope.transitions.push(...sub.transitions);
        const labels = notes.get(sub.name) ?? new Set<string>();
        const trace = parsed.steps.filter(s => s.subsystem === sub.name && s.kind !== "node")
          .map(s => s.label).join(" → ");
        if (trace) labels.add(`${id} · ${trace}`);
        notes.set(sub.name, labels);
      }
    }
  }
  const domains = new Map<string, string[]>();
  const heading = msg("contextExamples");
  for (const scope of scopes.values()) {
    if (!notes.get(scope.name)?.size) continue;
    const split = scope.name.indexOf(".");
    const domain = scope.name.slice(0, split);
    const object = scope.name.slice(split + 1);
    const cards = domains.get(domain) ?? [];
    const traces = [...notes.get(scope.name)!].map(note => `<li>${escapeHtml(note)}</li>`).join("");
    const svg = renderStateDiagramSvg(scope, `${heading} · ${scope.name}`);
    cards.push(`<div class="protocolMachine"><div class="protocolMachineName">${escapeHtml(object)}</div>${svg}<ul class="contextTraces">${traces}</ul></div>`);
    domains.set(domain, cards);
  }
  if (!domains.size) return "";
  const groups = [...domains].map(([name, cards]) => `<section class="protocolMachines"><strong class="sectionTitle">${escapeHtml(name)}</strong>${cards.join("")}</section>`);
  return `<div class="protocolList"><span class="graphHint">${escapeHtml(heading)}</span>${groups.join("")}${sequences.join("")}</div>`;
}

function renderSubsystemCard(sub: ParsedSubsystem, key: string): string {
  const diagramHtml = renderStateDiagramSvg(sub);
  const errorsHtml = sub.errors.length > 0
    ? `<div class="protocolErrors">${sub.errors.map((e) => `<span class="badge badgeDanger">Err: ${escapeHtml(e)}</span>`).join("")}</div>`
    : "";
  return `<details open class="protocolMachine"><summary class="protocolMachineName" data-focus-key="machine:${key}:${escapeHtml(sub.name)}">${escapeHtml(sub.name)}</summary>${diagramHtml}${errorsHtml}</details>`;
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
    const key = escapeHtml(JSON.stringify([block.sourcePath, block.label]));
    // Match the observer's input budget even for externally supplied snapshots.
    // Never draw a partial graph: missing edges could imply a different protocol.
    const limit = block.sourcePath.endsWith(".impl") ? 16_384 : 4_000;
    const parsed = block.text.length <= limit ? parseMessageProtocol(block.text) : undefined;
    if (!parsed?.subsystems.length || parsed.steps.length > 256) {
      const source = block.text.length > limit ? block.sourcePath : block.text;
      return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary" data-focus-key="protocol:${key}">${escapeHtml(block.label)}</summary><div class="protocolBody"><p>${escapeHtml(msg("protocolFallback"))}</p><pre class="protocolFlow">${escapeHtml(source)}</pre><button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div></details>`;
    }
    const transitionCount = parsed.subsystems.reduce((sum, s) => sum + s.transitions.length, 0);
    const machines = parsed.subsystems.filter(s => s.states.length || s.errors.length);
    const machinesHtml = machines.length > 0
      ? `<div class="protocolMachines">${machines.map(sub => renderSubsystemCard(sub, key)).join("")}</div>`
      : "";
    const flowHtml = parsed.steps.length > 0
      ? `<details><summary data-focus-key="trace:${key}">${escapeHtml(msg("protocolTrace"))}</summary><ul class="protocolFlow">${parsed.steps.map(renderProtocolStep).join("")}</ul></details>`
      : "";
    const meta = msg("protocolMeta", { subsystems: parsed.subsystems.length, transitions: transitionCount });
    return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary" data-focus-key="protocol:${key}"><span class="protocolTitle">${escapeHtml(block.label)}</span><span class="sectionMeta">${escapeHtml(meta)}</span></summary><div class="protocolBody"><div class="protocolSourceRow"><code class="artifactPath" title="${escapeHtml(block.sourcePath)}">${escapeHtml(block.sourcePath)}</code><button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div>${machinesHtml}${renderSequenceDiagram(key, parsed.steps, msg("sequenceDiagram"), msg("domainLinks"), msg("objectLinks"))}${flowHtml}</div></details>`;
  }).join("");
  return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-protocol-title"><div class="sectionHeader"><h3 id="${prefix}-protocol-title" class="sectionTitle">${escapeHtml(msg("protocolVisualizer"))}</h3><span class="sectionMeta">${protocols.length}</span></div><p class="graphHint">${escapeHtml(msg("protocolHint"))}</p><div class="protocolList">${items}</div></section>`;
}
