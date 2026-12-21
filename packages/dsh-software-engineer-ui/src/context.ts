// Pure .context projection helpers (Zero DOM, Zero I/O).

import { stripBlankEdgeLines } from "./protocol.syntax.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface ContextExample {
  readonly id: string;
  readonly acceptance: readonly string[];
}

export interface ContextDomainObject {
  readonly domain: string;
  readonly object: string;
  readonly states: readonly string[];
  readonly behaviour: readonly string[];
  readonly sideEffects: readonly string[];
}

function isContextRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Project only explicit protocol examples; never forward the whole context to the client.
export function contextExamples(raw: unknown): readonly ContextExample[] {
  if (!Array.isArray(raw) || raw.length > 256) return [];
  const examples: ContextExample[] = [];
  let budget = 8192;
  for (const entry of raw) {
    if (
      !isContextRecord(entry) ||
      typeof entry.id !== "string" ||
      !entry.id ||
      entry.id.length > 80 ||
      !Array.isArray(entry.acceptance) ||
      entry.acceptance.length > 64
    )
      continue;
    const acceptance: string[] = [];
    for (const text of entry.acceptance) {
      if (typeof text !== "string" || text.length > 4000) continue;
      const preserved = stripBlankEdgeLines(text);
      if (!/^\[[\w.-]+\.[\w.-]+\]/.test(preserved)) continue;
      budget -= entry.id.length + preserved.length;
      if (budget < 0) return [];
      acceptance.push(preserved);
    }
    if (acceptance.length) examples.push({ id: entry.id, acceptance });
  }
  return examples;
}

// Project only explicit domain object summaries; never forward the whole context to the client.
export function contextDomainObjects(raw: unknown): readonly ContextDomainObject[] {
  if (!Array.isArray(raw) || raw.length > 64) return [];
  const items: ContextDomainObject[] = [];
  let budget = 8192;
  function takeStrings(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.length > 64) return null;
    const out: string[] = [];
    for (const v of value) {
      if (typeof v !== "string" || v.length > 512) return null;
      const normalized = v.includes("\n") ? stripBlankEdgeLines(v) : v.trim();
      if (!normalized.trim()) continue;
      budget -= normalized.length;
      if (budget < 0) return null;
      out.push(normalized);
    }
    return out;
  }
  for (const entry of raw) {
    if (!isContextRecord(entry) || typeof entry.domain !== "string" || typeof entry.object !== "string") continue;
    const domain = entry.domain.trim();
    const object = entry.object.trim();
    if (!domain || !object || domain.length > 80 || object.length > 80) continue;
    budget -= domain.length + object.length;
    if (budget < 0) return [];
    const states = takeStrings(entry.states);
    const behaviour = takeStrings(entry.behaviour);
    const sideEffects = takeStrings(entry.sideEffects);
    if (!states || !behaviour || !sideEffects) continue;
    items.push({ domain, object, states, behaviour, sideEffects });
  }
  return items;
}

export function normalizeDomainBehaviourTrace(scopeName: string, line: string): string {
  const preserved = stripBlankEdgeLines(line);
  if (/^\[[\w.-]+\.[\w.-]+\]/.test(preserved)) return preserved;
  const trimmed = preserved.trim();
  if (/^(?:In|Fx|Err|View|Sub|Note):/i.test(trimmed)) return `[${scopeName}] ${trimmed}`;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && trimmed.includes("->")) {
    const event = trimmed.slice(0, colonIdx).trim();
    const rest = trimmed.slice(colonIdx + 1).trim();
    if (event && rest) return `[${scopeName}] In: ${event} -> ${rest}`;
  }
  return `[${scopeName}] In: ${trimmed}`;
}

export function contextStrings(raw: unknown, maxItems = 16, maxBytes = 2048): readonly string[] {
  if (!Array.isArray(raw) || raw.length > 128) return [];
  const out: string[] = [];
  let budget = maxBytes;
  for (const item of raw) {
    if (out.length >= maxItems || typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const capped = trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed;
    budget -= capped.length;
    if (budget < 0) break;
    out.push(capped);
  }
  return out;
}

export function normalizeDomainSideEffectTrace(scopeName: string, fx: string): string | null {
  if (!fx.includes("->")) return null;
  const preserved = stripBlankEdgeLines(fx);
  if (/^\[[\w.-]+\.[\w.-]+\]/.test(preserved)) return preserved;
  const trimmed = preserved.trim();
  return `[${scopeName}]\n  → ${/^Fx:/i.test(trimmed) ? trimmed : `Fx: ${trimmed}`}`;
}

const MD_PROBLEM_HEADING = /^##[ \t]+Problem,[ \t]*Goals[ \t]*&[ \t]*Constraints[ \t]*$/i;
const MD_DOMAINS_HEADING = /^##[ \t]+Domains[ \t]*$/i;
const MD_DOMAIN_SUBHEADING = /^###[ \t]+Domain:[ \t]*(.+?)[ \t]*$/i;
const MD_OBJECT_SUBHEADING = /^####[ \t]+Object:[ \t]*(.+?)[ \t]*$/i;
const MD_FACET_BULLET = /^-[ \t]+(?:\*\*)?(State|States|Behaviou?r|Side[ \t-]?Effects?)(?:\*\*)?[ \t]*:[ \t]*(.*)$/i;
const MD_EMPTY_PLACEHOLDER = /^(?:none|unknown|\[\]|n\/a|-)$/i;

function dedentFence(lines: readonly string[], fenceIndent: string): string {
  if (!fenceIndent) return lines.join("\n").trim();
  return lines
    .map((line) => (line.startsWith(fenceIndent) ? line.slice(fenceIndent.length) : line))
    .join("\n")
    .trim();
}

function parseMarkdownStateTokens(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || MD_EMPTY_PLACEHOLDER.test(trimmed)) return [];
  return trimmed
    .replace(/`/g, "")
    .split(/[,|]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== "unknown" && s !== "[]" && s !== "n/a" && s !== "-");
}

export function isMarkdownContextDocument(text: string): boolean {
  return /^##[ \t]+(?:Problem,[ \t]*Goals[ \t]*&[ \t]*Constraints|Domains)[ \t]*$/im.test(text);
}

export function parseMarkdownContextParts(text: string): {
  readonly problemText: string;
  readonly domainObjects: readonly ContextDomainObject[];
} {
  const lines = text.split(/\r?\n/);
  let section: "header" | "problem" | "domains" = "header";
  let inTopFence = false;
  const problemLines: string[] = [];
  const domainLines: string[] = [];

  for (const line of lines) {
    if (/^[ \t]*```/.test(line)) {
      inTopFence = !inTopFence;
      if (section === "problem") problemLines.push(line);
      else if (section === "domains") domainLines.push(line);
      continue;
    }
    if (!inTopFence && /^##[ \t]+/.test(line)) {
      if (MD_PROBLEM_HEADING.test(line)) {
        section = "problem";
        continue;
      }
      if (MD_DOMAINS_HEADING.test(line)) {
        section = "domains";
        continue;
      }
      section = "header";
      continue;
    }
    if (section === "problem") problemLines.push(line);
    else if (section === "domains") domainLines.push(line);
  }

  const rawDomainObjects: {
    domain: string;
    object: string;
    states: string[];
    behaviour: string[];
    sideEffects: string[];
  }[] = [];

  let currentDomain: string | null = null;
  let currentObj: (typeof rawDomainObjects)[number] | null = null;
  let activeFacet: "state" | "behaviour" | "sideEffects" | null = null;
  let inFence = false;
  let fenceIndent = "";
  let fenceLines: string[] = [];

  function pushCurrent(): void {
    if (currentObj) rawDomainObjects.push(currentObj);
    currentObj = null;
  }

  for (const line of domainLines) {
    if (inFence) {
      if (/^[ \t]*```[ \t]*$/.test(line)) {
        const block = dedentFence(fenceLines, fenceIndent);
        if (currentObj && block && !MD_EMPTY_PLACEHOLDER.test(block)) {
          if (activeFacet === "behaviour") currentObj.behaviour.push(block);
          else if (activeFacet === "sideEffects") currentObj.sideEffects.push(block);
        }
        inFence = false;
        fenceIndent = "";
        fenceLines = [];
      } else {
        fenceLines.push(line);
      }
      continue;
    }

    const fenceOpen = /^([ \t]*)```[^\s`]*[ \t]*$/.exec(line);
    if (fenceOpen) {
      inFence = true;
      fenceIndent = fenceOpen[1] ?? "";
      fenceLines = [];
      continue;
    }

    const domainMatch = MD_DOMAIN_SUBHEADING.exec(line);
    if (domainMatch) {
      pushCurrent();
      activeFacet = null;
      currentDomain = domainMatch[1]!.trim() || null;
      continue;
    }

    const objectMatch = MD_OBJECT_SUBHEADING.exec(line);
    if (objectMatch) {
      pushCurrent();
      activeFacet = null;
      const objName = objectMatch[1]!.trim();
      if (currentDomain && objName) {
        currentObj = { domain: currentDomain, object: objName, states: [], behaviour: [], sideEffects: [] };
      }
      continue;
    }

    if (!currentObj) continue;

    const facetMatch = MD_FACET_BULLET.exec(line);
    if (facetMatch) {
      const rawFacet = facetMatch[1]!.toLowerCase();
      const inlineValue = facetMatch[2]!.trim();
      if (rawFacet.startsWith("state")) {
        activeFacet = "state";
        currentObj.states.push(...parseMarkdownStateTokens(inlineValue));
      } else if (rawFacet.startsWith("behav")) {
        activeFacet = "behaviour";
        if (inlineValue && !MD_EMPTY_PLACEHOLDER.test(inlineValue)) {
          currentObj.behaviour.push(inlineValue.replace(/^`|`$/g, ""));
        }
      } else {
        activeFacet = "sideEffects";
        if (inlineValue && !MD_EMPTY_PLACEHOLDER.test(inlineValue)) {
          currentObj.sideEffects.push(inlineValue.replace(/^`|`$/g, ""));
        }
      }
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) continue;
    const item = trimmed.replace(/^-\s+/, "").trim();
    if (!item || MD_EMPTY_PLACEHOLDER.test(item)) continue;
    if (activeFacet === "state") currentObj.states.push(...parseMarkdownStateTokens(item));
    else if (activeFacet === "behaviour") currentObj.behaviour.push(item.replace(/^`|`$/g, ""));
    else if (activeFacet === "sideEffects") currentObj.sideEffects.push(item.replace(/^`|`$/g, ""));
  }
  pushCurrent();

  return {
    problemText: problemLines.join("\n"),
    domainObjects: contextDomainObjects(rawDomainObjects),
  };
}
