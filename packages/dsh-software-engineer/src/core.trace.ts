import { err, ok, type Result } from "./core.ids.js";

// ── Message-Protocol Trace Core (pure, zero I/O) ────────────────────────────
//
// Parses the plain-text `[Subsystem.Node]` call-graph notation into a closed
// tree, renders it canonically, and diffs an expected (design) trace against
// an observed (recorded test-run) trace. Inline chains (`A -> B -> C`) and the
// equivalent indented `→` form produce the same tree.

export const MAX_TRACE_BYTES = 16 * 1024;
export const MAX_TRACE_LINES = 256;
export const MAX_TRACE_DEPTH = 32;
export const TRACE_FLOW_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type TraceFlag = "fact" | "duplicate" | "unchanged" | "noFx";

export type TraceStep =
  | { readonly kind: "State"; readonly node: string; readonly state: string }
  | { readonly kind: "In"; readonly node: string | null; readonly input: string }
  | { readonly kind: "Query"; readonly node: string | null; readonly query: string }
  | { readonly kind: "Transition"; readonly from: string; readonly to: string }
  | { readonly kind: "Err"; readonly reason: string }
  | { readonly kind: "Fx"; readonly key: string | null; readonly intent: string }
  | { readonly kind: "Port"; readonly port: string }
  | { readonly kind: "View"; readonly text: string }
  | { readonly kind: "Sub"; readonly text: string }
  | { readonly kind: "Return"; readonly value: string };

export interface TraceNode {
  readonly step: TraceStep;
  readonly flags: readonly TraceFlag[];
  readonly children: readonly TraceNode[];
}

export interface Trace {
  readonly roots: readonly TraceNode[];
}

export type TraceMode = "tests" | "any";

export interface TraceParseError {
  readonly line: number;
  readonly reason: string;
}

export interface TraceMismatch {
  /** Child-index path from the roots, e.g. "0/2/1". */
  readonly path: string;
  readonly expected: string | null;
  readonly observed: string | null;
}

const ADDRESS = /^\[([A-Z][A-Za-z0-9]*)\.([A-Z][A-Za-z0-9]*)\]\s+(.+)$/;
const PORT = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;
const KEYWORD = /^(?:State|In|Query|View|Sub|Err|Fx(?:\([^()]*\))?)\s*:/;
const TRAILING_ANNOTATION = /\s+\(([^()]*)\)\s*$/;
const ARROW = "→ ";

function failAt(line: number, reason: string): Result<never, TraceParseError> {
  return err({ line, reason });
}

function splitAnnotations(segment: string): { text: string; flags: TraceFlag[] } {
  const flags: TraceFlag[] = [];
  let text = segment.trim();
  for (let match = TRAILING_ANNOTATION.exec(text); match; match = TRAILING_ANNOTATION.exec(text)) {
    for (const raw of match[1]!.split(",")) {
      const token = raw.trim().replace(/\s+/g, " ");
      if (token === "Fact") flags.push("fact");
      else if (token === "duplicate") flags.push("duplicate");
      else if (token === "S unchanged") flags.push("unchanged");
      else if (token === "Fx = []") flags.push("noFx");
      // Other annotations (retry, timeout, while dirty, ...) are descriptive only.
    }
    text = text.slice(0, match.index).trimEnd();
  }
  return { text, flags: [...new Set(flags)].sort() };
}

function keywordStep(text: string, node: string | null, line: number): Result<TraceStep | null, TraceParseError> {
  const colon = text.indexOf(":");
  if (colon < 0 || !KEYWORD.test(text)) return ok(null);
  const head = text.slice(0, colon).trim();
  const body = text.slice(colon + 1).trim();
  if (!body) return failAt(line, `'${head}:' requires a value`);
  if (head === "State") {
    if (node === null) return failAt(line, "'State:' must follow a [Subsystem.Node] address");
    return ok({ kind: "State", node, state: body });
  }
  if (head === "In") return ok({ kind: "In", node, input: body });
  if (head === "Query") return ok({ kind: "Query", node, query: body });
  if (node !== null) return failAt(line, `'${head}:' cannot follow a [Subsystem.Node] address`);
  if (head === "View") return ok({ kind: "View", text: body });
  if (head === "Sub") return ok({ kind: "Sub", text: body });
  if (head === "Err") return ok({ kind: "Err", reason: body });
  const key = head === "Fx" ? null : head.slice(3, -1).trim();
  if (key === "") return failAt(line, "'Fx()' key must not be empty");
  return ok({ kind: "Fx", key, intent: body });
}

function isPlain(segment: string): boolean {
  const { text } = splitAnnotations(segment);
  return !ADDRESS.test(text) && !KEYWORD.test(text) && !PORT.test(text);
}

/** Interprets one line's ` -> ` chain into nested nodes (each segment the child of the previous). */
function parseChain(content: string, line: number, mode: TraceMode): Result<{ head: MutableNode; tail: MutableNode }, TraceParseError> {
  const segments = content.split(" -> ").map((s) => s.trim());
  if (segments.some((s) => !s)) return failAt(line, "empty '->' segment");
  const nodes: MutableNode[] = [];
  for (let i = 0; i < segments.length; i++) {
    const { text, flags } = splitAnnotations(segments[i]!);
    let step: TraceStep | null = null;
    const address = ADDRESS.exec(text);
    if (address) {
      const kw = keywordStep(address[3]!, `${address[1]}.${address[2]}`, line);
      if (!kw.ok) return kw;
      step = kw.value;
      if (!step) return failAt(line, "an address must be followed by 'State:', 'In:' or 'Query:'");
    } else {
      const kw = keywordStep(text, null, line);
      if (!kw.ok) return kw;
      step = kw.value;
    }
    let allFlags = flags;
    if (!step && PORT.test(text)) {
      if (mode === "tests" && text.endsWith(".live")) return failAt(line, `test traces must use fake ports, found '${text}'`);
      step = { kind: "Port", port: text };
    }
    if (!step && i + 1 < segments.length && isPlain(segments[i + 1]!)) {
      const next = splitAnnotations(segments[i + 1]!);
      step = { kind: "Transition", from: text, to: next.text };
      allFlags = [...new Set([...flags, ...next.flags])].sort();
      i++;
    }
    if (!step) step = { kind: "Return", value: text };
    nodes.push({ step, flags: allFlags, children: [] });
  }
  for (let i = 1; i < nodes.length; i++) nodes[i - 1]!.children.push(nodes[i]!);
  return ok({ head: nodes[0]!, tail: nodes.at(-1)! });
}

interface MutableNode {
  step: TraceStep;
  flags: TraceFlag[];
  children: MutableNode[];
}

/** Smart constructor: text -> Ok(Trace) | Err(TraceParseError). */
export function parseTrace(source: string, mode: TraceMode = "any"): Result<Trace, TraceParseError> {
  if (typeof source !== "string" || !source.trim()) return failAt(0, "trace must be non-blank text");
  if (new TextEncoder().encode(source).byteLength > MAX_TRACE_BYTES) return failAt(0, `trace exceeds ${MAX_TRACE_BYTES} bytes`);
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > MAX_TRACE_LINES) return failAt(0, `trace exceeds ${MAX_TRACE_LINES} lines`);
  const roots: MutableNode[] = [];
  const stack: { indent: number; node: MutableNode }[] = [];
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!;
    const lineNo = index + 1;
    if (!raw.trim()) continue;
    if (raw.includes("\t")) return failAt(lineNo, "tabs are not allowed; indent with spaces");
    const indent = raw.length - raw.trimStart().length;
    let content = raw.trim();
    const isChild = content.startsWith(ARROW);
    if (indent === 0 && isChild) return failAt(lineNo, "a '→' line must be indented under a parent");
    if (indent > 0 && !isChild) return failAt(lineNo, "indented lines must start with '→ '");
    if (indent === 0 && !content.startsWith("[")) return failAt(lineNo, "a root line must start with a [Subsystem.Node] address");
    if (isChild) content = content.slice(ARROW.length).trim();
    const chain = parseChain(content, lineNo, mode);
    if (!chain.ok) return chain;
    const { head, tail } = chain.value;
    while (stack.length > 0 && stack.at(-1)!.indent >= indent) stack.pop();
    if (indent === 0) roots.push(head);
    else {
      const parent = stack.at(-1);
      if (!parent) return failAt(lineNo, "indented line has no parent");
      parent.node.children.push(head);
    }
    if (stack.length + 1 > MAX_TRACE_DEPTH) return failAt(lineNo, `trace exceeds depth ${MAX_TRACE_DEPTH}`);
    stack.push({ indent, node: tail });
  }
  return ok({ roots: roots.map(freeze) });
}

function freeze(node: MutableNode): TraceNode {
  return Object.freeze({
    step: Object.freeze({ ...node.step }),
    flags: Object.freeze([...node.flags]),
    children: Object.freeze(node.children.map(freeze)),
  });
}

/** One canonical line per step; inline and indented forms render identically. */
export function renderStep(node: TraceNode): string {
  const s = node.step;
  let text: string;
  switch (s.kind) {
    case "State": text = `[${s.node}] State: ${s.state}`; break;
    case "In": text = `${s.node ? `[${s.node}] ` : ""}In: ${s.input}`; break;
    case "Query": text = `${s.node ? `[${s.node}] ` : ""}Query: ${s.query}`; break;
    case "Transition": text = `${s.from} -> ${s.to}`; break;
    case "Err": text = `Err: ${s.reason}`; break;
    case "Fx": text = `Fx${s.key ? `(${s.key})` : ""}: ${s.intent}`; break;
    case "Port": text = s.port; break;
    case "View": text = `View: ${s.text}`; break;
    case "Sub": text = `Sub: ${s.text}`; break;
    case "Return": text = s.value; break;
  }
  const flags = node.flags.map((f) => ({ fact: "Fact", duplicate: "duplicate", unchanged: "S unchanged", noFx: "Fx = []" })[f]);
  return flags.length > 0 ? `${text.replace(/\s+/g, " ")} (${flags.join(", ")})` : text.replace(/\s+/g, " ");
}

export function renderTrace(trace: Trace): string {
  const out: string[] = [];
  const walk = (node: TraceNode, depth: number): void => {
    out.push(depth === 0 ? renderStep(node) : `${"  ".repeat(depth)}${ARROW}${renderStep(node)}`);
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const root of trace.roots) walk(root, 0);
  return out.join("\n");
}

/** Deterministic structural diff: Ok when observed matches expected exactly (order-sensitive). */
export function diffTrace(expected: Trace, observed: Trace): Result<void, TraceMismatch> {
  const compare = (exp: readonly TraceNode[], obs: readonly TraceNode[], prefix: string): TraceMismatch | null => {
    const length = Math.max(exp.length, obs.length);
    for (let i = 0; i < length; i++) {
      const path = prefix ? `${prefix}/${i}` : `${i}`;
      const e = exp[i];
      const o = obs[i];
      const eLine = e ? renderStep(e) : null;
      const oLine = o ? renderStep(o) : null;
      if (eLine !== oLine) return { path, expected: eLine, observed: oLine };
      const nested = compare(e!.children, o!.children, path);
      if (nested) return nested;
    }
    return null;
  };
  const mismatch = compare(expected.roots, observed.roots, "");
  return mismatch ? err(mismatch) : ok(undefined);
}
