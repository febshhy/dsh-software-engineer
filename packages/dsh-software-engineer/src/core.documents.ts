import { err, ok, type Result } from "./core.ids.js";
import { stripBlankEdgeLines } from "./core.protocol.js";
import { parseTrace } from "./core.trace.js";

const MAX_JSON_DEPTH = 12;

const JSON_BRACKET_HANDLERS: Readonly<Record<string, (frames: (Set<string> | null)[]) => string | null>> = {
  "{": (frames) => {
    if (frames.length === MAX_JSON_DEPTH) return "JSON nesting is too deep";
    frames.push(new Set<string>());
    return null;
  },
  "[": (frames) => {
    if (frames.length === MAX_JSON_DEPTH) return "JSON nesting is too deep";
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
    const bracketHandler = Object.hasOwn(JSON_BRACKET_HANDLERS, token) ? JSON_BRACKET_HANDLERS[token] : undefined;
    if (bracketHandler) {
      const failure = bracketHandler(frames);
      if (failure !== null) return err(failure);
    } else if (colon) {
      const keys = frames.at(-1)!;
      const key = JSON.parse(token.slice(0, -colon.length)) as string;
      if (keys.has(key)) return err("JSON contains a duplicate object key");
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
  const block = text.trim();
  if (
    new TextEncoder().encode(block).byteLength > MAX_RESULT_BYTES ||
    !block.startsWith(`${OPEN}\n`) ||
    !block.endsWith(`\n${CLOSE}`) ||
    block.lastIndexOf(OPEN) !== 0 ||
    block.indexOf(CLOSE) !== block.length - CLOSE.length
  )
    return null;

  const fields: Record<string, string> = {};
  const body = block.slice(OPEN.length + 1, -CLOSE.length - 1).trim();
  let observeBeforeVerdict = false;
  for (const line of body.split("\n")) {
    const field = readContractField(line);
    if (!field || /\d/.test(field.key) || Object.hasOwn(fields, field.key)) return null;
    if (field.key === "VERDICT") observeBeforeVerdict = Object.hasOwn(fields, "OBSERVE");
    fields[field.key] = field.value;
  }
  const status = fields.STATUS;
  if (status !== "done" && status !== "evolved" && status !== "failed") return null;
  return { status, fields, observeBeforeVerdict };
}

export const CONTEXT_FILE_PATTERN = /^\.wave\/[a-z0-9]+(?:-[a-z0-9]+)*\/\.context$/;

const ENTERPRISE_OOP_SUFFIX =
  /(?:Service|Repository|Controller|Manager|Factory|Helper|Utils?|DTO|DAO|ViewModel|Presenter|Handler|Adapter|Middleware)$/i;
const PROTOCOL_IDENT = /^[A-Z][A-Za-z0-9]*$/;

const PROBLEM_HEADING = /^##[ \t]+Problem,[ \t]*Goals[ \t]*&[ \t]*Constraints[ \t]*$/i;
const DOMAINS_HEADING = /^##[ \t]+Domains[ \t]*$/i;
const DOMAIN_SUBHEADING = /^###[ \t]+Domain:[ \t]*(.+?)[ \t]*$/i;
const OBJECT_SUBHEADING = /^####[ \t]+Object:[ \t]*(.+?)[ \t]*$/i;
const FACET_BULLET = /^-[ \t]+(?:\*\*)?(State|States|Behaviou?r|Side[ \t-]?Effects?)(?:\*\*)?[ \t]*:[ \t]*(.*)$/i;

function dedentFenceLines(lines: readonly string[], fenceIndent: string): string {
  if (!fenceIndent) return lines.join("\n");
  return lines.map((line) => (line.startsWith(fenceIndent) ? line.slice(fenceIndent.length) : line)).join("\n");
}

function validateContextProtocolBlock(scopeLabel: string, facet: string, rawBlock: string): string | null {
  const preserved = stripBlankEdgeLines(rawBlock);
  if (!preserved) return null;
  if (facet === "protocol" && /^none$/i.test(preserved)) return null;
  if (
    facet === "protocol" ||
    /^\s*(?:→|\[)/.test(preserved) ||
    /\[[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+\]/.test(preserved)
  ) {
    const normalized =
      facet === "sideEffects"
        ? preserved.replace(/^(\[[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+\])[ \t]*$/gm, "$1 State: _")
        : preserved;
    const parsedTrace = parseTrace(normalized, "any");
    if (!parsedTrace.ok) {
      return `Invalid .context message-protocol in ${scopeLabel}.${facet} (line ${parsedTrace.error.line}): ${parsedTrace.error.reason}`;
    }
    if (facet === "protocol") {
      for (const root of parsedTrace.value.roots) {
        const rootNode =
          root.step.kind === "State" || root.step.kind === "In" || root.step.kind === "Query" ? root.step.node : null;
        if (rootNode && rootNode !== scopeLabel) {
          return `Invalid .context message-protocol in ${scopeLabel}.${facet}: root address '[${rootNode}]' must match '[${scopeLabel}]'.`;
        }
      }
    }
  }
  return null;
}

function validateDomainObjectsSection(lines: readonly string[]): string | null {
  let currentDomain: string | null = null;
  let currentObject: {
    domain: string;
    object: string;
    hasContent: boolean;
  } | null = null;
  let activeFacet: "state" | "behaviour" | "sideEffects" | null = null;
  let inFence = false;
  let fenceIndent = "";
  let fenceLines: string[] = [];

  function finalizeObject(): string | null {
    if (!currentObject) return null;
    if (!currentObject.hasContent) {
      return `Invalid .context format: Object '${currentObject.domain}.${currentObject.object}' must include a message-protocol block (or 'none').`;
    }
    return null;
  }

  for (const line of lines) {
    if (inFence) {
      if (/^[ \t]*```[ \t]*$/.test(line)) {
        if (currentObject) {
          currentObject.hasContent = true;
          const block = dedentFenceLines(fenceLines, fenceIndent);
          if (/\b(?:Before|After)\b/.test(block) && /(?:State:|->)/.test(block)) {
            return `Invalid .context format: '${currentObject.domain}.${currentObject.object}' State must use concrete domain state names, never generic 'Before' or 'After'.`;
          }
          const facetLabel = activeFacet === "behaviour" || activeFacet === "sideEffects" ? activeFacet : "protocol";
          const errMsg = validateContextProtocolBlock(
            `${currentObject.domain}.${currentObject.object}`,
            facetLabel,
            block
          );
          if (errMsg) return errMsg;
        }
        inFence = false;
        fenceIndent = "";
        fenceLines = [];
      } else {
        fenceLines.push(line);
      }
      continue;
    }

    const fenceOpen = /^([ \t]*)```([^\s`]*)[ \t]*$/.exec(line);
    if (fenceOpen) {
      const lang = (fenceOpen[2] ?? "").toLowerCase();
      if (lang === "mermaid") {
        return "Invalid .context format: forbidden 'mermaid' fence; use plain-text message-protocol (`text` fence).";
      }
      inFence = true;
      fenceIndent = fenceOpen[1] ?? "";
      fenceLines = [];
      continue;
    }

    const domainMatch = DOMAIN_SUBHEADING.exec(line);
    if (domainMatch) {
      const errMsg = finalizeObject();
      if (errMsg) return errMsg;
      currentObject = null;
      activeFacet = null;
      const domainName = domainMatch[1]!.trim();
      if (!domainName) return "Invalid .context format: '### Domain:' must include a domain name.";
      if (!PROTOCOL_IDENT.test(domainName)) {
        return `Invalid .context domain '${domainName}': use a PascalCase identifier (e.g. 'Orders') matching [DomainName.ObjectName] message-protocol addressing.`;
      }
      currentDomain = domainName;
      continue;
    }

    const objectMatch = OBJECT_SUBHEADING.exec(line);
    if (objectMatch) {
      const errMsg = finalizeObject();
      if (errMsg) return errMsg;
      if (!currentDomain) {
        return "Invalid .context format: '#### Object:' must appear under a '### Domain: <DomainName>' heading.";
      }
      const objectName = objectMatch[1]!.trim();
      if (!objectName) return "Invalid .context format: '#### Object:' must include an object name.";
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
      activeFacet = null;
      continue;
    }

    if (currentObject) {
      const facetMatch = FACET_BULLET.exec(line);
      if (facetMatch) {
        currentObject.hasContent = true;
        const rawFacet = facetMatch[1]!.toLowerCase();
        const inlineValue = facetMatch[2]!.trim();
        if (rawFacet.startsWith("state")) {
          activeFacet = "state";
          const tokens = inlineValue
            .replace(/`/g, "")
            .split(/[,|]/)
            .map((t) => t.trim());
          if (tokens.some((t) => t === "Before" || t === "After")) {
            return `Invalid .context format: '${currentObject.domain}.${currentObject.object}' State must use concrete domain state names, never generic 'Before' or 'After'.`;
          }
        } else if (rawFacet.startsWith("behav")) {
          activeFacet = "behaviour";
          if (inlineValue) {
            const errMsg = validateContextProtocolBlock(
              `${currentObject.domain}.${currentObject.object}`,
              "behaviour",
              inlineValue
            );
            if (errMsg) return errMsg;
          }
        } else {
          activeFacet = "sideEffects";
          if (inlineValue) {
            const errMsg = validateContextProtocolBlock(
              `${currentObject.domain}.${currentObject.object}`,
              "sideEffects",
              inlineValue
            );
            if (errMsg) return errMsg;
          }
        }
        continue;
      }

      if (line.trim()) {
        currentObject.hasContent = true;
        if (activeFacet === "behaviour" || activeFacet === "sideEffects") {
          const itemText = line.trim().replace(/^-\s+/, "");
          const errMsg = validateContextProtocolBlock(
            `${currentObject.domain}.${currentObject.object}`,
            activeFacet,
            itemText
          );
          if (errMsg) return errMsg;
        }
      }
    }
  }

  if (inFence) {
    return "Invalid .context format: unclosed code fence in '## Domains'.";
  }
  return finalizeObject();
}

export function validateContextTemplate(content: string): string | null {
  if (/^[ \t]*```mermaid\b/im.test(content)) {
    return "Invalid .context format: forbidden 'mermaid' fence; use plain-text message-protocol (`text` fence).";
  }

  const lines = content.split(/\r?\n/);
  let section: "header" | "problem" | "domains" | null = "header";
  let seenProblem = false;
  let seenDomains = false;
  const problemLines: string[] = [];
  const domainLines: string[] = [];
  let inFence = false;

  for (const line of lines) {
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      if (section === "problem") problemLines.push(line);
      else if (section === "domains") domainLines.push(line);
      continue;
    }
    if (!inFence && /^##[ \t]+/.test(line)) {
      if (PROBLEM_HEADING.test(line)) {
        if (seenProblem) return "Invalid .context format: duplicate '## Problem, Goals & Constraints' section.";
        seenProblem = true;
        section = "problem";
        continue;
      }
      if (DOMAINS_HEADING.test(line)) {
        if (seenDomains) return "Invalid .context format: duplicate '## Domains' section.";
        seenDomains = true;
        section = "domains";
        continue;
      }
      return `Invalid .context format: unexpected top-level section '${line.trim()}'. Use only '## Problem, Goals & Constraints' and '## Domains'.`;
    }
    if (section === "problem") problemLines.push(line);
    else if (section === "domains") domainLines.push(line);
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
  if (/^[ \t]*```mermaid\b/im.test(fragment)) {
    return "Invalid .context format: forbidden 'mermaid' fence; use plain-text message-protocol (`text` fence).";
  }
  let inFence = false;
  for (const line of fragment.split(/\r?\n/)) {
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^##[ \t]+/.test(line) && !PROBLEM_HEADING.test(line) && !DOMAINS_HEADING.test(line)) {
      return `Invalid .context format: unexpected top-level section '${line.trim()}'. Use only '## Problem, Goals & Constraints' and '## Domains'.`;
    }
    const objMatch = OBJECT_SUBHEADING.exec(line);
    if (objMatch && ENTERPRISE_OOP_SUFFIX.test(objMatch[1]!.trim())) {
      return `Invalid .context domain object '${objMatch[1]!.trim()}': name concrete problem-space domain objects, not software/enterprise OOP wrappers (*Service, *Repository, *Controller, *Manager, *Factory, *DTO).`;
    }
    const facetMatch = FACET_BULLET.exec(line);
    if (facetMatch && facetMatch[1]!.toLowerCase().startsWith("state")) {
      const tokens = facetMatch[2]!
        .replace(/`/g, "")
        .split(/[,|]/)
        .map((t) => t.trim());
      if (tokens.some((t) => t === "Before" || t === "After")) {
        return "Invalid .context format: State must use concrete domain state names, never generic 'Before' or 'After'.";
      }
    }
  }
  return null;
}
