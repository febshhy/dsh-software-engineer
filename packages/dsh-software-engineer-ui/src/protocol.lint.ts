// Pure EFSM + CFSM static protocol linter and behavioral coverage analyzer (Zero DOM, Zero I/O, Zero Async).

import { classifyStateRole } from "./layout.js";
import type { ParsedProtocol, ProtocolMachine } from "./protocol.fsm.js";
import { normalizeProtocolInputName, type ProtocolAstNode } from "./protocol.syntax.js";

export type ProtocolDiagnosticCode =
  | "indentation-error"
  | "unreachable-state"
  | "dead-end-state"
  | "livelock-trap"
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
  readonly scope?: string;
  readonly fromNode?: string;
  readonly state?: string;
}

export interface ProtocolCoverage {
  readonly visitedStates: number;
  readonly totalStates: number;
  readonly matchedTransitions: number;
  readonly totalTransitions: number;
  readonly matchedEffects: number;
  readonly totalEffects: number;
}

function normalizeInputLabel(label: string): string {
  return normalizeProtocolInputName(label);
}

/**
 * Static EFSM + CFSM protocol linter grounded in formal automata theory:
 * - Offside-rule indentation/syntax errors (AST diagnostics)
 * - Reachability via BFS from initial state s0 (detects unreachable states & disconnected cycles)
 * - EFSM determinism: δ(s, i) must not branch to distinct target states for the same non-error input
 * - Brand-Zafiropulo (1983) CFSM unspecified reception: every !M sent to a modeled target must be handled
 * - Idempotency for duplicate facts, dangling sends, and test port hygiene
 */
function tarjanScc(
  nodes: readonly string[],
  adj: ReadonlyMap<string, readonly string[]>,
): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  function strongConnect(v: string): void {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) {
          break;
        }
      }
      sccs.push(comp);
    }
  }

  for (const v of nodes) {
    if (!indices.has(v)) {
      strongConnect(v);
    }
  }
  return sccs;
}

export function lintParsedProtocol(
  parsed: ParsedProtocol,
  options?: { readonly isTestTrace?: boolean },
): readonly ProtocolDiagnostic[] {
  const diags: ProtocolDiagnostic[] = [];

  function pushDiag(
    code: ProtocolDiagnosticCode,
    severity: "warn" | "error",
    node: string,
    message: string,
    extra?: { readonly fromNode?: string; readonly state?: string },
  ): void {
    diags.push({
      code,
      severity,
      node,
      message,
      ...(extra?.fromNode ? { fromNode: extra.fromNode } : {}),
      ...(extra?.state ? { state: extra.state } : {}),
    });
  }

  for (const syntaxErr of parsed.ast.diagnostics ?? []) {
    pushDiag("indentation-error", "error", `line ${syntaxErr.line}`, syntaxErr.reason);
  }

  const machineByName = new Map<string, ProtocolMachine>();
  for (const m of parsed.machines) {
    machineByName.set(m.name, m);
  }

  function checkMachineReachability(m: ProtocolMachine): void {
    if (m.states.length <= 1 || m.transitions.length === 0) {
      return;
    }
    const adj = new Map<string, string[]>();
    for (const tr of m.transitions) {
      if (tr.from === "*" || tr.to === "*") {
        continue;
      }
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
        pushDiag(
          "unreachable-state",
          "warn",
          m.name,
          `State '${s}' is unreachable from initial state '${start}'`,
          { state: s },
        );
      }
      const outNonSelf = (adj.get(s) ?? []).filter((nxt) => nxt !== s).length;
      const role = classifyStateRole(s, {
        isStart: s === start,
        hasEdges: m.transitions.length > 0,
        outNonSelf,
      });
      if (role === "dead-end") {
        pushDiag("dead-end-state", "warn", m.name, "Dead-end state: no outgoing transitions", {
          state: s,
        });
      }
    }
    const sccs = tarjanScc([...reachable], adj);
    const hasTerminal = [...reachable].some((s) => (adj.get(s) ?? []).every((nxt) => nxt === s));
    if (!hasTerminal) {
      return;
    }
    for (const comp of sccs) {
      if (comp.length < 2) {
        continue;
      }
      const compSet = new Set(comp);
      const hasExit = comp.some((s) => (adj.get(s) ?? []).some((nxt) => !compSet.has(nxt)));
      if (!hasExit) {
        pushDiag(
          "livelock-trap",
          "warn",
          m.name,
          `Non-terminal trap cycle {${comp.join(", ")}} has no exit to a terminal state`,
          { state: comp[0]! },
        );
      }
    }
  }

  for (const m of parsed.machines) {
    // 1. Formal reachability: BFS from initial state s0 over concrete transitions
    checkMachineReachability(m);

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
          `External Fact '${tr.trigger ?? ""}' cannot be rejected with Err: ${tr.error}`,
        );
      }
      if (tr.error) {
        if (tr.from !== tr.to) {
          pushDiag(
            "error-atomicity-violation",
            "error",
            m.name,
            `Error '${tr.error}' mutates state ${tr.from} -> ${tr.to}`,
          );
        }
        if ((tr.effectIds?.length ?? 0) > 0) {
          pushDiag(
            "error-atomicity-violation",
            "error",
            m.name,
            `Error '${tr.error}' emits ${tr.effectIds!.length} side effect(s)`,
          );
        }
      }
      if (tr.triggerKind === "duplicate") {
        if (tr.from !== tr.to) {
          pushDiag(
            "idempotency-violation",
            "error",
            m.name,
            `Duplicate input '${tr.trigger ?? ""}' mutates state ${tr.from} -> ${tr.to}`,
          );
        }
        if ((tr.effectIds?.length ?? 0) > 0) {
          pushDiag(
            "idempotency-violation",
            "error",
            m.name,
            `Duplicate input '${tr.trigger ?? ""}' emits ${tr.effectIds!.length} effect(s)`,
          );
        }
      }
      if (!tr.error && tr.from !== "*" && tr.to !== "*" && tr.trigger) {
        const detTrigger = tr.trigger.trim();
        const detKey = `${tr.from}\0${detTrigger}\0${tr.triggerKind ?? "request"}`;
        const entry = detTargets.get(detKey) ?? {
          from: tr.from,
          trigger: detTrigger,
          targets: new Set<string>(),
        };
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
      pushDiag(
        "dangling-effect",
        "warn",
        fx.fromNode,
        `Effect '${fx.intent}' has no target port or node`,
      );
    }
    if (fx.toNode && fx.toInput) {
      const target = machineByName.get(fx.toNode);
      if (
        target
        && (target.transitions.length > 0
          || target.queries.length > 0
          || (target.handledInputs?.length ?? 0) > 0)
      ) {
        const want = normalizeInputLabel(fx.toInput);
        const handled =
          Boolean(target.handledInputs?.some((inp) => normalizeInputLabel(inp) === want))
          || target.transitions.some((tr) => tr.trigger && normalizeInputLabel(tr.trigger) === want)
          || target.queries.some((q) => normalizeInputLabel(q.query) === want);
        if (!handled) {
          pushDiag(
            "unspecified-reception",
            "warn",
            fx.toNode,
            `Unspecified reception: '${fx.fromNode}' sends '${want}' but '${fx.toNode}' defines no handler`,
            { fromNode: fx.fromNode },
          );
        }
      }
    }
    if (options?.isTestTrace && fx.portMode === "live") {
      pushDiag("live-port-in-test", "error", fx.fromNode, `Test trace uses live port '${fx.port}'`);
    }
  }

  // 4. Subsystem boundary isolation: cross-node calls must go through Fx, Query, or Port
  function checkDirectCrossNode(
    node: ProtocolAstNode,
    curMachine: string | undefined,
    viaBoundary: boolean,
  ): void {
    const machine = node.node ?? curMachine;
    if (node.node && curMachine && node.node !== curMachine && !viaBoundary) {
      pushDiag(
        "direct-cross-node-call",
        "error",
        curMachine,
        `Direct cross-node call to '[${node.node}]' without an intervening Fx or Query`,
      );
    }
    const isBound = node.kind === "Fx" || node.kind === "Query" || node.kind === "Port";
    let nextVia = viaBoundary;
    if (isBound) {
      nextVia = true;
    } else if (node.node) {
      nextVia = false;
    }
    for (const ch of node.children) {
      checkDirectCrossNode(ch, machine, nextVia);
    }
  }

  for (const root of parsed.ast.roots) {
    checkDirectCrossNode(root, undefined, false);
  }

  return diags;
}

/** Behavioral coverage between expected (design) and observed (recorded test) protocol models. */
export function computeProtocolCoverage(
  expected: ParsedProtocol,
  observed: ParsedProtocol,
): ProtocolCoverage {
  const obsStates = new Set<string>();
  const obsTxs = new Set<string>();
  for (const m of observed.machines) {
    for (const s of m.states) {
      obsStates.add(`${m.name}|${s}`);
    }
    for (const tr of m.transitions) {
      obsTxs.add(`${m.name}|${tr.from}|${tr.to}|${tr.trigger ?? ""}`);
    }
  }
  const obsFx = new Set(
    observed.effects.map((fx) => `${fx.fromNode}|${fx.intent}|${fx.toNode ?? ""}`),
  );

  let visitedStates = 0;
  let totalStates = 0;
  let matchedTransitions = 0;
  let totalTransitions = 0;
  for (const m of expected.machines) {
    for (const s of m.states) {
      totalStates += 1;
      if (obsStates.has(`${m.name}|${s}`)) {
        visitedStates += 1;
      }
    }
    for (const tr of m.transitions) {
      totalTransitions += 1;
      if (obsTxs.has(`${m.name}|${tr.from}|${tr.to}|${tr.trigger ?? ""}`)) {
        matchedTransitions += 1;
      }
    }
  }
  let matchedEffects = 0;
  const totalEffects = expected.effects.length;
  for (const fx of expected.effects) {
    if (obsFx.has(`${fx.fromNode}|${fx.intent}|${fx.toNode ?? ""}`)) {
      matchedEffects += 1;
    }
  }
  return {
    visitedStates,
    totalStates,
    matchedTransitions,
    totalTransitions,
    matchedEffects,
    totalEffects,
  };
}

export interface UncoveredTransition {
  readonly machine: string;
  readonly from: string;
  readonly to: string;
  readonly trigger: string;
}

export interface ProtocolCoverageReport extends ProtocolCoverage {
  readonly uncovered: readonly UncoveredTransition[];
}

/** Pure projection: aggregate observed vs expected transition coverage + concrete uncovered transitions list. */
export function computeUncoveredTransitions(
  expectedList: readonly ParsedProtocol[],
  observedList: readonly ParsedProtocol[],
): ProtocolCoverageReport {
  const obsStates = new Set<string>();
  const obsTxs = new Set<string>();
  const obsFx = new Set<string>();
  for (const obs of observedList) {
    for (const m of obs.machines) {
      for (const s of m.states) {
        obsStates.add(`${m.name}|${s}`);
      }
      for (const tr of m.transitions) {
        obsTxs.add(`${m.name}|${tr.from}|${tr.to}|${tr.trigger ?? ""}`);
      }
    }
    for (const fx of obs.effects) {
      obsFx.add(`${fx.fromNode}|${fx.intent}|${fx.toNode ?? ""}`);
    }
  }
  const seenStates = new Set<string>();
  const seenTxs = new Set<string>();
  let visitedStates = 0;
  let totalStates = 0;
  let matchedTransitions = 0;
  let totalTransitions = 0;
  let matchedEffects = 0;
  let totalEffects = 0;
  const uncovered: UncoveredTransition[] = [];
  for (const exp of expectedList) {
    for (const m of exp.machines) {
      for (const s of m.states) {
        const sk = `${m.name}|${s}`;
        if (seenStates.has(sk)) {
          continue;
        }
        seenStates.add(sk);
        totalStates += 1;
        if (obsStates.has(sk)) {
          visitedStates += 1;
        }
      }
      for (const tr of m.transitions) {
        const tk = `${m.name}|${tr.from}|${tr.to}|${tr.trigger ?? ""}`;
        if (seenTxs.has(tk)) {
          continue;
        }
        seenTxs.add(tk);
        totalTransitions += 1;
        if (obsTxs.has(tk)) {
          matchedTransitions += 1;
        } else {
          uncovered.push({ machine: m.name, from: tr.from, to: tr.to, trigger: tr.trigger ?? "" });
        }
      }
    }
    for (const fx of exp.effects) {
      totalEffects += 1;
      if (obsFx.has(`${fx.fromNode}|${fx.intent}|${fx.toNode ?? ""}`)) {
        matchedEffects += 1;
      }
    }
  }
  return {
    visitedStates,
    totalStates,
    matchedTransitions,
    totalTransitions,
    matchedEffects,
    totalEffects,
    uncovered,
  };
}

export interface ProtocolHealthSummary {
  readonly errors: number;
  readonly warnings: number;
}

/** Pure diagnostic severity counter for phase-header protocol health pills. */
export function summarizeDiagnosticsHealth(
  diags: readonly ProtocolDiagnostic[],
): ProtocolHealthSummary {
  let errors = 0;
  let warnings = 0;
  for (const d of diags) {
    if (d.severity === "error") {
      errors += 1;
    } else {
      warnings += 1;
    }
  }
  return { errors, warnings };
}
