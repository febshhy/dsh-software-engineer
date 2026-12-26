import {
  type ProtocolAst,
  type ProtocolAstNode,
  type ProtocolFlag,
  type ProtocolSyntaxDiagnostic,
  parseProtocolAst,
  splitUnionStates,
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
  readonly handledInputs?: readonly string[];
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
  | "node"
  | "input"
  | "query"
  | "transition"
  | "error"
  | "effect"
  | "port"
  | "return"
  | "view"
  | "sub";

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
  flags?: ProtocolFlag[];
}

interface MutableMachine {
  readonly name: string;
  initialState?: string;
  readonly states: string[];
  readonly stateMap: Map<string, MutableStateDetail>;
  readonly transitions: MutableTransition[];
  readonly queries: ProtocolQuery[];
  readonly errors: string[];
  readonly handledInputs: string[];
}

function addUnique(list: string[], value: string): void {
  const trimmed = value.trim();
  if (trimmed && !list.includes(trimmed)) {
    list.push(trimmed);
  }
}

function getOrCreateMachine(map: Map<string, MutableMachine>, name: string): MutableMachine {
  const existing = map.get(name);
  if (existing) {
    return existing;
  }
  const created: MutableMachine = {
    name,
    states: [],
    stateMap: new Map(),
    transitions: [],
    queries: [],
    errors: [],
    handledInputs: [],
  };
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
  if (port.endsWith(".live")) {
    return "live";
  }
  if (port.endsWith(".fake")) {
    return "fake";
  }
  return undefined;
}

function inputKindFromFlags(flags: readonly ProtocolFlag[]): "request" | "fact" | "duplicate" {
  if (flags.includes("duplicate")) {
    return "duplicate";
  }
  if (flags.includes("fact")) {
    return "fact";
  }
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

  interface ExtractedEffectTarget {
    readonly port?: string;
    readonly portMode?: "live" | "fake";
    readonly portAnnotations?: readonly string[];
    readonly toNode?: string;
    readonly toInput?: string;
    readonly toInputKind?: "request" | "fact" | "duplicate";
  }

  function extractEffectTargets(fxNode: ProtocolAstNode): readonly ExtractedEffectTarget[] {
    const targets: ExtractedEffectTarget[] = [];

    function extractTargetFromNode(ch: ProtocolAstNode): {
      readonly toNode?: string;
      readonly toInput?: string;
      readonly toInputKind?: "request" | "fact" | "duplicate";
    } {
      const toNode = ch.node ?? undefined;
      if (ch.kind === "In" || ch.kind === "Query") {
        return {
          ...(toNode ? { toNode } : {}),
          toInput: ch.body,
          ...(ch.kind === "In" ? { toInputKind: inputKindFromFlags(ch.flags) } : {}),
        };
      }
      const firstIn = ch.children.find((g) => !g.node && (g.kind === "In" || g.kind === "Query"));
      if (!firstIn) {
        return { ...(toNode ? { toNode } : {}) };
      }
      return {
        ...(toNode ? { toNode } : {}),
        toInput: firstIn.body,
        ...(firstIn.kind === "In" ? { toInputKind: inputKindFromFlags(firstIn.flags) } : {}),
      };
    }

    function inspect(
      nodes: readonly ProtocolAstNode[],
      activePort?: {
        readonly port: string;
        readonly portMode?: "live" | "fake";
        readonly portAnnotations?: readonly string[];
      },
    ): boolean {
      let foundTarget = false;
      for (const ch of nodes) {
        const isPlainPort = ch.kind === "Plain" && !ch.node && ch.body.toLowerCase() !== "done";
        if (!activePort && (ch.kind === "Port" || isPlainPort)) {
          const portMode = detectPortMode(ch.body);
          const nextPort = {
            port: ch.body,
            ...(portMode ? { portMode } : {}),
            ...(ch.annotations.length > 0 ? { portAnnotations: ch.annotations } : {}),
          };
          const hadNested = inspect(ch.children, nextPort);
          if (!hadNested) {
            targets.push(nextPort);
          }
          foundTarget = true;
        } else if (ch.node) {
          targets.push({ ...(activePort ?? {}), ...extractTargetFromNode(ch) });
          foundTarget = true;
        }
      }
      return foundTarget;
    }

    inspect(fxNode.children);
    return targets.length > 0 ? targets : [{}];
  }

  function extractQuery(queryNode: ProtocolAstNode): ProtocolQuery {
    let port: string | undefined;
    let portMode: "live" | "fake" | undefined;
    let annotations: readonly string[] | undefined;
    let returns: string | undefined;

    function inspect(nodes: readonly ProtocolAstNode[]): void {
      for (const ch of nodes) {
        if (ch.node) {
          continue;
        }
        if (!port && ch.kind === "Port") {
          port = ch.body;
          portMode = detectPortMode(ch.body);
          if (ch.annotations.length > 0) {
            annotations = ch.annotations;
          }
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

  type WalkContext = "machine" | "effect" | "query";

  interface ScopeBox {
    lastTxs: MutableTransition[];
    state: string;
    readonly inTransitionChild?: boolean;
  }

  function walk(
    node: ProtocolAstNode,
    depth: number,
    curMachine: MutableMachine | undefined,
    curTrigger: string,
    curTriggerFlags: readonly ProtocolFlag[],
    scopeBox: ScopeBox,
    walkContext: WalkContext,
  ): void {
    let machine = curMachine;
    let trigger = curTrigger;
    let triggerFlags = curTriggerFlags;
    let d = depth;
    let nextContext: WalkContext = walkContext;
    const flagProp = node.flags.length > 0 ? { flags: node.flags } : {};

    if (node.node) {
      machine = getOrCreateMachine(machines, node.node);
      trigger = "";
      triggerFlags = [];
      scopeBox = { lastTxs: [], state: machine.initialState ?? "" };
      nextContext = "machine";
      steps.push({ depth: d, subsystem: machine.name, kind: "node", label: `[${machine.name}]` });
      d += 1;
    }
    if (!machine) {
      for (const ch of node.children) {
        walk(ch, d, machine, trigger, triggerFlags, scopeBox, nextContext);
      }
      return;
    }

    if (node.raw) {
      const nodeKindTraits: Readonly<Partial<Record<ProtocolAstNode["kind"], () => void>>> = {
        State: () => {
          const parts = splitUnionStates(node.body, isKnownName);
          for (const part of parts) {
            const detail = ensureState(machine, part);
            if (!scopeBox.state || parts.length === 1) {
              scopeBox.state = detail.name;
            }
            if (!machine.initialState) {
              machine.initialState = detail.name;
            }
          }
          steps.push({
            depth: d,
            subsystem: machine.name,
            label: node.raw,
            kind: "transition",
            ...flagProp,
          });
          d += 1;
        },
        In: () => {
          trigger = node.body;
          triggerFlags = node.flags;
          if (walkContext !== "effect" || node.children.length > 0) {
            addUnique(machine.handledInputs, node.body);
          }
          scopeBox = { lastTxs: [], state: scopeBox.state };
          nextContext = "machine";
          steps.push({
            depth: d,
            subsystem: machine.name,
            label: node.raw,
            kind: "input",
            ...flagProp,
          });
          d += 1;
        },
        Query: () => {
          trigger = node.body;
          triggerFlags = node.flags;
          scopeBox = { lastTxs: [], state: scopeBox.state };
          nextContext = "query";
          machine.queries.push(extractQuery(node));
          steps.push({
            depth: d,
            subsystem: machine.name,
            label: node.raw,
            kind: "query",
            ...flagProp,
          });
          d += 1;
        },
        Err: function handleErr() {
          const message = node.body;
          addUnique(machine.errors, message);
          if (scopeBox.inTransitionChild && scopeBox.lastTxs.length > 0) {
            for (const tx of scopeBox.lastTxs) {
              if (!tx.error) {
                tx.error = message;
              }
            }
          } else {
            const merged = mergeFlags(triggerFlags, node.flags);
            const fromTo = scopeBox.state || "*";
            const txId = nextTxId;
            nextTxId += 1;
            const tx: MutableTransition = {
              id: txId,
              from: fromTo,
              to: fromTo,
              ...(trigger ? { trigger, triggerKind: inputKindFromFlags(triggerFlags) } : {}),
              error: message,
              output: `Err: ${message}`,
              effectIds: [],
              ...(merged.length ? { flags: merged } : {}),
            };
            scopeBox.lastTxs = [tx];
            machine.transitions.push(tx);
          }
          steps.push({
            depth: d,
            subsystem: machine.name,
            label: node.raw,
            kind: "error",
            ...flagProp,
          });
          d += 1;
        },
        Fx: () => {
          const fxLabel = node.key ? `Fx(${node.key}): ${node.body}` : node.body;
          const targets = extractEffectTargets(node);
          const emittedIds: number[] = [];
          for (const target of targets) {
            const fxId = nextFxId;
            nextFxId += 1;
            emittedIds.push(fxId);
            effects.push({
              id: fxId,
              fromNode: machine.name,
              ...(scopeBox.lastTxs[0] ? { fromTransitionId: scopeBox.lastTxs[0].id } : {}),
              ...(node.key ? { key: node.key } : {}),
              intent: node.body,
              ...target,
              ...(node.flags.length ? { flags: node.flags } : {}),
            });
          }
          for (const tx of scopeBox.lastTxs) {
            tx.effectIds.push(...emittedIds);
            if (fxLabel) {
              tx.output = tx.output ? `${tx.output}, ${fxLabel}` : fxLabel;
            }
          }
          nextContext = "effect";
          steps.push({
            depth: d,
            subsystem: machine.name,
            label: node.raw,
            kind: "effect",
            ...(node.key ? { key: node.key } : {}),
            ...flagProp,
          });
          d += 1;
        },
        View: () => {
          if (scopeBox.state) {
            addUnique(ensureState(machine, scopeBox.state).views, node.body);
          }
          steps.push({
            depth: d,
            subsystem: machine.name,
            label: node.raw,
            kind: "view",
            ...flagProp,
          });
          d += 1;
        },
        Sub: () => {
          if (scopeBox.state) {
            const subLabel =
              node.annotations.length > 0
                ? `${node.body} (${node.annotations.join(", ")})`
                : node.body;
            addUnique(ensureState(machine, scopeBox.state).subs, subLabel);
          }
          steps.push({
            depth: d,
            subsystem: machine.name,
            label: node.raw,
            kind: "sub",
            ...flagProp,
          });
          d += 1;
        },
      };
      const kindTrait = nodeKindTraits[node.kind];
      if (kindTrait) {
        kindTrait();
      } else if (
        nextContext === "machine"
        && isPlainState(node)
        && node.children.some((ch) => !ch.node && isPlainState(ch))
      ) {
        function emitChain(cur: ProtocolAstNode, curDepth: number, activeBox: ScopeBox): void {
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
            const createdTxs: MutableTransition[] = [];
            let lastToState = activeBox.state;
            for (const fromDetail of fromDetails) {
              for (const toDetail of sameState ? [fromDetail] : explicitTargets) {
                const txId = nextTxId;
                nextTxId += 1;
                const tx: MutableTransition = {
                  id: txId,
                  from: fromDetail.name,
                  to: toDetail.name,
                  ...(trigger ? { trigger, triggerKind: inputKindFromFlags(triggerFlags) } : {}),
                  effectIds: [],
                  ...(merged.length ? { flags: merged } : {}),
                };
                createdTxs.push(tx);
                lastToState = toDetail.name;
                machine!.transitions.push(tx);
              }
            }
            const branchBox: ScopeBox = {
              lastTxs: createdTxs,
              state: lastToState,
              inTransitionChild: true,
            };
            activeBox.lastTxs = createdTxs;
            activeBox.state = lastToState;
            steps.push({
              depth: curDepth,
              subsystem: machine!.name,
              kind: "transition",
              from: fromDetails[0]!.name,
              to: sameState ? fromDetails[0]!.name : explicitTargets[0]!.name,
              label: `${cur.raw} → ${nextNode.raw}`,
              ...(merged.length ? { flags: merged } : {}),
            });
            if (nextNode.children.some((g) => !g.node && isPlainState(g))) {
              emitChain(nextNode, curDepth + 1, branchBox);
            } else {
              for (const grand of nextNode.children) {
                walk(grand, curDepth + 1, machine, trigger, triggerFlags, branchBox, "machine");
              }
            }
          }
          for (const other of otherChildren) {
            walk(other, curDepth + 1, machine, trigger, triggerFlags, activeBox, "machine");
          }
        }

        emitChain(node, d, scopeBox);
        return;
      }
      if (!kindTrait) {
        steps.push({
          depth: d,
          subsystem: machine.name,
          label: node.raw,
          kind: node.kind === "Port" ? "port" : "return",
          ...flagProp,
        });
        d += 1;
      }
    }

    for (const ch of node.children) {
      walk(ch, d, machine, trigger, triggerFlags, scopeBox, nextContext);
    }
  }

  for (const root of ast.roots) {
    walk(root, 0, undefined, "", [], { lastTxs: [], state: "" }, "machine");
  }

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
    ...(m.handledInputs.length ? { handledInputs: m.handledInputs } : {}),
  }));

  return { machines: resultMachines, effects, steps, ast };
}

/** Synthesize a whole-system Extended FSM + CFSM Causal Effect Graph across multiple protocol blocks. */
export function mergeParsedProtocols(protocols: readonly ParsedProtocol[]): ParsedProtocol {
  const machines = new Map<string, MutableMachine>();
  const effects: ProtocolEffectLink[] = [];
  const effectIdBySig = new Map<string, number>();
  const steps: ProtocolStep[] = [];
  const roots: ProtocolAstNode[] = [];
  const diagnostics: ProtocolSyntaxDiagnostic[] = [];
  let nextTxId = 1;
  let nextFxId = 1;

  for (const parsed of protocols) {
    roots.push(...parsed.ast.roots);
    if (parsed.ast.diagnostics?.length) {
      diagnostics.push(...parsed.ast.diagnostics);
    }
    steps.push(...parsed.steps);

    const fxIdMap = new Map<number, number>();
    const pendingEffects: { readonly oldFx: ProtocolEffectLink; readonly idx: number }[] = [];
    for (const fx of parsed.effects) {
      const sig = `${fx.fromNode}|${fx.key ?? ""}|${fx.intent}|${fx.port ?? ""}|${fx.toNode ?? ""}|${fx.toInput ?? ""}`;
      const existingId = effectIdBySig.get(sig);
      if (existingId !== undefined) {
        fxIdMap.set(fx.id, existingId);
        continue;
      }
      const fxId = nextFxId;
      nextFxId += 1;
      effectIdBySig.set(sig, fxId);
      fxIdMap.set(fx.id, fxId);
      pendingEffects.push({ oldFx: fx, idx: effects.length });
      effects.push({ ...fx, id: fxId });
    }

    const txIdMap = new Map<number, number>();
    for (const m of parsed.machines) {
      const target = getOrCreateMachine(machines, m.name);
      if (m.initialState && !target.initialState) {
        target.initialState = m.initialState;
      }
      for (const s of m.states) {
        addUnique(target.states, s);
      }
      for (const sd of m.stateDetails) {
        const dst = ensureState(target, sd.params ? `${sd.name}(${sd.params})` : sd.name);
        for (const v of sd.views) {
          addUnique(dst.views, v);
        }
        for (const sub of sd.subs) {
          addUnique(dst.subs, sub);
        }
      }
      for (const err of m.errors) {
        addUnique(target.errors, err);
      }
      for (const inp of m.handledInputs ?? []) {
        addUnique(target.handledInputs, inp);
      }
      for (const q of m.queries) {
        if (
          !target.queries.some(
            (eq) => eq.query === q.query && eq.port === q.port && eq.returns === q.returns,
          )
        ) {
          target.queries.push(q);
        }
      }

      function mergeTransition(tr: ProtocolTransition): void {
        const mappedFxIds = (tr.effectIds ?? [])
          .map((id) => fxIdMap.get(id))
          .filter((id): id is number => id !== undefined);
        const existing = target.transitions.find(
          (et) =>
            et.from === tr.from
            && et.to === tr.to
            && (et.trigger ?? "") === (tr.trigger ?? "")
            && (et.triggerKind ?? "") === (tr.triggerKind ?? "")
            && (et.error ?? "") === (tr.error ?? ""),
        );
        if (existing) {
          txIdMap.set(tr.id, existing.id);
          for (const fid of mappedFxIds) {
            if (!existing.effectIds.includes(fid)) {
              existing.effectIds.push(fid);
            }
          }
          if (tr.output && existing.output !== tr.output) {
            existing.output = existing.output ? `${existing.output}, ${tr.output}` : tr.output;
          }
          if (tr.flags?.length) {
            existing.flags = mergeFlags(existing.flags ?? [], tr.flags);
          }
          return;
        }
        const txId = nextTxId;
        nextTxId += 1;
        txIdMap.set(tr.id, txId);
        target.transitions.push({
          id: txId,
          from: tr.from,
          to: tr.to,
          ...(tr.trigger ? { trigger: tr.trigger } : {}),
          ...(tr.triggerKind ? { triggerKind: tr.triggerKind } : {}),
          ...(tr.error ? { error: tr.error } : {}),
          ...(tr.output ? { output: tr.output } : {}),
          effectIds: mappedFxIds,
          ...(tr.flags ? { flags: [...tr.flags] } : {}),
        });
      }

      for (const tr of m.transitions) {
        mergeTransition(tr);
      }
    }

    for (const { oldFx, idx } of pendingEffects) {
      if (oldFx.fromTransitionId === undefined) {
        continue;
      }
      const mappedTxId = txIdMap.get(oldFx.fromTransitionId);
      const cur = effects[idx]!;
      if (mappedTxId === undefined) {
        const { fromTransitionId: _drop, ...rest } = cur;
        effects[idx] = rest;
      } else {
        effects[idx] = { ...cur, fromTransitionId: mappedTxId };
      }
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
    ...(m.handledInputs.length ? { handledInputs: m.handledInputs } : {}),
  }));

  return {
    machines: mergedMachines,
    effects,
    steps,
    ast: diagnostics.length > 0 ? { roots, diagnostics } : { roots },
  };
}
