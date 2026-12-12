import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { evaluatePreToolPure, NOOP_PATH_ORACLE, routesForRole } from "../../packages/dsh-software-engineer/src/guards.js";
import { parseHandoffBytes } from "../../packages/dsh-software-engineer/src/store.handoff.js";
import { ALL_WORKER_ROLES } from "../../packages/dsh-software-engineer/src/core.types.js";
import { parseCanonicalPrompt } from "../../packages/dsh-software-engineer/src/store.assets.js";
import { stepPlugin } from "../../packages/dsh-software-engineer/src/core.state.js";
import type { PluginState, PositiveEpoch, SlotDir, UnitId } from "../../packages/dsh-software-engineer/src/core.types.js";

// Prevent V8 dead-code elimination on pure benchmark bodies.
let blackBoxSink = 0;
function blackBox(value: unknown): void {
  blackBoxSink ^= typeof value === "number" ? value | 0 : value ? 1 : 0;
}

function percentile(samples: readonly number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

// Deterministic Mulberry32 PRNG for reproducible bootstrap confidence intervals.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapMedianRatioCI(
  baseline: readonly number[],
  candidate: readonly number[],
  resamples = 500
): { readonly ratioP50: number; readonly ciLow: number; readonly ciHigh: number } {
  const rand = mulberry32(0xdecafbad);
  const ratios: number[] = [];
  for (let r = 0; r < resamples; r++) {
    const bSample: number[] = [];
    const cSample: number[] = [];
    for (let i = 0; i < baseline.length; i++) bSample.push(baseline[Math.floor(rand() * baseline.length)]!);
    for (let i = 0; i < candidate.length; i++) cSample.push(candidate[Math.floor(rand() * candidate.length)]!);
    const bMed = percentile(bSample, 50);
    const cMed = percentile(cSample, 50);
    ratios.push(bMed > 0 ? cMed / bMed : 1);
  }
  ratios.sort((a, b) => a - b);
  return {
    ratioP50: percentile(ratios, 50),
    ciLow: percentile(ratios, 2.5),
    ciHigh: percentile(ratios, 97.5),
  };
}

// Two-sided normal-approximation Mann-Whitney U z-score for sample sizes >= 20.
function mannWhitneyZ(baseline: readonly number[], candidate: readonly number[]): number {
  const n1 = baseline.length;
  const n2 = candidate.length;
  const combined = [
    ...baseline.map((v) => ({ v, g: 0 })),
    ...candidate.map((v) => ({ v, g: 1 })),
  ].sort((a, b) => a.v - b.v);
  let rankSum2 = 0;
  let i = 0;
  while (i < combined.length) {
    let j = i + 1;
    while (j < combined.length && combined[j]!.v === combined[i]!.v) j++;
    const avgRank = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) {
      if (combined[k]!.g === 1) rankSum2 += avgRank;
    }
    i = j;
  }
  const u2 = rankSum2 - (n2 * (n2 + 1)) / 2;
  const mu = (n1 * n2) / 2;
  const sigma = Math.sqrt((n1 * n2 * (n1 + n2 + 1)) / 12);
  return sigma === 0 ? 0 : (u2 - mu) / sigma;
}

interface BenchResult {
  readonly totalMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly samples: readonly number[];
}

function measureOp(warmup: number, iterations: number, fn: (i: number) => unknown): BenchResult {
  for (let i = 0; i < warmup; i++) blackBox(fn(i));
  const samples: number[] = [];
  const startAll = performance.now();
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    blackBox(fn(i));
    samples.push(performance.now() - t0);
  }
  const totalMs = performance.now() - startAll;
  return {
    totalMs,
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    p99Ms: percentile(samples, 99),
    samples,
  };
}

const routeTable = ALL_WORKER_ROLES.map((role) => {
  const candidates = routesForRole(role);
  const routes = candidates.map(({ provider, model }) => `\`${provider}/${model}\``);
  const { minEffort, maxEffort } = candidates[0]!;
  return `| \`${role}\` | ${routes.join(", ")} | ${minEffort} | ${maxEffort} |`;
}).join("\n");

const metaPromptPath = path.resolve(process.cwd(), "packages/dsh-software-engineer/prompts/meta.md");
const metaPromptText = fs.readFileSync(metaPromptPath, "utf8");

const sampleHandoffBytes = new TextEncoder().encode(
  JSON.stringify({
    version: 1,
    metadata: {
      sequence: 1,
      summary: "Benchmark v1 handoff plan",
      frCoverage: ["Core state transitions", "Guard policy parity"],
      verifiedInvariants: ["state-machine-total-and-legal"],
      deferredFrs: [],
    },
    units: [
      {
        id: "U1",
        dependsOn: [],
        requiredGates: ["GATE_BEH", "GATE_PERF", "GATE_RUN", "GATE_SEC", "GATE_DOCS"],
        roleInputs: {
          code: { writePaths: ["src/core/ids.ts"], requirements: ["Validate slot directories"] },
          tests: { writePaths: ["tests/core-invariants.conformance.test.ts"], cases: ["Canonical slot bounds"] },
          gates: {
            GATE_BEH: ["Run conformance and PBT suites"],
            GATE_PERF: ["Run core benchmark suite"],
            GATE_RUN: ["Run architecture fitness checks"],
            GATE_SEC: ["Run codec fuzz suites"],
            GATE_DOCS: ["Verify ADR and docs hygiene"],
          },
        },
      },
    ],
  })
);

const stateStats = measureOp(500, 10_000, (i) => {
  let state: PluginState = { tag: "Idle" };
  const s1 = stepPlugin(state, {
    tag: "StartPipeline",
    slotDir: `.wave/bench-${i % 16}` as SlotDir,
    verificationTier: "pbt_fuzz",
  });
  if (s1.ok) state = s1.value.state;
  const s2 = stepPlugin(state, { tag: "AdvanceWave", wave: 1 });
  if (s2.ok) state = s2.value.state;
  return stepPlugin(state, { tag: "Reset" });
});

const implState: PluginState = {
  tag: "Impl",
  slotDir: ".wave/bench" as SlotDir,
  activeUnit: "U1" as UnitId,
  verificationTier: "pbt_fuzz",
  workerScopes: { w1: { role: "Ui.code", writeScope: { tag: "Prefixes", prefixes: ["src"] } } },
  requiredGates: ["GATE_BEH", "GATE_SEC"],
  passedGates: [],
  gateEpoch: 1 as PositiveEpoch,
  gateAttempts: {},
  unitOutcome: { tag: "Active" },
  continuation: "Final",
  failureCounts: {},
  lastErrorSig: null,
};

const guardStats = measureOp(300, 5_000, (i) =>
  evaluatePreToolPure(
    implState,
    {
      sessionId: "w1",
      operation: "write",
      targetPath: i % 2 === 0 ? "src/core/ids.ts" : ".wave/bench/designs/01-system-overview.md",
      isExistingFile: false,
    },
    NOOP_PATH_ORACLE
  )
);

const handoffStats = measureOp(50, 500, () => {
  const parsed = parseHandoffBytes(sampleHandoffBytes, 1);
  assert.equal(parsed.ok, true);
  return parsed.ok;
});

const promptStats = measureOp(15, 100, () => {
  const parsed = parseCanonicalPrompt(metaPromptText, routeTable);
  assert.equal(parsed.ok, true);
  return parsed.ok;
});

const summarize = ({ totalMs, p50Ms, p95Ms, p99Ms }: BenchResult) => ({ totalMs, p50Ms, p95Ms, p99Ms });
const fullBench = {
  stepPlugin_10k: stateStats,
  evaluatePreToolPure_5k: guardStats,
  parseHandoffBytes_500: handoffStats,
  parseCanonicalPrompt_100: promptStats,
};

const report: Record<string, unknown> = {
  blackBoxSink,
  stepPlugin_10k: summarize(stateStats),
  evaluatePreToolPure_5k: summarize(guardStats),
  parseHandoffBytes_500: summarize(handoffStats),
  parseCanonicalPrompt_100: summarize(promptStats),
};

const saveFlag = process.argv.find((a) => a.startsWith("--save-baseline="));
if (saveFlag) {
  const outPath = saveFlag.slice("--save-baseline=".length);
  const compact = Object.fromEntries(
    Object.entries(fullBench).map(([k, v]) => [k, { ...summarize(v), samples: v.samples.slice(0, 200) }])
  );
  fs.writeFileSync(outPath, JSON.stringify(compact, null, 2), "utf8");
}

const baseFlag = process.argv.find((a) => a.startsWith("--baseline="));
if (baseFlag) {
  const basePath = baseFlag.slice("--baseline=".length);
  const baseline = JSON.parse(fs.readFileSync(basePath, "utf8")) as Record<string, { samples: number[] }>;
  const comparisons: Record<string, unknown> = {};
  for (const [key, res] of Object.entries(fullBench)) {
    const baseSamples = baseline[key]?.samples;
    if (baseSamples && baseSamples.length >= 20) {
      const candSamples = res.samples.slice(0, baseSamples.length);
      const ci = bootstrapMedianRatioCI(baseSamples, candSamples);
      const z = mannWhitneyZ(baseSamples, candSamples);
      comparisons[key] = { ...ci, mannWhitneyZ: Number(z.toFixed(3)) };
      // Fail only on statistically significant regression (>25% median slowdown with 95% CI > 1.25 and z > 2.58).
      assert.ok(
        !(ci.ciLow > 1.25 && z > 2.58),
        `Statistically significant regression in ${key}: median ratio ${ci.ratioP50.toFixed(2)}x (95% CI [${ci.ciLow.toFixed(2)}, ${ci.ciHigh.toFixed(2)}], z=${z.toFixed(2)})`
      );
    }
  }
  report.baselineComparison = comparisons;
}

console.log(JSON.stringify(report, null, 2));

assert.ok(stateStats.p99Ms < 0.5, `stepPlugin p99 exceeded 0.5ms: ${stateStats.p99Ms}`);
assert.ok(stateStats.totalMs < 250, `stepPlugin total exceeded 250ms: ${stateStats.totalMs}`);
assert.ok(guardStats.p99Ms < 0.5, `evaluatePreToolPure p99 exceeded 0.5ms: ${guardStats.p99Ms}`);
assert.ok(guardStats.totalMs < 250, `evaluatePreToolPure total exceeded 250ms: ${guardStats.totalMs}`);
assert.ok(handoffStats.p99Ms < 5, `parseHandoffBytes p99 exceeded 5ms: ${handoffStats.p99Ms}`);
assert.ok(handoffStats.totalMs < 500, `parseHandoffBytes total exceeded 500ms: ${handoffStats.totalMs}`);
assert.ok(promptStats.p99Ms < 25, `parseCanonicalPrompt p99 exceeded 25ms: ${promptStats.p99Ms}`);
assert.ok(promptStats.totalMs < 2_000, `parseCanonicalPrompt total exceeded 2000ms: ${promptStats.totalMs}`);
