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
  parseMessageProtocol,
  renderCausalEffectGraphSvg,
  renderDiagnosticsHtml,
  renderDomainDependencyGraphSvg,
  renderMachineChipsHtml,
  renderPerDomainGraphsSvg,
  renderRelationGraphSvg,
  renderSequenceDiagramSvg,
  renderStateDiagramSvg,
} from "./protocol.js";

// Pure .context FSM & sequence diagram renderer (Zero DOM, Zero I/O).

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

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
  const declaredScopes: string[] = [];
  const notes = new Map<string, Set<string>>();
  const cfsmEntries: ContextCfsmEntry[] = [];
  const diagnostics: ProtocolDiagnostic[] = [];
  const seenDiag = new Set<string>();
  let budget = 2_048;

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

  let unifiedDomainEffects: readonly ProtocolEffectLink[] = [];
  const parsedBlocks: ParsedProtocol[] = [];
  for (const obj of domainObjects) {
    const scopeName = `${obj.domain}.${obj.object}`;
    if (!declaredScopes.includes(scopeName)) {
      declaredScopes.push(scopeName);
    }
    const labels = notes.get(scopeName) ?? new Set<string>();
    for (const block of obj.protocols) {
      const parsed = parseMessageProtocol(block);
      budget -= parsed.steps.length;
      if (budget < 0) {
        return { scopes: [], notes, effects: [], cfsmEntries: [], diagnostics: [], overflow: true };
      }
      parsedBlocks.push(parsed);
      for (const noteLine of collectCleanTraceNotes(block)) {
        labels.add(noteLine);
      }
    }
    if (labels.size > 0) {
      notes.set(scopeName, labels);
    }
  }
  const merged = parsedBlocks.length > 0 ? mergeParsedProtocols(parsedBlocks) : undefined;
  if (merged) {
    unifiedDomainEffects = merged.effects;
    for (const d of lintParsedProtocol(merged)) {
      if (!contextDiagCodes.has(d.code)) {
        continue;
      }
      const key = `context|${d.code}|${d.node}|${d.message}`;
      if (!seenDiag.has(key)) {
        seenDiag.add(key);
        diagnostics.push({ ...d, scope: "context" });
      }
    }
  }
  if (unifiedDomainEffects.length > 0) {
    cfsmEntries.push({
      key: "context-domains",
      effects: unifiedDomainEffects,
      labelSuffix: "Domains",
    });
  }
  const scopeByName = new Map<string, ProtocolMachine>();
  for (const name of declaredScopes) {
    scopeByName.set(name, {
      name,
      states: [],
      stateDetails: [],
      transitions: [],
      queries: [],
      errors: [],
    });
  }
  for (const m of merged?.machines ?? []) {
    scopeByName.set(m.name, m);
  }
  return {
    scopes: [...scopeByName.values()],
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
    const chipsHtml = renderMachineChipsHtml(scope);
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
