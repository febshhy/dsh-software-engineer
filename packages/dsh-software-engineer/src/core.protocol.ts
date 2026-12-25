// Shared by the strict trace verifier and tolerant diagram preview. Both packages
// compile this source locally so their published artifacts remain independent.
export type ProtocolSyntaxMode = "strict" | "preview";
export type ProtocolFlag = "fact" | "duplicate" | "unchanged" | "noFx";

export type ProtocolKind = "State" | "In" | "Query" | "View" | "Sub" | "Err" | "Fx" | "Port" | "Plain";

export interface ProtocolSpan {
  readonly line: number;
  readonly col: number;
  readonly endCol: number;
}

export interface ProtocolLexToken {
  readonly kind: "indent" | "causal" | "arrow" | "segment";
  readonly value: string;
  readonly span: ProtocolSpan;
}

export interface ProtocolSegment {
  readonly kind: ProtocolKind;
  readonly node: string | null;
  readonly key: string | null;
  readonly raw: string;
  readonly body: string;
  readonly flags: ProtocolFlag[];
  readonly annotations: readonly string[];
  readonly span?: ProtocolSpan;
}

export interface ProtocolAstNode {
  readonly kind: ProtocolKind;
  readonly node: string | null;
  readonly key: string | null;
  readonly raw: string;
  readonly body: string;
  readonly flags: readonly ProtocolFlag[];
  readonly annotations: readonly string[];
  readonly span: ProtocolSpan;
  readonly children: readonly ProtocolAstNode[];
}

export type ProtocolIndentStyle = "spaces" | "tabs";

export interface ProtocolSyntaxDiagnostic {
  readonly line: number;
  readonly reason: string;
}

export interface ProtocolAst {
  readonly roots: readonly ProtocolAstNode[];
  readonly diagnostics?: readonly ProtocolSyntaxDiagnostic[];
}

/** Strip leading and trailing blank lines while preserving column indentation on every content line. */
export function stripBlankEdgeLines(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/(?:\r?\n[ \t]*)+$/, "");
}

/**
 * Measure leading indentation on a protocol line.
 * Supports consistent spaces or consistent tabs (`\t`), rejecting mixed styles.
 */
export function measureProtocolIndent(
  line: string,
  expectedStyle: ProtocolIndentStyle | null
):
  | { readonly ok: true; readonly indent: number; readonly rawLen: number; readonly style: ProtocolIndentStyle | null }
  | { readonly ok: false; readonly reason: string } {
  let rawLen = 0;
  let hasSpace = false;
  let hasTab = false;
  while (rawLen < line.length) {
    const ch = line[rawLen];
    if (ch === " ") hasSpace = true;
    else if (ch === "\t") hasTab = true;
    else break;
    rawLen += 1;
  }
  if (rawLen === 0) return { ok: true, indent: 0, rawLen: 0, style: expectedStyle };
  if (hasSpace && hasTab) return { ok: false, reason: "mixed tabs and spaces in indentation" };
  const style: ProtocolIndentStyle = hasTab ? "tabs" : "spaces";
  if (expectedStyle !== null && expectedStyle !== style) {
    return { ok: false, reason: "inconsistent indentation: do not mix tabs and spaces in the same block" };
  }
  return { ok: true, indent: rawLen, rawLen, style };
}

type ProtocolLine =
  | { readonly ok: true; readonly segments: readonly ProtocolSegment[] }
  | { readonly ok: false; readonly reason: string };

const STRICT_ADDRESS = /^\[([A-Z][A-Za-z0-9]*\.[A-Z][A-Za-z0-9]*)\]\s+(.+)$/;
const PREVIEW_ADDRESS = /^\[([\w.-]+\.[\w.-]+)\]\s*(.*)$/;
const PROTOCOL_HEAD = /^(State|In|Query|View|Sub|Err|Fx)(?:\(([^()]*)\))?\s*:/;
const PROTOCOL_PORT = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;

/** Strip trailing annotations, separating known protocol flags from freeform annotations. */
const PROTOCOL_FLAG_TRAITS: Readonly<Record<string, ProtocolFlag>> = {
  Fact: "fact",
  duplicate: "duplicate",
  "S unchanged": "unchanged",
  "Fx = []": "noFx",
};

function protocolAnnotations(label: string): { text: string; flags: ProtocolFlag[]; annotations: string[] } {
  const flags = new Set<ProtocolFlag>();
  const annotations: string[] = [];
  let text = label;
  while (text.endsWith(")")) {
    const start = text.lastIndexOf("(");
    if (start < 1 || !/\s/.test(text[start - 1]!)) break;
    const annotation = text.slice(start + 1, -1);
    if (/\)|->|→/.test(annotation)) break;
    const groupNotes: string[] = [];
    for (const part of annotation.split(",")) {
      const token = part.trim().replace(/\s+/g, " ");
      if (!token) continue;
      const flag = Object.hasOwn(PROTOCOL_FLAG_TRAITS, token) ? PROTOCOL_FLAG_TRAITS[token] : undefined;
      if (flag) flags.add(flag);
      else groupNotes.push(token);
    }
    if (groupNotes.length > 0) annotations.unshift(...groupNotes);
    text = text.slice(0, start).trimEnd();
  }
  return { text, flags: [...flags].sort(), annotations };
}

function protocolSegment(segment: string, mode: ProtocolSyntaxMode, span?: ProtocolSpan): ProtocolSegment {
  const address = (mode === "strict" ? STRICT_ADDRESS : PREVIEW_ADDRESS).exec(segment);
  const node = address?.[1] ?? null;
  const raw = address ? address[2]!.trim() : segment;
  const { text, flags, annotations } = protocolAnnotations(raw);
  const head = PROTOCOL_HEAD.exec(text);
  const sp = span ? { span } : {};
  if (head && (head[1] === "Fx" || head[2] === undefined)) {
    const kind = head[1] as ProtocolKind;
    return {
      kind,
      node,
      raw,
      flags,
      annotations,
      key: head[2]?.trim() ?? null,
      body: text.slice(head[0].length).trim(),
      ...sp,
    };
  }
  return {
    kind: PROTOCOL_PORT.test(text) ? "Port" : "Plain",
    node,
    raw,
    flags,
    annotations,
    key: null,
    body: text,
    ...sp,
  };
}

/** Lex a single protocol line into positioned tokens, respecting quotes and nested delimiters. */
export function lexProtocolSourceLine(line: string, lineNo = 1): readonly ProtocolLexToken[] {
  const tokens: ProtocolLexToken[] = [];
  const indentLen = line.length - line.trimStart().length;
  let pos = indentLen;
  if (indentLen > 0) {
    tokens.push({
      kind: "indent",
      value: line.slice(0, indentLen),
      span: { line: lineNo, col: 1, endCol: indentLen + 1 },
    });
  }
  if (line[pos] === "→") {
    tokens.push({ kind: "causal", value: "→", span: { line: lineNo, col: pos + 1, endCol: pos + 2 } });
    pos += 1;
    while (pos < line.length && line[pos] === " ") pos += 1;
  }
  const delimiters: string[] = [];
  let quote: string | null = null;
  let start = pos;
  for (let i = pos; i <= line.length; i++) {
    const ch = line[i];
    const end = i === line.length;
    if (!end && quote) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (!end && (ch === '"' || ch === "'")) {
      quote = ch;
      continue;
    }
    if (!end && (ch === "(" || ch === "[")) delimiters.push(ch === "(" ? ")" : "]");
    else if (!end && (ch === ")" || ch === "]") && delimiters.at(-1) === ch) delimiters.pop();
    const isArrow = !end && delimiters.length === 0 && (ch === "→" || (ch === "-" && line[i + 1] === ">"));
    if (!end && !isArrow) continue;
    const rawSeg = line.slice(start, i);
    const trimmed = rawSeg.trim();
    if (trimmed) {
      const lead = rawSeg.length - rawSeg.trimStart().length;
      const col = start + lead + 1;
      tokens.push({ kind: "segment", value: trimmed, span: { line: lineNo, col, endCol: col + trimmed.length } });
    }
    if (isArrow) {
      const len = ch === "-" ? 2 : 1;
      tokens.push({
        kind: "arrow",
        value: line.slice(i, i + len),
        span: { line: lineNo, col: i + 1, endCol: i + 1 + len },
      });
      if (len === 2) i += 1;
      start = i + 1;
    }
  }
  return tokens;
}

/** Parse an inline chain, recognizing arrows only at the outermost nesting level (quote-aware). */
export function parseProtocolLine(line: string, mode: ProtocolSyntaxMode, lineNo = 1): ProtocolLine {
  const segments: ProtocolSegment[] = [];
  const delimiters: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i <= line.length; i++) {
    const ch = line[i];
    const end = i === line.length;
    if (!end && quote) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (!end && (ch === '"' || ch === "'")) {
      quote = ch;
      continue;
    }
    if (!end && (ch === "(" || ch === "[")) delimiters.push(ch === "(" ? ")" : "]");
    else if (!end && (ch === ")" || ch === "]")) {
      if (delimiters.at(-1) === ch) delimiters.pop();
      else if (mode === "strict") return { ok: false, reason: `unexpected '${ch}'` };
    }
    if (!end && (delimiters.length || (ch !== "→" && !(ch === "-" && line[i + 1] === ">")))) continue;
    if (mode === "strict") {
      if (quote) return { ok: false, reason: `unterminated ${quote}` };
      if (delimiters.length) return { ok: false, reason: `missing '${delimiters.at(-1)}'` };
      if (!end && (ch !== "-" || line[i - 1] !== " " || line[i + 2] !== " ")) {
        return { ok: false, reason: "inline arrows must use ' -> '" };
      }
    }
    const rawSlice = line.slice(start, i);
    const segment = rawSlice.trim();
    if (segment) {
      const lead = rawSlice.length - rawSlice.trimStart().length;
      const col = start + lead + 1;
      segments.push(protocolSegment(segment, mode, { line: lineNo, col, endCol: col + segment.length }));
    } else if (mode === "strict") {
      return { ok: false, reason: "empty '->' segment" };
    }
    if (ch === "-") i++;
    start = i + 1;
  }
  return { ok: true, segments };
}

interface MutableAstNode {
  readonly kind: ProtocolKind;
  readonly node: string | null;
  readonly key: string | null;
  readonly raw: string;
  readonly body: string;
  readonly flags: readonly ProtocolFlag[];
  readonly annotations: readonly string[];
  readonly span: ProtocolSpan;
  readonly children: MutableAstNode[];
}

const CAUSAL_ARROW = "→ ";

/** Parse a multi-line message-protocol block into a typed, span-annotated AST (indentation-sensitive). */
export function parseProtocolAst(text: string, mode: ProtocolSyntaxMode = "preview"): ProtocolAst {
  const roots: MutableAstNode[] = [];
  const diagnostics: ProtocolSyntaxDiagnostic[] = [];
  const stack: { indent: number; tail: MutableAstNode }[] = [];
  let indentStyle: ProtocolIndentStyle | null = null;
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const lineNo = idx + 1;
    if (!line.trim()) continue;
    const measured = measureProtocolIndent(line, indentStyle);
    if (!measured.ok) {
      diagnostics.push({ line: lineNo, reason: measured.reason });
      continue;
    }
    indentStyle = measured.style;
    const indent = measured.indent;
    const trimmed = line.slice(measured.rawLen);
    const hasCausalArrow = trimmed.startsWith("→");
    const isChild = trimmed.startsWith(CAUSAL_ARROW);
    if (indent === 0 && hasCausalArrow) {
      diagnostics.push({ line: lineNo, reason: "a '→' line must be indented under a parent" });
      continue;
    }
    if (indent > 0 && !isChild) {
      diagnostics.push({ line: lineNo, reason: "indented lines must start with '→ '" });
      continue;
    }
    let lastPoppedIndent: number | undefined;
    while (stack.length && stack.at(-1)!.indent >= indent) {
      lastPoppedIndent = stack.pop()!.indent;
    }
    if (indent > 0 && lastPoppedIndent !== undefined && lastPoppedIndent !== indent) {
      diagnostics.push({ line: lineNo, reason: "inconsistent indentation level" });
      continue;
    }
    if (isChild && stack.length === 0) {
      diagnostics.push({ line: lineNo, reason: "indented line has no parent" });
      continue;
    }
    const contentOffset = measured.rawLen + (isChild ? CAUSAL_ARROW.length : 0);
    const content = line.slice(contentOffset);
    const parsed = parseProtocolLine(content, mode, lineNo);
    if (!parsed.ok) {
      diagnostics.push({ line: lineNo, reason: parsed.reason });
      continue;
    }
    if (parsed.segments.length === 0) continue;
    let tail: MutableAstNode | undefined = stack.at(-1)?.tail;
    for (const seg of parsed.segments) {
      const span = seg.span
        ? { line: seg.span.line, col: seg.span.col + contentOffset, endCol: seg.span.endCol + contentOffset }
        : { line: lineNo, col: contentOffset + 1, endCol: line.length + 1 };
      const astNode: MutableAstNode = {
        kind: seg.kind,
        node: seg.node,
        key: seg.key,
        raw: seg.raw,
        body: seg.body,
        flags: seg.flags,
        annotations: seg.annotations,
        span,
        children: [],
      };
      (tail?.children ?? roots).push(astNode);
      tail = astNode;
    }
    if (tail) stack.push({ indent, tail });
  }
  return diagnostics.length > 0 ? { roots, diagnostics } : { roots };
}

export function splitUnionStates(raw: string, accept: (name: string) => boolean): string[] {
  return raw
    .split(/\s*\|\s*/)
    .map((p) => p.trim())
    .filter(accept);
}
