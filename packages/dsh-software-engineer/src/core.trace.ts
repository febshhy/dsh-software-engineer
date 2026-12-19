import { parseProtocolLine, type ProtocolFlag, type ProtocolSegment } from "./core.protocol.js";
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

export type TraceFlag = ProtocolFlag;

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

const ARROW = "→ ";

function failAt(line: number, reason: string): Result<never, TraceParseError> {
  return err({ line, reason });
}

function traceStep(segment: ProtocolSegment, line: number, mode: TraceMode): Result<TraceStep, TraceParseError> {
  const { kind, body, key, node } = segment;
  if (!body) return failAt(line, `'${kind}:' requires a value`);
  if (node && kind !== "State" && kind !== "In" && kind !== "Query") {
    return failAt(line, "an address must be followed by 'State:', 'In:' or 'Query:'");
  }
  switch (kind) {
    case "State":
      return node ? ok({ kind, node, state: body }) : failAt(line, "'State:' must follow a [Subsystem.Node] address");
    case "In":
      return ok({ kind, node, input: body });
    case "Query":
      return ok({ kind, node, query: body });
    case "View":
    case "Sub":
      return ok({ kind, text: body });
    case "Err":
      return ok({ kind, reason: body });
    case "Fx":
      return key === "" ? failAt(line, "'Fx()' key must not be empty") : ok({ kind, key, intent: body });
    case "Port":
      return mode === "tests" && body.endsWith(".live")
        ? failAt(line, `test traces must use fake ports, found '${body}'`)
        : ok({ kind, port: body });
    case "Plain":
      return ok({ kind: "Return", value: body });
  }
}

interface MutableNode {
  step: TraceStep;
  flags: TraceFlag[];
  children: MutableNode[];
}

/** Smart constructor: text -> Ok(Trace) | Err(TraceParseError). */
export function parseTrace(source: string, mode: TraceMode = "any"): Result<Trace, TraceParseError> {
  if (typeof source !== "string" || !source.trim()) return failAt(0, "trace must be non-blank text");
  if (new TextEncoder().encode(source).byteLength > MAX_TRACE_BYTES)
    return failAt(0, `trace exceeds ${MAX_TRACE_BYTES} bytes`);
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > MAX_TRACE_LINES) return failAt(0, `trace exceeds ${MAX_TRACE_LINES} lines`);
  const roots: MutableNode[] = [];
  const stack: { indent: number; depth: number; node: MutableNode }[] = [];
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
    if (isChild) content = content.slice(ARROW.length).trim();
    const chain = parseProtocolLine(content, "strict");
    if (!chain.ok) return failAt(lineNo, chain.reason);
    const { segments } = chain;
    if (!isChild && !segments[0]?.node) return failAt(lineNo, "a root line must start with a [Subsystem.Node] address");
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop();
    const parent = stack.at(-1);
    if (isChild && !parent) return failAt(lineNo, "indented line has no parent");
    let depth = parent?.depth ?? 0;
    let tail = parent?.node;
    for (let i = 0; i < segments.length; i++) {
      if (++depth > MAX_TRACE_DEPTH) return failAt(lineNo, `trace exceeds depth ${MAX_TRACE_DEPTH}`);
      const segment = segments[i]!;
      const parsed = traceStep(segment, lineNo, mode);
      if (!parsed.ok) return parsed;
      let step = parsed.value;
      let flags = segment.flags;
      const next = segments[i + 1];
      if (step.kind === "Return" && next?.kind === "Plain" && !next.node) {
        step = { kind: "Transition", from: step.value, to: next.body };
        flags = [...new Set([...flags, ...next.flags])].sort();
        i++;
      }
      const node: MutableNode = { step, flags, children: [] };
      (tail?.children ?? roots).push(node);
      tail = node;
    }
    if (tail) stack.push({ indent, depth, node: tail });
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
    case "State":
      text = `[${s.node}] State: ${s.state}`;
      break;
    case "In":
      text = `${s.node ? `[${s.node}] ` : ""}In: ${s.input}`;
      break;
    case "Query":
      text = `${s.node ? `[${s.node}] ` : ""}Query: ${s.query}`;
      break;
    case "Transition":
      text = `${s.from} -> ${s.to}`;
      break;
    case "Err":
      text = `Err: ${s.reason}`;
      break;
    case "Fx":
      text = `Fx${s.key ? `(${s.key})` : ""}: ${s.intent}`;
      break;
    case "Port":
      text = s.port;
      break;
    case "View":
      text = `View: ${s.text}`;
      break;
    case "Sub":
      text = `Sub: ${s.text}`;
      break;
    case "Return":
      text = s.value;
      break;
  }
  const flags = node.flags.map(
    (f) => ({ fact: "Fact", duplicate: "duplicate", unchanged: "S unchanged", noFx: "Fx = []" })[f]
  );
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
