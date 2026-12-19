import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type {
  PluginInput,
  PluginState,
  PositiveEpoch,
  SlotDir,
  UnitId,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import { parsePluginInput, stepPlugin } from "../../packages/dsh-software-engineer/src/core.state.js";

export type WorktreeStageArg = "all" | "context" | "trigger" | "impl";

export function stepOk(
  state: PluginState,
  raw: Record<string, unknown>,
  worktreeStage?: WorktreeStageArg
): PluginState {
  const parsed = parsePluginInput(raw);
  assert.equal(
    parsed.ok,
    true,
    `parsePluginInput(${String(raw.tag)}) failed: ${parsed.ok ? "" : parsed.error.message}`
  );
  const res = stepPlugin(state, parsed.value as PluginInput, worktreeStage ? { worktreeStage } : undefined);
  assert.equal(res.ok, true, `stepPlugin(${String(raw.tag)}) failed: ${res.ok ? "" : JSON.stringify(res.error)}`);
  return res.value.state;
}

export function stepErr(state: PluginState, raw: Record<string, unknown>, worktreeStage?: WorktreeStageArg): void {
  const parsed = parsePluginInput(raw);
  if (!parsed.ok) return;
  const res = stepPlugin(state, parsed.value as PluginInput, worktreeStage ? { worktreeStage } : undefined);
  assert.equal(res.ok, false, `expected stepPlugin(${String(raw.tag)}) to fail`);
}

export function runSteps(
  initial: PluginState,
  inputs: ReadonlyArray<Record<string, unknown>>,
  worktreeStage?: WorktreeStageArg
): PluginState {
  let state = initial;
  for (const raw of inputs) {
    state = stepOk(state, raw, worktreeStage);
  }
  return state;
}

export function baseImplState(
  overrides?: Partial<Extract<PluginState, { tag: "Impl" }>>
): Extract<PluginState, { tag: "Impl" }> {
  return {
    tag: "Impl",
    slotDir: ".wave/c3" as SlotDir,
    activeUnit: "U1" as UnitId,
    verificationTier: "pbt_fuzz",
    workerScopes: {
      "w-code": { role: "Ui.code", writeScope: { tag: "Prefixes", prefixes: ["src/core.ts"] } },
      "w-tests": { role: "Ui.tests", writeScope: { tag: "Prefixes", prefixes: ["tests/core.conformance.test.ts"] } },
      "w-gate": { role: "GATE_BEH", writeScope: { tag: "ReadOnly" } },
      "w-repair": { role: "Ui.repair.code", writeScope: { tag: "Prefixes", prefixes: ["src/core.ts", "tests/"] } },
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
    ...(overrides && "protocolTraces" in overrides
      ? overrides.protocolTraces !== undefined
        ? { protocolTraces: overrides.protocolTraces }
        : {}
      : { protocolTraces: { tag: "None", reason: "fixture" } }),
    roleInputs: {
      code: { writePaths: ["src/core.ts"], requirements: ["Implement core"] },
      tests: { writePaths: ["tests/core.conformance.test.ts"], cases: ["Verify core"] },
      gates: { GATE_BEH: ["Run tests"], GATE_PERF: [], GATE_RUN: [], GATE_SEC: ["Audit"], GATE_DOCS: [] },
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
    "utf8"
  );
}

export function seedHandoff(ws: string, slot: string, fileName = ".01.impl", unitCount = 1): string {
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
        gates: { GATE_BEH: ["Run tests"], GATE_PERF: [], GATE_RUN: [], GATE_SEC: [], GATE_DOCS: [] },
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
    "utf8"
  );
  return slotDir;
}
