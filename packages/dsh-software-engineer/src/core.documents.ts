import { err, ok, type Result } from "./core.ids.js";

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
