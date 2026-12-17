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
    const depth = Math.min(6, Math.floor(indent / 2));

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
          } else if (i + 1 < segments.length && !segments[i + 1]!.startsWith("Err:") && !segments[i + 1]!.startsWith("Fx")) {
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

function renderStateDiagramSvg(sub: ParsedSubsystem): string {
  if (sub.states.length === 0) return "";
  const nodeW = 108;
  const nodeH = 26;
  const gapX = 28;
  const padX = 8;
  const topPad = 20;
  const botPad = 12;
  const totalW = padX * 2 + sub.states.length * nodeW + Math.max(0, sub.states.length - 1) * gapX;
  const totalH = topPad + nodeH + botPad;
  const idxByState = new Map<string, number>();
  sub.states.forEach((s, i) => idxByState.set(s, i));

  const xOf = (i: number) => padX + i * (nodeW + gapX);
  const cy = topPad + nodeH / 2;

  const seenEdges = new Set<string>();
  const edges: string[] = [];
  for (const t of sub.transitions) {
    const fi = idxByState.get(t.from);
    const ti = idxByState.get(t.to);
    if (fi === undefined || ti === undefined) continue;
    const key = `${fi}->${ti}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    if (fi === ti) {
      const cx = xOf(fi) + nodeW / 2;
      edges.push(`<path class="protocolEdge protocolEdgeSelf" d="M ${cx - 10} ${topPad} C ${cx - 14} 4, ${cx + 14} 4, ${cx + 10} ${topPad}" fill="none" />`);
    } else if (ti === fi + 1) {
      const x1 = xOf(fi) + nodeW;
      const x2 = xOf(ti);
      edges.push(`<path class="protocolEdge" d="M ${x1} ${cy} L ${x2 - 4} ${cy}" fill="none" /><polygon class="protocolEdgeHead" points="${x2},${cy} ${x2 - 5},${cy - 3} ${x2 - 5},${cy + 3}" />`);
    } else {
      const x1 = xOf(fi) + nodeW / 2;
      const x2 = xOf(ti) + nodeW / 2;
      const arcY = ti > fi ? 5 : totalH - 3;
      const yAnchor = ti > fi ? topPad : topPad + nodeH;
      edges.push(`<path class="protocolEdge" d="M ${x1} ${yAnchor} Q ${(x1 + x2) / 2} ${arcY}, ${x2} ${yAnchor}" fill="none" />`);
    }
  }

  const nodes = sub.states.map((state, i) => {
    const x = xOf(i);
    const label = state.length > 14 ? `${state.slice(0, 13)}…` : state;
    return `<g class="protocolSvgNode"><rect x="${x}" y="${topPad}" width="${nodeW}" height="${nodeH}" rx="13" /><text x="${x + nodeW / 2}" y="${cy + 4}" text-anchor="middle">${escapeHtml(label)}</text></g>`;
  }).join("");

  return `<div class="protocolSvgWrap"><svg class="protocolSvg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" role="img" aria-label="${escapeHtml(sub.name)} state diagram">${edges.join("")}${nodes}</svg></div>`;
}

function renderSubsystemCard(sub: ParsedSubsystem): string {
  const diagramHtml = renderStateDiagramSvg(sub);
  const errorsHtml = sub.errors.length > 0
    ? `<div class="protocolErrors">${sub.errors.map((e) => `<span class="badge badgeDanger">Err: ${escapeHtml(e)}</span>`).join("")}</div>`
    : "";
  return `<div class="protocolMachine"><div class="protocolMachineName">${escapeHtml(sub.name)}</div>${diagramHtml}${errorsHtml}</div>`;
}

function renderProtocolStep(step: ProtocolStep): string {
  const indentPx = step.depth * 14;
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
    const parsed = parseMessageProtocol(block.text);
    const transitionCount = parsed.subsystems.reduce((sum, s) => sum + s.transitions.length, 0);
    const machinesHtml = parsed.subsystems.length > 0
      ? `<div class="protocolMachines">${parsed.subsystems.map(renderSubsystemCard).join("")}</div>`
      : "";
    const flowHtml = parsed.steps.length > 0
      ? `<ul class="protocolFlow">${parsed.steps.map(renderProtocolStep).join("")}</ul>`
      : "";
    const meta = msg("protocolMeta", { subsystems: parsed.subsystems.length, transitions: transitionCount });
    return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary"><span class="protocolTitle">${escapeHtml(block.label)}</span><span class="sectionMeta">${escapeHtml(meta)}</span></summary><div class="protocolBody"><div class="protocolSourceRow"><code class="artifactPath" title="${escapeHtml(block.sourcePath)}">${escapeHtml(block.sourcePath)}</code><button type="button" class="linkButton" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div>${machinesHtml}${flowHtml}</div></details>`;
  }).join("");
  return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-protocol-title"><div class="sectionHeader"><h3 id="${prefix}-protocol-title" class="sectionTitle">${escapeHtml(msg("protocolVisualizer"))}</h3><span class="sectionMeta">${protocols.length}</span></div><p class="graphHint">${escapeHtml(msg("protocolHint"))}</p><div class="protocolList">${items}</div></section>`;
}
