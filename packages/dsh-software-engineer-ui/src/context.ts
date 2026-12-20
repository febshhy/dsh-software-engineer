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
