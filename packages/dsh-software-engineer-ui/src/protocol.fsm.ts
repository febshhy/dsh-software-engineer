import {
  parseProtocolAst,
  splitUnionStates,
  type ProtocolAst,
  type ProtocolAstNode,
  type ProtocolFlag,
  type ProtocolSyntaxDiagnostic,
} from "./protocol.syntax.js";

// Pure 2-layer Message Protocol extractor: Per-Node Extended FSM + Inter-Node Causal Effect Graph (Zero DOM, Zero I/O).

export interface ProtocolState {
  readonly name: string;
  readonly params?: string;
  readonly views: readonly string[];
  readonly subs: readonly string[];
}

export interface ProtocolQuery {
  readonly query: string;
  readonly port?: string;
  readonly portMode?: "live" | "fake";
  readonly annotations?: readonly string[];
  readonly returns?: string;
}

export interface ProtocolTransition {
  readonly id: number;
  readonly from: string;
  readonly to: string;
  readonly trigger?: string;
  readonly triggerKind?: "request" | "fact" | "duplicate";
  readonly error?: string;
  readonly output?: string;
  readonly effectIds?: readonly number[];
  readonly flags?: readonly ProtocolFlag[];
  readonly status?: "observed" | "expected" | "mismatch";
}

export interface ProtocolMachine {
  readonly name: string;
  readonly initialState?: string;
  readonly states: readonly string[];
  readonly stateDetails: readonly ProtocolState[];
  readonly transitions: readonly ProtocolTransition[];
  readonly queries: readonly ProtocolQuery[];
  readonly errors: readonly string[];
}

export interface ProtocolEffectLink {
  readonly id: number;
  readonly fromNode: string;
  readonly fromTransitionId?: number;
  readonly key?: string;
  readonly intent: string;
  readonly port?: string;
  readonly portMode?: "live" | "fake";
  readonly portAnnotations?: readonly string[];
  readonly toNode?: string;
  readonly toInput?: string;
  readonly toInputKind?: "request" | "fact" | "duplicate";
  readonly flags?: readonly ProtocolFlag[];
}

export type ProtocolStepKind =
  "node" | "input" | "query" | "transition" | "error" | "effect" | "port" | "return" | "view" | "sub";

export interface ProtocolStep {
  readonly depth: number;
  readonly kind: ProtocolStepKind;
  readonly label: string;
  readonly subsystem?: string;
  readonly from?: string;
  readonly to?: string;
  readonly key?: string;
  readonly flags?: readonly ProtocolFlag[];
}

export interface ParsedProtocol {
  readonly machines: readonly ProtocolMachine[];
  readonly effects: readonly ProtocolEffectLink[];
  readonly steps: readonly ProtocolStep[];
  readonly ast: ProtocolAst;
}

interface MutableStateDetail {
  readonly name: string;
  params?: string;
  readonly views: string[];
  readonly subs: string[];
}

interface MutableTransition {
  readonly id: number;
  readonly from: string;
  readonly to: string;
  readonly trigger?: string;
  readonly triggerKind?: "request" | "fact" | "duplicate";
  error?: string;
  output?: string;
  readonly effectIds: number[];
  readonly flags?: readonly ProtocolFlag[];
}

interface MutableMachine {
  readonly name: string;
  initialState?: string;
  readonly states: string[];
  readonly stateMap: Map<string, MutableStateDetail>;
  readonly transitions: MutableTransition[];
  readonly queries: ProtocolQuery[];
  readonly errors: string[];
}

function addUnique(list: string[], value: string): void {
  const trimmed = value.trim();
  if (trimmed && !list.includes(trimmed)) list.push(trimmed);
}

function getOrCreateMachine(map: Map<string, MutableMachine>, name: string): MutableMachine {
  const existing = map.get(name);
  if (existing) return existing;
  const created: MutableMachine = { name, states: [], stateMap: new Map(), transitions: [], queries: [], errors: [] };
  map.set(name, created);
  return created;
}

const STATE_PARAM_RE = /^([A-Za-z_][\w.-]*)\((.+)\)$/;

function normalizeStateName(raw: string): { readonly name: string; readonly params?: string } {
  const trimmed = raw.trim();
  const match = STATE_PARAM_RE.exec(trimmed);
  if (match) {
    const params = match[2]!.trim();
    return params ? { name: match[1]!, params } : { name: match[1]! };
  }
  return { name: trimmed };
}

function ensureState(machine: MutableMachine, raw: string): MutableStateDetail {
  const { name, params } = normalizeStateName(raw);
  addUnique(machine.states, name);
  let detail = machine.stateMap.get(name);
  if (!detail) {
    detail = { name, ...(params ? { params } : {}), views: [], subs: [] };
    machine.stateMap.set(name, detail);
  } else if (params && !detail.params) {
    detail.params = params;
  }
  return detail;
}

function detectPortMode(port: string): "live" | "fake" | undefined {
  if (port.endsWith(".live")) return "live";
  if (port.endsWith(".fake")) return "fake";
  return undefined;
}

function inputKindFromFlags(flags: readonly ProtocolFlag[]): "request" | "fact" | "duplicate" {
  if (flags.includes("duplicate")) return "duplicate";
  if (flags.includes("fact")) return "fact";
  return "request";
}

function mergeFlags(a: readonly ProtocolFlag[], b: readonly ProtocolFlag[]): ProtocolFlag[] {
  return [...new Set([...a, ...b])].sort();
}

const MAX_PROTOCOL_PARSE_CHARS = 65_536;
const PLACEHOLDER_STATE_RE = /^(?:\?+|before|after|fromstate|tostate|state)$/i;

function isKnownName(value: string): boolean {
  const { name } = normalizeStateName(value);
  return Boolean(name) && !PLACEHOLDER_STATE_RE.test(name);
}

export function parseMessageProtocol(text: string): ParsedProtocol {
  if (!text || text.length > MAX_PROTOCOL_PARSE_CHARS) {
    return { machines: [], effects: [], steps: [], ast: { roots: [] } };
  }
  const ast = parseProtocolAst(text, "preview");
  const machines = new Map<string, MutableMachine>();
  const effects: ProtocolEffectLink[] = [];
  const steps: ProtocolStep[] = [];
  let nextTxId = 1;
  let nextFxId = 1;

  const isPlainState = (n: ProtocolAstNode): boolean =>
    n.kind === "Plain" && isKnownName(n.body) && !n.raw.startsWith("[");

  function extractEffectTarget(fxNode: ProtocolAstNode): {
    port?: string;
    portMode?: "live" | "fake";
    portAnnotations?: readonly string[];
    toNode?: string;
    toInput?: string;
    toInputKind?: "request" | "fact" | "duplicate";
  } {
    let port: string | undefined;
    let portMode: "live" | "fake" | undefined;
    let portAnnotations: readonly string[] | undefined;
    let toNode: string | undefined;
    let toInput: string | undefined;
    let toInputKind: "request" | "fact" | "duplicate" | undefined;

    function inspect(nodes: readonly ProtocolAstNode[]): void {
      for (const ch of nodes) {
        if (!port && (ch.kind === "Port" || (ch.kind === "Plain" && !ch.node && ch.body.toLowerCase() !== "done"))) {
          port = ch.body;
          portMode = detectPortMode(ch.body);
          if (ch.annotations.length > 0) portAnnotations = ch.annotations;
          inspect(ch.children);
        } else if (!toNode && ch.node) {
          toNode = ch.node;
          if (ch.kind === "In" || ch.kind === "Query") {
            toInput = ch.body;
            if (ch.kind === "In") toInputKind = inputKindFromFlags(ch.flags);
          } else {
            const firstIn = ch.children.find((g) => !g.node && (g.kind === "In" || g.kind === "Query"));
            if (firstIn) {
              toInput = firstIn.body;
              if (firstIn.kind === "In") toInputKind = inputKindFromFlags(firstIn.flags);
            }
          }
        }
      }
    }
    inspect(fxNode.children);
    return {
      ...(port ? { port } : {}),
      ...(portMode ? { portMode } : {}),
      ...(portAnnotations ? { portAnnotations } : {}),
      ...(toNode ? { toNode } : {}),
      ...(toInput ? { toInput } : {}),
      ...(toInputKind ? { toInputKind } : {}),
    };
  }

  function extractQuery(queryNode: ProtocolAstNode): ProtocolQuery {
    let port: string | undefined;
    let portMode: "live" | "fake" | undefined;
    let annotations: readonly string[] | undefined;
    let returns: string | undefined;
    function inspect(nodes: readonly ProtocolAstNode[]): void {
      for (const ch of nodes) {
        if (ch.node) continue;
        if (!port && ch.kind === "Port") {
          port = ch.body;
          portMode = detectPortMode(ch.body);
          if (ch.annotations.length > 0) annotations = ch.annotations;
          inspect(ch.children);
        } else if (!returns && ch.kind === "Plain") {
          returns = ch.body;
        }
      }
    }
    inspect(queryNode.children);
    return {
      query: queryNode.body,
      ...(port ? { port } : {}),
      ...(portMode ? { portMode } : {}),
      ...(annotations ? { annotations } : {}),
      ...(returns ? { returns } : {}),
    };
  }

  function walk(
    node: ProtocolAstNode,
    depth: number,
    curMachine: MutableMachine | undefined,
    curTrigger: string,
    curTriggerFlags: readonly ProtocolFlag[],
    scopeBox: { lastTx?: MutableTransition; state: string }
  ): void {
    let machine = curMachine;
    let trigger = curTrigger;
    let triggerFlags = curTriggerFlags;
    let d = depth;
    const flagProp = node.flags.length > 0 ? { flags: node.flags } : {};

    if (node.node) {
      machine = getOrCreateMachine(machines, node.node);
      trigger = "";
      triggerFlags = [];
      scopeBox = { state: machine.initialState ?? "" };
      steps.push({ depth: d++, subsystem: machine.name, kind: "node", label: `[${machine.name}]` });
    }
    if (!machine) {
      for (const ch of node.children) walk(ch, d, machine, trigger, triggerFlags, scopeBox);
      return;
    }

    if (node.raw) {
      const nodeKindTraits: Readonly<Partial<Record<ProtocolAstNode["kind"], () => void>>> = {
        State: () => {
          const parts = splitUnionStates(node.body, isKnownName);
          for (const part of parts) {
            const detail = ensureState(machine, part);
            if (!scopeBox.state || parts.length === 1) scopeBox.state = detail.name;
            if (!machine.initialState) machine.initialState = detail.name;
          }
          steps.push({ depth: d++, subsystem: machine.name, label: node.raw, kind: "transition", ...flagProp });
        },
        In: () => {
          trigger = node.raw.slice(node.raw.indexOf(":") + 1).trim();
          triggerFlags = node.flags;
          scopeBox = { state: scopeBox.state };
          steps.push({ depth: d++, subsystem: machine.name, label: node.raw, kind: "input", ...flagProp });
        },
        Query: () => {
          trigger = node.body;
          triggerFlags = node.flags;
          scopeBox = { state: scopeBox.state };
          machine.queries.push(extractQuery(node));
          steps.push({ depth: d++, subsystem: machine.name, label: node.raw, kind: "query", ...flagProp });
        },
        Err: () => {
          const message = node.body;
          addUnique(machine.errors, message);
          if (!scopeBox.lastTx) {
            const merged = mergeFlags(triggerFlags, node.flags);
            const fromTo = scopeBox.state || "*";
            const tx: MutableTransition = {
              id: nextTxId++,
              from: fromTo,
              to: fromTo,
              ...(trigger ? { trigger, triggerKind: inputKindFromFlags(triggerFlags) } : {}),
              error: message,
              output: `Err: ${message}`,
              effectIds: [],
              ...(merged.length ? { flags: merged } : {}),
            };
            scopeBox.lastTx = tx;
            machine.transitions.push(tx);
          } else if (!scopeBox.lastTx.error) {
            scopeBox.lastTx.error = message;
          }
          steps.push({ depth: d++, subsystem: machine.name, label: node.raw, kind: "error", ...flagProp });
        },
        Fx: () => {
          const fxLabel = node.key ? `Fx(${node.key}): ${node.body}` : node.body;
          const fxId = nextFxId++;
          const target = extractEffectTarget(node);
          effects.push({
            id: fxId,
            fromNode: machine.name,
            ...(scopeBox.lastTx ? { fromTransitionId: scopeBox.lastTx.id } : {}),
            ...(node.key ? { key: node.key } : {}),
            intent: node.body,
            ...target,
            ...(node.flags.length ? { flags: node.flags } : {}),
          });
          if (scopeBox.lastTx) {
            scopeBox.lastTx.effectIds.push(fxId);
            if (fxLabel)
              scopeBox.lastTx.output = scopeBox.lastTx.output ? `${scopeBox.lastTx.output}, ${fxLabel}` : fxLabel;
          }
          steps.push({
            depth: d++,
            subsystem: machine.name,
            label: node.raw,
            kind: "effect",
            ...(node.key ? { key: node.key } : {}),
            ...flagProp,
          });
        },
        View: () => {
          if (scopeBox.state) addUnique(ensureState(machine, scopeBox.state).views, node.body);
          steps.push({ depth: d++, subsystem: machine.name, label: node.raw, kind: "view", ...flagProp });
        },
        Sub: () => {
          if (scopeBox.state) {
            const subLabel = node.annotations.length > 0 ? `${node.body} (${node.annotations.join(", ")})` : node.body;
            addUnique(ensureState(machine, scopeBox.state).subs, subLabel);
          }
          steps.push({ depth: d++, subsystem: machine.name, label: node.raw, kind: "sub", ...flagProp });
        },
      };
      const kindTrait = nodeKindTraits[node.kind];
      if (kindTrait) {
        kindTrait();
      } else if (isPlainState(node) && node.children.some((ch) => !ch.node && isPlainState(ch))) {
        function emitChain(
          cur: ProtocolAstNode,
          curDepth: number,
          activeBox: { lastTx?: MutableTransition; state: string }
        ): void {
          const plainChildren = cur.children.filter((ch) => !ch.node && isPlainState(ch));
          const otherChildren = cur.children.filter((ch) => ch.node || !isPlainState(ch));
          const ensureUnion = (raw: string) => {
            const ns = splitUnionStates(raw, isKnownName);
            return (ns.length ? ns : [raw]).map((p) => ensureState(machine!, p));
          };
          const fromDetails = ensureUnion(cur.body);
          for (const nextNode of plainChildren) {
            const sameState = nextNode.body.trim() === "S" && !machine!.stateMap.has("S");
            const explicitTargets = sameState ? [] : ensureUnion(nextNode.body);
            const merged = mergeFlags(triggerFlags, mergeFlags(cur.flags, nextNode.flags));
            let branchBox: { lastTx?: MutableTransition; state: string } = activeBox;
            for (const fromDetail of fromDetails) {
              for (const toDetail of sameState ? [fromDetail] : explicitTargets) {
                const tx: MutableTransition = {
                  id: nextTxId++,
                  from: fromDetail.name,
                  to: toDetail.name,
                  ...(trigger ? { trigger, triggerKind: inputKindFromFlags(triggerFlags) } : {}),
                  effectIds: [],
                  ...(merged.length ? { flags: merged } : {}),
                };
                branchBox = { lastTx: tx, state: toDetail.name };
                activeBox.lastTx = tx;
                activeBox.state = toDetail.name;
                machine!.transitions.push(tx);
              }
            }
            steps.push({
              depth: curDepth,
              subsystem: machine!.name,
              kind: "transition",
              from: fromDetails[0]!.name,
              to: sameState ? fromDetails[0]!.name : explicitTargets[0]!.name,
              label: `${cur.raw} → ${nextNode.raw}`,
              ...(merged.length ? { flags: merged } : {}),
            });
            if (nextNode.children.some((g) => !g.node && isPlainState(g))) emitChain(nextNode, curDepth + 1, branchBox);
            else
              for (const grand of nextNode.children)
                walk(grand, curDepth + 1, machine, trigger, triggerFlags, branchBox);
          }
          for (const other of otherChildren) {
            walk(other, curDepth + 1, machine, trigger, triggerFlags, activeBox);
          }
        }
        emitChain(node, d, scopeBox);
        return;
      } else {
        steps.push({
          depth: d++,
          subsystem: machine.name,
          label: node.raw,
          kind: node.kind === "Port" ? "port" : "return",
          ...flagProp,
        });
      }
    }

    for (const ch of node.children) walk(ch, d, machine, trigger, triggerFlags, scopeBox);
  }

  for (const root of ast.roots) walk(root, 0, undefined, "", [], { state: "" });

  const resultMachines: ProtocolMachine[] = [...machines.values()].map((m) => ({
    name: m.name,
    ...(m.initialState ? { initialState: m.initialState } : {}),
    states: m.states,
    stateDetails: [...m.stateMap.values()],
    transitions: m.transitions.map((t) => ({
      id: t.id,
      from: t.from,
      to: t.to,
      ...(t.trigger ? { trigger: t.trigger } : {}),
      ...(t.triggerKind ? { triggerKind: t.triggerKind } : {}),
      ...(t.error ? { error: t.error } : {}),
      ...(t.output ? { output: t.output } : {}),
      ...(t.effectIds.length ? { effectIds: t.effectIds } : {}),
      ...(t.flags ? { flags: t.flags } : {}),
    })),
    queries: m.queries,
    errors: m.errors,
  }));

  return { machines: resultMachines, effects, steps, ast };
}

export type ProtocolDiagnosticCode =
  | "indentation-error"
  | "unreachable-state"
  | "non-deterministic-transition"
  | "unspecified-reception"
  | "dangling-effect"
  | "idempotency-violation"
  | "live-port-in-test"
  | "fact-rejected"
  | "error-atomicity-violation"
  | "direct-cross-node-call";

export interface ProtocolDiagnostic {
  readonly code: ProtocolDiagnosticCode;
  readonly severity: "warn" | "error";
  readonly node: string;
  readonly message: string;
}

export interface ProtocolCoverage {
  readonly visitedStates: number;
  readonly totalStates: number;
  readonly matchedTransitions: number;
  readonly totalTransitions: number;
  readonly matchedEffects: number;
  readonly totalEffects: number;
}

/** Synthesize a whole-system Extended FSM + CFSM Causal Effect Graph across multiple protocol blocks. */
export function mergeParsedProtocols(protocols: readonly ParsedProtocol[]): ParsedProtocol {
  const machines = new Map<string, MutableMachine>();
  const effects: ProtocolEffectLink[] = [];
  const effectKeys = new Set<string>();
  const steps: ProtocolStep[] = [];
  const roots: ProtocolAstNode[] = [];
  const diagnostics: ProtocolSyntaxDiagnostic[] = [];
  let nextTxId = 1;
  let nextFxId = 1;

  for (const parsed of protocols) {
    roots.push(...parsed.ast.roots);
    if (parsed.ast.diagnostics?.length) diagnostics.push(...parsed.ast.diagnostics);
    steps.push(...parsed.steps);
    for (const m of parsed.machines) {
      const target = getOrCreateMachine(machines, m.name);
      if (m.initialState && !target.initialState) target.initialState = m.initialState;
      for (const s of m.states) addUnique(target.states, s);
      for (const sd of m.stateDetails) {
        const dst = ensureState(target, sd.params ? `${sd.name}(${sd.params})` : sd.name);
        for (const v of sd.views) addUnique(dst.views, v);
        for (const sub of sd.subs) addUnique(dst.subs, sub);
      }
      for (const err of m.errors) addUnique(target.errors, err);
      for (const q of m.queries) {
        if (!target.queries.some((eq) => eq.query === q.query && eq.port === q.port && eq.returns === q.returns)) {
          target.queries.push(q);
        }
      }
      for (const tr of m.transitions) {
        const dup = target.transitions.some(
          (et) =>
            et.from === tr.from &&
            et.to === tr.to &&
            (et.trigger ?? "") === (tr.trigger ?? "") &&
            (et.error ?? "") === (tr.error ?? "")
        );
        if (!dup) {
          target.transitions.push({
            id: nextTxId++,
            from: tr.from,
            to: tr.to,
            ...(tr.trigger ? { trigger: tr.trigger } : {}),
            ...(tr.triggerKind ? { triggerKind: tr.triggerKind } : {}),
            ...(tr.error ? { error: tr.error } : {}),
            ...(tr.output ? { output: tr.output } : {}),
            effectIds: [...(tr.effectIds ?? [])],
            ...(tr.flags ? { flags: tr.flags } : {}),
          });
        }
      }
    }
    for (const fx of parsed.effects) {
      const sig = `${fx.fromNode}|${fx.key ?? ""}|${fx.intent}|${fx.port ?? ""}|${fx.toNode ?? ""}|${fx.toInput ?? ""}`;
      if (effectKeys.has(sig)) continue;
      effectKeys.add(sig);
      effects.push({ ...fx, id: nextFxId++ });
    }
  }

  const mergedMachines: ProtocolMachine[] = [...machines.values()].map((m) => ({
    name: m.name,
    ...(m.initialState ? { initialState: m.initialState } : {}),
    states: m.states,
    stateDetails: [...m.stateMap.values()],
    transitions: m.transitions.map((t) => ({
      id: t.id,
      from: t.from,
      to: t.to,
      ...(t.trigger ? { trigger: t.trigger } : {}),
      ...(t.triggerKind ? { triggerKind: t.triggerKind } : {}),
      ...(t.error ? { error: t.error } : {}),
      ...(t.output ? { output: t.output } : {}),
      ...(t.effectIds.length ? { effectIds: t.effectIds } : {}),
      ...(t.flags ? { flags: t.flags } : {}),
    })),
    queries: m.queries,
    errors: m.errors,
  }));

  return {
    machines: mergedMachines,
    effects,
    steps,
    ast: diagnostics.length > 0 ? { roots, diagnostics } : { roots },
  };
}

function normalizeInputLabel(label: string): string {
  return label
    .replace(
      /\s+\((?:Fact|duplicate|S unchanged|Fx = \[\])(?:\s*,\s*(?:Fact|duplicate|S unchanged|Fx = \[\]))*\)\s*$/,
      ""
    )
    .trim();
}

/**
 * Static EFSM + CFSM protocol linter grounded in formal automata theory:
 * - Offside-rule indentation/syntax errors (AST diagnostics)
 * - Reachability via BFS from initial state s0 (detects unreachable states & disconnected cycles)
 * - EFSM determinism: δ(s, i) must not branch to distinct target states for the same non-error input
 * - Brand-Zafiropulo (1983) CFSM unspecified reception: every !M sent to a modeled target must be handled
 * - Idempotency for duplicate facts, dangling sends, and test port hygiene
 */
export function lintParsedProtocol(
  parsed: ParsedProtocol,
  options?: { readonly isTestTrace?: boolean }
): readonly ProtocolDiagnostic[] {
  const diags: ProtocolDiagnostic[] = [];
  const pushDiag = (code: ProtocolDiagnosticCode, severity: "warn" | "error", node: string, message: string): void => {
    diags.push({ code, severity, node, message });
  };

  for (const syntaxErr of parsed.ast.diagnostics ?? []) {
    pushDiag("indentation-error", "error", `line ${syntaxErr.line}`, syntaxErr.reason);
  }

  const machineByName = new Map<string, ProtocolMachine>();
  for (const m of parsed.machines) machineByName.set(m.name, m);

  for (const m of parsed.machines) {
    // 1. Formal reachability: BFS from initial state s0 over concrete transitions
    if (m.states.length > 1 && m.transitions.length > 0) {
      const adj = new Map<string, string[]>();
      for (const tr of m.transitions) {
        if (tr.from === "*" || tr.to === "*") continue;
        const nexts = adj.get(tr.from) ?? [];
        nexts.push(tr.to);
        adj.set(tr.from, nexts);
      }
      const start = m.initialState ?? m.states[0]!;
      const reachable = new Set<string>([start]);
      const queue: string[] = [start];
      for (let head = 0; head < queue.length; head++) {
        const cur = queue[head]!;
        for (const nxt of adj.get(cur) ?? []) {
          if (!reachable.has(nxt)) {
            reachable.add(nxt);
            queue.push(nxt);
          }
        }
      }
      for (const s of m.states) {
        if (!reachable.has(s)) {
          pushDiag("unreachable-state", "warn", m.name, `State '${s}' is unreachable from initial state '${start}'`);
        }
      }
    }

    // 2. EFSM determinism: check δ(from, trigger, triggerKind) -> unique target state for non-error transitions
    const detTargets = new Map<
      string,
      { readonly from: string; readonly trigger: string; readonly targets: Set<string> }
    >();
    for (const tr of m.transitions) {
      if (tr.triggerKind === "fact" && tr.error) {
        pushDiag(
          "fact-rejected",
          "error",
          m.name,
          `External Fact '${tr.trigger ?? ""}' cannot be rejected with Err: ${tr.error}`
        );
      }
      if (tr.error) {
        if (tr.from !== tr.to) {
          pushDiag(
            "error-atomicity-violation",
            "error",
            m.name,
            `Error '${tr.error}' mutates state ${tr.from} -> ${tr.to}`
          );
        }
        if ((tr.effectIds?.length ?? 0) > 0) {
          pushDiag(
            "error-atomicity-violation",
            "error",
            m.name,
            `Error '${tr.error}' emits ${tr.effectIds!.length} side effect(s)`
          );
        }
      }
      if (tr.triggerKind === "duplicate") {
        if (tr.from !== tr.to) {
          pushDiag(
            "idempotency-violation",
            "error",
            m.name,
            `Duplicate input '${tr.trigger ?? ""}' mutates state ${tr.from} -> ${tr.to}`
          );
        }
        if ((tr.effectIds?.length ?? 0) > 0) {
          pushDiag(
            "idempotency-violation",
            "error",
            m.name,
            `Duplicate input '${tr.trigger ?? ""}' emits ${tr.effectIds!.length} effect(s)`
          );
        }
      }
      if (!tr.error && tr.from !== "*" && tr.to !== "*" && tr.trigger) {
        const normTrigger = normalizeInputLabel(tr.trigger);
        const detKey = `${tr.from}\0${normTrigger}\0${tr.triggerKind ?? "request"}`;
        const entry = detTargets.get(detKey) ?? { from: tr.from, trigger: normTrigger, targets: new Set<string>() };
        entry.targets.add(tr.to);
        detTargets.set(detKey, entry);
      }
    }
    for (const entry of detTargets.values()) {
      if (entry.targets.size > 1) {
        diags.push({
          code: "non-deterministic-transition",
          severity: "warn",
          node: m.name,
          message: `Non-deterministic transition from '${entry.from}' on '${entry.trigger}' -> {${[...entry.targets].join(", ")}}`,
        });
      }
    }
  }

  // 3. CFSM checks: dangling send, Brand-Zafiropulo unspecified reception, test port hygiene
  for (const fx of parsed.effects) {
    if (!fx.port && !fx.toNode) {
      pushDiag("dangling-effect", "warn", fx.fromNode, `Effect '${fx.intent}' has no target port or node`);
    }
    if (fx.toNode && fx.toInput) {
      const target = machineByName.get(fx.toNode);
      if (target && (target.transitions.length > 0 || target.queries.length > 0)) {
        const want = normalizeInputLabel(fx.toInput);
        const handled =
          target.transitions.some((tr) => tr.trigger && normalizeInputLabel(tr.trigger) === want) ||
          target.queries.some((q) => normalizeInputLabel(q.query) === want);
        if (!handled) {
          pushDiag(
            "unspecified-reception",
            "warn",
            fx.toNode,
            `Unspecified reception: '${fx.fromNode}' sends '${want}' but '${fx.toNode}' defines no handler`
          );
        }
      }
    }
    if (options?.isTestTrace && fx.portMode === "live") {
      pushDiag("live-port-in-test", "error", fx.fromNode, `Test trace uses live port '${fx.port}'`);
    }
  }
  // 4. Subsystem boundary isolation: cross-node calls must go through Fx, Query, or Port
  function checkDirectCrossNode(node: ProtocolAstNode, curMachine: string | undefined, viaBoundary: boolean): void {
    const machine = node.node ?? curMachine;
    if (node.node && curMachine && node.node !== curMachine && !viaBoundary) {
      pushDiag(
        "direct-cross-node-call",
        "error",
        curMachine,
        `Direct cross-node call to '[${node.node}]' without an intervening Fx or Query`
      );
    }
    const isBound = node.kind === "Fx" || node.kind === "Query" || node.kind === "Port";
    for (const ch of node.children) checkDirectCrossNode(ch, machine, isBound ? true : node.node ? false : viaBoundary);
  }
  for (const root of parsed.ast.roots) checkDirectCrossNode(root, undefined, false);

  return diags;
}

/** Behavioral coverage between expected (design) and observed (recorded test) protocol models. */
export function computeProtocolCoverage(expected: ParsedProtocol, observed: ParsedProtocol): ProtocolCoverage {
  const obsStates = new Set<string>();
  const obsTxs = new Set<string>();
  for (const m of observed.machines) {
    for (const s of m.states) obsStates.add(`${m.name}|${s}`);
    for (const tr of m.transitions) obsTxs.add(`${m.name}|${tr.from}|${tr.to}|${tr.trigger ?? ""}`);
  }
  const obsFx = new Set(observed.effects.map((fx) => `${fx.fromNode}|${fx.intent}|${fx.toNode ?? ""}`));

  let visitedStates = 0;
  let totalStates = 0;
  let matchedTransitions = 0;
  let totalTransitions = 0;
  for (const m of expected.machines) {
    for (const s of m.states) {
      totalStates += 1;
      if (obsStates.has(`${m.name}|${s}`)) visitedStates += 1;
    }
    for (const tr of m.transitions) {
      totalTransitions += 1;
      if (obsTxs.has(`${m.name}|${tr.from}|${tr.to}|${tr.trigger ?? ""}`)) matchedTransitions += 1;
    }
  }
  let matchedEffects = 0;
  const totalEffects = expected.effects.length;
  for (const fx of expected.effects) {
    if (obsFx.has(`${fx.fromNode}|${fx.intent}|${fx.toNode ?? ""}`)) matchedEffects += 1;
  }
  return { visitedStates, totalStates, matchedTransitions, totalTransitions, matchedEffects, totalEffects };
}
