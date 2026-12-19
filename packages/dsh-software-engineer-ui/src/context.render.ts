import {
  normalizeDomainBehaviourTrace,
  normalizeDomainSideEffectTrace,
  type ContextDomainObject,
  type ContextExample,
} from "./context.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";
import {
  parseMessageProtocol,
  renderSequenceDiagram,
  renderStateDiagramSvg,
  type ParsedSubsystem,
  type ProtocolStep,
  type ProtocolTransition,
} from "./protocol.js";

// Pure .context FSM & sequence diagram renderer (Zero DOM, Zero I/O).

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

interface MutableScope {
  name: string;
  initialState?: string;
  states: string[];
  transitions: ProtocolTransition[];
  errors: string[];
}

function getOrCreateScope(scopes: Map<string, MutableScope>, name: string): MutableScope {
  let scope = scopes.get(name);
  if (!scope) {
    scope = { name, states: [], transitions: [], errors: [] };
    scopes.set(name, scope);
  }
  return scope;
}

function addUniqueState(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

function mergeSubsystems(scopes: Map<string, MutableScope>, subs: readonly ParsedSubsystem[]): void {
  for (const sub of subs) {
    const target = getOrCreateScope(scopes, sub.name);
    if (sub.initialState && !target.initialState) target.initialState = sub.initialState;
    for (const state of sub.states) addUniqueState(target.states, state);
    for (const tr of sub.transitions) {
      if (!target.transitions.some((t) => t.from === tr.from && t.to === tr.to && (t.trigger ?? "") === (tr.trigger ?? ""))) {
        target.transitions.push(tr);
      }
    }
  }
}

// Context is evidence, not a design. Parse examples independently so an input or
// effect can never leak from one requirement into another object's transitions.
export function renderContextMachines(
  examples: readonly ContextExample[],
  msg: MsgFn,
  domainObjects: readonly ContextDomainObject[] = []
): string {
  const scopes = new Map<string, MutableScope>();
  const notes = new Map<string, Set<string>>();
  const sequences: string[] = [];
  let budget = 256;
  const pushSeq = (key: string, steps: readonly ProtocolStep[], title: string): void => {
    const seq = renderSequenceDiagram(key, steps, title);
    if (seq) sequences.push(seq);
  };
  for (const { id, acceptance } of examples) {
    for (const [index, text] of [...new Set(acceptance)].entries()) {
      const parsed = parseMessageProtocol(text);
      if ((budget -= parsed.steps.length) < 0) return `<p class="graphHint">${escapeHtml(msg("protocolFallback"))}</p>`;
      pushSeq(`context:${escapeHtml(id)}:${index}`, parsed.steps, `${msg("sequenceDiagram")} · ${id} #${index + 1}`);
      mergeSubsystems(scopes, parsed.subsystems);
      for (const sub of parsed.subsystems) {
        const labels = notes.get(sub.name) ?? new Set<string>();
        const trace = parsed.steps.filter((s) => s.subsystem === sub.name && s.kind !== "node").map((s) => s.label).join(" → ");
        if (trace) labels.add(`${id} · ${trace}`);
        notes.set(sub.name, labels);
      }
    }
  }
  for (const [objIdx, obj] of domainObjects.entries()) {
    const scopeName = `${obj.domain}.${obj.object}`;
    const scope = getOrCreateScope(scopes, scopeName);
    const labels = notes.get(scopeName) ?? new Set<string>();
    for (const state of obj.states) {
      if (state === "Before" || state === "After") continue;
      if (!scope.initialState) scope.initialState = state;
      addUniqueState(scope.states, state);
    }
    for (const [behIdx, beh] of obj.behaviour.entries()) {
      const parsed = parseMessageProtocol(normalizeDomainBehaviourTrace(scopeName, beh));
      if ((budget -= parsed.steps.length) < 0) return `<p class="graphHint">${escapeHtml(msg("protocolFallback"))}</p>`;
      mergeSubsystems(scopes, parsed.subsystems);
      if (parsed.steps.length) pushSeq(`context-obj:${escapeHtml(scopeName)}:${objIdx}:${behIdx}`, parsed.steps, `${msg("sequenceDiagram")} · ${scopeName}`);
      labels.add(`Behaviour · ${beh}`);
    }
    for (const [fxIdx, fx] of obj.sideEffects.entries()) {
      labels.add(`Fx: ${fx}`);
      const fxTrace = normalizeDomainSideEffectTrace(scopeName, fx);
      if (!fxTrace) continue;
      const parsed = parseMessageProtocol(fxTrace);
      if ((budget -= parsed.steps.length) < 0) return `<p class="graphHint">${escapeHtml(msg("protocolFallback"))}</p>`;
      pushSeq(`context-fx:${escapeHtml(scopeName)}:${objIdx}:${fxIdx}`, parsed.steps, `${msg("sequenceDiagram")} · ${scopeName} Fx`);
    }
    if (labels.size > 0 || scope.states.length > 0) notes.set(scopeName, labels);
  }
  const domains = new Map<string, string[]>();
  const heading = msg("contextExamples");
  for (const scope of scopes.values()) {
    const scopeNotes = notes.get(scope.name);
    if (!scopeNotes?.size && !scope.states.length) continue;
    const split = scope.name.indexOf(".");
    const domain = scope.name.slice(0, split);
    const object = scope.name.slice(split + 1);
    const cards = domains.get(domain) ?? [];
    const traces = [...(scopeNotes ?? [])].map((note) => `<li>${escapeHtml(note)}</li>`).join("");
    const svg = renderStateDiagramSvg(scope, `${heading} · ${scope.name}`);
    cards.push(`<div class="protocolMachine"><div class="protocolMachineName">${escapeHtml(object)}</div>${svg}${traces ? `<ul class="contextTraces">${traces}</ul>` : ""}</div>`);
    domains.set(domain, cards);
  }
  if (!domains.size) return "";
  const domainTone = (name: string): string => {
    let h = 0;
    for (let i = 0; i < name.length; i += 1) h = ((h * 31) + name.charCodeAt(i)) >>> 0;
    return `protocolTone-${h % 4}`;
  };
  const groups = [...domains].map(([name, cards]) => `<section class="protocolMachines"><div class="domainGroupHeader ${domainTone(name)}"><strong class="sectionTitle">${escapeHtml(name)}</strong></div>${cards.join("")}</section>`);
  return `<div class="protocolList"><span class="graphHint">${escapeHtml(heading)}</span>${groups.join("")}${sequences.join("")}</div>`;
}
