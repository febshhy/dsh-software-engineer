import { err, ok, type Result } from "./core.ids.js";
import { stripBlankEdgeLines } from "./core.protocol.js";
import { lintTraceSemantics, parseTrace, type Trace } from "./core.trace.js";

const MAX_JSON_DEPTH = 12;

const JSON_BRACKET_HANDLERS: Readonly<
  Record<string, (frames: (Set<string> | null)[]) => string | null>
> = {
  "{": (frames) => {
    if (frames.length === MAX_JSON_DEPTH) {
      return "JSON nesting is too deep";
    }
    frames.push(new Set<string>());
    return null;
  },
  "[": (frames) => {
    if (frames.length === MAX_JSON_DEPTH) {
      return "JSON nesting is too deep";
    }
    frames.push(null);
    return null;
  },
  "}": (frames) => {
    frames.pop();
    return null;
  },
  "]": (frames) => {
    frames.pop();
    return null;
  },
};

/** Let the native parser validate syntax; scan only structure and object keys
 * because JSON.parse has already discarded earlier values for duplicate keys. */
export function parseDocumentJson(text: string): Result<unknown, string> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return err("invalid JSON");
  }
  const frames: (Set<string> | null)[] = [];
  for (const [token, colon] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"(\s*:)?|[{}[\]]/g)) {
    const bracketHandler = Object.hasOwn(JSON_BRACKET_HANDLERS, token)
      ? JSON_BRACKET_HANDLERS[token]
      : undefined;
    if (bracketHandler) {
      const failure = bracketHandler(frames);
      if (failure !== null) {
        return err(failure);
      }
    } else if (colon) {
      const keys = frames.at(-1)!;
      const key = JSON.parse(token.slice(0, -colon.length)) as string;
      if (keys.has(key)) {
        return err("JSON contains a duplicate object key");
      }
      keys.add(key);
    }
  }
  return ok(value);
}

/** Templates also declare numbered input names; returned fields use a narrower alphabet. */
export function readContractField(line: string): { key: string; value: string } | null {
  const match = /^[ \t]*([A-Z][A-Z_0-9]*)[ \t]*:[ \t]*(.*)$/.exec(line);
  return match ? { key: match[1]!, value: match[2]! } : null;
}

const OPEN = "---RESULT---";
const CLOSE = "---END---";
const MAX_RESULT_BYTES = 4096;

export interface ResultBlock {
  readonly status: "done" | "evolved" | "failed";
  readonly fields: Readonly<Record<string, string>>;
  readonly observeBeforeVerdict: boolean;
}

export function parseResultBlock(text: string): ResultBlock | null {
  const block = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim();
  const withinBudget = new TextEncoder().encode(block).byteLength <= MAX_RESULT_BYTES;
  const hasUniqueDelimiters =
    block.startsWith(`${OPEN}\n`)
    && block.endsWith(`\n${CLOSE}`)
    && block.lastIndexOf(OPEN) === 0
    && block.indexOf(CLOSE) === block.length - CLOSE.length;
  if (!withinBudget || !hasUniqueDelimiters) {
    return null;
  }

  const fields: Record<string, string> = {};
  const body = block.slice(OPEN.length + 1, -CLOSE.length - 1).trim();
  let observeBeforeVerdict = false;
  for (const line of body.split("\n")) {
    const field = readContractField(line);
    if (!field || /\d/.test(field.key) || Object.hasOwn(fields, field.key)) {
      return null;
    }
    if (field.key === "VERDICT") {
      observeBeforeVerdict = Object.hasOwn(fields, "OBSERVE");
    }
    fields[field.key] = field.value;
  }
  const status = fields.STATUS;
  if (status !== "done" && status !== "evolved" && status !== "failed") {
    return null;
  }
  return { status, fields, observeBeforeVerdict };
}

export const CONTEXT_FILE_PATTERN = /^\.wave\/[a-z0-9]+(?:-[a-z0-9]+)*\/\.context$/;

const ENTERPRISE_OOP_SUFFIX =
  /(?:Service|Repository|Controller|Manager|Factory|Helper|Utils?|DTO|DAO|ViewModel|Presenter|Handler|Adapter|Middleware)$/i;
const PROTOCOL_IDENT = /^[A-Z][A-Za-z0-9]*$/;

const PROBLEM_HEADING =
  /^##[ \t]+Problem,[ \t]*Goals(?:,)?[ \t]+(?:&|and)[ \t]+Constraints[ \t]*$/i;
const DOMAINS_HEADING = /^##[ \t]+Domains[ \t]*$/i;
const DOMAIN_SUBHEADING = /^###[ \t]+Domain:[ \t]*(.+?)[ \t]*$/i;
const OBJECT_SUBHEADING = /^####[ \t]+Object:[ \t]*(.+?)[ \t]*$/i;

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

function dedentFenceLines(lines: readonly string[], fenceIndent: string): string {
  if (!fenceIndent) {
    return lines.join("\n");
  }
  return lines
    .map((line) => (line.startsWith(fenceIndent) ? line.slice(fenceIndent.length) : line))
    .join("\n");
}

function validateContextProtocolBlock(
  scopeLabel: string,
  rawBlock: string,
  parsedTraces: Trace[],
): string | null {
  const preserved = stripBlankEdgeLines(rawBlock);
  if (!preserved || /^none$/i.test(preserved)) {
    return null;
  }
  const parsedTrace = parseTrace(preserved, "any");
  if (!parsedTrace.ok) {
    return `Invalid .context message-protocol in ${scopeLabel}.protocol (line ${parsedTrace.error.line}): ${parsedTrace.error.reason}`;
  }
  for (const root of parsedTrace.value.roots) {
    const rootNode =
      root.step.kind === "State" || root.step.kind === "In" || root.step.kind === "Query"
        ? root.step.node
        : null;
    if (rootNode && rootNode !== scopeLabel) {
      return `Invalid .context message-protocol in ${scopeLabel}.protocol: root address '[${rootNode}]' must match '[${scopeLabel}]'.`;
    }
  }
  parsedTraces.push(parsedTrace.value);
  return null;
}

function validateDomainObjectsSection(lines: readonly string[]): string | null {
  let currentDomain: string | null = null;
  let currentObject: {
    domain: string;
    object: string;
    hasContent: boolean;
  } | null = null;
  let fence: FenceState | null = null;
  let fenceLines: string[] = [];
  const parsedTraces: Trace[] = [];

  function finalizeObject(): string | null {
    if (!currentObject) {
      return null;
    }
    if (!currentObject.hasContent) {
      return `Invalid .context format: Object '${currentObject.domain}.${currentObject.object}' must include a message-protocol block (or 'none').`;
    }
    return null;
  }

  for (const line of lines) {
    if (fence) {
      if (!isFenceClose(line, fence)) {
        fenceLines.push(line);
        continue;
      }
      if (currentObject) {
        currentObject.hasContent = true;
        const block = dedentFenceLines(fenceLines, fence.indent);
        if (/\b(?:Before|After)\b/.test(block) && /(?:State:|->)/.test(block)) {
          return `Invalid .context format: '${currentObject.domain}.${currentObject.object}' State must use concrete domain state names, never generic 'Before' or 'After'.`;
        }
        const errMsg = validateContextProtocolBlock(
          `${currentObject.domain}.${currentObject.object}`,
          block,
          parsedTraces,
        );
        if (errMsg) {
          return errMsg;
        }
      }
      fence = null;
      fenceLines = [];
      continue;
    }

    const fenceOpen = parseFenceOpen(line);
    if (fenceOpen) {
      if (fenceOpen.lang === "mermaid") {
        return "Invalid .context format: forbidden 'mermaid' fence; use plain-text message-protocol (`text` fence).";
      }
      fence = fenceOpen;
      fenceLines = [];
      continue;
    }

    const domainMatch = DOMAIN_SUBHEADING.exec(line);
    if (domainMatch) {
      const errMsg = finalizeObject();
      if (errMsg) {
        return errMsg;
      }
      currentObject = null;
      const domainName = domainMatch[1]!.replace(/[*`]/g, "").trim();
      if (!domainName) {
        return "Invalid .context format: '### Domain:' must include a domain name.";
      }
      if (!PROTOCOL_IDENT.test(domainName)) {
        return `Invalid .context domain '${domainName}': use a PascalCase identifier (e.g. 'Orders') matching [DomainName.ObjectName] message-protocol addressing.`;
      }
      currentDomain = domainName;
      continue;
    }

    const objectMatch = OBJECT_SUBHEADING.exec(line);
    if (objectMatch) {
      const errMsg = finalizeObject();
      if (errMsg) {
        return errMsg;
      }
      if (!currentDomain) {
        return "Invalid .context format: '#### Object:' must appear under a '### Domain: <DomainName>' heading.";
      }
      const objectName = objectMatch[1]!.replace(/[*`]/g, "").trim();
      if (!objectName) {
        return "Invalid .context format: '#### Object:' must include an object name.";
      }
      if (!PROTOCOL_IDENT.test(objectName)) {
        return `Invalid .context domain object '${currentDomain}.${objectName}': use a PascalCase identifier (e.g. 'Order') matching [DomainName.ObjectName] message-protocol addressing.`;
      }
      if (ENTERPRISE_OOP_SUFFIX.test(objectName)) {
        return `Invalid .context domain object '${currentDomain}.${objectName}': name concrete problem-space domain objects, not software/enterprise OOP wrappers (*Service, *Repository, *Controller, *Manager, *Factory, *DTO).`;
      }
      currentObject = {
        domain: currentDomain,
        object: objectName,
        hasContent: false,
      };
      continue;
    }

    if (currentObject && /^none$/i.test(line.trim())) {
      currentObject.hasContent = true;
    }
  }

  if (fence) {
    return "Invalid .context format: unclosed code fence in '## Domains'.";
  }
  const finalErr = finalizeObject();
  if (finalErr) {
    return finalErr;
  }
  if (parsedTraces.length > 0) {
    const semanticErrors = lintTraceSemantics(parsedTraces);
    if (semanticErrors.length > 0) {
      const first = semanticErrors[0]!;
      return `Invalid .context message-protocol in ${first.node}.protocol (${first.code}): ${first.message}`;
    }
  }
  return null;
}

export function validateContextTemplate(content: string): string | null {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  let section: "header" | "problem" | "domains" | null = "header";
  let seenProblem = false;
  let seenDomains = false;
  const problemLines: string[] = [];
  const domainLines: string[] = [];
  let fence: FenceState | null = null;

  for (const line of lines) {
    if (fence) {
      if (isFenceClose(line, fence)) {
        fence = null;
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
      if (opened.lang === "mermaid") {
        return "Invalid .context format: forbidden 'mermaid' fence; use plain-text message-protocol (`text` fence).";
      }
      fence = opened;
      if (section === "problem") {
        problemLines.push(line);
      } else if (section === "domains") {
        domainLines.push(line);
      }
      continue;
    }
    if (/^##[ \t]+/.test(line)) {
      if (PROBLEM_HEADING.test(line)) {
        if (seenProblem) {
          return "Invalid .context format: duplicate '## Problem, Goals & Constraints' section.";
        }
        seenProblem = true;
        section = "problem";
        continue;
      }
      if (DOMAINS_HEADING.test(line)) {
        if (seenDomains) {
          return "Invalid .context format: duplicate '## Domains' section.";
        }
        seenDomains = true;
        section = "domains";
        continue;
      }
      return `Invalid .context format: unexpected top-level section '${line.trim()}'. Use only '## Problem, Goals & Constraints' and '## Domains'.`;
    }
    if (section === "problem") {
      problemLines.push(line);
    } else if (section === "domains") {
      domainLines.push(line);
    }
  }

  if (!seenProblem || !seenDomains) {
    const missing = [
      ...(!seenProblem ? ["## Problem, Goals & Constraints"] : []),
      ...(!seenDomains ? ["## Domains"] : []),
    ];
    return `Invalid .context format: missing required section(s): ${missing.join(", ")}.`;
  }
  if (!problemLines.some((l) => l.trim().length > 0)) {
    return "Invalid .context format: '## Problem, Goals & Constraints' cannot be empty.";
  }

  return validateDomainObjectsSection(domainLines);
}

/** Lightweight guard for partial edit_file snippets on .context (never requires the full document). */
export function validateContextFragment(fragment: string): string | null {
  let fence: FenceState | null = null;
  for (const line of fragment.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (fence) {
      if (isFenceClose(line, fence)) {
        fence = null;
      }
      continue;
    }
    const opened = parseFenceOpen(line);
    if (opened) {
      if (opened.lang === "mermaid") {
        return "Invalid .context format: forbidden 'mermaid' fence; use plain-text message-protocol (`text` fence).";
      }
      fence = opened;
      continue;
    }
    if (/^##[ \t]+/.test(line) && !PROBLEM_HEADING.test(line) && !DOMAINS_HEADING.test(line)) {
      return `Invalid .context format: unexpected top-level section '${line.trim()}'. Use only '## Problem, Goals & Constraints' and '## Domains'.`;
    }
    const objMatch = OBJECT_SUBHEADING.exec(line);
    const objName = objMatch?.[1]?.replace(/[*`]/g, "").trim();
    if (objName && ENTERPRISE_OOP_SUFFIX.test(objName)) {
      return `Invalid .context domain object '${objName}': name concrete problem-space domain objects, not software/enterprise OOP wrappers (*Service, *Repository, *Controller, *Manager, *Factory, *DTO).`;
    }
  }
  return null;
}
