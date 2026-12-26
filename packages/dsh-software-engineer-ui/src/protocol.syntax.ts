// Shared by the strict trace verifier and tolerant diagram preview. Both packages
// compile this source locally so their published artifacts remain independent.
export type ProtocolSyntaxMode = "strict" | "preview";
export type ProtocolFlag = "fact" | "duplicate" | "unchanged" | "noFx" | "final";

export type ProtocolKind =
  "State" | "In" | "Query" | "View" | "Sub" | "Err" | "Fx" | "Port" | "Plain";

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

/** O(n) zero-backtracking blank-edge stripper preserving column indentation on every content line. */
export function stripBlankEdgeLines(text: string): string {
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const len = src.length;
  let start = 0;
  while (start < len) {
    let i = start;
    while (i < len && (src[i] === " " || src[i] === "\t")) {
      i += 1;
    }
    if (i < len && src[i] === "\r") {
      i += 1;
    }
    if (i < len && src[i] === "\n") {
      start = i + 1;
      continue;
    }
    if (i === len) {
      return "";
    }
    break;
  }
  let end = len;
  while (end > start) {
    let i = end;
    while (i > start && (src[i - 1] === " " || src[i - 1] === "\t")) {
      i -= 1;
    }
    if (i > start && src[i - 1] === "\n") {
      i -= 1;
      if (i > start && src[i - 1] === "\r") {
        i -= 1;
      }
      end = i;
      continue;
    }
    break;
  }
  return src.slice(start, end);
}

/**
 * Measure leading indentation on a protocol line.
 * Supports consistent spaces or consistent tabs (`\t`), rejecting mixed styles.
 */
export function measureProtocolIndent(
  line: string,
  expectedStyle: ProtocolIndentStyle | null,
):
  | {
      readonly ok: true;
      readonly indent: number;
      readonly rawLen: number;
      readonly style: ProtocolIndentStyle | null;
    }
  | { readonly ok: false; readonly reason: string } {
  let rawLen = 0;
  let hasSpace = false;
  let hasTab = false;
  while (rawLen < line.length) {
    const ch = line[rawLen];
    if (ch === " ") {
      hasSpace = true;
    } else if (ch === "\t") {
      hasTab = true;
    } else {
      break;
    }
    rawLen += 1;
  }
  if (rawLen === 0) {
    return { ok: true, indent: 0, rawLen: 0, style: expectedStyle };
  }
  if (hasSpace && hasTab) {
    return { ok: false, reason: "mixed tabs and spaces in indentation" };
  }
  const style: ProtocolIndentStyle = hasTab ? "tabs" : "spaces";
  if (expectedStyle !== null && expectedStyle !== style) {
    return {
      ok: false,
      reason: "inconsistent indentation: do not mix tabs and spaces in the same block",
    };
  }
  return { ok: true, indent: rawLen, rawLen, style };
}

type ProtocolLine =
  | { readonly ok: true; readonly segments: readonly ProtocolSegment[] }
  | { readonly ok: false; readonly reason: string };

const STRICT_ADDRESS = /^\[([A-Z][A-Za-z0-9]*\.[A-Z][A-Za-z0-9]*)\]\s+(.+)$/;
const PREVIEW_ADDRESS = /^\[([\w.-]+\.[\w.-]+)\]\s*(.*)$/;
const PROTOCOL_KEYWORD = /^(State|In|Query|View|Sub|Err|Fx)\b/;
const PROTOCOL_PORT = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;

const OPEN_DELIM: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };
const CLOSE_DELIM: ReadonlySet<string> = new Set([")", "]", "}"]);

/** True when `'` at `index` is an intra-word apostrophe (e.g. `user's`, `can't`) rather than a string quote. */
function isApostrophe(text: string, index: number): boolean {
  if (index <= 0 || index + 1 >= text.length) {
    return false;
  }
  return /[A-Za-z0-9]/.test(text[index - 1]!) && /[A-Za-z0-9]/.test(text[index + 1]!);
}

/** Parse a leading protocol head (`Kind:` or `Fx(key):` / `Err(Type):`) with balanced-paren key support. */
function parseProtocolHead(text: string): {
  readonly kind: ProtocolKind;
  readonly key: string | null;
  readonly bodyOffset: number;
} | null {
  const kw = PROTOCOL_KEYWORD.exec(text);
  if (!kw) {
    return null;
  }
  const kind = kw[1] as ProtocolKind;
  let pos = kw[0].length;
  let key: string | null = null;
  if ((kind === "Fx" || kind === "Err" || kind === "State") && text[pos] === "(") {
    let depth = 0;
    let quote: string | null = null;
    const keyStart = pos + 1;
    let closeIdx = -1;
    for (let i = pos; i < text.length; i++) {
      const ch = text[i]!;
      if (quote) {
        if (ch === "\\" && i + 1 < text.length) {
          i += 1;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || (ch === "'" && !isApostrophe(text, i))) {
        quote = ch;
        continue;
      }
      if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx < 0) {
      return null;
    }
    key = text.slice(keyStart, closeIdx).trim();
    pos = closeIdx + 1;
  }
  while (pos < text.length && (text[pos] === " " || text[pos] === "\t")) {
    pos += 1;
  }
  return text[pos] === ":" ? { kind, key, bodyOffset: pos + 1 } : null;
}

/** Quote- and delimiter-aware splitter on a single-char separator at nesting depth 0. */
function splitTopLevel(raw: string, sep: string): string[] {
  const out: string[] = [];
  const delims: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i <= raw.length; i++) {
    const ch = raw[i];
    const end = i === raw.length;
    if (!end && quote) {
      if (ch === "\\" && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (!end && (ch === '"' || (ch === "'" && !isApostrophe(raw, i)))) {
      quote = ch;
      continue;
    }
    if (!end && ch && Object.hasOwn(OPEN_DELIM, ch)) {
      delims.push(OPEN_DELIM[ch]!);
    } else if (!end && ch && CLOSE_DELIM.has(ch) && delims.at(-1) === ch) {
      delims.pop();
    }
    if (!end && (delims.length > 0 || ch !== sep)) {
      continue;
    }
    out.push(raw.slice(start, i));
    start = i + 1;
  }
  return out;
}

/** Find the matching '(' for a trailing ')' in `text`, respecting quotes and nested parens. */
function findMatchingOpenParen(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) {
        let bs = 0;
        for (let k = i - 1; k >= 0 && text[k] === "\\"; k--) {
          bs += 1;
        }
        if (bs % 2 === 0) {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || (ch === "'" && !isApostrophe(text, i))) {
      quote = ch;
      continue;
    }
    if (ch === ")") {
      depth += 1;
    } else if (ch === "(") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** Strip trailing annotations, separating known protocol flags from freeform annotations. */
const PROTOCOL_FLAG_TRAITS: Readonly<Record<string, ProtocolFlag>> = {
  fact: "fact",
  duplicate: "duplicate",
  "s unchanged": "unchanged",
  "fx = []": "noFx",
  "fx=[]": "noFx",
  final: "final",
};

function protocolAnnotations(label: string): {
  text: string;
  flags: ProtocolFlag[];
  annotations: string[];
} {
  const flags = new Set<ProtocolFlag>();
  const annotations: string[] = [];
  let text = label;
  while (text.endsWith(")")) {
    const start = findMatchingOpenParen(text);
    if (start < 1 || !/\s/.test(text[start - 1]!)) {
      break;
    }
    const annotation = text.slice(start + 1, -1);
    if (/->|→/.test(annotation)) {
      break;
    }
    const groupNotes: string[] = [];
    for (const part of splitTopLevel(annotation, ",")) {
      const token = part.trim().replace(/\s+/g, " ");
      if (!token) {
        continue;
      }
      const norm = token.toLowerCase();
      const flag = Object.hasOwn(PROTOCOL_FLAG_TRAITS, norm)
        ? PROTOCOL_FLAG_TRAITS[norm]
        : undefined;
      if (flag) {
        flags.add(flag);
      } else {
        groupNotes.push(token);
      }
    }
    if (groupNotes.length > 0) {
      annotations.unshift(...groupNotes);
    }
    text = text.slice(0, start).trimEnd();
  }
  return { text, flags: [...flags].sort(), annotations };
}

function protocolSegment(
  segment: string,
  mode: ProtocolSyntaxMode,
  span?: ProtocolSpan,
): ProtocolSegment {
  const address = (mode === "strict" ? STRICT_ADDRESS : PREVIEW_ADDRESS).exec(segment);
  const node = address?.[1] ?? null;
  const raw = address ? address[2]!.trim() : segment;
  const { text, flags, annotations } = protocolAnnotations(raw);
  const head = parseProtocolHead(text);
  const sp = span ? { span } : {};
  if (head) {
    return {
      kind: head.kind,
      node,
      raw,
      flags,
      annotations,
      key: head.key,
      body: text.slice(head.bodyOffset).trim(),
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

interface ScannedChunk {
  readonly kind: "segment" | "arrow";
  readonly value: string;
  readonly span: ProtocolSpan;
}

/** Single-pass O(n) quote- and delimiter-aware scanner shared by both lexer and line parser. */
function scanProtocolChunks(
  line: string,
  startPos: number,
  mode: ProtocolSyntaxMode,
  lineNo: number,
):
  | { readonly ok: true; readonly chunks: readonly ScannedChunk[] }
  | { readonly ok: false; readonly reason: string } {
  const chunks: ScannedChunk[] = [];
  const delimiters: string[] = [];
  let quote: string | null = null;
  let start = startPos;
  for (let i = startPos; i <= line.length; i++) {
    const ch = line[i];
    const end = i === line.length;
    if (!end && quote) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (!end && (ch === '"' || (ch === "'" && !isApostrophe(line, i)))) {
      quote = ch;
      continue;
    }
    if (!end && ch && Object.hasOwn(OPEN_DELIM, ch)) {
      delimiters.push(OPEN_DELIM[ch]!);
    } else if (!end && ch && CLOSE_DELIM.has(ch)) {
      if (delimiters.at(-1) === ch) {
        delimiters.pop();
      } else if (mode === "strict") {
        return { ok: false, reason: `unexpected '${ch}'` };
      }
    }
    const isArrow =
      !end && delimiters.length === 0 && (ch === "→" || (ch === "-" && line[i + 1] === ">"));
    if (!end && !isArrow) {
      continue;
    }
    if (mode === "strict") {
      if (quote) {
        return { ok: false, reason: `unterminated ${quote}` };
      }
      if (delimiters.length) {
        return { ok: false, reason: `missing '${delimiters.at(-1)}'` };
      }
      const validStrictArrow =
        ch === "-" && i > startPos && line[i - 1] === " " && line[i + 2] === " ";
      if (isArrow && !validStrictArrow) {
        return { ok: false, reason: "inline arrows must use ' -> '" };
      }
    }
    const rawSlice = line.slice(start, i);
    const trimmed = rawSlice.trim();
    if (trimmed) {
      const lead = rawSlice.length - rawSlice.trimStart().length;
      const col = start + lead + 1;
      chunks.push({
        kind: "segment",
        value: trimmed,
        span: { line: lineNo, col, endCol: col + trimmed.length },
      });
    } else if (mode === "strict") {
      return { ok: false, reason: "empty '->' segment" };
    }
    if (isArrow) {
      const len = ch === "-" ? 2 : 1;
      chunks.push({
        kind: "arrow",
        value: line.slice(i, i + len),
        span: { line: lineNo, col: i + 1, endCol: i + 1 + len },
      });
      if (len === 2) {
        i += 1;
      }
      start = i + 1;
    }
  }
  return { ok: true, chunks };
}

/** Lex a single protocol line into positioned tokens, respecting quotes and nested delimiters. */
export function lexProtocolSourceLine(line: string, lineNo = 1): readonly ProtocolLexToken[] {
  const tokens: ProtocolLexToken[] = [];
  let indentLen = 0;
  while (indentLen < line.length && (line[indentLen] === " " || line[indentLen] === "\t")) {
    indentLen += 1;
  }
  let pos = indentLen;
  if (indentLen > 0) {
    tokens.push({
      kind: "indent",
      value: line.slice(0, indentLen),
      span: { line: lineNo, col: 1, endCol: indentLen + 1 },
    });
  }
  if (
    line[pos] === "→"
    && (pos + 1 === line.length || line[pos + 1] === " " || line[pos + 1] === "\t")
  ) {
    tokens.push({
      kind: "causal",
      value: "→",
      span: { line: lineNo, col: pos + 1, endCol: pos + 2 },
    });
    pos += 1;
    while (pos < line.length && (line[pos] === " " || line[pos] === "\t")) {
      pos += 1;
    }
  }
  const scanned = scanProtocolChunks(line, pos, "preview", lineNo);
  if (scanned.ok) {
    for (const chunk of scanned.chunks) {
      tokens.push(chunk);
    }
  }
  return tokens;
}

/** Parse an inline chain, recognizing arrows only at the outermost nesting level (quote-aware). */
export function parseProtocolLine(
  line: string,
  mode: ProtocolSyntaxMode,
  lineNo = 1,
): ProtocolLine {
  const scanned = scanProtocolChunks(line, 0, mode, lineNo);
  if (!scanned.ok) {
    return scanned;
  }
  const segments: ProtocolSegment[] = [];
  for (const chunk of scanned.chunks) {
    if (chunk.kind === "segment") {
      segments.push(protocolSegment(chunk.value, mode, chunk.span));
    }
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
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = src.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const lineNo = idx + 1;
    if (!line.trim()) {
      continue;
    }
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
    let popCount = 0;
    let lastPoppedIndent: number | undefined;
    while (popCount < stack.length && stack[stack.length - 1 - popCount]!.indent >= indent) {
      lastPoppedIndent = stack[stack.length - 1 - popCount]!.indent;
      popCount += 1;
    }
    if (indent > 0 && lastPoppedIndent !== undefined && lastPoppedIndent !== indent) {
      diagnostics.push({ line: lineNo, reason: "inconsistent indentation level" });
      continue;
    }
    if (isChild && stack.length - popCount === 0) {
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
    if (parsed.segments.length === 0) {
      continue;
    }
    if (popCount > 0) {
      stack.length -= popCount;
    }
    let tail: MutableAstNode | undefined = stack.at(-1)?.tail;
    for (const seg of parsed.segments) {
      const span = seg.span
        ? {
            line: seg.span.line,
            col: seg.span.col + contentOffset,
            endCol: seg.span.endCol + contentOffset,
          }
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
    if (tail) {
      stack.push({ indent, tail });
    }
  }
  return diagnostics.length > 0 ? { roots, diagnostics } : { roots };
}

/** Quote- and delimiter-aware union state splitter (`A | B | C` at depth 0 only). */
export function splitUnionStates(raw: string, accept: (name: string) => boolean): string[] {
  return splitTopLevel(raw, "|")
    .map((p) => p.trim())
    .filter(accept);
}

/**
 * Normalize a protocol input/query name for reception matching:
 * strips trailing flag/freeform annotations (`(Fact)`, `(duplicate)`, `(Fx = [])`)
 * and any trailing balanced parameter list (`Click(Submit(id))` -> `Click`).
 */
export function normalizeProtocolInputName(label: string): string {
  let text = protocolAnnotations(label.trim()).text.trim();
  if (text.endsWith(")")) {
    const open = findMatchingOpenParen(text);
    if (open > 0) {
      text = text.slice(0, open).trim();
    }
  }
  return text;
}
