import {
  normalizeDomainBehaviourTrace,
  normalizeDomainSideEffectTrace,
  type ContextDomainObject,
  type ContextExample,
} from "./context.js";
import type { PrecomputedGraphLayout } from "./extract.js";
import { contextCfsmLayoutKey, contextMachineLayoutKey, domainToneClass } from "./layout.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";
import {
  lintParsedProtocol,
  parseMessageProtocol,
  renderCausalEffectGraphSvg,
  renderStateDiagramSvg,
  type ProtocolDiagnostic,
  type ProtocolEffectLink,
  type ProtocolMachine,
  type ProtocolTransition,
} from "./protocol.js";

// Pure .context FSM & sequence diagram renderer (Zero DOM, Zero I/O).

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

interface MutableScope {
  name: string;
  initialState?: string;
  states: string[];
  stateDetails: { name: string; params?: string; views: string[]; subs: string[] }[];
  transitions: ProtocolTransition[];
  queries: ProtocolMachine["queries"][number][];
  errors: string[];
}

function getOrCreateScope(scopes: Map<string, MutableScope>, name: string): MutableScope {
  let scope = scopes.get(name);
  if (!scope) {
    scope = { name, states: [], stateDetails: [], transitions: [], queries: [], errors: [] };
    scopes.set(name, scope);
  }
  return scope;
}

function addUniqueState(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

function mergeMachines(scopes: Map<string, MutableScope>, machines: readonly ProtocolMachine[]): void {
  for (const m of machines) {
    const target = getOrCreateScope(scopes, m.name);
    if (m.initialState && !target.initialState) target.initialState = m.initialState;
    for (const state of m.states) addUniqueState(target.states, state);
    for (const detail of m.stateDetails) {
      let existing = target.stateDetails.find((d) => d.name === detail.name);
      if (!existing) {
        existing = {
          name: detail.name,
          ...(detail.params ? { params: detail.params } : {}),
          views: [...detail.views],
          subs: [...detail.subs],
        };
        target.stateDetails.push(existing);
      } else {
        if (detail.params && !existing.params) existing.params = detail.params;
        for (const v of detail.views) addUniqueState(existing.views, v);
        for (const s of detail.subs) addUniqueState(existing.subs, s);
      }
    }
    for (const tr of m.transitions) {
      if (
        !target.transitions.some(
          (t) =>
            t.from === tr.from &&
            t.to === tr.to &&
            (t.trigger ?? "") === (tr.trigger ?? "") &&
            (t.error ?? "") === (tr.error ?? "")
        )
      ) {
        target.transitions.push(tr);
      }
    }
    for (const q of m.queries) {
      if (!target.queries.some((eq) => eq.query === q.query && (eq.port ?? "") === (q.port ?? ""))) {
        target.queries.push(q);
      }
    }
    for (const e of m.errors) addUniqueState(target.errors, e);
  }
}

function collectCleanTraceNotes(raw: string, fallbackPrefix?: string): string[] {
  const out: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim().replace(/^→\s*/, "");
    if (!trimmed || /^\[[\w.-]+\.[\w.-]+\]$/.test(trimmed)) continue;
    if (fallbackPrefix && !/^(?:Fx(?:\([^)]*\))?:|\[)/i.test(trimmed)) {
      out.push(`${fallbackPrefix}${trimmed}`);
    } else {
      out.push(trimmed);
    }
  }
  return out;
}

export interface ContextCfsmEntry {
  readonly key: string;
  readonly effects: readonly ProtocolEffectLink[];
  readonly labelSuffix: string;
}

export interface ExtractedContextDiagrams {
  readonly scopes: readonly ProtocolMachine[];
  readonly notes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly cfsmEntries: readonly ContextCfsmEntry[];
  readonly diagnostics: readonly ProtocolDiagnostic[];
  readonly overflow: boolean;
}

// Context is evidence, not a design. Parse examples independently so an input or
// effect can never leak from one requirement into another object's transitions.
export function extractContextDiagrams(
  examples: readonly ContextExample[],
  domainObjects: readonly ContextDomainObject[] = []
): ExtractedContextDiagrams {
  const scopes = new Map<string, MutableScope>();
  const notes = new Map<string, Set<string>>();
  const cfsmEntries: ContextCfsmEntry[] = [];
  const diagnostics: ProtocolDiagnostic[] = [];
  const seenDiag = new Set<string>();
  let budget = 256;
  const pushCfsm = (key: string, effects: readonly ProtocolEffectLink[], labelSuffix: string): void => {
    if (effects.length > 0) cfsmEntries.push({ key, effects, labelSuffix });
  };
  function collectDiags(labelPrefix: string, diags: readonly ProtocolDiagnostic[]): void {
    for (const d of diags) {
      if (
        d.code !== "indentation-error" &&
        d.code !== "idempotency-violation" &&
        d.code !== "non-deterministic-transition"
      ) {
        continue;
      }
      const key = `${labelPrefix}|${d.code}|${d.node}|${d.message}`;
      if (seenDiag.has(key)) continue;
      seenDiag.add(key);
      diagnostics.push({ ...d, node: `${labelPrefix} · ${d.node}` });
    }
  }
  for (const { id, acceptance } of examples) {
    for (const [index, text] of [...new Set(acceptance)].entries()) {
      const parsed = parseMessageProtocol(text);
      if ((budget -= parsed.steps.length) < 0)
        return { scopes: [], notes, cfsmEntries: [], diagnostics: [], overflow: true };
      collectDiags(id, lintParsedProtocol(parsed));
      pushCfsm(`context:${escapeHtml(id)}:${index}`, parsed.effects, `${id} #${index + 1}`);
      mergeMachines(scopes, parsed.machines);
      for (const m of parsed.machines) {
        const labels = notes.get(m.name) ?? new Set<string>();
        const trace = parsed.steps
          .filter((s) => s.subsystem === m.name && s.kind !== "node")
          .map((s) => s.label)
          .join(" → ");
        if (trace) labels.add(`${id} · ${trace}`);
        notes.set(m.name, labels);
      }
    }
  }
  const unifiedDomainEffects: ProtocolEffectLink[] = [];
  for (const obj of domainObjects) {
    const scopeName = `${obj.domain}.${obj.object}`;
    const scope = getOrCreateScope(scopes, scopeName);
    const labels = notes.get(scopeName) ?? new Set<string>();
    for (const state of obj.states) {
      if (state === "Before" || state === "After") continue;
      if (!scope.initialState) scope.initialState = state;
      addUniqueState(scope.states, state);
    }
    for (const beh of obj.behaviour) {
      const parsed = parseMessageProtocol(normalizeDomainBehaviourTrace(scopeName, beh));
      if ((budget -= parsed.steps.length) < 0)
        return { scopes: [], notes, cfsmEntries: [], diagnostics: [], overflow: true };
      collectDiags(scopeName, lintParsedProtocol(parsed));
      mergeMachines(scopes, parsed.machines);
      if (parsed.effects.length) unifiedDomainEffects.push(...parsed.effects);
      for (const noteLine of collectCleanTraceNotes(beh)) labels.add(noteLine);
    }
    for (const fx of obj.sideEffects) {
      for (const noteLine of collectCleanTraceNotes(fx, "Fx: ")) labels.add(noteLine);
      const fxTrace = normalizeDomainSideEffectTrace(scopeName, fx);
      if (!fxTrace) continue;
      const parsed = parseMessageProtocol(fxTrace);
      if ((budget -= parsed.steps.length) < 0)
        return { scopes: [], notes, cfsmEntries: [], diagnostics: [], overflow: true };
      collectDiags(scopeName, lintParsedProtocol(parsed));
      if (parsed.effects.length) unifiedDomainEffects.push(...parsed.effects);
    }
    if (labels.size > 0 || scope.states.length > 0) notes.set(scopeName, labels);
  }
  if (unifiedDomainEffects.length > 0) {
    pushCfsm("context-domains", unifiedDomainEffects, "Domains");
  }
  return { scopes: [...scopes.values()], notes, cfsmEntries, diagnostics, overflow: false };
}

export function renderContextMachines(
  examples: readonly ContextExample[],
  msg: MsgFn,
  domainObjects: readonly ContextDomainObject[] = [],
  precomputedLayouts?: Readonly<Record<string, PrecomputedGraphLayout>>,
  layoutScope?: string
): string {
  const extracted = extractContextDiagrams(examples, domainObjects);
  if (extracted.overflow) return `<p class="graphHint">${escapeHtml(msg("protocolFallback"))}</p>`;
  const cfsmGraphs: string[] = [];
  for (const entry of extracted.cfsmEntries) {
    const graph = renderCausalEffectGraphSvg(
      entry.key,
      entry.effects,
      `${msg("objectLinks")} · ${entry.labelSuffix}`,
      precomputedLayouts?.[contextCfsmLayoutKey(entry.key, layoutScope)]
    );
    if (graph) cfsmGraphs.push(graph);
  }
  const domains = new Map<string, string[]>();
  const heading = msg("contextExamples");
  for (const scope of extracted.scopes) {
    const scopeNotes = extracted.notes.get(scope.name);
    if (!scopeNotes?.size && !scope.states.length) continue;
    const split = scope.name.indexOf(".");
    const domain = split > 0 ? scope.name.slice(0, split) : "Domain";
    const object = split > 0 ? scope.name.slice(split + 1) : scope.name;
    const cards = domains.get(domain) ?? [];
    const traces = [...(scopeNotes ?? [])].map((note) => `<li>${escapeHtml(note)}</li>`).join("");
    const mooreChips = scope.stateDetails.flatMap((s) => [
      ...s.views.map((v) => `<span class="badge">${escapeHtml(s.name)} · View: ${escapeHtml(v)}</span>`),
      ...s.subs.map((sub) => `<span class="badge">${escapeHtml(s.name)} · Sub: ${escapeHtml(sub)}</span>`),
    ]);
    const queryChips = scope.queries.map((q) => {
      const via = q.port ? ` → ${q.port}` : "";
      const ret = q.returns ? ` → ${q.returns}` : "";
      return `<span class="badge">Query: ${escapeHtml(q.query)}${escapeHtml(via)}${escapeHtml(ret)}</span>`;
    });
    const errorChips = scope.errors.map((e) => `<span class="badge badgeDanger">Err: ${escapeHtml(e)}</span>`);
    const allChips = [...mooreChips, ...queryChips, ...errorChips];
    const chipsHtml = allChips.length > 0 ? `<div class="protocolErrors">${allChips.join("")}</div>` : "";
    const svg = renderStateDiagramSvg(
      scope,
      `${heading} · ${scope.name}`,
      undefined,
      precomputedLayouts?.[contextMachineLayoutKey(scope.name, layoutScope)]
    );
    cards.push(
      `<div class="protocolMachine"><div class="protocolMachineName">${escapeHtml(object)}</div>${svg}${chipsHtml}${traces ? `<ul class="contextTraces">${traces}</ul>` : ""}</div>`
    );
    domains.set(domain, cards);
  }
  const diagsHtml =
    extracted.diagnostics.length > 0
      ? `<div class="protocolErrors">${extracted.diagnostics.map((d) => `<span class="badge ${d.severity === "error" ? "badgeDanger" : "badgeWarning"}" title="${escapeHtml(d.code)}">${escapeHtml(d.node)}: ${escapeHtml(d.message)}</span>`).join("")}</div>`
      : "";
  if (!domains.size && !diagsHtml) return "";
  const groups = [...domains].map(
    ([name, cards]) =>
      `<section class="protocolMachines"><div class="domainGroupHeader ${domainToneClass(name)}"><strong class="sectionTitle">${escapeHtml(name)}</strong></div>${cards.join("")}</section>`
  );
  return `<div class="protocolList"><span class="graphHint">${escapeHtml(heading)}</span>${diagsHtml}${groups.join("")}${cfsmGraphs.join("")}</div>`;
}
