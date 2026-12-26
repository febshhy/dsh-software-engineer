import { err, ok, type Result } from "./core.ids.js";
import {
  measureProtocolIndent,
  normalizeProtocolInputName,
  type ProtocolFlag,
  type ProtocolIndentStyle,
  type ProtocolSegment,
  parseProtocolLine,
  splitUnionStates,
  stripBlankEdgeLines,
} from "./core.protocol.js";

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

function traceStep(
  segment: ProtocolSegment,
  line: number,
  mode: TraceMode,
): Result<TraceStep, TraceParseError> {
  const { kind, body, key, node } = segment;
  if (!body) {
    return failAt(line, `'${kind}:' requires a value`);
  }
  if (node && kind !== "State" && kind !== "In" && kind !== "Query") {
    return failAt(line, "an address must be followed by 'State:', 'In:' or 'Query:'");
  }
  switch (kind) {
    case "State":
      return node
        ? ok({ kind, node, state: body })
        : failAt(line, "'State:' must follow a [Subsystem.Node] address");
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
      return key === ""
        ? failAt(line, "'Fx()' key must not be empty")
        : ok({ kind, key, intent: body });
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
export function parseTrace(
  source: string,
  mode: TraceMode = "any",
): Result<Trace, TraceParseError> {
  if (typeof source !== "string" || !source.trim()) {
    return failAt(0, "trace must be non-blank text");
  }
  if (new TextEncoder().encode(source).byteLength > MAX_TRACE_BYTES) {
    return failAt(0, `trace exceeds ${MAX_TRACE_BYTES} bytes`);
  }
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > MAX_TRACE_LINES) {
    return failAt(0, `trace exceeds ${MAX_TRACE_LINES} lines`);
  }
  const roots: MutableNode[] = [];
  const stack: { indent: number; depth: number; node: MutableNode }[] = [];
  let indentStyle: ProtocolIndentStyle | null = null;
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!;
    const lineNo = index + 1;
    if (!raw.trim()) {
      continue;
    }
    const measured = measureProtocolIndent(raw, indentStyle);
    if (!measured.ok) {
      return failAt(lineNo, measured.reason);
    }
    indentStyle = measured.style;
    const indent = measured.indent;
    let content = raw.slice(measured.rawLen).trimEnd();
    const hasCausalArrow = content.startsWith("→");
    const isChild = content.startsWith(ARROW);
    if (indent === 0 && hasCausalArrow) {
      return failAt(lineNo, "a '→' line must be indented under a parent");
    }
    if (indent > 0 && !isChild) {
      return failAt(lineNo, "indented lines must start with '→ '");
    }
    if (isChild) {
      content = content.slice(ARROW.length).trim();
    }
    const chain = parseProtocolLine(content, "strict");
    if (!chain.ok) {
      return failAt(lineNo, chain.reason);
    }
    const { segments } = chain;
    if (!isChild && !segments[0]?.node) {
      return failAt(lineNo, "a root line must start with a [Subsystem.Node] address");
    }
    let lastPoppedIndent: number | undefined;
    while (stack.length && stack.at(-1)!.indent >= indent) {
      lastPoppedIndent = stack.pop()!.indent;
    }
    if (indent > 0 && lastPoppedIndent !== undefined && lastPoppedIndent !== indent) {
      return failAt(lineNo, "inconsistent indentation level");
    }
    const parent = stack.at(-1);
    if (isChild && !parent) {
      return failAt(lineNo, "indented line has no parent");
    }
    let depth = parent?.depth ?? 0;
    let tail = parent?.node;
    for (let i = 0; i < segments.length; i++) {
      depth++;
      if (depth > MAX_TRACE_DEPTH) {
        return failAt(lineNo, `trace exceeds depth ${MAX_TRACE_DEPTH}`);
      }
      const segment = segments[i]!;
      const parsed = traceStep(segment, lineNo, mode);
      if (!parsed.ok) {
        return parsed;
      }
      let step = parsed.value;
      let flags = segment.flags;
      const next = segments[i + 1];
      if (step.kind === "Return" && next?.kind === "Plain" && !next.node) {
        step = { kind: "Transition", from: step.value, to: next.body };
        flags = [...new Set([...flags, ...next.flags])].sort();
        const afterNext = segments[i + 2];
        const continuesChain = afterNext?.kind === "Plain" && !afterNext.node;
        if (!continuesChain) {
          i++;
        }
      }
      const node: MutableNode = { step, flags, children: [] };
      (tail?.children ?? roots).push(node);
      tail = node;
    }
    if (tail) {
      stack.push({ indent, depth, node: tail });
    }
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
    (f) =>
      ({
        fact: "Fact",
        duplicate: "duplicate",
        unchanged: "S unchanged",
        noFx: "Fx = []",
        final: "final",
      })[f],
  );
  return flags.length > 0
    ? `${text.replace(/\s+/g, " ")} (${flags.join(", ")})`
    : text.replace(/\s+/g, " ");
}

export function renderTrace(trace: Trace): string {
  const out: string[] = [];

  function walk(node: TraceNode, depth: number): void {
    out.push(depth === 0 ? renderStep(node) : `${"  ".repeat(depth)}${ARROW}${renderStep(node)}`);
    for (const child of node.children) {
      walk(child, depth + 1);
    }
  }

  for (const root of trace.roots) {
    walk(root, 0);
  }
  return out.join("\n");
}

/** Deterministic structural diff: Ok when observed matches expected exactly (order-sensitive). */
export function diffTrace(expected: Trace, observed: Trace): Result<void, TraceMismatch> {
  function compare(
    exp: readonly TraceNode[],
    obs: readonly TraceNode[],
    prefix: string,
  ): TraceMismatch | null {
    const length = Math.max(exp.length, obs.length);
    for (let i = 0; i < length; i++) {
      const path = prefix ? `${prefix}/${i}` : `${i}`;
      const e = exp[i];
      const o = obs[i];
      const eLine = e ? renderStep(e) : null;
      const oLine = o ? renderStep(o) : null;
      if (eLine !== oLine) {
        return { path, expected: eLine, observed: oLine };
      }
      const nested = compare(e!.children, o!.children, path);
      if (nested) {
        return nested;
      }
    }
    return null;
  }

  const mismatch = compare(expected.roots, observed.roots, "");
  return mismatch ? err(mismatch) : ok(undefined);
}

export interface TraceSemanticError {
  readonly code:
    | "fact-rejected"
    | "error-atomicity-violation"
    | "idempotency-violation"
    | "direct-cross-node-call"
    | "unspecified-reception"
    | "unreachable-state"
    | "nondeterministic-transition";
  readonly node: string;
  readonly message: string;
}

function normalizeStateName(raw: string): string {
  const trimmed = raw.trim();
  const paren = trimmed.indexOf("(");
  return paren > 0 && trimmed.endsWith(")") ? trimmed.slice(0, paren).trim() : trimmed;
}

function normalizeTraceInput(label: string): string {
  return normalizeProtocolInputName(label);
}

/** Pure EFSM/CFSM semantic linter enforced at write time on .context and W1/W2 protocol blocks. */
export function lintTraceSemantics(traces: readonly Trace[]): readonly TraceSemanticError[] {
  const errors: TraceSemanticError[] = [];
  const handlersByNode = new Map<string, Set<string>>();
  const sends: { readonly fromNode: string; readonly toNode: string; readonly input: string }[] =
    [];
  const initialStates = new Map<string, Set<string>>();
  const allStates = new Map<string, Set<string>>();
  const transitionsByNode = new Map<string, Map<string, Set<string>>>();
  const detTable = new Map<string, string>();

  function addState(scope: string, name: string): void {
    (allStates.get(scope) ?? allStates.set(scope, new Set()).get(scope)!).add(name);
  }

  function addEdge(scope: string, from: string, to: string): void {
    addState(scope, from);
    addState(scope, to);
    const adj = transitionsByNode.get(scope) ?? transitionsByNode.set(scope, new Map()).get(scope)!;
    (adj.get(from) ?? adj.set(from, new Set()).get(from)!).add(to);
  }

  function walk(
    node: TraceNode,
    curScope: string | null,
    viaBoundary: boolean,
    inFx: boolean,
  ): void {
    const step = node.step;
    const stepNode =
      step.kind === "State" || step.kind === "In" || step.kind === "Query" ? step.node : null;
    const scope = stepNode ?? curScope;
    if (step.kind === "State" && scope) {
      const union = splitUnionStates(step.state, (name) => name.length > 0);
      const first = union[0] ? normalizeStateName(union[0]) : "";
      if (first) {
        (initialStates.get(scope) ?? initialStates.set(scope, new Set()).get(scope)!).add(first);
      }
      for (const member of union) {
        const name = normalizeStateName(member);
        if (name) {
          addState(scope, name);
        }
      }
    }
    if (stepNode && curScope && stepNode !== curScope && !viaBoundary) {
      errors.push({
        code: "direct-cross-node-call",
        node: curScope,
        message: `Direct cross-node call to '[${stepNode}]' without an intervening Fx or Query`,
      });
    }
    if (step.kind === "In") {
      const norm = normalizeTraceInput(step.input);
      if (inFx && curScope && stepNode && stepNode !== curScope) {
        sends.push({ fromNode: curScope, toNode: stepNode, input: norm });
      }
      if (scope && (!inFx || node.children.length > 0)) {
        (handlersByNode.get(scope) ?? handlersByNode.set(scope, new Set()).get(scope)!).add(norm);
      }
      const isFact = node.flags.includes("fact");
      const isDup = node.flags.includes("duplicate");
      const stepInput = step.input;
      const rawInput = stepInput.trim();

      function checkInTransition(ch: TraceNode): void {
        if (ch.step.kind !== "Transition" || !scope) {
          return;
        }
        const from = normalizeStateName(ch.step.from);
        const to = normalizeStateName(ch.step.to);
        if (!from || !to) {
          return;
        }
        addEdge(scope, from, to);
        if (isDup) {
          return;
        }
        const detKey = `${scope}\0${from}\0${rawInput}`;
        const prevTo = detTable.get(detKey);
        if (prevTo !== undefined && prevTo !== to) {
          errors.push({
            code: "nondeterministic-transition",
            node: scope,
            message: `Nondeterministic transition on (${from}, ${rawInput}): '${prevTo}' vs '${to}'`,
          });
          return;
        }
        detTable.set(detKey, to);
      }

      function pushDupFx(intent: string): void {
        errors.push({
          code: "idempotency-violation",
          node: scope ?? "protocol",
          message: `Duplicate input '${stepInput}' emits side effect '${intent}'`,
        });
      }

      const errChild = node.children.find((ch) => ch.step.kind === "Err");
      for (const ch of node.children) {
        checkInTransition(ch);
        if (ch.step.kind === "Transition" && ch.step.from !== ch.step.to) {
          for (const gch of ch.children.filter((n) => n.step.kind === "Err")) {
            const reason = (gch.step as Extract<TraceStep, { kind: "Err" }>).reason;
            errors.push({
              code: "error-atomicity-violation",
              node: scope ?? "protocol",
              message: `Error '${reason}' mutates state ${ch.step.from} -> ${ch.step.to}`,
            });
          }
        }
        if (errChild?.step.kind === "Err" && ch.step.kind === "Fx") {
          errors.push({
            code: "error-atomicity-violation",
            node: scope ?? "protocol",
            message: `Error '${errChild.step.reason}' emits side effect '${ch.step.intent}'`,
          });
        }
        if (isFact && ch.step.kind === "Err") {
          errors.push({
            code: "fact-rejected",
            node: scope ?? "protocol",
            message: `External Fact '${step.input}' cannot be rejected with Err: ${ch.step.reason}`,
          });
        }
        if (!isDup) {
          continue;
        }
        if (ch.step.kind === "Fx") {
          pushDupFx(ch.step.intent);
        } else if (ch.step.kind === "Transition") {
          if (ch.step.from !== ch.step.to) {
            errors.push({
              code: "idempotency-violation",
              node: scope ?? "protocol",
              message: `Duplicate input '${step.input}' mutates state ${ch.step.from} -> ${ch.step.to}`,
            });
          }
          for (const gch of ch.children.filter((n) => n.step.kind === "Fx")) {
            pushDupFx((gch.step as Extract<TraceStep, { kind: "Fx" }>).intent);
          }
        }
      }
    }
    if (step.kind === "Query" && scope) {
      (handlersByNode.get(scope) ?? handlersByNode.set(scope, new Set()).get(scope)!).add(
        normalizeTraceInput(step.query),
      );
    }
    if (step.kind === "Err") {
      for (const ch of node.children) {
        if (ch.step.kind === "Fx") {
          errors.push({
            code: "error-atomicity-violation",
            node: scope ?? "protocol",
            message: `Error '${step.reason}' emits side effect '${ch.step.intent}'`,
          });
        }
      }
    }
    const isBound = step.kind === "Fx" || step.kind === "Query" || step.kind === "Port";
    let nextVia = viaBoundary;
    if (isBound) {
      nextVia = true;
    } else if (stepNode) {
      nextVia = false;
    }
    let nextInFx = inFx;
    if (step.kind === "Fx") {
      nextInFx = true;
    } else if (step.kind !== "Port" && stepNode) {
      nextInFx = false;
    }
    for (const ch of node.children) {
      walk(ch, scope, nextVia, nextInFx);
    }
  }

  for (const trace of traces) {
    for (const root of trace.roots) {
      walk(root, null, false, false);
    }
  }
  for (const s of sends) {
    const targetHandlers = handlersByNode.get(s.toNode);
    if (targetHandlers && targetHandlers.size > 0 && !targetHandlers.has(s.input)) {
      errors.push({
        code: "unspecified-reception",
        node: s.toNode,
        message: `Unspecified reception: '${s.fromNode}' sends '${s.input}' but '${s.toNode}' defines no handler`,
      });
    }
  }
  for (const [scope, initials] of initialStates) {
    const known = allStates.get(scope);
    if (!known || known.size <= initials.size) {
      continue;
    }
    const adj = transitionsByNode.get(scope);
    const visited = new Set<string>(initials);
    const queue = [...initials];
    for (let head = 0; head < queue.length; head += 1) {
      const cur = queue[head]!;
      for (const next of adj?.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    for (const st of known) {
      if (!visited.has(st)) {
        errors.push({
          code: "unreachable-state",
          node: scope,
          message: `State '${st}' in '[${scope}]' is unreachable from initial State: ${[...initials].join(", ")}`,
        });
      }
    }
  }
  return errors;
}

const PROTOCOL_ADDRESS_RE = /\[[A-Z][A-Za-z0-9]*\.[A-Z][A-Za-z0-9]*\]/;

function parseProtocolFenceBlock(
  role: string,
  blockLines: readonly string[],
  fenceIndent: string,
  fenceOpenLine: number,
): Result<Trace | null, string> {
  const dedented = fenceIndent
    ? blockLines.map((l) => (l.startsWith(fenceIndent) ? l.slice(fenceIndent.length) : l))
    : blockLines;
  const firstNonBlankIdx = dedented.findIndex((l) => l.trim().length > 0);
  if (firstNonBlankIdx < 0) {
    return ok(null);
  }
  const body = stripBlankEdgeLines(dedented.join("\n"));
  if (!PROTOCOL_ADDRESS_RE.test(body) || !/(?:->|→)/.test(body)) {
    return ok(null);
  }
  const parsed = parseTrace(body, "any");
  if (!parsed.ok) {
    const absLine = fenceOpenLine + 1 + firstNonBlankIdx + Math.max(0, parsed.error.line - 1);
    return err(
      `Artifact for '${role}' has invalid message-protocol at line ${absLine}: ${parsed.error.reason}`,
    );
  }
  return ok(parsed.value);
}

/** Validate all fenced plain-text message-protocol blocks in a markdown design artifact (banning mermaid). */
export function validateMarkdownProtocolBlocks(
  role: string,
  content: string,
): Result<void, string> {
  const lines = content
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let fenceIndent = "";
  let fenceLang = "";
  let fenceOpenLine = 0;
  let blockLines: string[] = [];
  const parsedTraces: Trace[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineNo = i + 1;
    if (fenceChar === null) {
      const open = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (!open) {
        continue;
      }
      const marker = open[2]!;
      const char = marker[0] as "`" | "~";
      const info = open[3] ?? "";
      if (char === "`" && info.includes("`")) {
        continue;
      }
      fenceChar = char;
      fenceLen = marker.length;
      fenceIndent = open[1] ?? "";
      fenceLang = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      fenceOpenLine = lineNo;
      blockLines = [];
      if (fenceLang === "mermaid") {
        return err(
          `Artifact for '${role}' uses forbidden 'mermaid' fence at line ${lineNo}; use plain-text message-protocol blocks instead.`,
        );
      }
      continue;
    }
    const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (!close || close[1]![0] !== fenceChar || close[1]!.length < fenceLen) {
      blockLines.push(line);
      continue;
    }
    const isProtocolFence =
      fenceLang === "" || fenceLang === "text" || fenceLang === "txt" || fenceLang === "protocol";
    if (isProtocolFence) {
      const parsedBlock = parseProtocolFenceBlock(role, blockLines, fenceIndent, fenceOpenLine);
      if (!parsedBlock.ok) {
        return parsedBlock;
      }
      if (parsedBlock.value) {
        parsedTraces.push(parsedBlock.value);
      }
    }
    fenceChar = null;
    fenceLen = 0;
    fenceIndent = "";
    fenceLang = "";
    blockLines = [];
  }
  if (parsedTraces.length > 0) {
    const semanticErrors = lintTraceSemantics(parsedTraces);
    if (semanticErrors.length > 0) {
      const first = semanticErrors[0]!;
      return err(
        `Artifact for '${role}' violates message-protocol semantics (${first.code} in ${first.node}): ${first.message}`,
      );
    }
  }
  return ok(undefined);
}
