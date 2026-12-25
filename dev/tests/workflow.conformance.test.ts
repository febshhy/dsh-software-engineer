import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ALL_WORKER_ROLES,
  canonicalizeWorkspacePathPure,
  normalizeSlotDir,
  type CordisGuardSnapshot,
  type GuardDecision,
  type PluginState,
  type PositiveEpoch,
  type SlotDir,
  type ToolCallCheck,
  type UnitId,
  type WorkerRole,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import {
  completeBandDecision,
  configureBandResult,
  resolveImplUnitStep,
  retryRejectedResearchDecision,
  rewindPipelineDecision,
  checkWaveComplete,
  isPipelinePlan,
  type AttemptEvidence,
  parseClosingResult,
  validateRoleArtifact,
  type PipelinePlan,
} from "../../packages/dsh-software-engineer/src/core.pipeline.js";
import { parsePluginInput, stepPlugin } from "../../packages/dsh-software-engineer/src/core.state.js";
import { evaluateCordisToolGuard } from "../../packages/dsh-software-engineer/src/guards.cordis.js";
import {
  evaluatePoll,
  evaluatePreStep,
  evaluatePreToolPure,
  evaluateRequestPolicy,
  evaluateStop,
  MAX_WARM_REPAIR_MESSAGE_BYTES,
  normalizeToolExecution,
  routesForRole,
  type PathOraclePort,
} from "../../packages/dsh-software-engineer/src/guards.js";
import {
  parseGuardConfig,
  parseWorktreeStage,
  checkWorktreeStage,
} from "../../packages/dsh-software-engineer/src/core.config.js";
import {
  formatRunGraphFbp,
  summarizeFailures,
  type AttemptGraphEntry,
} from "../../packages/dsh-software-engineer/src/core.graph.js";
import { formatDomainError } from "../../packages/dsh-software-engineer/src/core.ids.js";
import { parseHandoffBytes } from "../../packages/dsh-software-engineer/src/store.handoff.js";
import { loadBundledSkills, loadCanonicalPrompt } from "../../packages/dsh-software-engineer/src/store.assets.js";
import {
  createInitialUiState,
  mapActionToInput,
  mapKeyToInput,
  parseSnapshot,
  stepUi,
  subscriptionsOf,
  type WorkflowUiSnapshot,
} from "../../packages/dsh-software-engineer-ui/src/core.js";
import { deriveViewModel } from "../../packages/dsh-software-engineer-ui/src/viewmodel.js";
import { renderPipelineGraph, renderUnitDependencyGraph } from "../../packages/dsh-software-engineer-ui/src/graph.js";
import { precomputeSnapshotLayouts } from "../../packages/dsh-software-engineer-ui/src/indexer.elk.js";
import { baseImplState, makeHandoffBytes as validHandoffJson, stepErr, stepOk } from "./workflow.fixtures.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = fs.existsSync(path.resolve(HERE, "../../packages/dsh-software-engineer/package.json"))
  ? path.resolve(HERE, "../..")
  : path.resolve(HERE, "../../..");
const MAIN_PKG = path.join(REPO_ROOT, "packages/dsh-software-engineer");

function assertDeny(decision: GuardDecision, reasonPattern: RegExp, label?: string): void {
  assert.equal(decision.kind, "deny", `${label ?? "guard"}: expected deny, got allow`);
  assert.match(decision.reason, reasonPattern, `${label ?? "guard"}: unexpected deny reason '${decision.reason}'`);
}

test("Conformance C1: Full W0-W4 band topology (all 14 bands), rewind laws, sign-off gate, and worktreeStage matrix", () => {
  let plan: PipelinePlan = {};
  assert.equal(
    configureBandResult(plan, 0, { nodes: [{ nodeId: "C1", role: "W0.Ci", dependsOn: [] }] }).ok,
    false,
    "Ci requires >= 3"
  );
  assert.equal(
    configureBandResult(plan, 0, { band: "RCi", nodes: [{ nodeId: "RC1", role: "W0.RCi", dependsOn: [] }] }).ok,
    false,
    "RCi requires Ci complete"
  );

  const declareAndComplete = (wave: number, band: string, nodes: unknown[], skipReason?: string) => {
    const res = configureBandResult(plan, wave, { band, nodes, ...(skipReason !== undefined ? { skipReason } : {}) });
    assert.equal(res.ok, true, `band ${band} failed: ${res.ok ? "" : res.error.message}`);
    const b = res.value[band as keyof PipelinePlan]!;
    plan = { ...res.value, [band]: { ...b, completed: true } };
  };

  declareAndComplete(
    0,
    "Ci",
    ["C1", "C2", "C3"].map((nodeId) => ({ nodeId, role: "W0.Ci", dependsOn: [] }))
  );
  assert.equal(
    configureBandResult(plan, 0, { band: "RCi", nodes: [{ nodeId: "RC1", role: "W0.RCi", dependsOn: ["C1"] }] }).ok,
    false,
    "RCi requires 1-to-1 bijection"
  );
  declareAndComplete(0, "RCi", [
    { nodeId: "RC1", role: "W0.RCi", dependsOn: ["C1"] },
    { nodeId: "RC2", role: "W0.RCi", dependsOn: ["C2"] },
    { nodeId: "RC3", role: "W0.RCi", dependsOn: ["C3"] },
  ]);
  assert.equal(
    configureBandResult(plan, 0, {
      band: "REFS",
      nodes: [
        { nodeId: "R1", role: "W0.REFS", dependsOn: [] },
        { nodeId: "R2", role: "W0.REFS", dependsOn: [] },
      ],
    }).ok,
    false
  );
  declareAndComplete(0, "REFS", [{ nodeId: "REF1", role: "W0.REFS", dependsOn: [] }]);
  declareAndComplete(0, "RSi", [{ nodeId: "RS1", role: "W0.RSi", dependsOn: [] }]);
  declareAndComplete(1, "DESIGN_CORE", [{ nodeId: "DC1", role: "W1.DESIGN_CORE", dependsOn: [] }]);

  assert.equal(configureBandResult(plan, 2, { band: "FVi", nodes: [], skipReason: "   " }).ok, false);
  declareAndComplete(2, "FVi", [], "No protocol state machine");
  declareAndComplete(2, "APP_DESIGN", [{ nodeId: "AD1", role: "W2.APP_DESIGN", dependsOn: [] }]);
  declareAndComplete(2, "Si", [], "No security boundary");
  assert.equal(
    configureBandResult(plan, 2, { band: "HARNESS", nodes: [{ nodeId: "H1", role: "W2.HARNESS", dependsOn: [] }] }).ok,
    false,
    "HARNESS requires 2 nodes"
  );
  declareAndComplete(2, "HARNESS", [
    { nodeId: "H1", role: "W2.HARNESS", dependsOn: [] },
    { nodeId: "H2", role: "W2.HARNESS", dependsOn: [] },
  ]);

  assert.equal(configureBandResult(plan, 3, { band: "AFVi", nodes: [], skipReason: "" }).ok, false);
  declareAndComplete(3, "AFVi", [], "No formal properties");
  assert.equal(configureBandResult(plan, 3, { band: "Pi", nodes: [] }).ok, false, "Pi requires >= 1 node");
  assert.equal(
    configureBandResult(plan, 3, { band: "Pi", nodes: [{ nodeId: "P1", role: "W3.Pi", dependsOn: [] }] }).ok,
    true,
    "Pi allows single node"
  );
  declareAndComplete(3, "Pi", [
    { nodeId: "P1", role: "W3.Pi", dependsOn: [] },
    { nodeId: "P2", role: "W3.Pi", dependsOn: [] },
  ]);
  assert.equal(
    configureBandResult(plan, 3, {
      band: "REVIEW",
      nodes: [
        { nodeId: "RV1", role: "W3.REVIEW", dependsOn: [] },
        { nodeId: "RV2", role: "W3.REVIEW", dependsOn: [] },
      ],
    }).ok,
    false
  );
  declareAndComplete(3, "REVIEW", [{ nodeId: "RV1", role: "W3.REVIEW", dependsOn: [] }]);
  declareAndComplete(4, "ADR_WRITER", [{ nodeId: "ADR1", role: "W4.ADR_WRITER", dependsOn: [] }]);
  declareAndComplete(4, "IMPL_PROMPT", [{ nodeId: "IMP1", role: "W4.IMPL_PROMPT", dependsOn: [] }]);

  // WorktreeStage matrix (all / context / trigger / impl) + Idle context-stage write firewall
  const idle: PluginState = { tag: "Idle" };
  stepErr(idle, { tag: "StartPipeline", slotDir: ".wave/c1", verificationTier: "pbt_fuzz" }, "impl");
  stepErr(idle, { tag: "StartPipeline", slotDir: ".wave/c1", verificationTier: "pbt_fuzz" }, "context");
  stepErr(
    idle,
    {
      tag: "StartImplUnit",
      slotDir: ".wave/c1",
      unitId: "U1",
      requiredGates: ["GATE_BEH"],
      continuation: "Final",
      verificationTier: "pbt_fuzz",
    },
    "context"
  );
  stepErr(
    idle,
    {
      tag: "StartImplUnit",
      slotDir: ".wave/c1",
      unitId: "U1",
      requiredGates: ["GATE_BEH"],
      continuation: "Final",
      verificationTier: "pbt_fuzz",
    },
    "trigger"
  );
  assert.equal(
    stepOk(idle, { tag: "StartPipeline", slotDir: ".wave/c1", verificationTier: "pbt_fuzz" }, "trigger").tag,
    "Pipeline"
  );
  assert.equal(
    evaluatePreToolPure(
      idle,
      { sessionId: "root", operation: "write", targetPath: ".wave/my-slot/.context", isExistingFile: false },
      undefined,
      { maxOpenAiPayloadBytes: 12000, worktreeStage: "context" }
    ).kind,
    "allow"
  );
  assertDeny(
    evaluatePreToolPure(
      idle,
      { sessionId: "root", operation: "write", targetPath: "src/app.ts", isExistingFile: false },
      undefined,
      { maxOpenAiPayloadBytes: 12000, worktreeStage: "context" }
    ),
    /Worktree stage 'context'/i
  );

  // Wave progression, W3-only RewindPipeline(0 | 2), lastRewind clearing, and WaitingSignOff
  let state = stepOk(idle, { tag: "StartPipeline", slotDir: ".wave/c1", verificationTier: "pbt_fuzz" }, "all");
  stepErr(state, { tag: "AdvanceWave", wave: 2 });
  stepErr(state, { tag: "EnterWaitingSignOff" });
  state = stepOk(state, { tag: "AdvanceWave", wave: 1 });
  state = stepOk(state, { tag: "AdvanceWave", wave: 2 });
  stepErr(state, { tag: "RewindPipeline", wave: 0, reason: "W2 cannot rewind" });
  state = stepOk(state, { tag: "AdvanceWave", wave: 3 });
  stepErr(state, { tag: "RewindPipeline", wave: 1, reason: "invalid target" });
  state = stepOk(state, { tag: "RewindPipeline", wave: 0, reason: "Missing API evidence" });
  assert.equal(state.tag, "Pipeline");
  assert.equal(state.wave, 0);
  assert.equal(state.lastRewind?.wave, 0);
  state = stepOk(state, { tag: "AdvanceWave", wave: 1 });
  assert.equal(state.tag, "Pipeline");
  assert.equal(state.lastRewind, undefined, "AdvanceWave must clear stale lastRewind");
  state = stepOk(state, { tag: "AdvanceWave", wave: 2 });
  state = stepOk(state, { tag: "AdvanceWave", wave: 3 });
  state = stepOk(state, { tag: "EnterWaitingSignOff" });
  assert.equal(state.tag, "WaitingSignOff");
  const w4 = stepOk(state, { tag: "AdvanceWave", wave: 4 }, "trigger");
  const completed = stepPlugin(w4, { tag: "EnterWaitingSignOff" }, { worktreeStage: "trigger" });
  assert.ok(completed.ok);
  assert.deepEqual(completed.value.state, { tag: "Idle" });
  assert.deepEqual(completed.value.effects, [{ tag: "ReleaseSlot", slotDir: ".wave/c1" }]);
  assert.equal(stepOk(w4, { tag: "EnterWaitingSignOff" }, "all").tag, "WaitingSignOff");
  stepErr(state, {
    tag: "StartImplUnit",
    slotDir: ".wave/c1",
    unitId: "U1",
    requiredGates: ["GATE_BEH"],
    continuation: "Final",
    verificationTier: "pbt_fuzz",
  });
});

test("Conformance C2: W5 Impl epoch bumping, 3-strike streak, SkipCleanUnit, Migration, and evaluateStop completion gate", () => {
  let state: PluginState = { tag: "Idle" };
  assert.equal(evaluateStop(state, true).kind, "allow");

  state = stepOk(state, {
    tag: "StartImplUnit",
    slotDir: ".wave/c2",
    unitId: "U1",
    requiredGates: ["GATE_BEH", "GATE_SEC"],
    continuation: "Final",
    verificationTier: "pbt_fuzz",
  });
  assert.equal(state.tag, "Impl");
  assert.equal(state.gateEpoch, 1);
  assert.equal(evaluateStop(state, true).kind, "block", "cannot stop with missing required gates");

  state = stepOk(state, { tag: "RegisterGateAttempt", unitId: "U1", gate: "GATE_BEH", epoch: 1, attemptId: "att-b1" });
  state = stepOk(state, { tag: "RecordGatePass", unitId: "U1", gate: "GATE_BEH", epoch: 1, attemptId: "att-b1" });
  assert.equal(state.tag, "Impl");
  assert.ok(state.passedGates.includes("GATE_BEH"));

  state = stepOk(state, { tag: "RegisterGateAttempt", unitId: "U1", gate: "GATE_SEC", epoch: 1, attemptId: "att-s1" });
  state = stepOk(state, {
    tag: "RecordGateFail",
    unitId: "U1",
    gate: "GATE_SEC",
    epoch: 1,
    attemptId: "att-s1",
    errorSig: "SEC-001",
  });
  assert.equal(state.tag, "Impl");
  assert.equal(state.gateEpoch, 2);
  assert.equal(state.passedGates.length, 0);
  stepErr(state, { tag: "RecordGatePass", unitId: "U1", gate: "GATE_BEH", epoch: 1, attemptId: "att-b1" });

  state = stepOk(state, { tag: "RegisterGateAttempt", unitId: "U1", gate: "GATE_SEC", epoch: 2, attemptId: "att-s2" });
  state = stepOk(state, {
    tag: "RecordGateFail",
    unitId: "U1",
    gate: "GATE_SEC",
    epoch: 2,
    attemptId: "att-s2",
    errorSig: "SEC-001",
  });
  state = stepOk(state, { tag: "RegisterGateAttempt", unitId: "U1", gate: "GATE_SEC", epoch: 3, attemptId: "att-s3" });
  state = stepOk(state, {
    tag: "RecordGateFail",
    unitId: "U1",
    gate: "GATE_SEC",
    epoch: 3,
    attemptId: "att-s3",
    errorSig: "SEC-001",
  });
  assert.equal(state.tag, "Impl");
  assert.equal(state.consecutiveFailureCount, 3);
  assert.equal(state.lastFailedGate, "GATE_SEC");
  state = stepOk(state, { tag: "Halt", reason: "3-strike identical failure SEC-001" });
  assert.equal(state.tag, "Halted");
  assert.equal(evaluateStop(state, true).kind, "allow");

  // evaluateStop Impl completion matrix: gates passed but uncommitted -> block; Committed + NextUnit -> allow; Committed + Final -> requires slotDir deleted
  const passedUncommitted = baseImplState({ passedGates: ["GATE_BEH"], unitOutcome: { tag: "Active" } });
  assert.equal(evaluateStop(passedUncommitted, false).kind, "block");
  const committedNext = baseImplState({
    passedGates: ["GATE_BEH"],
    unitOutcome: { tag: "Committed" },
    continuation: "NextUnit",
  });
  assert.equal(evaluateStop(committedNext, true).kind, "allow");
  const committedFinal = baseImplState({
    passedGates: ["GATE_BEH"],
    unitOutcome: { tag: "Committed" },
    continuation: "Final",
  });
  assert.equal(evaluateStop(committedFinal, true).kind, "block", "Final commit must delete slotDir before stopping");
  assert.equal(evaluateStop(committedFinal, false).kind, "allow");

  // SkipCleanUnit -> Skipped -> allow stop when slotDir deleted -> CleanupCompleted -> Idle
  let skipState = stepOk(
    { tag: "Idle" },
    {
      tag: "StartImplUnit",
      slotDir: ".wave/c2-skip",
      unitId: "U2",
      requiredGates: ["GATE_BEH"],
      continuation: "Final",
      verificationTier: "pbt_fuzz",
    }
  );
  skipState = stepOk(skipState, { tag: "SkipCleanUnit", unitId: "U2" });
  assert.equal(evaluateStop(skipState, true).kind, "block");
  assert.equal(evaluateStop(skipState, false).kind, "allow");
  skipState = stepOk(skipState, { tag: "CleanupCompleted" });
  assert.equal(skipState.tag, "Idle");

  // Migration mode: requires GATE_BEH + GATE_SEC + RecordCommit before evaluateStop allows
  let mig = stepOk(
    { tag: "Idle" },
    {
      tag: "StartMigration",
      slotDir: ".wave/c2-mig",
      allowedTargets: ["src/new.ts"],
      targetsToDelete: ["src/old.ts"],
    }
  );
  assert.equal(evaluateStop(mig, true).kind, "block");
  stepErr(mig, { tag: "RecordCommit" });
  mig = stepOk(mig, {
    tag: "RegisterGateAttempt",
    unitId: "migration",
    gate: "GATE_BEH",
    epoch: 1,
    attemptId: "att-mb1",
  });
  mig = stepOk(mig, { tag: "RecordGatePass", unitId: "migration", gate: "GATE_BEH", epoch: 1, attemptId: "att-mb1" });
  mig = stepOk(mig, {
    tag: "RegisterGateAttempt",
    unitId: "migration",
    gate: "GATE_SEC",
    epoch: 1,
    attemptId: "att-ms1",
  });
  mig = stepOk(mig, { tag: "RecordGatePass", unitId: "migration", gate: "GATE_SEC", epoch: 1, attemptId: "att-ms1" });
  assert.equal(evaluateStop(mig, true).kind, "block");
  mig = stepOk(mig, { tag: "RecordCommit" });
  assert.equal(evaluateStop(mig, true).kind, "allow");
  mig = stepOk(mig, { tag: "CleanupCompleted" });
  assert.equal(mig.tag, "Idle");
});

test("Conformance C3: Pipeline read-isolation, clean-room blindness (read + shell), Ui.repair.code conformance lock, and Migration scope", () => {
  const slotDir = ".wave/c3" as SlotDir;
  const check = (
    state: PluginState,
    partial: Partial<ToolCallCheck> & Pick<ToolCallCheck, "sessionId" | "operation" | "targetPath">
  ) => evaluatePreToolPure(state, { isExistingFile: false, ...partial });

  // 1. Pipeline per-role Context Firewall read isolation
  const pipeState = (
    wave: 0 | 1 | 2 | 3 | 4,
    scopes: PluginState extends never
      ? never
      : Record<
          string,
          { role: WorkerRole; writeScope: { tag: "ReadOnly" } | { tag: "Prefixes"; prefixes: readonly string[] } }
        >,
    rewoundToW2 = false
  ): PluginState => ({
    tag: "Pipeline",
    slotDir,
    wave,
    verificationTier: "pbt_fuzz",
    workerScopes: scopes,
    failureCounts: {},
    lastErrorSig: null,
    ...(rewoundToW2 ? { lastRewind: { wave: 2, reason: "Model revision" } } : {}),
  });

  const w0 = pipeState(0, {
    "w-c1": { role: "W0.Ci", writeScope: { tag: "Prefixes", prefixes: [".wave/c3/scratchs/c1_a.md"] } },
    "w-rc1": { role: "W0.RCi", writeScope: { tag: "Prefixes", prefixes: [".wave/c3/scratchs/rc1_review_a.md"] } },
  });
  assert.equal(
    check(w0, { sessionId: "w-rc1", operation: "read", targetPath: ".wave/c3/scratchs/c1_a.md" }).kind,
    "allow"
  );
  assertDeny(
    check(w0, { sessionId: "w-rc1", operation: "read", targetPath: ".wave/c3/scratchs/c2_b.md" }),
    /Context firewall \(W0\.RCi\)/
  );
  assert.equal(
    check(w0, { sessionId: "w-c1", operation: "exec", targetPath: "", command: "command -v ast-grep" }).kind,
    "allow"
  );
  assert.equal(
    check(w0, {
      sessionId: "w-c1",
      operation: "exec",
      targetPath: "",
      command: "timeout 30 ast-grep --pattern foo src",
    }).kind,
    "allow"
  );
  assertDeny(
    check(w0, {
      sessionId: "w-c1",
      operation: "exec",
      targetPath: "",
      command: "/usr/bin/time -o leak.txt ast-grep --pattern foo src",
    }),
    /Context firewall: pipeline workers/i
  );

  const w1 = pipeState(1, {
    "w-dc": {
      role: "W1.DESIGN_CORE",
      writeScope: { tag: "Prefixes", prefixes: [".wave/c3/designs/01-system-overview.md"] },
    },
  });
  assert.equal(
    check(w1, { sessionId: "w-dc", operation: "read", targetPath: ".wave/c3/researchs/r1.md" }).kind,
    "allow"
  );
  assertDeny(check(w1, { sessionId: "w-dc", operation: "read", targetPath: "src/app.ts" }), /W1\.DESIGN_CORE/);

  const w2 = pipeState(
    2,
    {
      "w-si": { role: "W2.Si", writeScope: { tag: "ReadOnly" } },
      "w-fv": { role: "W2.FVi", writeScope: { tag: "ReadOnly" } },
      "w-h": { role: "W2.HARNESS", writeScope: { tag: "ReadOnly" } },
    },
    false
  );
  assertDeny(check(w2, { sessionId: "w-si", operation: "read", targetPath: "provness/c3/inv/v1/p.lean" }), /W2\.Si/);
  assertDeny(
    check(w2, { sessionId: "w-fv", operation: "read", targetPath: ".wave/c3/designs/02-app-architecture.md" }),
    /W2\.FVi/
  );
  assertDeny(check(w2, { sessionId: "w-h", operation: "read", targetPath: "ref/INDEX.md" }), /global ref\//);
  const w0Ref = pipeState(0, {
    "w-refs": { role: "W0.REFS", writeScope: { tag: "ReadOnly" } },
    "w-rsi": { role: "W0.RSi", writeScope: { tag: "ReadOnly" } },
  });
  assert.equal(check(w0Ref, { sessionId: "w-refs", operation: "read", targetPath: "ref/INDEX.md" }).kind, "allow");
  assert.equal(check(w0Ref, { sessionId: "w-rsi", operation: "read", targetPath: "ref/INDEX.md" }).kind, "allow");
  assertDeny(
    check(w0Ref, { sessionId: "w-refs", operation: "read", targetPath: ".wave/c3/ref/INDEX.md" }),
    /Context firewall \(W0\.REFS\)/
  );
  assertDeny(
    check(w0Ref, { sessionId: "w-rsi", operation: "read", targetPath: ".wave/c3/ref/INDEX.md" }),
    /Context firewall \(W0\.RSi\)/
  );
  assertDeny(check(w1, { sessionId: "w-dc", operation: "read", targetPath: "ref/INDEX.md" }), /W1\.DESIGN_CORE/);
  const w2Rewound = pipeState(2, { "w-fv": { role: "W2.FVi", writeScope: { tag: "ReadOnly" } } }, true);
  assert.equal(
    check(w2Rewound, { sessionId: "w-fv", operation: "read", targetPath: ".wave/c3/designs/02-app-architecture.md" })
      .kind,
    "allow"
  );

  const w4 = pipeState(4, { "w-imp": { role: "W4.IMPL_PROMPT", writeScope: { tag: "ReadOnly" } } });
  assert.equal(check(w4, { sessionId: "w-imp", operation: "read", targetPath: "adr/ADR-001.md" }).kind, "allow");
  assertDeny(check(w4, { sessionId: "w-imp", operation: "read", targetPath: "src/app.ts" }), /W4\.IMPL_PROMPT/);

  // 2. W5 Impl clean-room blindness on BOTH file reads AND bash commands + Ui.repair.code lock on *.conformance.*
  const impl = baseImplState();
  assertDeny(check(impl, { sessionId: "w-code", operation: "write", targetPath: "src/other.ts" }), /WRITE_SCOPE/);
  assertDeny(
    check(impl, { sessionId: "w-code", operation: "read", targetPath: "tests/core.conformance.test.ts" }),
    /Clean-room firewall \(Ui\.code\)/
  );
  assertDeny(
    check(impl, {
      sessionId: "w-code",
      operation: "exec",
      targetPath: "",
      command: "cat tests/core.conformance.test.ts",
    }),
    /Clean-room firewall \(Ui\.code\)/
  );
  assertDeny(
    check(impl, { sessionId: "w-tests", operation: "read", targetPath: "src/core.ts" }),
    /Clean-room firewall \(Ui\.tests\)/
  );
  assertDeny(
    check(impl, { sessionId: "w-tests", operation: "exec", targetPath: "", command: "cat src/core.ts" }),
    /Clean-room firewall \(Ui\.tests\)/
  );
  assertDeny(check(impl, { sessionId: "w-gate", operation: "write", targetPath: "src/core.ts" }), /WRITE_SCOPE/);
  assert.equal(
    check(impl, { sessionId: "w-gate", operation: "exec", targetPath: "", command: "npm test" }).kind,
    "allow"
  );
  assertDeny(
    check(impl, { sessionId: "w-repair", operation: "write", targetPath: "tests/core.conformance.test.ts" }),
    /Repair guard/
  );
  assert.equal(
    check(impl, { sessionId: "w-repair", operation: "write", targetPath: "tests/core.regression.test.ts" }).kind,
    "allow"
  );
  // Conformance purity guard: ban PBT/fuzz engines in *.conformance.*, tests/conformance/, and *.contract.*
  const testsExpanded = baseImplState({
    workerScopes: { "w-tests": { role: "Ui.tests", writeScope: { tag: "Prefixes", prefixes: ["tests/"] } } },
  });
  assertDeny(
    check(testsExpanded, {
      sessionId: "w-tests",
      operation: "write",
      targetPath: "tests/core.conformance.test.ts",
      content: "import fc from 'fast-check'; fc.assert(fc.property());",
    }),
    /Conformance purity guard/
  );
  assertDeny(
    check(testsExpanded, {
      sessionId: "w-tests",
      operation: "write",
      targetPath: "tests/conformance/core.test.ts",
      content: "test('ok', () => {});",
    }),
    /Flat tests\/ layout/
  );
  assertDeny(
    check(testsExpanded, {
      sessionId: "w-tests",
      operation: "write",
      targetPath: "tests/core.contract.test.ts",
      content: "test('ok', () => {});",
    }),
    /Contract-test anti-pattern/
  );
  assert.equal(
    check(testsExpanded, {
      sessionId: "w-tests",
      operation: "write",
      targetPath: "tests/core.conformance.test.ts",
      content: "import test from 'node:test';",
    }).kind,
    "allow"
  );

  // 3. Migration mode scope: coordinator cp/rm allowed only on mapped targets before gateAttempts; gate worker restricted to probes
  const mig: PluginState = {
    tag: "Migration",
    slotDir,
    allowedTargets: ["src/new.ts"],
    targetsToDelete: ["src/old.ts"],
    workerScopes: { "w-mg": { role: "GATE_BEH", writeScope: { tag: "ReadOnly" } } },
    passedGates: [],
    gateEpoch: 1 as PositiveEpoch,
    gateAttempts: {},
    commitStatus: "Pending",
  };
  assert.equal(
    check(mig, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "cp -- src/old.ts src/new.ts",
    }).kind,
    "allow"
  );
  assertDeny(
    check(mig, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "rm -f -- src/unrelated.ts",
    }),
    /Shell guard/i
  );
  assert.equal(check(mig, { sessionId: "w-mg", operation: "exec", targetPath: "", command: "npm test" }).kind, "allow");
  assertDeny(
    check(mig, { sessionId: "w-mg", operation: "exec", targetPath: "", command: "node -e 'process.exit(0)'" }),
    /Migration gate workers/i
  );
});

test("Conformance C4: Security & immutability firewall (traversal, symlinks, ADR/Proof immutability, shell bypass vectors)", () => {
  const impl = baseImplState({
    workerScopes: {
      "w-code": { role: "Ui.code", writeScope: { tag: "Prefixes", prefixes: ["src/core.ts", "adr/", "provness/"] } },
    },
  });
  const symlinkOracle: PathOraclePort = {
    workspaceRoot: "/ws",
    resolvePhysical: (rel) => (rel === "src/core.ts" ? null : rel),
    hasSymlinkSegment: (rel) => rel === "src/core.ts",
    statTarget: () => "missing",
  };

  // Path traversal, absolute path, and symlink escape via PathOraclePort
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "../outside.ts",
      isExistingFile: false,
    }),
    /Path guard:.*escapes workspace/i
  );
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "/etc/passwd",
      isExistingFile: false,
    }),
    /Path guard:.*escapes workspace/i
  );
  assertDeny(
    evaluatePreToolPure(
      impl,
      { sessionId: "w-code", operation: "write", targetPath: "src/core.ts", isExistingFile: false },
      symlinkOracle
    ),
    /Context firewall/i
  );

  // ADR immutability: existing ADRs are strictly append-only (delete, arbitrary edit, AND status supersede all denied)
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "delete",
      targetPath: "adr/ADR-001.md",
      isExistingFile: true,
    }),
    /ADR immutability/
  );
  const badAdrEdit = normalizeToolExecution(
    {
      name: "edit",
      signal: new AbortController().signal,
      agent: { id: "w-code" },
      arguments: { file_path: "adr/ADR-001.md", old_string: "Decision: A", new_string: "Decision: B" },
    },
    () => true
  )!;
  assertDeny(evaluatePreToolPure(impl, badAdrEdit), /ADR immutability/);
  const supersedeEdit = normalizeToolExecution(
    {
      name: "edit",
      signal: new AbortController().signal,
      agent: { id: "w-code" },
      arguments: {
        file_path: "adr/ADR-001.md",
        old_string: "Status: Accepted",
        new_string: "Status: Superseded by ADR-002",
      },
    },
    () => true
  )!;
  assertDeny(evaluatePreToolPure(impl, supersedeEdit), /ADR immutability/);
  // New ADR policy: Accepted-only, no Superseded/Proposed/Requested or Evolves/Supersedes headers
  assert.equal(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "adr/ADR-099.md",
      isExistingFile: false,
      content: "# ADR-099: Clean\n\n- Date: 2026-12-12\n- Status: Accepted\n",
    }).kind,
    "allow"
  );
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "adr/ADR-099.md",
      isExistingFile: false,
      content: "# ADR-099: Bad\n\n- Status: Requested\n",
    }),
    /ADR policy/
  );
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "adr/ADR-099.md",
      isExistingFile: false,
      content: "# ADR-099: Bad\n\n- Status: Accepted\n- Evolves: ADR-001\n",
    }),
    /ADR policy/
  );

  // Proof immutability: existing versioned proof under provness/<slot>/<inv>/v<N>/ cannot be overwritten or deleted
  assert.equal(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "provness/s1/inv/v1/p.lean",
      isExistingFile: false,
    }).kind,
    "allow"
  );
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "write",
      targetPath: "provness/s1/inv/v1/p.lean",
      isExistingFile: true,
    }),
    /Proof immutability/
  );
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "w-code",
      operation: "delete",
      targetPath: "provness/s1/inv/v1/p.lean",
      isExistingFile: true,
    }),
    /Proof immutability/
  );

  // Shell injection / bypass vectors on ready-to-commit coordinator
  const readyToCommit = baseImplState({ passedGates: ["GATE_BEH"], workerScopes: {} });
  for (const dangerousCmd of [
    "git commit --no-verify -m 'bypass'",
    "git add -A",
    "git push --force origin main",
    "echo $(rm -rf src)",
    "echo `rm -rf src`",
    "rm -rf -- src/",
  ]) {
    assert.equal(
      evaluatePreToolPure(readyToCommit, {
        sessionId: "root",
        isCoordinator: true,
        operation: "exec",
        targetPath: "",
        command: dangerousCmd,
        isExistingFile: false,
      }).kind,
      "deny",
      `dangerous shell command must be denied: ${dangerousCmd}`
    );
  }
});

test("Conformance C5: Commit-gate, cleanup-gate, warm-repair send_message, spawn delegation, and quick-poll guard", () => {
  const check = (
    state: PluginState,
    partial: Partial<ToolCallCheck> & Pick<ToolCallCheck, "sessionId" | "operation" | "targetPath">
  ) => evaluatePreToolPure(state, { isExistingFile: false, ...partial });

  // 1. Commit-gate: requires all gates passed AND drained workerScopes
  const preGate = baseImplState({ requiredGates: ["GATE_BEH"], passedGates: [] });
  assertDeny(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "git add -- src/core.ts",
    }),
    /Commit guard/
  );
  assertDeny(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: 'git commit -m "feat: u1"',
    }),
    /Commit guard/
  );
  const postGateUndrained = baseImplState({ requiredGates: ["GATE_BEH"], passedGates: ["GATE_BEH"] });
  assertDeny(
    check(postGateUndrained, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "git add -- src/core.ts",
    }),
    /Commit guard/
  );
  const postGate = baseImplState({ requiredGates: ["GATE_BEH"], passedGates: ["GATE_BEH"], workerScopes: {} });
  assert.equal(
    check(postGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "git add -- src/core.ts",
    }).kind,
    "allow"
  );
  assert.equal(
    check(postGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: 'git commit -m "feat: u1"',
    }).kind,
    "allow"
  );

  // 2. Cleanup-gate: rm -rf -- .wave/c3 requires Committed + Final + drained workerScopes
  assertDeny(
    check(postGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "rm -rf -- .wave/c3",
    }),
    /Shell guard|Cleanup/i
  );
  const committedNotFinal = baseImplState({
    passedGates: ["GATE_BEH"],
    unitOutcome: { tag: "Committed" },
    continuation: "NextUnit",
    workerScopes: {},
  });
  assertDeny(
    check(committedNotFinal, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "rm -rf -- .wave/c3",
    }),
    /Shell guard|Cleanup/i
  );
  const committedFinal = baseImplState({
    passedGates: ["GATE_BEH"],
    unitOutcome: { tag: "Committed" },
    continuation: "Final",
    workerScopes: {},
  });
  assert.equal(
    check(committedFinal, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "rm -rf -- .wave/c3",
    }).kind,
    "allow"
  );

  // 3. send_message warm-repair laws: allow valid, deny Pipeline / non-coordinator / GATE_SEC / .wave/ / oversized
  assert.equal(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "message",
      targetPath: "",
      message: { agent: "w-code", message: "Fix off-by-one in src/core.ts" },
    }).kind,
    "allow"
  );
  const pipe: PluginState = {
    tag: "Pipeline",
    slotDir: ".wave/c3" as SlotDir,
    wave: 0,
    verificationTier: "pbt_fuzz",
    workerScopes: {},
    failureCounts: {},
    lastErrorSig: null,
  };
  assertDeny(
    check(pipe, {
      sessionId: "root",
      isCoordinator: true,
      operation: "message",
      targetPath: "",
      message: { agent: "w-c1", message: "fix" },
    }),
    /W5 Impl Mode/
  );
  assertDeny(
    check(preGate, {
      sessionId: "w-code",
      operation: "message",
      targetPath: "",
      message: { agent: "w-tests", message: "hi" },
    }),
    /active coordinator/
  );
  assertDeny(
    check(baseImplState({ lastFailedGate: "GATE_SEC" }), {
      sessionId: "root",
      isCoordinator: true,
      operation: "message",
      targetPath: "",
      message: { agent: "w-code", message: "patch sec" },
    }),
    /GATE_SEC/
  );
  assertDeny(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "message",
      targetPath: "",
      message: { agent: "w-code", message: "read .wave/c3/plan.md" },
    }),
    /\.wave/
  );
  assertDeny(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "message",
      targetPath: "",
      message: { agent: "w-code", message: "x".repeat(MAX_WARM_REPAIR_MESSAGE_BYTES + 1) },
    }),
    /at most/
  );

  // 4. Spawn delegation: valid allow, subagent_fork ban, ROLE header check, .wave/ ban, exact OpenAI byte limit
  const codeRoute = routesForRole("Ui.code").find((r) => r.model === "gpt-6.3-astra")!;
  const validPrompt = "ROLE: Ui.code\nImplement src/core.ts";
  assert.equal(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "spawn",
      targetPath: "",
      spawn: {
        toolName: "subagent",
        subagentName: "w-code",
        provider: codeRoute.provider,
        model: codeRoute.model,
        reasoningEffort: codeRoute.minEffort,
        prompt: validPrompt,
      },
    }).kind,
    "allow"
  );
  assertDeny(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "spawn",
      targetPath: "",
      spawn: {
        toolName: "subagent_fork",
        subagentName: "w-code",
        provider: codeRoute.provider,
        model: codeRoute.model,
        reasoningEffort: codeRoute.minEffort,
        prompt: validPrompt,
      },
    }),
    /subagent_fork/
  );
  assertDeny(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "spawn",
      targetPath: "",
      spawn: {
        toolName: "subagent",
        subagentName: "w-code",
        provider: codeRoute.provider,
        model: codeRoute.model,
        reasoningEffort: codeRoute.minEffort,
        prompt: "missing role header",
      },
    }),
    /ROLE header/
  );
  assertDeny(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "spawn",
      targetPath: "",
      spawn: {
        toolName: "subagent",
        subagentName: "w-code",
        provider: codeRoute.provider,
        model: codeRoute.model,
        reasoningEffort: codeRoute.minEffort,
        prompt: "ROLE: Ui.code\nRead .wave/c3/notes.md",
      },
    }),
    /\.wave/
  );
  assertDeny(
    evaluatePreToolPure(
      preGate,
      {
        sessionId: "root",
        isCoordinator: true,
        operation: "spawn",
        targetPath: "",
        spawn: {
          toolName: "subagent",
          subagentName: "w-code",
          provider: codeRoute.provider,
          model: codeRoute.model,
          reasoningEffort: codeRoute.minEffort,
          prompt: `ROLE: Ui.code\n${"x".repeat(2048)}`,
        },
        isExistingFile: false,
      },
      undefined,
      { maxOpenAiPayloadBytes: 1024 }
    ),
    /exceeds 1024 bytes/
  );

  // 5. Quick-poll guard (evaluatePoll)
  assertDeny(
    evaluatePoll(
      { toolName: "wait_agent", targetKey: "*", timeoutMs: 500 },
      { maxOpenAiPayloadBytes: 12000, minWaitTimeoutMs: 5000 }
    ),
    /below minimum/
  );
  assert.equal(
    evaluatePoll(
      { toolName: "wait_agent", targetKey: "*", timeoutMs: 5000 },
      { maxOpenAiPayloadBytes: 12000, minWaitTimeoutMs: 5000 }
    ).kind,
    "allow"
  );
  assertDeny(
    evaluatePoll(
      { toolName: "job_output", targetKey: "j1", wait: true, timeoutMs: 500 },
      { maxOpenAiPayloadBytes: 12000, minWaitTimeoutMs: 5000 }
    ),
    /below minimum/
  );
  assert.equal(
    evaluatePoll(
      { toolName: "job_output", targetKey: "j1", wait: false, timeoutMs: 500 },
      { maxOpenAiPayloadBytes: 12000, minWaitTimeoutMs: 5000 }
    ).kind,
    "allow"
  );
  assertDeny(
    evaluatePoll(
      { toolName: "list_agents", targetKey: "*", elapsedSinceLastMs: 100 },
      { maxOpenAiPayloadBytes: 12000, pollCooldownMs: 3000 }
    ),
    /cooldown/
  );
  assert.equal(
    evaluatePoll(
      { toolName: "list_agents", targetKey: "*", elapsedSinceLastMs: 4000 },
      { maxOpenAiPayloadBytes: 12000, pollCooldownMs: 3000 }
    ).kind,
    "allow"
  );
});

test("Conformance C6: Model routes, effort caps, 2-strike escalation laws, and request policy", () => {
  const slotDir = ".wave/c6" as SlotDir;
  for (const role of ALL_WORKER_ROLES) {
    const routes = routesForRole(role);
    assert.ok(routes.length > 0, `role ${role} must declare at least one model route`);
    assert.ok(
      routes.some((r) => r.provider === "agy-acp"),
      `role ${role} must support Gemini-only (agy-acp)`
    );
    assert.ok(
      routes.some((r) => r.provider === "openai-codex"),
      `role ${role} must support ChatGPT-only (openai-codex)`
    );
    assert.ok(
      routes.every((r) => r.model !== "gemini-4-neon"),
      `role ${role} must not route to expensive gemini-4-neon`
    );
    const route = routes[0]!;
    const waveMatch = /^W([0-4])\./.exec(role);
    const state: PluginState = waveMatch
      ? {
          tag: "Pipeline",
          slotDir,
          wave: Number(waveMatch[1]) as 0 | 1 | 2 | 3 | 4,
          verificationTier: "pbt_fuzz",
          workerScopes: { [`w-${role}`]: { role: role as WorkerRole, writeScope: { tag: "ReadOnly" } } },
          failureCounts: {},
          lastErrorSig: null,
        }
      : baseImplState({
          slotDir,
          workerScopes: { [`w-${role}`]: { role: role as WorkerRole, writeScope: { tag: "ReadOnly" } } },
        });
    assert.equal(
      evaluatePreStep(state, {
        sessionId: `w-${role}`,
        provider: route.provider,
        modelId: route.model,
        effort: route.minEffort,
        humanOverride: false,
      }).kind,
      "allow"
    );
    assert.equal(
      evaluatePreStep(state, {
        sessionId: `w-${role}`,
        provider: "invalid-provider",
        modelId: "invalid-model",
        effort: "low",
        humanOverride: false,
      }).kind,
      "deny"
    );
  }

  // Effort cap & 2-strike escalation laws
  const repairRoute = routesForRole("Ui.repair.code")[0]!;
  const secRoute = routesForRole("Ui.repair.sec")[0]!;
  const freshImpl = baseImplState({ consecutiveFailureCount: 1, lastErrorSig: "E1", lastFailedGate: "GATE_BEH" });
  const twoStrikeBeh = baseImplState({ consecutiveFailureCount: 2, lastErrorSig: "E1", lastFailedGate: "GATE_BEH" });
  const twoStrikeSec = baseImplState({ consecutiveFailureCount: 2, lastErrorSig: "S1", lastFailedGate: "GATE_SEC" });

  assertDeny(
    evaluatePreStep(twoStrikeBeh, {
      sessionId: "w-repair",
      provider: repairRoute.provider,
      modelId: repairRoute.model,
      effort: "xhigh",
      humanOverride: false,
    }),
    /Effort cap/
  );
  assert.equal(
    evaluatePreStep(twoStrikeBeh, {
      sessionId: "w-repair",
      provider: repairRoute.provider,
      modelId: repairRoute.model,
      effort: "xhigh",
      humanOverride: true,
    }).kind,
    "allow"
  );
  assertDeny(
    evaluatePreStep(freshImpl, {
      sessionId: "w-repair",
      provider: repairRoute.provider,
      modelId: repairRoute.model,
      effort: "high",
      humanOverride: false,
    }),
    /Escalation rule/
  );
  assertDeny(
    evaluatePreStep(twoStrikeSec, {
      sessionId: "w-repair",
      provider: repairRoute.provider,
      modelId: repairRoute.model,
      effort: "high",
      humanOverride: false,
    }),
    /Escalation rule/
  );
  assert.equal(
    evaluatePreStep(twoStrikeBeh, {
      sessionId: "w-repair",
      provider: repairRoute.provider,
      modelId: repairRoute.model,
      effort: "high",
      humanOverride: false,
    }).kind,
    "allow"
  );
  const secState = baseImplState({
    consecutiveFailureCount: 2,
    lastErrorSig: "S1",
    lastFailedGate: "GATE_SEC",
    workerScopes: { "w-sec": { role: "Ui.repair.sec", writeScope: { tag: "Prefixes", prefixes: ["src/core.ts"] } } },
  });
  assertDeny(
    evaluatePreStep(secState, {
      sessionId: "w-sec",
      provider: secRoute.provider,
      modelId: secRoute.model,
      effort: "high",
      humanOverride: false,
    }),
    /Effort ceiling/
  );

  // Request policy forbids fast / priority / ultrafast (top-level AND nested in POLICY_CONTAINERS)
  assert.equal(evaluateRequestPolicy({ provider: "openai", model: "gpt-5.4" }).kind, "allow");
  assert.equal(evaluateRequestPolicy({ provider: "openai", model: "gpt-5.4", fast: true }).kind, "deny");
  assert.equal(evaluateRequestPolicy({ provider: "openai", model: "gpt-5.4", serviceTier: "priority" }).kind, "deny");
  assert.equal(evaluateRequestPolicy({ provider: "openai-ultrafast", model: "gpt-5.4" }).kind, "deny");
  assert.equal(
    evaluateRequestPolicy({ provider: "openai", model: "gpt-5.4", providerOptions: { fast: true } }).kind,
    "deny"
  );
  assert.equal(
    evaluateRequestPolicy({ provider: "openai", model: "gpt-5.4", provider_options: { serviceTier: "priority" } }).kind,
    "deny"
  );
  assert.equal(
    evaluateRequestPolicy({ provider: "openai", model: "gpt-5.4", metadata: { speed: "fast" } }).kind,
    "deny"
  );
});

test("Conformance C7: Multi-session Cordis tool guard allows shared slots while enforcing ReadHandoff, workspace ownership, and attempt reservation", () => {
  const baseSnap = (overrides?: Partial<CordisGuardSnapshot>): CordisGuardSnapshot => ({
    state: baseImplState(),
    worktreeStage: "all",
    isActive: true,
    isCoordinator: true,
    toolName: "read",
    args: {},
    callerInOwnedWorkspace: true,
    ownsTargetSlot: true,
    spawnCwdValid: true,
    ...overrides,
  });

  const readCheck: ToolCallCheck = {
    sessionId: "root",
    isCoordinator: true,
    operation: "read",
    targetPath: "src/core.ts",
    isExistingFile: true,
  };
  assert.equal(evaluateCordisToolGuard(baseSnap(), readCheck).kind, "allow");
  assert.equal(
    evaluateCordisToolGuard(baseSnap({ isActive: false }), {
      ...readCheck,
      operation: "exec",
      targetPath: "",
      command: "cat .wave/other/x",
    }).kind,
    "allow"
  );
  assert.equal(
    evaluateCordisToolGuard(baseSnap({ isActive: false }), {
      ...readCheck,
      operation: "exec",
      targetPath: "",
      command: 'gh pr create --body "Slot .wave/<slug> is shared"',
    }).kind,
    "allow"
  );
  assertDeny(
    evaluateCordisToolGuard(baseSnap({ ownsTargetSlot: false }), { ...readCheck, targetPath: ".wave/other/.01.impl" }),
    /different workflow slot/
  );
  assertDeny(evaluateCordisToolGuard(baseSnap(), { ...readCheck, targetPath: ".wave/c3/.01.impl" }), /Use ReadHandoff/);
  assertDeny(evaluateCordisToolGuard(baseSnap({ callerInOwnedWorkspace: false }), readCheck), /owned workspace/);
  assertDeny(
    evaluateCordisToolGuard(baseSnap({ toolName: "working_directory", args: { cd: "/tmp" } }), null),
    /change directories/
  );
  assertDeny(evaluateCordisToolGuard(baseSnap({ toolName: "workflow" }), null), /reserved native worker attempts/);
  assertDeny(evaluateCordisToolGuard(baseSnap({ toolName: "run_code" }), null), /reserved native worker attempts/);
  assertDeny(
    evaluateCordisToolGuard(baseSnap({ toolName: "subagent", args: { name: "w-code" } }), null),
    /Prepare a fresh worker attempt/
  );
  assertDeny(
    evaluateCordisToolGuard(
      baseSnap({
        toolName: "subagent",
        args: { name: "w-code" },
        spawnAttempt: { name: "w-code", status: "reserved", hasSession: false, role: "Ui.code" },
        spawnCwdValid: false,
      }),
      null
    ),
    /owned workspace/
  );
  assertDeny(
    evaluateCordisToolGuard(baseSnap({ toolName: "send_message", args: { agent: "w-repair" } }), null),
    /PrepareRepair is required/
  );
});

test("Conformance C8: Handoff schema parser enforces sequence, unique IDs, valid gates, and acyclic dependsOn", () => {
  const okPlan = parseHandoffBytes(validHandoffJson(), 1);
  assert.equal(okPlan.ok, true);
  assert.equal(okPlan.value.units.length, 1);

  assert.equal(parseHandoffBytes(validHandoffJson({ sequence: 2 }), 1).ok, false);
  const u1 = JSON.parse(validHandoffJson().toString("utf8")).units[0];
  assert.equal(parseHandoffBytes(validHandoffJson({ units: [u1, u1] }), 1).ok, false);
  assert.equal(parseHandoffBytes(validHandoffJson({ units: [{ ...u1, requiredGates: ["GATE_FAKE"] }] }), 1).ok, false);
  assert.equal(
    parseHandoffBytes(validHandoffJson({ units: [{ ...u1, id: "U1", dependsOn: ["U1"] }] }), 1).ok,
    false,
    "self-cycle must fail"
  );
  assert.equal(
    parseHandoffBytes(validHandoffJson({ units: [{ ...u1, id: "U1", dependsOn: ["U99"] }] }), 1).ok,
    false,
    "unknown dep must fail"
  );
  assert.equal(
    parseHandoffBytes(
      validHandoffJson({
        units: [
          { ...u1, id: "U1", dependsOn: ["U2"] },
          { ...u1, id: "U2", dependsOn: ["U1"] },
        ],
      }),
      1
    ).ok,
    false
  );
});

test("Conformance C9: All 5 GATE verifiers + non-gate anti-fabrication rules and ROLE_ARTIFACT_MARKERS", () => {
  const gateBlock = (observe: Record<string, unknown>, verdict = "PASS") => [
    {
      type: "text" as const,
      text: `---RESULT---\nSTATUS: done\nOBSERVE: ${JSON.stringify(observe)}\nVERDICT: ${verdict}\nSUMMARY: checked\n---END---`,
    },
  ];

  const validPayloads: Record<
    "GATE_BEH" | "GATE_PERF" | "GATE_RUN" | "GATE_SEC" | "GATE_DOCS",
    Record<string, unknown>
  > = {
    GATE_BEH: {
      exitStatuses: [0],
      diagnostics: [],
      TEST_PASSED: 4,
      TEST_FAILED: 0,
      TEST_IGNORED: 0,
      REGRESSIONS: 0,
      LINT_WARNS: 0,
      RACE_DETECTED: 0,
      DEAD_COMMENTS: 0,
      LINT_SUPPRESSIONS: 0,
    },
    GATE_PERF: {
      exitStatuses: [0],
      diagnostics: [],
      SIZE_BEFORE: 100,
      SIZE_AFTER: 100,
      SIZE_DELTA: 0,
      PEAK_RSS: 4096,
      COMPILE_TIME: 120,
      BENCH_PASS_FAIL: "PASS",
    },
    GATE_RUN: {
      exitStatuses: [0],
      diagnostics: [],
      HELP_EXIT_CODE: 0,
      STARTUP_MS: 20,
      STARTUP_RSS_KB: 1024,
      LOG_LINES_SAMPLE: ["ready"],
      BAD_ARG_OUTPUT: "usage",
      SHUTDOWN_EXIT: 0,
      UI_SMOKE: "PASS",
    },
    GATE_SEC: {
      exitStatuses: [0],
      diagnostics: [],
      FUZZ_CRASHES: 0,
      AUDIT_VULNS: 0,
      UNSAFE_BLOCKS: 0,
      STUB_MARKERS: 0,
      NEW_DEPS: [],
      SECRET_HITS: 0,
    },
    GATE_DOCS: {
      exitStatuses: [0],
      diagnostics: [],
      DOCS_DIFF_STAT: "1 file",
      FILE_SIZES: { "README.md": 1024 },
      LEAKAGE_HITS: 0,
    },
  };
  for (const [gate, obs] of Object.entries(validPayloads) as Array<
    [keyof typeof validPayloads, Record<string, unknown>]
  >) {
    assert.equal(
      parseClosingResult("completed", gateBlock(obs), gate).verdict,
      "PASS",
      `${gate} valid payload must pass`
    );
    assert.equal(
      parseClosingResult("completed", gateBlock({ ...obs, exitStatuses: [1] }), gate).verdict,
      "FAIL",
      `${gate} non-zero exit must fail`
    );
    assert.equal(
      parseClosingResult("completed", gateBlock({ ...obs, incomplete: true }), gate).verdict,
      "FAIL",
      `${gate} incomplete flag must fail`
    );
  }

  // OBSERVE after VERDICT, TEST_FAILED > 0, SECRET_HITS > 0, placeholder TBD, >4096 bytes, non-completed stopReason
  assert.equal(
    parseClosingResult(
      "completed",
      [
        {
          type: "text",
          text: `---RESULT---\nSTATUS: done\nVERDICT: PASS\nOBSERVE: ${JSON.stringify(validPayloads.GATE_BEH)}\n---END---`,
        },
      ],
      "GATE_BEH"
    ).verdict,
    "FAIL",
    "OBSERVE after VERDICT must fail"
  );
  assert.equal(
    parseClosingResult("completed", gateBlock({ ...validPayloads.GATE_BEH, TEST_FAILED: 1 }), "GATE_BEH").verdict,
    "FAIL"
  );
  assert.equal(
    parseClosingResult("completed", gateBlock({ ...validPayloads.GATE_SEC, SECRET_HITS: 1 }), "GATE_SEC").verdict,
    "FAIL"
  );
  assert.equal(
    parseClosingResult("completed", gateBlock({ ...validPayloads.GATE_DOCS, DOCS_DIFF_STAT: "TBD" }), "GATE_DOCS")
      .verdict,
    "FAIL"
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [{ type: "text", text: `---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ${"a".repeat(4200)}\n---END---` }],
      "Ui.code"
    ).verdict,
    "FAIL"
  );
  assert.equal(
    parseClosingResult(
      "aborted",
      [{ type: "text", text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ok\n---END---" }],
      "Ui.code"
    ).verdict,
    "FAIL"
  );

  // Non-gate closing result invariants
  assert.equal(
    parseClosingResult(
      "completed",
      [{ type: "text", text: "---RESULT---\nSTATUS: evolved\nEVOLVED_TOPIC: auth\nVERDICT: PASS\n---END---" }],
      "W0.Ci"
    ).verdict,
    "PASS"
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [{ type: "text", text: "---RESULT---\nSTATUS: evolved\nEVOLVED_TOPIC: auth\nVERDICT: PASS\n---END---" }],
      "W1.DESIGN_CORE"
    ).verdict,
    "FAIL"
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [{ type: "text", text: "---RESULT---\nSTATUS: done\nINVARIANT_COUNT: 2\nVERDICT: PASS\n---END---" }],
      "W1.DESIGN_CORE"
    ).verdict,
    "FAIL"
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [{ type: "text", text: '---RESULT---\nSTATUS: done\nFR_UNCOVERED: ["FR-9"]\nVERDICT: PASS\n---END---' }],
      "W2.APP_DESIGN"
    ).verdict,
    "FAIL"
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [{ type: "text", text: "---RESULT---\nSTATUS: done\nCOMPILE_EXIT_STATUS: 1\nVERDICT: PASS\n---END---" }],
      "W2.HARNESS"
    ).verdict,
    "FAIL"
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [{ type: "text", text: "---RESULT---\nSTATUS: done\nBLOCKER_COUNT: 1\nVERDICT: PASS\n---END---" }],
      "W3.Pi"
    ).verdict,
    "FAIL"
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [{ type: "text", text: "---RESULT---\nSTATUS: done\nGAP_COUNT: 1\nVERDICT: PASS\n---END---" }],
      "W3.REVIEW"
    ).verdict,
    "FAIL"
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [{ type: "text", text: "---RESULT---\nSTATUS: done\nUNIT_COUNT: 0\nVERDICT: PASS\n---END---" }],
      "W4.IMPL_PROMPT"
    ).verdict,
    "FAIL"
  );

  // validateRoleArtifact (ROLE_ARTIFACT_MARKERS, placeholder ban, contradictory verdict ban)
  assert.equal(validateRoleArtifact("W3.REVIEW", "## Verdict: PASS\nLooks solid.", "PASS").ok, true);
  assert.equal(validateRoleArtifact("W3.REVIEW", "Missing heading").ok, false);
  assert.equal(validateRoleArtifact("W3.REVIEW", "## Verdict: PASS\nTBD detail", "PASS").ok, false);
  assert.equal(validateRoleArtifact("W3.REVIEW", "## Verdict: FAIL\nContradicts closing", "PASS").ok, false);
});

test("CONTEXT and fresh EXECUTE sessions share a structured, domain-first handoff", () => {
  const canonical = loadCanonicalPrompt(fs.readFileSync(path.join(MAIN_PKG, "prompts/meta.md"), "utf8"), "routes");
  for (const stage of ["context", "trigger", "all"] as const) {
    const idle = canonical.idleForStage(stage);
    assert.match(idle, /## Problem, Goals & Constraints/);
    assert.match(idle, /## Domains/);
    assert.match(idle, /### Domain: <DomainName>/);
    assert.match(idle, /#### Object: <ObjectName>/);
    assert.match(idle, /world model/);
    assert.match(idle, /one cohesive fenced `text` message-protocol block/);
    assert.match(idle, /closed reception/i);
    assert.match(idle, /State, Behaviour, and Side Effects/);
    assert.match(idle, /NEVER enterprise OOP/);
    assert.doesNotMatch(idle, /\bDDD\b|Domain-Driven Design/i);
    assert.match(idle, /message-protocol/);
    assert.match(idle, /plain, easy-to-read language/);
    assert.match(idle, /real, high-signal clarifying questions/);
    assert.match(idle, /web search or current repository search only when explicitly asked/);
    assert.match(idle, /report its path, tell the user how to run `EXECUTE <slug>`/);
    assert.match(idle, /CONTEXT never starts a workflow/);
    assert.match(idle, /Never call workflow_transition, start EXECUTE or IMPL, spawn subagents/);
  }
  assert.doesNotMatch(canonical.idleForStage("impl"), /CONTEXT <slug>/);
  for (const stage of ["trigger", "all"] as const) {
    const idle = canonical.idleForStage(stage);
    assert.match(idle, /Use saved `## Problem, Goals & Constraints` and `## Domains` when omitted/);
    assert.match(idle, /explicit request or default `pbt_fuzz`.*StartPipeline\(slotDir/);
    const prompt = canonical.coordinatorForStage(stage);
    const template = prompt.split("### 0c. Pipeline Context")[1]!.split("### 0d.")[0]!;
    assert.match(template, /## Problem, Goals & Constraints/);
    assert.match(template, /## Domains/);
    assert.match(template, /### Domain: <DomainName>/);
    assert.match(template, /#### Object: <ObjectName>/);
    assert.match(template, /\[<DomainName>\.<ObjectName>\] State:/);
    assert.match(template, /→ In: <Event>/);
    assert.match(template, /→ Fx: <Intent>/);
    assert.match(template, /closed reception/i);
  }
  assert.match(canonical.workerForRole("W2.APP_DESIGN"), /fenced `text` traces.*state and sequence SVGs/);
  assert.match(canonical.workerForRole("W2.APP_DESIGN"), /closed reception/i);
  assert.match(
    canonical.workerForRole("W1.DESIGN_CORE"),
    /Derive stable FR-001\.\.FR-NNN IDs directly from `\.context`/
  );
  assert.match(canonical.workerForRole("W1.DESIGN_CORE"), /closed reception/i);
  assert.match(canonical.workerForRole("W3.Pi"), /closed reception/i);
});

test("Conformance C10: Boundary 2<->3 parity — prompts/meta.md, stage prompts, and 4 bundled skills", () => {
  const metaRaw = fs.readFileSync(path.join(MAIN_PKG, "prompts/meta.md"), "utf8");
  const canonical = loadCanonicalPrompt(metaRaw, "| role | routes | min | max |");

  for (const token of [
    "StartPipeline",
    "ConfigureBand",
    "PrepareWorker",
    "PrepareRepair",
    "RecordGatePass",
    "RecordGateFail",
    "RecordCommit",
    "CleanupCompleted",
    "HARNESS",
  ]) {
    assert.ok(metaRaw.includes(token), `prompts/meta.md must document protocol token ${token}`);
  }
  assert.ok(
    !metaRaw.includes("scratchs/pbt_fuzz"),
    "prompts/meta.md must not reference removed Phase-1 scratchs/pbt_fuzz"
  );

  const stageTexts = new Set(
    (["all", "context", "trigger", "impl"] as const).map((stage) => canonical.coordinatorForStage(stage))
  );
  assert.equal(stageTexts.size, 4, "each worktreeStage must render a distinct coordinator prompt");

  const skills = loadBundledSkills(path.join(MAIN_PKG, "skills"), "dsh-software-engineer");
  assert.deepEqual(skills.map((s) => s.name).sort(), [
    "cs-fundamentals",
    "design-thinking",
    "gui-design-graph",
    "message-protocol",
    "profiling",
    "ui-design-math",
  ]);
  for (const s of skills) {
    assert.ok(s.description.trim().length > 10, `skill ${s.name} must have a non-empty description`);
    assert.ok(s.content.trim().length > 100, `skill ${s.name} must have non-empty content`);
  }
  const mpSkill = skills.find((s) => s.name === "message-protocol");
  assert.ok(mpSkill, "message-protocol skill must be loaded");
  assert.match(mpSkill.content, /Closed reception/i);
});

test("Conformance C11: UI core parser, true reducer immutability, monotonic sequence, visibility subscriptions, and action mapping", () => {
  const snap = (sequence: number, stateTag: WorkflowUiSnapshot["stateTag"]): WorkflowUiSnapshot => ({
    schemaVersion: 1,
    sequence,
    runId: "run-1",
    stateTag,
    worktreeStage: "all",
    requiredGates: ["GATE_BEH"],
    passedGates: [],
    bands: [],
    attempts: [],
    handoffUnits: [],
    artifacts: [],
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
  });

  assert.equal(parseSnapshot(snap(1, "Impl")).ok, true);
  assert.equal(parseSnapshot({ ...snap(1, "Impl"), schemaVersion: 99 }).ok, false);
  assert.equal(parseSnapshot({ schemaVersion: 1, sequence: -1 }).ok, false);
  assert.equal(parseSnapshot(null).ok, false);

  // True immutability of original state object + monotonic sequence enforcement
  const initial = createInitialUiState("sess-1", "req-1", { defaultPhase: "auto" }).state;
  const initialCopy = JSON.stringify(initial);
  const loaded = stepUi(initial, { tag: "SnapshotOk", reqId: "req-1", snapshot: snap(5, "Impl") }).state;
  assert.equal(JSON.stringify(initial), initialCopy, "stepUi must not mutate the input state");
  assert.equal(loaded.remote.tag, "Ready");
  assert.equal(loaded.remote.snapshot.sequence, 5);

  const stale = stepUi(loaded, { tag: "StreamPush", snapshot: snap(3, "Idle") }).state;
  assert.equal(stale.remote.tag, "Ready");
  assert.equal(stale.remote.snapshot.sequence, 5, "stale sequence must not overwrite newer snapshot");

  // Visibility pauses subscriptions when Hidden-Preserved
  assert.ok(subscriptionsOf(stale).length > 0);
  const hidden = stepUi(stale, { tag: "PanelVisibilityChanged", visibility: "Hidden-Preserved" }).state;
  assert.equal(subscriptionsOf(hidden).length, 0);

  // SessionChanged resets remote state and emits FetchSnapshot
  const switched = stepUi(stale, { tag: "SessionChanged", sessionId: "sess-2", reqId: "req-2" });
  assert.equal(switched.state.sessionId, "sess-2");
  assert.equal(switched.state.remote.tag, "Loading");
  assert.ok(switched.effects.some((e) => e.tag === "FetchSnapshot" && e.sessionId === "sess-2"));

  // CopyCommand / CopyNoticeExpired + keyboard/action mapping + view model
  const pending = stepUi(stale, { tag: "CopyCommand", noticeId: "n1", label: "IMPL", text: "IMPL slot .01.impl" });
  assert.equal(deriveViewModel(pending.state).copyAnnouncement, null);
  assert.deepEqual(pending.effects, [{ tag: "CopyToClipboard", text: "IMPL slot .01.impl", noticeId: "n1" }]);
  const copied = stepUi(pending.state, { tag: "CopySucceeded", noticeId: "n1" });
  assert.equal(copied.state.copyNotice.tag, "Copied");
  const expired = stepUi(copied.state, { tag: "CopyNoticeExpired", noticeId: "n1" }).state;
  assert.equal(expired.copyNotice.tag, "None");

  assert.deepEqual(mapKeyToInput(stale, "?"), { tag: "OpenGuide" });
  assert.deepEqual(mapActionToInput("select-phase", { phase: "files" }, { reqId: "r", noticeId: "n" }), {
    tag: "SelectPhase",
    phase: "files",
  });
  const vm = deriveViewModel(stale);
  assert.equal(vm.headerBadge.tone, "active");
  assert.ok(vm.headerBadge.label.length > 0);
});

test("Conformance C12: Graph projection, failure summary, config parser, state edge laws, and UI badge/focus invariants", () => {
  // 1. core.graph: summarizeFailures (phase filter, settled+failed+errorSig filter, 3-strike eligibility, tail-10 cap)
  const attempts: Record<string, AttemptGraphEntry> = {};
  for (let i = 1; i <= 12; i++) {
    attempts[`att-${i}`] = {
      nodeId: `N${i}`,
      role: "Ui.code",
      phaseKey: "W5:U1",
      status: "settled",
      result: "failed",
      errorSig: `ERR-${i}`,
    };
  }
  attempts["att-other-phase"] = {
    nodeId: "N0",
    role: "W0.Ci",
    phaseKey: "W0",
    status: "settled",
    result: "failed",
    errorSig: "ERR-OTHER",
  };
  attempts["att-done"] = {
    nodeId: "N99",
    role: "Ui.code",
    phaseKey: "W5:U1",
    status: "settled",
    result: "done",
    errorSig: "SHOULD-NOT-APPEAR",
  };
  attempts["att-running"] = {
    nodeId: "N98",
    role: "Ui.code",
    phaseKey: "W5:U1",
    status: "running",
    result: "failed",
    errorSig: "SHOULD-NOT-APPEAR-2",
  };

  const impl3 = baseImplState({ consecutiveFailureCount: 3, lastErrorSig: "ERR-12" });
  const sum3 = summarizeFailures(impl3, attempts, "W5:U1");
  assert.equal(sum3.consecutiveFailureCount, 3);
  assert.equal(sum3.lastErrorSig, "ERR-12");
  assert.equal(sum3.forcedEvolvedEligible, true);
  assert.equal(sum3.failurePayloads.length, 10);
  assert.equal(sum3.failurePayloads[0]?.attemptId, "att-3");
  assert.equal(sum3.failurePayloads[9]?.attemptId, "att-12");
  assert.ok(sum3.failurePayloads.every((f) => f.phaseKey === "W5:U1" && !f.errorSig.startsWith("SHOULD-NOT")));

  const sumIdle = summarizeFailures({ tag: "Idle" }, attempts, "W5:U1");
  assert.equal(sumIdle.consecutiveFailureCount, 0);
  assert.equal(sumIdle.lastErrorSig, null);
  assert.equal(sumIdle.forcedEvolvedEligible, false);

  const pipe2: PluginState = {
    tag: "Pipeline",
    slotDir: ".wave/c12" as SlotDir,
    wave: 2,
    verificationTier: "pbt_fuzz",
    workerScopes: {},
    failureCounts: { E1: 2 },
    lastErrorSig: "E1",
    consecutiveFailureCount: 2,
    lastRewind: { wave: 2, reason: "redesign" },
  };
  const sumPipe2 = summarizeFailures(pipe2, attempts);
  assert.equal(sumPipe2.consecutiveFailureCount, 2);
  assert.equal(sumPipe2.forcedEvolvedEligible, false);

  // formatRunGraphFbp across all state tags
  const fbpPipe = formatRunGraphFbp({
    runId: "run-c12",
    state: pipe2,
    pipelinePlan: {
      Ci: { nodes: [{ nodeId: "N1", role: "W0.Ci", dependsOn: [] }], completed: true },
      RCi: { nodes: [], completed: true, skipReason: "none" },
    },
    attempts,
    currentPhase: "W5:U1",
  });
  assert.match(fbpPipe, /RUN: run-c12 \| STATE: Pipeline \| SLOT: \.wave\/c12/);
  assert.match(fbpPipe, /REWIND: -> W2 \(redesign\)/);
  assert.match(fbpPipe, /Ci\(done:1\).*RCi\(done:0:skipped\)/);

  const fbpImpl = formatRunGraphFbp({
    runId: "run-c12",
    state: impl3,
    handoffFile: ".01.impl",
    attempts,
    currentPhase: "W5:U1",
  });
  assert.match(fbpImpl, /UNIT: U1 \| HANDOFF: \.01\.impl/);
  const fbpHalted = formatRunGraphFbp({
    runId: null,
    state: { tag: "Halted", slotDir: ".wave/halted" as SlotDir, reason: "abort" },
    attempts: {},
  });
  assert.match(fbpHalted, /RUN: none \| STATE: Halted/);
  assert.match(fbpHalted, /HALT_REASON: abort/);

  // 2. core.config: parseGuardConfig boundaries + checkWorktreeStage
  const defCfg = parseGuardConfig(null);
  assert.equal(defCfg.worktreeStage, "trigger");
  assert.equal(defCfg.preserveDesignCache, false);
  const arrCfg = parseGuardConfig([]);
  assert.deepEqual(arrCfg, defCfg);

  const zeroCfg = parseGuardConfig({
    maxOpenAiPayloadBytes: 2048.9,
    pollCooldownMs: 0,
    minWaitTimeoutMs: 0,
    worktreeStage: "trigger",
    preserveDesignCache: true,
  });
  assert.equal(zeroCfg.maxOpenAiPayloadBytes, 2048);
  assert.equal(zeroCfg.pollCooldownMs, 0);
  assert.equal(zeroCfg.minWaitTimeoutMs, 0);
  assert.equal(zeroCfg.worktreeStage, "trigger");
  assert.equal(zeroCfg.preserveDesignCache, true);

  const negCfg = parseGuardConfig({
    maxOpenAiPayloadBytes: 0,
    pollCooldownMs: -1,
    minWaitTimeoutMs: -1,
    worktreeStage: "bogus",
    preserveDesignCache: "true",
  });
  assert.equal(negCfg.maxOpenAiPayloadBytes, defCfg.maxOpenAiPayloadBytes);
  assert.equal(negCfg.pollCooldownMs, defCfg.pollCooldownMs);
  assert.equal(negCfg.minWaitTimeoutMs, defCfg.minWaitTimeoutMs);
  assert.equal(negCfg.worktreeStage, "trigger");
  assert.equal(negCfg.preserveDesignCache, false);
  assert.equal(parseWorktreeStage("impl"), "impl");
  assert.equal(checkWorktreeStage(undefined, "StartPipeline"), null);
  assert.equal(checkWorktreeStage("all", "StartImplUnit"), null);
  assert.ok(checkWorktreeStage("context", "StartPipeline") !== null);
  assert.ok(checkWorktreeStage("trigger", "StartImplUnit") !== null);
  assert.ok(checkWorktreeStage("impl", "StartPipeline") !== null);

  // 3. core.ids + core.state edge laws: formatDomainError, Halt slotDir, NextUnit duplicate unitId, parsePluginInput
  assert.match(formatDomainError({ tag: "ParseError", message: "bad input" }), /bad input/);
  const haltedFromIdle = stepOk({ tag: "Idle" }, { tag: "Halt", reason: "stop" });
  assert.equal(haltedFromIdle.tag, "Halted");
  assert.equal(haltedFromIdle.slotDir, ".wave/halted");
  const haltedFromImpl = stepOk(impl3, { tag: "Halt", reason: "stop" });
  assert.equal(haltedFromImpl.tag, "Halted");
  assert.equal(haltedFromImpl.slotDir, impl3.slotDir);

  const nextUnitCommitted = baseImplState({
    continuation: "NextUnit",
    unitOutcome: { tag: "Committed" },
    passedGates: ["GATE_BEH"],
    workerScopes: {},
  });
  assert.equal(
    stepPlugin(nextUnitCommitted, {
      tag: "StartImplUnit",
      slotDir: nextUnitCommitted.slotDir,
      unitId: "U1" as UnitId,
      requiredGates: ["GATE_BEH"],
      continuation: "Final",
      verificationTier: "pbt_fuzz",
    }).ok,
    false,
    "NextUnit must reject reusing the same unitId"
  );
  const nextU2 = stepOk(nextUnitCommitted, {
    tag: "StartImplUnit",
    slotDir: nextUnitCommitted.slotDir,
    unitId: "U2" as UnitId,
    requiredGates: ["GATE_BEH"],
    continuation: "Final",
    verificationTier: "pbt_fuzz",
  });
  assert.equal(nextU2.tag, "Impl");
  assert.equal(nextU2.activeUnit, "U2");

  assert.equal(
    parsePluginInput({
      tag: "StartImplUnit",
      slotDir: ".wave/c12",
      unitId: "U1",
      requiredGates: ["GATE_BEH"],
      continuation: "Final",
      codeWritePaths: [123],
    }).ok,
    false
  );

  // 4. guards.routes + guards.shell exact boundaries
  assertDeny(
    evaluatePoll(
      { toolName: "wait_agent", targetKey: "*", timeoutMs: 4999 },
      { maxOpenAiPayloadBytes: 12000, minWaitTimeoutMs: 5000 }
    ),
    /below minimum/
  );
  assert.equal(
    evaluatePoll(
      { toolName: "wait_agent", targetKey: "*", timeoutMs: 5000 },
      { maxOpenAiPayloadBytes: 12000, minWaitTimeoutMs: 5000 }
    ).kind,
    "allow"
  );
  assertDeny(
    evaluatePreToolPure(impl3, {
      sessionId: "w-code",
      isCoordinator: false,
      operation: "write",
      targetPath: ".github/workflows/ci.yml",
      isExistingFile: true,
    }),
    /policy|protected|outside/i
  );
  assert.equal(
    evaluatePreToolPure(
      baseImplState({
        workerScopes: { "w-code": { role: "Ui.code", writeScope: { tag: "Prefixes", prefixes: ["src/"] } } },
      }),
      {
        sessionId: "w-code",
        isCoordinator: false,
        operation: "exec",
        targetPath: "",
        command: "cargo test -p mycrate",
        isExistingFile: false,
      }
    ).kind,
    "allow"
  );

  // 5. store.handoff: metadata null/array & banned ephemeral subdir rejection
  assert.equal(
    parseHandoffBytes(Buffer.from(JSON.stringify({ schemaVersion: 2, metadata: null, units: [] })), 1).ok,
    false
  );
  assert.equal(
    parseHandoffBytes(Buffer.from(JSON.stringify({ schemaVersion: 2, metadata: [], units: [] })), 1).ok,
    false
  );
  const badSubdirHandoff = parseHandoffBytes(
    Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        metadata: { slotDir: ".wave/c12", handoffFile: ".01.impl", verificationTier: "pbt_fuzz" },
        units: [
          {
            id: "U1",
            sequence: 1,
            title: "Bad path",
            requiredGates: ["GATE_BEH"],
            dependsOn: [],
            codeWritePaths: ["src/tmp/scratch.ts"],
            testWritePaths: ["tests/u1.test.ts"],
          },
        ],
      })
    ),
    1
  );
  assert.equal(badSubdirHandoff.ok, false);

  // 6. UI core: attempt epoch parsing, CloseGuide Focus effect, and running glyph ("◐" vs "●")
  const snapWithAttempt: WorkflowUiSnapshot = {
    schemaVersion: 1,
    sequence: 1,
    runId: "run-ui",
    stateTag: "Impl",
    epoch: 3,
    worktreeStage: "all",
    requiredGates: ["GATE_BEH"],
    passedGates: [],
    bands: [],
    attempts: [
      { attemptId: "a1", name: "w-code", nodeId: "U1", role: "Ui.code", status: "running" },
      { attemptId: "a2", name: "w-old", nodeId: "U1", role: "Ui.code", status: "settled" },
    ],
    handoffUnits: [],
    artifacts: [],
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
  };
  const parsedSnap = parseSnapshot(snapWithAttempt);
  assert.equal(parsedSnap.ok, true);
  if (parsedSnap.ok) {
    assert.equal(parsedSnap.value.epoch, 3);
  }
  const uiInit = createInitialUiState("sess-c12", "req-1", { defaultPhase: "auto" }).state;
  const uiRunning = stepUi(uiInit, { tag: "SnapshotOk", reqId: "req-1", snapshot: snapWithAttempt }).state;
  assert.equal(deriveViewModel(uiRunning).headerBadge.glyph, "◐");

  assert.match(deriveViewModel(uiRunning).headerBadge.label, /E3/);
  const uiPipeRunning = stepUi(uiRunning, {
    tag: "StreamPush",
    snapshot: { ...snapWithAttempt, stateTag: "Pipeline", wave: 1, sequence: 2 },
  }).state;
  assert.equal(deriveViewModel(uiPipeRunning).headerBadge.glyph, "◐");
  const uiSettled = stepUi(uiPipeRunning, {
    tag: "StreamPush",
    snapshot: {
      ...snapWithAttempt,
      stateTag: "Pipeline",
      wave: 1,
      sequence: 3,
      attempts: [{ attemptId: "a2", name: "w-old", nodeId: "U1", role: "Ui.code", status: "settled" }],
    },
  }).state;
  assert.equal(deriveViewModel(uiSettled).headerBadge.glyph, "●");

  const opened = stepUi(uiSettled, { tag: "OpenGuide" }).state;
  const closed = stepUi(opened, { tag: "CloseGuide" });
  assert.equal(closed.state.guideModal, "Closed");
  assert.ok(closed.effects.some((e) => e.tag === "Focus" && e.target === "guide-trigger"));

  // 7. Failure-streak reset law: changing errorSig or gate resets streak to 1 instead of incrementing
  let streakState = baseImplState({ requiredGates: ["GATE_BEH", "GATE_SEC"], workerScopes: {} });
  streakState = stepOk(streakState, {
    tag: "RegisterGateAttempt",
    unitId: "U1" as UnitId,
    gate: "GATE_BEH",
    epoch: 1 as PositiveEpoch,
    attemptId: "s1",
  }) as typeof streakState;
  streakState = stepOk(streakState, {
    tag: "RecordGateFail",
    unitId: "U1" as UnitId,
    gate: "GATE_BEH",
    epoch: 1 as PositiveEpoch,
    attemptId: "s1",
    errorSig: "E1",
  }) as typeof streakState;
  assert.equal(streakState.consecutiveFailureCount, 1);
  streakState = stepOk(streakState, {
    tag: "RegisterGateAttempt",
    unitId: "U1" as UnitId,
    gate: "GATE_BEH",
    epoch: 2 as PositiveEpoch,
    attemptId: "s2",
  }) as typeof streakState;
  streakState = stepOk(streakState, {
    tag: "RecordGateFail",
    unitId: "U1" as UnitId,
    gate: "GATE_BEH",
    epoch: 2 as PositiveEpoch,
    attemptId: "s2",
    errorSig: "E2",
  }) as typeof streakState;
  assert.equal(streakState.consecutiveFailureCount, 1, "different errorSig must reset consecutiveFailureCount to 1");
  streakState = stepOk(streakState, {
    tag: "RegisterGateAttempt",
    unitId: "U1" as UnitId,
    gate: "GATE_SEC",
    epoch: 3 as PositiveEpoch,
    attemptId: "s3",
  }) as typeof streakState;
  streakState = stepOk(streakState, {
    tag: "RecordGateFail",
    unitId: "U1" as UnitId,
    gate: "GATE_SEC",
    epoch: 3 as PositiveEpoch,
    attemptId: "s3",
    errorSig: "E2",
  }) as typeof streakState;
  assert.equal(
    streakState.consecutiveFailureCount,
    1,
    "different gate with same errorSig must reset consecutiveFailureCount to 1"
  );

  // 8. Pipeline band thread-cap law: RCi cannot exceed Ci's thread count
  const ciPlan = configureBandResult({}, 0, {
    band: "Ci",
    nodes: [
      { nodeId: "C1", role: "W0.Ci", dependsOn: [] },
      { nodeId: "C2", role: "W0.Ci", dependsOn: [] },
      { nodeId: "C3", role: "W0.Ci", dependsOn: [] },
    ],
  });
  assert.equal(ciPlan.ok, true);
  if (ciPlan.ok) {
    const completedCi: PipelinePlan = { ...ciPlan.value, Ci: { ...ciPlan.value.Ci!, completed: true } };
    const tooManyRci = Array.from({ length: 4 }, (_, i) => ({
      nodeId: `RC${i + 1}`,
      role: "W0.RCi" as WorkerRole,
      dependsOn: [],
    }));
    assert.equal(
      configureBandResult(completedCi, 0, { band: "RCi", nodes: tooManyRci }).ok,
      false,
      "RCi exceeding Ci thread count must be rejected"
    );
  }

  // 9. Handoff v2 banned ephemeral subdir law (valid v2 schema except src/tmp/ path)
  const baseUnit = JSON.parse(validHandoffJson().toString("utf8")).units[0];
  const validExceptTmp = parseHandoffBytes(
    validHandoffJson({
      units: [
        {
          ...baseUnit,
          roleInputs: {
            ...baseUnit.roleInputs,
            tests: { ...baseUnit.roleInputs.tests, writePaths: ["tests/fuzz/u1.test.ts"] },
          },
        },
      ],
    }),
    1
  );
  assert.equal(validExceptTmp.ok, false);
  if (!validExceptTmp.ok) {
    assert.match(validExceptTmp.error.message, /ephemeral|tests\/fuzz/i);
  }
});

function rewindFixture() {
  const plan: PipelinePlan = {};
  const attempts: Record<string, AttemptEvidence> = {};
  function band(name: keyof PipelinePlan, role: WorkerRole, edges: Record<string, string[]>, contentVerdict = "PASS") {
    const nodes = Object.entries(edges).map(([nodeId, dependsOn]) => ({ nodeId, role, dependsOn }));
    plan[name] = { nodes, completed: true };
    for (const node of nodes)
      attempts[node.nodeId] = {
        nodeId: node.nodeId,
        role,
        phaseKey: `pipeline:0:${role.slice(0, 2)}`,
        status: "settled",
        result: "done",
        verdict: "PASS",
        contentVerdict,
      };
  }
  band("Ci", "W0.Ci", { C1: [], C2: [], C3: [] });
  band("RCi", "W0.RCi", { RC1: ["C1"], RC2: ["C2"], RC3: ["C3"] });
  band("REFS", "W0.REFS", { refs: ["RC1", "RC2", "RC3"] });
  band("RSi", "W0.RSi", { rs: ["refs", "RC1", "RC2", "RC3"] });
  band("DESIGN_CORE", "W1.DESIGN_CORE", { core: ["rs"] });
  band("FVi", "W2.FVi", { fv1: ["core"], fv2: ["core"] }, "PROVED");
  band("APP_DESIGN", "W2.APP_DESIGN", { app: ["core", "fv1", "fv2"] });
  band("Si", "W2.Si", { s1: ["app"], s2: ["app"] });
  band("HARNESS", "W2.HARNESS", { perf: ["s1"], fitness: ["s2"] });
  band("AFVi", "W3.AFVi", { afv: ["s1", "s2"] }, "PROVED");
  band("Pi", "W3.Pi", { p1: ["app"], p2: ["app"] });
  band("REVIEW", "W3.REVIEW", { review: ["p1", "p2"] });
  return { plan, attempts };
}

test("Selective rewind validates target identity and preserves only verified independent research", () => {
  const { plan, attempts } = rewindFixture();
  const input = { tag: "RewindPipeline", wave: 0, reason: "incorrect C1 source" };
  for (const affectedNodeIds of [[], ["C1", "C1"], ["../C1"], "C1", Array.from({ length: 129 }, (_, i) => `C${i}`)]) {
    assert.equal(parsePluginInput({ ...input, affectedNodeIds }).ok, false);
  }
  const selective = { ...input, affectedNodeIds: ["C1"] };
  assert.deepEqual(parsePluginInput(selective), { ok: true, value: selective });
  const allCurrent = new Set(Object.keys(attempts));
  assert.deepEqual(rewindPipelineDecision(plan, 0, undefined, attempts, 0, allCurrent), { ok: true, value: {} });
  assert.equal(rewindPipelineDecision(plan, 0, ["app"], attempts, 0, allCurrent).ok, false);
  const withoutC3 = new Set(Object.keys(attempts).filter((id) => id !== "C3"));
  const result = rewindPipelineDecision(plan, 0, ["C1"], attempts, 0, withoutC3);
  assert.ok(result.ok);
  assert.deepEqual(result.value.Ci?.reusedNodeIds, ["C2"]);
  assert.deepEqual(result.value.RCi?.reusedNodeIds, ["RC2"]);
  assert.equal(result.value.REFS, undefined);
  assert.equal(result.value.DESIGN_CORE, undefined);
  assert.ok(isPipelinePlan(JSON.parse(JSON.stringify(result.value))));
  assert.equal(isPipelinePlan({ Ci: { ...result.value.Ci, reusedNodeIds: ["RC2"] } }), false);
  assert.equal(plan.Ci?.completed, true);
  const current = "pipeline:1:W0";
  assert.equal(completeBandDecision(result.value, 0, "Ci", attempts, current, 1).ok, false);
  const redone = {
    ...attempts,
    fresh1: { ...attempts.C1!, phaseKey: current },
    fresh3: { ...attempts.C3!, phaseKey: current },
  };
  const finished = completeBandDecision(result.value, 0, "Ci", redone, current, 1);
  assert.ok(finished.ok);
  assert.equal(completeBandDecision(finished.value, 0, "RCi", redone, current, 1).ok, false);
  const reviewOnly = rewindPipelineDecision(plan, 0, ["RC2"], attempts, 0, allCurrent);
  assert.ok(reviewOnly.ok);
  const failed = { ...attempts, failed: { ...attempts.RC2!, phaseKey: current, contentVerdict: "FAIL" } };
  const retry = retryRejectedResearchDecision(reviewOnly.value, 0, failed, current, "C2", "failed");
  assert.ok(retry.ok);
  assert.deepEqual(retry.value.pipelinePlan.Ci?.reusedNodeIds, ["C1", "C3"]);
  assert.equal(completeBandDecision(retry.value.pipelinePlan, 0, "Ci", failed, current, 1).ok, false);
});

test("Selective rewind propagates proof changes and still requires fresh W3 and PROVED evidence", () => {
  const { plan, attempts } = rewindFixture();
  const allCurrent = new Set(Object.keys(attempts));
  const withoutCore = new Set(Object.keys(attempts).filter((id) => id !== "core"));
  const staleDesign = rewindPipelineDecision(plan, 2, ["s1"], attempts, 0, withoutCore);
  assert.ok(staleDesign.ok);
  assert.equal(staleDesign.value.FVi, undefined);
  const rerun = rewindPipelineDecision(plan, 2, ["fv1"], attempts, 0, allCurrent);
  assert.ok(rerun.ok);
  assert.deepEqual(rerun.value.FVi?.reusedNodeIds, ["fv2"]);
  assert.deepEqual(rerun.value.APP_DESIGN?.reusedNodeIds, []);
  assert.deepEqual(rerun.value.Si?.reusedNodeIds, []);
  assert.equal(checkWaveComplete(rerun.value, 2).ok, false);
  assert.equal(rerun.value.Pi, undefined);
  const localized = rewindPipelineDecision(plan, 2, ["s1"], attempts, 0, allCurrent);
  assert.ok(localized.ok);
  assert.equal(localized.value.FVi?.completed, true);
  assert.deepEqual(localized.value.Si?.reusedNodeIds, ["s2"]);
  assert.equal(localized.value.HARNESS?.completed, false);
  const review = { ...plan, FVi: localized.value.FVi!, REVIEW: { ...plan.REVIEW!, completed: false } };
  const phase = "pipeline:1:W3";
  const reviewAttempts = { ...attempts, freshReview: { ...attempts.review!, phaseKey: phase } };
  assert.equal(completeBandDecision(review, 3, "REVIEW", reviewAttempts, phase, 1).ok, false, "old AFVi must not pass");
  const fresh = { ...reviewAttempts, freshProof: { ...attempts.afv!, phaseKey: phase } };
  assert.equal(completeBandDecision(review, 3, "REVIEW", fresh, phase, 1).ok, true);
  for (const stale of [
    { invalidated: true },
    { contentVerdict: "COUNTEREXAMPLE" },
    { contentVerdict: "UNVERIFIED" },
    { result: "failed" },
  ]) {
    const changed = { ...fresh, latest: { ...attempts.fv2!, ...stale } };
    assert.equal(completeBandDecision(review, 3, "REVIEW", changed, phase, 1).ok, false);
    const rejected = rewindPipelineDecision(plan, 2, ["s1"], changed, 0, new Set(Object.keys(changed)));
    assert.ok(rejected.ok);
    assert.deepEqual(rejected.value.FVi?.reusedNodeIds, ["fv1"]);
    assert.equal(rejected.value.APP_DESIGN?.completed, false);
  }
  plan.APP_DESIGN!.nodes[0]!.dependsOn = [];
  const ambiguous = rewindPipelineDecision(plan, 2, ["s1"], attempts, 0, allCurrent);
  assert.ok(ambiguous.ok);
  assert.equal(ambiguous.value.APP_DESIGN?.completed, false);
  assert.deepEqual(ambiguous.value.Si?.reusedNodeIds, []);
});

test("Conformance C13: Pure band/retry/handoff decisions, unified UI notice lifecycle, and UI graph invariants", async () => {
  // 1. completeBandDecision: band ordering, formal PROVED gate on REVIEW, and verdict checks
  const plan0 = configureBandResult({}, 0, {
    band: "Ci",
    nodes: [
      { nodeId: "C1", role: "W0.Ci", dependsOn: [] },
      { nodeId: "C2", role: "W0.Ci", dependsOn: [] },
      { nodeId: "C3", role: "W0.Ci", dependsOn: [] },
    ],
  });
  assert.equal(plan0.ok, true);
  if (!plan0.ok) return;

  // Completing Ci requires settled PASS done/evolved attempts for all 3 nodes in currentPhaseKey
  const ciBad = completeBandDecision(
    plan0.value,
    0,
    "Ci",
    {
      a1: {
        nodeId: "C1",
        role: "W0.Ci",
        phaseKey: "pipeline:0:W0",
        status: "settled",
        result: "failed",
        verdict: "FAIL",
      },
    },
    "pipeline:0:W0",
    0
  );
  assert.equal(ciBad.ok, false);

  const ciGood = completeBandDecision(
    plan0.value,
    0,
    "Ci",
    {
      a1: {
        nodeId: "C1",
        role: "W0.Ci",
        phaseKey: "pipeline:0:W0",
        status: "settled",
        result: "done",
        verdict: "PASS",
      },
      a2: {
        nodeId: "C2",
        role: "W0.Ci",
        phaseKey: "pipeline:0:W0",
        status: "settled",
        result: "done",
        verdict: "PASS",
      },
      a3: {
        nodeId: "C3",
        role: "W0.Ci",
        phaseKey: "pipeline:0:W0",
        status: "settled",
        result: "done",
        verdict: "PASS",
      },
    },
    "pipeline:0:W0",
    0
  );
  assert.equal(ciGood.ok, true);
  if (!ciGood.ok) return;

  const plan1 = configureBandResult(ciGood.value, 0, {
    band: "RCi",
    nodes: [
      { nodeId: "RC1", role: "W0.RCi", dependsOn: ["C1"] },
      { nodeId: "RC2", role: "W0.RCi", dependsOn: ["C2"] },
      { nodeId: "RC3", role: "W0.RCi", dependsOn: ["C3"] },
    ],
  });
  assert.equal(plan1.ok, true);
  if (!plan1.ok) return;

  // RCi rejects FAIL contentVerdict
  const rciFail = completeBandDecision(
    plan1.value,
    0,
    "RCi",
    {
      r1: {
        nodeId: "RC1",
        role: "W0.RCi",
        phaseKey: "pipeline:0:W0",
        status: "settled",
        result: "done",
        verdict: "PASS",
        contentVerdict: "FAIL",
      },
      r2: {
        nodeId: "RC2",
        role: "W0.RCi",
        phaseKey: "pipeline:0:W0",
        status: "settled",
        result: "done",
        verdict: "PASS",
        contentVerdict: "PASS",
      },
      r3: {
        nodeId: "RC3",
        role: "W0.RCi",
        phaseKey: "pipeline:0:W0",
        status: "settled",
        result: "done",
        verdict: "PASS",
        contentVerdict: "PASS",
      },
    },
    "pipeline:0:W0",
    0
  );
  assert.equal(rciFail.ok, false);

  // 2. retryRejectedResearchDecision: invalidates matching Ci + RCi attempts and resets completed flags
  const retryOk = retryRejectedResearchDecision(
    plan1.value,
    0,
    {
      a1: {
        nodeId: "C1",
        role: "W0.Ci",
        phaseKey: "pipeline:0:W0",
        status: "settled",
        result: "done",
        verdict: "PASS",
      },
      a2: {
        nodeId: "RC1",
        role: "W0.RCi",
        phaseKey: "pipeline:0:W0",
        status: "settled",
        result: "done",
        verdict: "PASS",
        contentVerdict: "FAIL",
      },
    },
    "pipeline:0:W0",
    "C1",
    "a2"
  );
  assert.equal(retryOk.ok, true);
  if (retryOk.ok) {
    assert.deepEqual([...retryOk.value.invalidatedAttemptIds].sort(), ["a1", "a2"]);
    assert.equal(retryOk.value.pipelinePlan.Ci?.completed, false);
    assert.equal(retryOk.value.pipelinePlan.RCi?.completed, false);
  }

  // 3. resolveImplUnitStep: digest tamper, file-switch during NextUnit, sequence order, continuation
  assert.equal(
    resolveImplUnitStep({
      previousHandoff: { fileName: ".01.impl", digest: "sha-old", unitIndex: 0 },
      stateTag: "Impl",
      currentContinuation: "NextUnit",
      fileName: ".01.impl",
      digest: "sha-new",
      sequence: 1,
      unitIds: ["U1", "U2"],
      requestedUnitId: "U2",
      hasNextFile: false,
    }).ok,
    false
  );
  assert.equal(
    resolveImplUnitStep({
      previousHandoff: { fileName: ".01.impl", digest: "sha-1", unitIndex: 0 },
      stateTag: "Impl",
      currentContinuation: "NextUnit",
      fileName: ".02.impl",
      digest: "sha-2",
      sequence: 2,
      unitIds: ["U3"],
      requestedUnitId: "U3",
      hasNextFile: false,
    }).ok,
    false
  );
  const stepNext = resolveImplUnitStep({
    previousHandoff: { fileName: ".01.impl", digest: "sha-1", unitIndex: 0 },
    stateTag: "Impl",
    currentContinuation: "NextUnit",
    fileName: ".01.impl",
    digest: "sha-1",
    sequence: 1,
    unitIds: ["U1", "U2"],
    requestedUnitId: "U2",
    hasNextFile: true,
  });
  assert.equal(stepNext.ok, true);
  if (stepNext.ok) {
    assert.equal(stepNext.value.unitIndex, 1);
    assert.equal(stepNext.value.continuation, "NextImplFile");
  }

  // 4. Unified UI notice lifecycle (CopyFailed / OpenResourceFailed -> CopyNoticeExpired)
  const ui0 = createInitialUiState("sess-c13", "req-1").state;
  const copying = stepUi(ui0, { tag: "CopyCommand", noticeId: "n-fail-1", label: "GO", text: "GO" });
  const copyFail = stepUi(copying.state, { tag: "CopyFailed", noticeId: "n-fail-1" });
  assert.equal(copyFail.state.copyNotice.tag, "CopyFailed");
  assert.equal(
    copyFail.effects.some((e) => e.tag === "ScheduleCopyNoticeExpiry" && e.noticeId === "n-fail-1"),
    true
  );
  assert.match(deriveViewModel(copyFail.state).copyAnnouncement ?? "", /Copy failed/i);
  const openFail = stepUi(copyFail.state, { tag: "OpenResourceFailed", noticeId: "n-open-2" });
  assert.equal(openFail.state.copyNotice.tag, "OpenFailed");
  assert.match(deriveViewModel(openFail.state).copyAnnouncement ?? "", /Could not open/i);
  // Stale expiry ignored; matching expiry clears
  assert.equal(
    stepUi(openFail.state, { tag: "CopyNoticeExpired", noticeId: "n-fail-1" }).state.copyNotice.tag,
    "OpenFailed"
  );
  assert.equal(stepUi(openFail.state, { tag: "CopyNoticeExpired", noticeId: "n-open-2" }).state.copyNotice.tag, "None");

  // 5. UI graph rendering invariants (kills ui/graph.js layout, status, edge, and selection mutants)
  const msg = (k: string) => k;
  const snapGraph: WorkflowUiSnapshot = {
    schemaVersion: 1,
    sequence: 4,
    runId: "run-g1",
    stateTag: "Impl",
    wave: 2,
    unitId: "U2",
    epoch: 1,
    worktreeStage: "all",
    requiredGates: ["GATE_BEH", "GATE_SEC"],
    passedGates: ["GATE_BEH"],
    bands: [
      { band: "Ci", wave: 0, completed: true, nodeIds: ["C1", "C2"] },
      { band: "APP_DESIGN", wave: 2, completed: false, nodeIds: ["AD1"] },
      { band: "FVi", wave: 2, completed: false, nodeIds: [], skipReason: "pbt_fuzz" },
    ],
    attempts: [
      { attemptId: "a1", name: "w-c1", nodeId: "C1", role: "W0.Ci", status: "settled", verdict: "PASS" },
      { attemptId: "a2", name: "w-ad1", nodeId: "AD1", role: "W2.APP_DESIGN", status: "running" },
    ],
    handoffUnits: [
      { id: "U1", waveGroup: 0, dependsOn: [], requiredGates: ["GATE_BEH"], writePaths: ["src/core.ids.ts"] },
      {
        id: "U2",
        waveGroup: 1,
        dependsOn: ["U1"],
        requiredGates: ["GATE_BEH", "GATE_SEC"],
        writePaths: ["src/core.state.ts"],
      },
      { id: "U3", waveGroup: 2, dependsOn: ["U1", "U2"], requiredGates: ["GATE_BEH"], writePaths: ["src/host.ts"] },
    ],
    artifacts: [],
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
  };
  const pipeHtml = renderPipelineGraph(
    snapGraph,
    { tag: "Band", band: "Ci" },
    msg,
    "se",
    (a) => `<li>${a.nodeId}</li>`
  );
  assert.match(pipeHtml, /graphNode-done/);
  assert.match(pipeHtml, /graphNode-running/);
  assert.match(pipeHtml, /graphNode-skipped/);
  assert.match(pipeHtml, /graphNodeSelected/);
  assert.match(pipeHtml, /inspectorCard/);
  assert.match(pipeHtml, /waveBridge/);
  assert.equal(
    renderPipelineGraph({ ...snapGraph, bands: [] }, { tag: "None" }, msg, "se", () => ""),
    ""
  );
  // Without ELK precomputedLayouts, unit DAG returns empty HTML (no legacy layout fallback) while preserving downstreamIds
  const dagNoElk = renderUnitDependencyGraph(snapGraph, "U1", msg, "se");
  assert.deepEqual([...dagNoElk.downstreamIds].sort(), ["U2", "U3"]);
  assert.equal(dagNoElk.html, "");

  const elkLayouts = await precomputeSnapshotLayouts({ handoffUnits: snapGraph.handoffUnits });
  const dag = renderUnitDependencyGraph({ ...snapGraph, precomputedLayouts: elkLayouts }, "U1", msg, "se");
  assert.deepEqual([...dag.downstreamIds].sort(), ["U2", "U3"]);
  assert.match(dag.html, /class="dagEdges" data-layout-engine="elk"/);
  assert.match(dag.html, /<path /);
  assert.match(dag.html, /U2/);
  assert.match(dag.html, /dagEdgeActive/);
  assert.match(dag.html, /dagEdgeDim/);
  const emptyDag = renderUnitDependencyGraph({ ...snapGraph, handoffUnits: [] }, undefined, msg, "se");
  assert.equal(emptyDag.html, "");
  assert.deepEqual(emptyDag.downstreamIds, []);

  // 6. REVIEW band requires PROVED formal evidence on FVi; pure POSIX path normalizer boundary checks
  const reviewPlan = {
    FVi: { nodes: [{ nodeId: "FV1", role: "W2.FVi" as const, dependsOn: [] }], completed: true },
    W3_AUDIT: { nodes: [{ nodeId: "A1", role: "W3.AUDIT" as const, dependsOn: [] }], completed: true },
    AFVi: { nodes: [], completed: true, skipReason: "none" },
    Pi: { nodes: [{ nodeId: "P1", role: "W3.Pi" as const, dependsOn: [] }], completed: true },
    REVIEW: { nodes: [{ nodeId: "REV1", role: "W3.REVIEW" as const, dependsOn: [] }], completed: false },
  };
  const reviewBlocked = completeBandDecision(
    reviewPlan,
    3,
    "REVIEW",
    {
      fv: {
        nodeId: "FV1",
        role: "W2.FVi",
        phaseKey: "pipeline:0:W2",
        status: "settled",
        result: "done",
        verdict: "PASS",
        contentVerdict: "UNVERIFIED",
      },
      rv: {
        nodeId: "REV1",
        role: "W3.REVIEW",
        phaseKey: "pipeline:0:W3",
        status: "settled",
        result: "done",
        verdict: "PASS",
        contentVerdict: "PASS",
      },
    },
    "pipeline:0:W3",
    0
  );
  assert.equal(reviewBlocked.ok, false);
  const reviewAllowed = completeBandDecision(
    reviewPlan,
    3,
    "REVIEW",
    {
      fv: {
        nodeId: "FV1",
        role: "W2.FVi",
        phaseKey: "pipeline:0:W2",
        status: "settled",
        result: "done",
        verdict: "PASS",
        contentVerdict: "PROVED",
      },
      rv: {
        nodeId: "REV1",
        role: "W3.REVIEW",
        phaseKey: "pipeline:0:W3",
        status: "settled",
        result: "done",
        verdict: "PASS",
        contentVerdict: "PASS",
      },
    },
    "pipeline:0:W3",
    0
  );
  assert.equal(reviewAllowed.ok, true);
  assert.equal(canonicalizeWorkspacePathPure("a/b/../c/"), "a/c");
  assert.equal(canonicalizeWorkspacePathPure("a/../../b"), null);
  assert.equal(normalizeSlotDir("other/slot"), null);
});
