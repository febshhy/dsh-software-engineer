// Shared by the strict trace verifier and tolerant diagram preview. Both packages
// compile this source locally so their published artifacts remain independent.
export type ProtocolSyntaxMode = "strict" | "preview";
export type ProtocolFlag = "fact" | "duplicate" | "unchanged" | "noFx";

type ProtocolKind = "State" | "In" | "Query" | "View" | "Sub" | "Err" | "Fx" | "Port" | "Plain";

export interface ProtocolSegment {
  readonly kind: ProtocolKind;
  readonly node: string | null;
  readonly key: string | null;
  readonly raw: string;
  readonly body: string;
  readonly flags: ProtocolFlag[];
}

type ProtocolLine =
  | { readonly ok: true; readonly segments: readonly ProtocolSegment[] }
  | { readonly ok: false; readonly reason: string };

const STRICT_ADDRESS = /^\[([A-Z][A-Za-z0-9]*\.[A-Z][A-Za-z0-9]*)\]\s+(.+)$/;
const PREVIEW_ADDRESS = /^\[([\w.-]+\.[\w.-]+)\]\s*(.*)$/;
const PROTOCOL_HEAD = /^(State|In|Query|View|Sub|Err|Fx)(?:\(([^()]*)\))?\s*:/;
const PROTOCOL_PORT = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;

/** Strip trailing annotations but keep parenthesized arrow expressions as payload. */
function protocolAnnotations(label: string): { text: string; flags: ProtocolFlag[] } {
  const flags = new Set<ProtocolFlag>();
  let text = label;
  while (text.endsWith(")")) {
    const start = text.lastIndexOf("(");
    if (start < 1 || !/\s/.test(text[start - 1]!)) break;
    const annotation = text.slice(start + 1, -1);
    if (/\)|->|→/.test(annotation)) break;
    for (const part of annotation.split(",")) {
      const token = part.trim().replace(/\s+/g, " ");
      if (token === "Fact") flags.add("fact");
      else if (token === "duplicate") flags.add("duplicate");
      else if (token === "S unchanged") flags.add("unchanged");
      else if (token === "Fx = []") flags.add("noFx");
    }
    text = text.slice(0, start).trimEnd();
  }
  return { text, flags: [...flags].sort() };
}

function protocolSegment(segment: string, mode: ProtocolSyntaxMode): ProtocolSegment {
  const address = (mode === "strict" ? STRICT_ADDRESS : PREVIEW_ADDRESS).exec(segment);
  const node = address?.[1] ?? null;
  const raw = address ? address[2]!.trim() : segment;
  const { text, flags } = protocolAnnotations(raw);
  const head = PROTOCOL_HEAD.exec(text);
  if (head && (head[1] === "Fx" || head[2] === undefined)) {
    const kind = head[1] as ProtocolKind;
    return { kind, node, raw, flags, key: head[2]?.trim() ?? null, body: text.slice(head[0].length).trim() };
  }
  return { kind: PROTOCOL_PORT.test(text) ? "Port" : "Plain", node, raw, flags, key: null, body: text };
}

/** Parse an inline chain, recognizing arrows only at the outermost nesting level. */
export function parseProtocolLine(line: string, mode: ProtocolSyntaxMode): ProtocolLine {
  const segments: ProtocolSegment[] = [];
  const delimiters: string[] = [];
  let start = 0;
  for (let i = 0; i <= line.length; i++) {
    const ch = line[i];
    if (ch === "(" || ch === "[") delimiters.push(ch === "(" ? ")" : "]");
    else if (ch === ")" || ch === "]") {
      if (delimiters.at(-1) === ch) delimiters.pop();
      else if (mode === "strict") return { ok: false, reason: `unexpected '${ch}'` };
    }
    const end = i === line.length;
    if (!end && (delimiters.length || (ch !== "→" && !(ch === "-" && line[i + 1] === ">")))) continue;
    if (mode === "strict") {
      if (delimiters.length) return { ok: false, reason: `missing '${delimiters.at(-1)}'` };
      if (!end && (ch !== "-" || line[i - 1] !== " " || line[i + 2] !== " ")) {
        return { ok: false, reason: "inline arrows must use ' -> '" };
      }
    }
    const segment = line.slice(start, i).trim();
    if (segment) segments.push(protocolSegment(segment, mode));
    else if (mode === "strict") return { ok: false, reason: "empty '->' segment" };
    if (ch === "-") i++;
    start = i + 1;
  }
  return { ok: true, segments };
}
