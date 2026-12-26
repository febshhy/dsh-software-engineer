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
  if (!Array.isArray(raw) || raw.length > 64) {
    return [];
  }
  const items: ContextDomainObject[] = [];
  let budget = 98_304;

  function takeStrings(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.length > 64) {
      return null;
    }
    const out: string[] = [];
    for (const v of value) {
      if (typeof v !== "string" || v.length > 8_192) {
        return null;
      }
      const normalized = v.includes("\n") ? stripBlankEdgeLines(v) : v.trim();
      if (!normalized.trim()) {
        continue;
      }
      budget -= normalized.length;
      if (budget < 0) {
        return null;
      }
      out.push(normalized);
    }
    return out;
  }

  for (const entry of raw) {
    if (
      !isContextRecord(entry)
      || typeof entry.domain !== "string"
      || typeof entry.object !== "string"
    ) {
      continue;
    }
    const domain = entry.domain.trim();
    const object = entry.object.trim();
    if (!domain || !object || domain.length > 80 || object.length > 80) {
      continue;
    }
    budget -= domain.length + object.length;
    if (budget < 0) {
      return [];
    }
    const protocols = takeStrings(entry.protocols);
    if (!protocols) {
      continue;
    }
    items.push({ domain, object, protocols });
  }
  return items;
}

const MD_PROBLEM_HEADING =
  /^##[ \t]+Problem,[ \t]*Goals(?:,)?[ \t]+(?:&|and)[ \t]+Constraints[ \t]*$/i;
const MD_DOMAINS_HEADING = /^##[ \t]+Domains[ \t]*$/i;
const MD_DOMAIN_SUBHEADING = /^###[ \t]+Domain:[ \t]*(.+?)[ \t]*$/i;
const MD_OBJECT_SUBHEADING = /^####[ \t]+Object:[ \t]*(.+?)[ \t]*$/i;
const MD_EMPTY_PLACEHOLDER = /^(?:none|unknown|\[\]|n\/a|-)$/i;

interface FenceState {
  readonly char: "`" | "~";
  readonly len: number;
  readonly indent: string;
  readonly lang: string;
}

function parseFenceOpen(line: string): FenceState | null {
  const m = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!m) {
    return null;
  }
  const marker = m[2]!;
  const char = marker[0] as "`" | "~";
  const info = m[3] ?? "";
  if (char === "`" && info.includes("`")) {
    return null;
  }
  const lang = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return { char, len: marker.length, indent: m[1] ?? "", lang };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const m = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m) {
    return false;
  }
  const marker = m[1]!;
  return marker[0] === fence.char && marker.length >= fence.len;
}

function dedentFence(lines: readonly string[], fenceIndent: string): string {
  const dedented = fenceIndent
    ? lines.map((line) => (line.startsWith(fenceIndent) ? line.slice(fenceIndent.length) : line))
    : lines;
  return stripBlankEdgeLines(dedented.join("\n"));
}

export function parseMarkdownContextParts(text: string): {
  readonly problemText: string;
  readonly domainObjects: readonly ContextDomainObject[];
} {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let section: "header" | "problem" | "domains" = "header";
  let topFence: FenceState | null = null;
  const problemLines: string[] = [];
  const domainLines: string[] = [];

  for (const line of lines) {
    if (topFence) {
      if (isFenceClose(line, topFence)) {
        topFence = null;
      }
      if (section === "problem") {
        problemLines.push(line);
      } else if (section === "domains") {
        domainLines.push(line);
      }
      continue;
    }
    const opened = parseFenceOpen(line);
    if (opened) {
      topFence = opened;
      if (section === "problem") {
        problemLines.push(line);
      } else if (section === "domains") {
        domainLines.push(line);
      }
      continue;
    }
    if (/^##[ \t]+/.test(line)) {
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
    if (section === "problem") {
      problemLines.push(line);
    } else if (section === "domains") {
      domainLines.push(line);
    }
  }

  const rawDomainObjects: {
    domain: string;
    object: string;
    protocols: string[];
  }[] = [];

  let currentDomain: string | null = null;
  let currentObj: (typeof rawDomainObjects)[number] | null = null;
  let fence: FenceState | null = null;
  let fenceLines: string[] = [];

  function pushCurrent(): void {
    if (currentObj) {
      rawDomainObjects.push(currentObj);
    }
    currentObj = null;
  }

  for (const line of domainLines) {
    if (fence) {
      if (isFenceClose(line, fence)) {
        const isProtocolLang =
          fence.lang === ""
          || fence.lang === "text"
          || fence.lang === "txt"
          || fence.lang === "protocol";
        const block = isProtocolLang ? dedentFence(fenceLines, fence.indent) : "";
        if (currentObj && block && !MD_EMPTY_PLACEHOLDER.test(block)) {
          currentObj.protocols.push(block);
        }
        fence = null;
        fenceLines = [];
      } else {
        fenceLines.push(line);
      }
      continue;
    }

    const fenceOpen = parseFenceOpen(line);
    if (fenceOpen) {
      fence = fenceOpen;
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
