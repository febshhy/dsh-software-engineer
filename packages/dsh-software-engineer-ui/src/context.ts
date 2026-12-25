// Pure .context projection helpers (Zero DOM, Zero I/O).

import { stripBlankEdgeLines } from "./protocol.syntax.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface ContextDomainObject {
  readonly domain: string;
  readonly object: string;
  readonly protocols: readonly string[];
}

function isContextRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Project only explicit domain object summaries; never forward the whole context to the client.
export function contextDomainObjects(raw: unknown): readonly ContextDomainObject[] {
  if (!Array.isArray(raw) || raw.length > 64) return [];
  const items: ContextDomainObject[] = [];
  let budget = 98_304;
  function takeStrings(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.length > 64) return null;
    const out: string[] = [];
    for (const v of value) {
      if (typeof v !== "string" || v.length > 8_192) return null;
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
    const protocols = takeStrings(entry.protocols);
    if (!protocols) continue;
    items.push({ domain, object, protocols });
  }
  return items;
}

const MD_PROBLEM_HEADING = /^##[ \t]+Problem,[ \t]*Goals[ \t]*&[ \t]*Constraints[ \t]*$/i;
const MD_DOMAINS_HEADING = /^##[ \t]+Domains[ \t]*$/i;
const MD_DOMAIN_SUBHEADING = /^###[ \t]+Domain:[ \t]*(.+?)[ \t]*$/i;
const MD_OBJECT_SUBHEADING = /^####[ \t]+Object:[ \t]*(.+?)[ \t]*$/i;
const MD_EMPTY_PLACEHOLDER = /^(?:none|unknown|\[\]|n\/a|-)$/i;

function dedentFence(lines: readonly string[], fenceIndent: string): string {
  if (!fenceIndent) return lines.join("\n").trim();
  return lines
    .map((line) => (line.startsWith(fenceIndent) ? line.slice(fenceIndent.length) : line))
    .join("\n")
    .trim();
}

export function parseMarkdownContextParts(text: string): {
  readonly problemText: string;
  readonly domainObjects: readonly ContextDomainObject[];
} {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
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
    protocols: string[];
  }[] = [];

  let currentDomain: string | null = null;
  let currentObj: (typeof rawDomainObjects)[number] | null = null;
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
          currentObj.protocols.push(block);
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
      currentDomain = domainMatch[1]!.replace(/[*`]/g, "").trim() || null;
      continue;
    }

    const objectMatch = MD_OBJECT_SUBHEADING.exec(line);
    if (objectMatch) {
      pushCurrent();
      const objName = objectMatch[1]!.replace(/[*`]/g, "").trim();
      if (currentDomain && objName) {
        currentObj = { domain: currentDomain, object: objName, protocols: [] };
      }
      continue;
    }
  }
  pushCurrent();

  return {
    problemText: problemLines.join("\n"),
    domainObjects: contextDomainObjects(rawDomainObjects),
  };
}
