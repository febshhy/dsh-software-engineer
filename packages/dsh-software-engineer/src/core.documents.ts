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

const CONTEXT_SCALAR_KEYS = [
  "CURRENT_NAME",
  "PROJECT_REPO",
  "PROJECT_TYPE",
  "GUI_PRESENT",
  "TOOLCHAIN",
  "VERIFICATION_TIER",
  "PROBLEM",
] as const;

const CONTEXT_ARRAY_KEYS = [
  "IN_SCOPE",
  "OUT_OF_SCOPE",
  "CONSTRAINTS",
  "FACTS",
  "ASSUMPTIONS",
  "OPEN_QUESTIONS",
  "REQUIREMENTS",
] as const;

export function validateContextTemplate(content: string): string | null {
  if (/^#{1,6}\s+/m.test(content)) {
    return "Invalid .context format: do not copy raw markdown headings into .wave/<slug>/.context. Use KEY: value lines and single-line JSON arrays (CURRENT_NAME, PROJECT_REPO, PROJECT_TYPE, GUI_PRESENT, TOOLCHAIN, VERIFICATION_TIER, PROBLEM, IN_SCOPE, OUT_OF_SCOPE, CONSTRAINTS, FACTS, ASSUMPTIONS, OPEN_QUESTIONS, REQUIREMENTS).";
  }
  const fields = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^([A-Z][A-Z0-9_]*):[ \t]*(.*)$/);
    if (match) fields.set(match[1]!, match[2]!.trim());
  }
  const missingScalars = CONTEXT_SCALAR_KEYS.filter((k) => !fields.get(k));
  if (missingScalars.length > 0) {
    return `Invalid .context format: missing required KEY: value line(s): ${missingScalars.join(", ")}.`;
  }
  const projectType = fields.get("PROJECT_TYPE");
  if (projectType !== "existing" && projectType !== "greenfield") {
    return "Invalid .context format: PROJECT_TYPE must be 'existing' or 'greenfield'.";
  }
  const guiPresent = fields.get("GUI_PRESENT");
  if (guiPresent !== "true" && guiPresent !== "false") {
    return "Invalid .context format: GUI_PRESENT must be 'true' or 'false'.";
  }
  const tier = fields.get("VERIFICATION_TIER");
  if (tier !== "pbt_fuzz" && tier !== "targeted_fv" && tier !== "fv_fuzz") {
    return "Invalid .context format: VERIFICATION_TIER must be 'pbt_fuzz', 'targeted_fv', or 'fv_fuzz'.";
  }
  const missingArrays = CONTEXT_ARRAY_KEYS.filter((k) => fields.get(k) === undefined);
  if (missingArrays.length > 0) {
    return `Invalid .context format: missing required single-line JSON array field(s): ${missingArrays.join(", ")} (use [] when unknown).`;
  }
  for (const key of CONTEXT_ARRAY_KEYS) {
    const raw = fields.get(key) ?? "";
    const decoded = parseDocumentJson(raw);
    if (!decoded.ok) {
      return `Invalid .context format: ${key} must be a valid single-line JSON array (use [] when unknown).`;
    }
    const parsed = decoded.value;
    if (!Array.isArray(parsed)) {
      return `Invalid .context format: ${key} must be a JSON array.`;
    }
    if (key === "REQUIREMENTS") {
      for (const item of parsed) {
        const rec = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : null;
        const validDomain = rec !== null && (typeof rec.domain === "string" || rec.domain === null);
        const validObject = rec !== null && (typeof rec.object === "string" || rec.object === null);
        if (
          !rec ||
          typeof rec.id !== "string" ||
          !rec.id.trim() ||
          !validDomain ||
          !validObject ||
          typeof rec.statement !== "string" ||
          !rec.statement.trim() ||
          typeof rec.source !== "string" ||
          !rec.source.trim() ||
          !Array.isArray(rec.acceptance) ||
          !rec.acceptance.every((a) => typeof a === "string")
        ) {
          return 'Invalid .context format: each REQUIREMENTS entry must be {"id":"FR-001","domain":string|null,"object":string|null,"statement":"...","source":"...","acceptance":["[Domain.Object] ..."]}.';
        }
        for (const acc of rec.acceptance as string[]) {
          const preserved = stripBlankEdgeLines(acc);
          if (/^\s*(?:→|\[)/.test(preserved) || /\[[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+\]/.test(preserved)) {
            const parsedTrace = parseTrace(preserved, "any");
            if (!parsedTrace.ok) {
              return `Invalid .context message-protocol in REQUIREMENTS[${rec.id}].acceptance (line ${parsedTrace.error.line}): ${parsedTrace.error.reason}`;
            }
          }
        }
      }
    }
  }
  const rawDomainObjects = fields.get("DOMAIN_OBJECTS");
  if (rawDomainObjects !== undefined) {
    const decoded = parseDocumentJson(rawDomainObjects);
    if (!decoded.ok) {
      return "Invalid .context format: DOMAIN_OBJECTS must be a valid single-line JSON array (use [] when unknown).";
    }
    const parsed = decoded.value;
    if (!Array.isArray(parsed)) {
      return "Invalid .context format: DOMAIN_OBJECTS must be a JSON array.";
    }
    for (const item of parsed) {
      const rec = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : null;
      const isStringArray = (value: unknown): boolean =>
        Array.isArray(value) && value.every((v) => typeof v === "string");
      if (
        !rec ||
        typeof rec.domain !== "string" ||
        !rec.domain.trim() ||
        typeof rec.object !== "string" ||
        !rec.object.trim() ||
        !isStringArray(rec.states) ||
        !isStringArray(rec.behaviour) ||
        !isStringArray(rec.sideEffects)
      ) {
        return 'Invalid .context format: each DOMAIN_OBJECTS entry must be {"domain":"...","object":"...","states":[...],"behaviour":[...],"sideEffects":[...]}.';
      }
      for (const fieldName of ["behaviour", "sideEffects"] as const) {
        for (const traceText of rec[fieldName] as string[]) {
          const preserved = stripBlankEdgeLines(traceText);
          if (/^\s*(?:→|\[)/.test(preserved) || /\[[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+\]/.test(preserved)) {
            const parsedTrace = parseTrace(preserved, "any");
            if (!parsedTrace.ok) {
              return `Invalid .context message-protocol in DOMAIN_OBJECTS[${rec.domain}.${rec.object}].${fieldName} (line ${parsedTrace.error.line}): ${parsedTrace.error.reason}`;
            }
          }
        }
      }
    }
  }
  return null;
}
