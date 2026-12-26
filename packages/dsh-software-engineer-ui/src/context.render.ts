import type { ContextDomainObject } from "./context.js";
import type { PrecomputedGraphLayout } from "./extract.js";
import { contextCfsmLayoutKey, contextMachineLayoutKey, domainToneClass } from "./layout.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";
import {
  formatEffectTargetHint,
  lintParsedProtocol,
  mergeParsedProtocols,
  type ParsedProtocol,
  type ProtocolDiagnostic,
  type ProtocolEffectLink,
  type ProtocolMachine,
  type ProtocolTransition,
  parseMessageProtocol,
  renderCausalEffectGraphSvg,
  renderDiagnosticsHtml,
  renderDomainDependencyGraphSvg,
  renderPerDomainGraphsSvg,
  renderRelationGraphSvg,
  renderSequenceDiagramSvg,
  renderStateDiagramSvg,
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
  if (!list.includes(value)) {
    list.push(value);
  }
}

function mergeMachines(
  scopes: Map<string, MutableScope>,
  machines: readonly ProtocolMachine[],
): void {
  for (const m of machines) {
    const target = getOrCreateScope(scopes, m.name);
    if (m.initialState && !target.initialState) {
      target.initialState = m.initialState;
    }
    for (const state of m.states) {
      addUniqueState(target.states, state);
    }
    for (const detail of m.stateDetails) {
      const existing = target.stateDetails.find((d) => d.name === detail.name);
      if (existing) {
        if (detail.params && !existing.params) {
          existing.params = detail.params;
        }
        for (const v of detail.views) {
          addUniqueState(existing.views, v);
        }
        for (const s of detail.subs) {
          addUniqueState(existing.subs, s);
        }
      } else {
        target.stateDetails.push({
          name: detail.name,
          ...(detail.params ? { params: detail.params } : {}),
          views: [...detail.views],
          subs: [...detail.subs],
        });
      }
    }
    for (const tr of m.transitions) {
      if (
        !target.transitions.some(
          (t) =>
            t.from === tr.from
            && t.to === tr.to
            && (t.trigger ?? "") === (tr.trigger ?? "")
            && (t.error ?? "") === (tr.error ?? ""),
        )
      ) {
        target.transitions.push(tr);
      }
    }
    for (const q of m.queries) {
      if (
        !target.queries.some((eq) => eq.query === q.query && (eq.port ?? "") === (q.port ?? ""))
      ) {
        target.queries.push(q);
      }
    }
    for (const e of m.errors) {
      addUniqueState(target.errors, e);
    }
  }
}

function collectCleanTraceNotes(raw: string): string[] {
  const out: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim().replace(/^→\s*/, "");
    if (!trimmed || /^\[[\w.-]+\.[\w.-]+\]$/.test(trimmed)) {
      continue;
    }
    out.push(trimmed);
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
  readonly effects: readonly ProtocolEffectLink[];
  readonly cfsmEntries: readonly ContextCfsmEntry[];
  readonly diagnostics: readonly ProtocolDiagnostic[];
  readonly overflow: boolean;
}

// Context is a problem-space world model (Domain -> Object {State, Behaviour, Side Effects}).
export function extractContextDiagrams(
  domainObjects: readonly ContextDomainObject[] = [],
): ExtractedContextDiagrams {
  const scopes = new Map<string, MutableScope>();
  const notes = new Map<string, Set<string>>();
  const cfsmEntries: ContextCfsmEntry[] = [];
  const diagnostics: ProtocolDiagnostic[] = [];
  const seenDiag = new Set<string>();
  let budget = 2_048;

  function pushCfsm(
    key: string,
    effects: readonly ProtocolEffectLink[],
    labelSuffix: string,
  ): void {
    if (effects.length > 0) {
      cfsmEntries.push({ key, effects, labelSuffix });
    }
  }

  const contextDiagCodes = new Set([
    "indentation-error",
    "idempotency-violation",
    "non-deterministic-transition",
    "unreachable-state",
    "dead-end-state",
    "livelock-trap",
    "dangling-effect",
    "unspecified-reception",
    "fact-rejected",
    "error-atomicity-violation",
    "direct-cross-node-call",
  ]);

  function collectDiags(labelPrefix: string, diags: readonly ProtocolDiagnostic[]): void {
    for (const d of diags) {
      if (!contextDiagCodes.has(d.code)) {
        continue;
      }
      const key = `${labelPrefix}|${d.code}|${d.node}|${d.message}`;
      if (seenDiag.has(key)) {
        continue;
      }
      seenDiag.add(key);
      diagnostics.push({ ...d, scope: labelPrefix });
    }
  }

  let unifiedDomainEffects: readonly ProtocolEffectLink[] = [];
  const parsedBlocks: ParsedProtocol[] = [];
  for (const obj of domainObjects) {
    const scopeName = `${obj.domain}.${obj.object}`;
    const scope = getOrCreateScope(scopes, scopeName);
    const labels = notes.get(scopeName) ?? new Set<string>();
    for (const block of obj.protocols) {
      const parsed = parseMessageProtocol(block);
      budget -= parsed.steps.length;
      if (budget < 0) {
        return { scopes: [], notes, effects: [], cfsmEntries: [], diagnostics: [], overflow: true };
      }
      parsedBlocks.push(parsed);
      mergeMachines(scopes, parsed.machines);
      for (const noteLine of collectCleanTraceNotes(block)) {
        labels.add(noteLine);
      }
    }
    if (labels.size > 0 || scope.states.length > 0) {
      notes.set(scopeName, labels);
    }
  }
  if (parsedBlocks.length > 0) {
    const merged = mergeParsedProtocols(parsedBlocks);
    unifiedDomainEffects = merged.effects;
    collectDiags("context", lintParsedProtocol(merged));
  }
  if (unifiedDomainEffects.length > 0) {
    pushCfsm("context-domains", unifiedDomainEffects, "Domains");
  }
  return {
    scopes: [...scopes.values()],
    notes,
    effects: unifiedDomainEffects,
    cfsmEntries,
    diagnostics,
    overflow: false,
  };
}

export function renderContextMachines(
  domainObjects: readonly ContextDomainObject[],
  msg: MsgFn,
  precomputedLayouts?: Readonly<Record<string, PrecomputedGraphLayout>>,
  layoutScope?: string,
): string {
  const extracted = extractContextDiagrams(domainObjects);
  if (extracted.overflow) {
    return `<p class="graphHint">${escapeHtml(msg("protocolFallback"))}</p>`;
  }
  const cfsmGraphs: string[] = [];
  for (const entry of extracted.cfsmEntries) {
    const domDeps = renderDomainDependencyGraphSvg(
      entry.key,
      entry.effects,
      `${msg("domainLinks")} · ${entry.labelSuffix}`,
      renderRelationGraphSvg,
      precomputedLayouts,
      layoutScope,
      extracted.diagnostics,
    );
    if (domDeps) {
      cfsmGraphs.push(domDeps);
    }
    const graph = renderCausalEffectGraphSvg(
      entry.key,
      entry.effects,
      `${msg("objectLinks")} · ${entry.labelSuffix}`,
      precomputedLayouts?.[contextCfsmLayoutKey(entry.key, layoutScope)],
      extracted.diagnostics,
    );
    if (graph) {
      cfsmGraphs.push(graph);
    }
    const perDomain = renderPerDomainGraphsSvg(
      entry.key,
      entry.effects,
      formatEffectTargetHint,
      renderRelationGraphSvg,
      precomputedLayouts,
      layoutScope,
      extracted.diagnostics,
    );
    if (perDomain) {
      cfsmGraphs.push(perDomain);
    }
    const seq = renderSequenceDiagramSvg(
      `ctx-${entry.key}`,
      entry.effects,
      `${msg("sequenceDiagram")} · ${entry.labelSuffix}`,
      extracted.scopes,
    );
    if (seq) {
      cfsmGraphs.push(seq);
    }
  }
  const domains = new Map<string, string[]>();
  const heading = msg("contextExamples");
  for (const scope of extracted.scopes) {
    const scopeNotes = extracted.notes.get(scope.name);
    if (!scopeNotes?.size && !scope.states.length) {
      continue;
    }
    const split = scope.name.indexOf(".");
    const domain = split > 0 ? scope.name.slice(0, split) : "Domain";
    const object = split > 0 ? scope.name.slice(split + 1) : scope.name;
    const cards = domains.get(domain) ?? [];
    const traces = [...(scopeNotes ?? [])].map((note) => `<li>${escapeHtml(note)}</li>`).join("");
    const mooreChips = scope.stateDetails.flatMap((s) => [
      ...s.views.map(
        (v) => `<span class="badge">${escapeHtml(s.name)} · View: ${escapeHtml(v)}</span>`,
      ),
      ...s.subs.map(
        (sub) => `<span class="badge">${escapeHtml(s.name)} · Sub: ${escapeHtml(sub)}</span>`,
      ),
    ]);
    const queryChips = scope.queries.map((q) => {
      const via = q.port ? ` → ${q.port}` : "";
      const ret = q.returns ? ` → ${q.returns}` : "";
      return `<span class="badge">Query: ${escapeHtml(q.query)}${escapeHtml(via)}${escapeHtml(ret)}</span>`;
    });
    const errorChips = scope.errors.map(
      (e) => `<span class="badge badgeDanger">Err: ${escapeHtml(e)}</span>`,
    );
    const allChips = [...mooreChips, ...queryChips, ...errorChips];
    const chipsHtml =
      allChips.length > 0 ? `<div class="protocolErrors">${allChips.join("")}</div>` : "";
    const svg = renderStateDiagramSvg(
      scope,
      `${heading} · ${scope.name}`,
      undefined,
      precomputedLayouts?.[contextMachineLayoutKey(scope.name, layoutScope)],
      extracted.diagnostics,
    );
    cards.push(
      `<div class="protocolMachine" data-machine-symbol="${escapeHtml(scope.name)}"><div class="protocolMachineName">${escapeHtml(object)}</div>${svg}${chipsHtml}${traces ? `<ul class="contextTraces">${traces}</ul>` : ""}</div>`,
    );
    domains.set(domain, cards);
  }
  const diagsHtml = renderDiagnosticsHtml(extracted.diagnostics);
  if (!domains.size && !diagsHtml) {
    return "";
  }
  const groups = [...domains].map(
    ([name, cards]) =>
      `<section class="protocolMachines"><div class="domainGroupHeader ${domainToneClass(name)}"><strong class="sectionTitle">${escapeHtml(name)}</strong></div>${cards.join("")}</section>`,
  );
  return `<div class="protocolList"><span class="graphHint">${escapeHtml(heading)}</span>${diagsHtml}${groups.join("")}${cfsmGraphs.join("")}</div>`;
}
