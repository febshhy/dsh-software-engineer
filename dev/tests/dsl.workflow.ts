import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  parsePluginInput,
  stepPlugin,
} from "../../packages/dsh-software-engineer/src/core.state.js";
import type {
  GuardConfig,
  GuardDecision,
  PluginInput,
  PluginState,
  PositiveEpoch,
  SlotDir,
  ToolCallCheck,
  UnitId,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import {
  evaluatePreToolPure,
  NOOP_PATH_ORACLE,
  type PathOraclePort,
} from "../../packages/dsh-software-engineer/src/guards.js";

export type WorktreeStageArg = "all" | "context" | "trigger" | "impl";

export function stepOk(
  state: PluginState,
  raw: Record<string, unknown>,
  worktreeStage?: WorktreeStageArg,
): PluginState {
  const parsed = parsePluginInput(raw);
  assert.equal(
    parsed.ok,
    true,
    `parsePluginInput(${String(raw.tag)}) failed: ${parsed.ok ? "" : parsed.error.message}`,
  );
  const res = stepPlugin(
    state,
    parsed.value as PluginInput,
    worktreeStage ? { worktreeStage } : undefined,
  );
  assert.equal(
    res.ok,
    true,
    `stepPlugin(${String(raw.tag)}) failed: ${res.ok ? "" : JSON.stringify(res.error)}`,
  );
  return res.value.state;
}

export function stepErr(
  state: PluginState,
  raw: Record<string, unknown>,
  worktreeStage?: WorktreeStageArg,
): void {
  const parsed = parsePluginInput(raw);
  if (!parsed.ok) {
    return;
  }
  const res = stepPlugin(
    state,
    parsed.value as PluginInput,
    worktreeStage ? { worktreeStage } : undefined,
  );
  assert.equal(res.ok, false, `expected stepPlugin(${String(raw.tag)}) to fail`);
}

export function runSteps(
  initial: PluginState,
  inputs: ReadonlyArray<Record<string, unknown>>,
  worktreeStage?: WorktreeStageArg,
): PluginState {
  let state = initial;
  for (const raw of inputs) {
    state = stepOk(state, raw, worktreeStage);
  }
  return state;
}

export function assertDeny(decision: GuardDecision, reasonPattern: RegExp, label?: string): void {
  assert.equal(decision.kind, "deny", `${label ?? "guard"}: expected deny, got allow`);
  assert.match(
    decision.reason,
    reasonPattern,
    `${label ?? "guard"}: unexpected deny reason '${decision.reason}'`,
  );
}

export function assertAllow(decision: GuardDecision, label?: string): void {
  assert.equal(
    decision.kind,
    "allow",
    `${label ?? "guard"}: expected allow, got deny (${decision.kind === "deny" ? decision.reason : ""})`,
  );
}

/** Composable boundary-level workflow actor for chaining pure state transitions and guard checks. */
export interface WorkflowActor {
  readonly state: PluginState;
  step(raw: Record<string, unknown>): WorkflowActor;
  steps(inputs: ReadonlyArray<Record<string, unknown>>): WorkflowActor;
  rejects(raw: Record<string, unknown>): WorkflowActor;
  expectTag(tag: PluginState["tag"]): WorkflowActor;
  allows(call: ToolCallCheck, oracle?: PathOraclePort, config?: GuardConfig): WorkflowActor;
  denies(
    call: ToolCallCheck,
    reason: RegExp,
    oracle?: PathOraclePort,
    config?: GuardConfig,
  ): WorkflowActor;
}

export function workflowActor(
  initial: PluginState,
  worktreeStage?: WorktreeStageArg,
): WorkflowActor {
  function make(state: PluginState): WorkflowActor {
    return {
      state,
      step(raw) {
        return make(stepOk(state, raw, worktreeStage));
      },
      steps(inputs) {
        return make(runSteps(state, inputs, worktreeStage));
      },
      rejects(raw) {
        stepErr(state, raw, worktreeStage);
        return make(state);
      },
      expectTag(tag) {
        assert.equal(state.tag, tag, `expected state.tag=${tag}, got ${state.tag}`);
        return make(state);
      },
      allows(call, oracle = NOOP_PATH_ORACLE, config) {
        assertAllow(
          evaluatePreToolPure(state, call, oracle, config),
          `${call.operation}:${call.targetPath ?? ""}`,
        );
        return make(state);
      },
      denies(call, reason, oracle = NOOP_PATH_ORACLE, config) {
        assertDeny(
          evaluatePreToolPure(state, call, oracle, config),
          reason,
          `${call.operation}:${call.targetPath ?? ""}`,
        );
        return make(state);
      },
    };
  }

  return make(initial);
}

export function baseImplState(
  overrides?: Partial<Extract<PluginState, { tag: "Impl" }>>,
): Extract<PluginState, { tag: "Impl" }> {
  return {
    tag: "Impl",
    slotDir: ".wave/c3" as SlotDir,
    activeUnit: "U1" as UnitId,
    verificationTier: "pbt_fuzz",
    workerScopes: {
      "w-code": { role: "Ui.code", writeScope: { tag: "Prefixes", prefixes: ["src/core.ts"] } },
      "w-tests": {
        role: "Ui.tests",
        writeScope: { tag: "Prefixes", prefixes: ["tests/core.conformance.test.ts"] },
      },
      "w-gate": { role: "GATE_BEH", writeScope: { tag: "ReadOnly" } },
      "w-repair": {
        role: "Ui.repair.code",
        writeScope: { tag: "Prefixes", prefixes: ["src/core.ts", "tests/"] },
      },
    },
    requiredGates: ["GATE_BEH"],
    passedGates: [],
    gateEpoch: 1 as PositiveEpoch,
    gateAttempts: {},
    unitOutcome: { tag: "Active" },
    continuation: "Final",
    failureCounts: {},
    lastErrorSig: null,
    codeWritePaths: ["src/core.ts"],
    testWritePaths: ["tests/core.conformance.test.ts"],
    ...overrides,
  };
}

export interface HandoffFixtureOptions {
  sequence?: number;
  summary?: string;
  units?: unknown[];
  protocolTraces?: unknown;
}

export function makeHandoffBytes(overrides?: HandoffFixtureOptions): Buffer {
  let protocolTracesField: Record<string, unknown> = {
    protocolTraces: { tag: "None", reason: "fixture" },
  };
  if (overrides && "protocolTraces" in overrides) {
    protocolTracesField =
      overrides.protocolTraces !== undefined ? { protocolTraces: overrides.protocolTraces } : {};
  }
  const defaultUnit = {
    id: "U1",
    slug: "core-unit",
    dependsOn: [],
    requiredGates: ["GATE_BEH", "GATE_SEC"],
    frIds: ["FR-1"],
    invariantSlugs: ["INV-1"],
    domainShapes: ["Input"],
    errorTypes: ["InvalidInput"],
    portDeps: [],
    ...protocolTracesField,
    roleInputs: {
      code: { writePaths: ["src/core.ts"], requirements: ["Implement core"] },
      tests: { writePaths: ["tests/core.conformance.test.ts"], cases: ["Verify core"] },
      gates: {
        GATE_BEH: ["Run tests"],
        GATE_PERF: [],
        GATE_RUN: [],
        GATE_SEC: ["Audit"],
        GATE_DOCS: [],
      },
    },
  };
  return Buffer.from(
    JSON.stringify({
      metadata: {
        sequence: overrides?.sequence ?? 1,
        summary: overrides?.summary ?? "Conformance handoff",
        frCoverage: ["FR-1"],
        verifiedInvariants: ["INV-1"],
        deferredFrs: [],
      },
      units: overrides?.units ?? [defaultUnit],
    }),
    "utf8",
  );
}

export function seedHandoff(
  ws: string,
  slot: string,
  fileName = ".01.impl",
  unitCount = 1,
): string {
  const slotDir = path.join(ws, ".wave", slot);
  fs.mkdirSync(slotDir, { recursive: true });
  const seq = Number(/^\.(\d+)\.impl$/.exec(fileName)?.[1] ?? 1);
  const units = Array.from({ length: unitCount }, (_, i) => {
    const id = `U${i + 1}`;
    return {
      id,
      slug: `unit-${i + 1}`,
      dependsOn: i === 0 ? [] : [`U${i}`],
      requiredGates: ["GATE_BEH"],
      frIds: [`FR-${i + 1}`],
      invariantSlugs: [`INV-${i + 1}`],
      domainShapes: [`Shape${i + 1}`],
      errorTypes: [`Err${i + 1}`],
      portDeps: [],
      protocolTraces: { tag: "None", reason: "fixture" },
      roleInputs: {
        code: { writePaths: [`src/u${i + 1}.ts`], requirements: [`Implement ${id}`] },
        tests: { writePaths: [`tests/u${i + 1}.conformance.test.ts`], cases: [`Verify ${id}`] },
        gates: {
          GATE_BEH: ["Run tests"],
          GATE_PERF: [],
          GATE_RUN: [],
          GATE_SEC: [],
          GATE_DOCS: [],
        },
      },
    };
  });
  fs.writeFileSync(
    path.join(slotDir, fileName),
    JSON.stringify({
      metadata: {
        sequence: seq,
        summary: "Integration handoff",
        frCoverage: units.map((u) => u.frIds[0]),
        verifiedInvariants: ["INV-1"],
        deferredFrs: [],
      },
      units,
    }),
    "utf8",
  );
  return slotDir;
}
