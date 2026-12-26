import assert from "node:assert/strict";
import test from "node:test";
import {
  checkWorktreeStage,
  parseGuardConfig,
  parseWorktreeStage,
} from "../../packages/dsh-software-engineer/src/core.config.js";
import {
  type AttemptGraphEntry,
  formatRunGraphFbp,
  summarizeFailures,
} from "../../packages/dsh-software-engineer/src/core.graph.js";
import { formatDomainError } from "../../packages/dsh-software-engineer/src/core.ids.js";
import {
  configureBandResult,
  type PipelinePlan,
} from "../../packages/dsh-software-engineer/src/core.pipeline.js";
import {
  parsePluginInput,
  stepPlugin,
} from "../../packages/dsh-software-engineer/src/core.state.js";
import type {
  PluginState,
  PositiveEpoch,
  SlotDir,
  UnitId,
  WorkerRole,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import {
  evaluatePreToolPure,
  evaluateStop,
} from "../../packages/dsh-software-engineer/src/guards.js";
import { assertDeny, baseImplState, stepErr, stepOk } from "./dsl.workflow.js";

test("Unit WF-1: Full W0-W4 band topology (all 14 bands), rewind laws, sign-off gate, and worktreeStage matrix", () => {
  let plan: PipelinePlan = {};
  assert.equal(
    configureBandResult(plan, 0, { nodes: [{ nodeId: "C1", role: "W0.Ci", dependsOn: [] }] }).ok,
    false,
    "Ci requires >= 3",
  );
  assert.equal(
    configureBandResult(plan, 0, {
      band: "RCi",
      nodes: [{ nodeId: "RC1", role: "W0.RCi", dependsOn: [] }],
    }).ok,
    false,
    "RCi requires Ci complete",
  );

  function declareAndComplete(
    wave: number,
    band: string,
    nodes: unknown[],
    skipReason?: string,
  ): void {
    const res = configureBandResult(plan, wave, {
      band,
      nodes,
      ...(skipReason !== undefined ? { skipReason } : {}),
    });
    assert.equal(res.ok, true, `band ${band} failed: ${res.ok ? "" : res.error.message}`);
    const b = res.value[band as keyof PipelinePlan]!;
    plan = { ...res.value, [band]: { ...b, completed: true } };
  }

  declareAndComplete(
    0,
    "Ci",
    ["C1", "C2", "C3"].map((nodeId) => ({ nodeId, role: "W0.Ci", dependsOn: [] })),
  );
  assert.equal(
    configureBandResult(plan, 0, {
      band: "RCi",
      nodes: [{ nodeId: "RC1", role: "W0.RCi", dependsOn: ["C1"] }],
    }).ok,
    false,
    "RCi requires 1-to-1 bijection",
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
    false,
  );
  declareAndComplete(0, "REFS", [{ nodeId: "REF1", role: "W0.REFS", dependsOn: [] }]);
  declareAndComplete(0, "RSi", [{ nodeId: "RS1", role: "W0.RSi", dependsOn: [] }]);
  declareAndComplete(1, "DESIGN_CORE", [{ nodeId: "DC1", role: "W1.DESIGN_CORE", dependsOn: [] }]);

  assert.equal(
    configureBandResult(plan, 2, { band: "FVi", nodes: [], skipReason: "   " }).ok,
    false,
  );
  declareAndComplete(2, "FVi", [], "No protocol state machine");
  declareAndComplete(2, "APP_DESIGN", [{ nodeId: "AD1", role: "W2.APP_DESIGN", dependsOn: [] }]);
  declareAndComplete(2, "Si", [], "No security boundary");
  assert.equal(
    configureBandResult(plan, 2, {
      band: "HARNESS",
      nodes: [{ nodeId: "H1", role: "W2.HARNESS", dependsOn: [] }],
    }).ok,
    false,
    "HARNESS requires 2 nodes",
  );
  declareAndComplete(2, "HARNESS", [
    { nodeId: "H1", role: "W2.HARNESS", dependsOn: [] },
    { nodeId: "H2", role: "W2.HARNESS", dependsOn: [] },
  ]);

  assert.equal(configureBandResult(plan, 3, { band: "AFVi", nodes: [], skipReason: "" }).ok, false);
  declareAndComplete(3, "AFVi", [], "No formal properties");
  assert.equal(
    configureBandResult(plan, 3, { band: "Pi", nodes: [] }).ok,
    false,
    "Pi requires >= 1 node",
  );
  assert.equal(
    configureBandResult(plan, 3, {
      band: "Pi",
      nodes: [{ nodeId: "P1", role: "W3.Pi", dependsOn: [] }],
    }).ok,
    true,
    "Pi allows single node",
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
    false,
  );
  declareAndComplete(3, "REVIEW", [{ nodeId: "RV1", role: "W3.REVIEW", dependsOn: [] }]);
  declareAndComplete(4, "ADR_WRITER", [{ nodeId: "ADR1", role: "W4.ADR_WRITER", dependsOn: [] }]);
  declareAndComplete(4, "IMPL_PROMPT", [{ nodeId: "IMP1", role: "W4.IMPL_PROMPT", dependsOn: [] }]);

  // WorktreeStage matrix (all / context / trigger / impl) + Idle context-stage write firewall
  const idle: PluginState = { tag: "Idle" };
  stepErr(
    idle,
    { tag: "StartPipeline", slotDir: ".wave/c1", verificationTier: "pbt_fuzz" },
    "impl",
  );
  stepErr(
    idle,
    { tag: "StartPipeline", slotDir: ".wave/c1", verificationTier: "pbt_fuzz" },
    "context",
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
    "context",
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
    "trigger",
  );
  assert.equal(
    stepOk(
      idle,
      { tag: "StartPipeline", slotDir: ".wave/c1", verificationTier: "pbt_fuzz" },
      "trigger",
    ).tag,
    "Pipeline",
  );
  assert.equal(
    evaluatePreToolPure(
      idle,
      {
        sessionId: "root",
        operation: "write",
        targetPath: ".wave/my-slot/.context",
        isExistingFile: false,
      },
      undefined,
      { maxOpenAiPayloadBytes: 12000, worktreeStage: "context" },
    ).kind,
    "allow",
  );
  assertDeny(
    evaluatePreToolPure(
      idle,
      { sessionId: "root", operation: "write", targetPath: "src/app.ts", isExistingFile: false },
      undefined,
      { maxOpenAiPayloadBytes: 12000, worktreeStage: "context" },
    ),
    /Worktree stage 'context'/i,
  );

  // Wave progression, W3-only RewindPipeline(0 | 2), lastRewind clearing, and WaitingSignOff
  let state = stepOk(
    idle,
    { tag: "StartPipeline", slotDir: ".wave/c1", verificationTier: "pbt_fuzz" },
    "all",
  );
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

test("Unit WF-2: W5 Impl epoch bumping, 3-strike streak, SkipCleanUnit, Migration, and evaluateStop completion gate", () => {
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

  state = stepOk(state, {
    tag: "RegisterGateAttempt",
    unitId: "U1",
    gate: "GATE_BEH",
    epoch: 1,
    attemptId: "att-b1",
  });
  state = stepOk(state, {
    tag: "RecordGatePass",
    unitId: "U1",
    gate: "GATE_BEH",
    epoch: 1,
    attemptId: "att-b1",
  });
  assert.equal(state.tag, "Impl");
  assert.ok(state.passedGates.includes("GATE_BEH"));

  state = stepOk(state, {
    tag: "RegisterGateAttempt",
    unitId: "U1",
    gate: "GATE_SEC",
    epoch: 1,
    attemptId: "att-s1",
  });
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
  stepErr(state, {
    tag: "RecordGatePass",
    unitId: "U1",
    gate: "GATE_BEH",
    epoch: 1,
    attemptId: "att-b1",
  });

  state = stepOk(state, {
    tag: "RegisterGateAttempt",
    unitId: "U1",
    gate: "GATE_SEC",
    epoch: 2,
    attemptId: "att-s2",
  });
  state = stepOk(state, {
    tag: "RecordGateFail",
    unitId: "U1",
    gate: "GATE_SEC",
    epoch: 2,
    attemptId: "att-s2",
    errorSig: "SEC-001",
  });
  state = stepOk(state, {
    tag: "RegisterGateAttempt",
    unitId: "U1",
    gate: "GATE_SEC",
    epoch: 3,
    attemptId: "att-s3",
  });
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
  const passedUncommitted = baseImplState({
    passedGates: ["GATE_BEH"],
    unitOutcome: { tag: "Active" },
  });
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
  assert.equal(
    evaluateStop(committedFinal, true).kind,
    "block",
    "Final commit must delete slotDir before stopping",
  );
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
    },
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
    },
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
  mig = stepOk(mig, {
    tag: "RecordGatePass",
    unitId: "migration",
    gate: "GATE_BEH",
    epoch: 1,
    attemptId: "att-mb1",
  });
  mig = stepOk(mig, {
    tag: "RegisterGateAttempt",
    unitId: "migration",
    gate: "GATE_SEC",
    epoch: 1,
    attemptId: "att-ms1",
  });
  mig = stepOk(mig, {
    tag: "RecordGatePass",
    unitId: "migration",
    gate: "GATE_SEC",
    epoch: 1,
    attemptId: "att-ms1",
  });
  assert.equal(evaluateStop(mig, true).kind, "block");
  mig = stepOk(mig, { tag: "RecordCommit" });
  assert.equal(evaluateStop(mig, true).kind, "allow");
  mig = stepOk(mig, { tag: "CleanupCompleted" });
  assert.equal(mig.tag, "Idle");
});

test("Unit WF-3: Graph projection, failure summary, config parser, state edge laws, failure-streak reset, and band thread-cap", () => {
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
  assert.ok(
    sum3.failurePayloads.every(
      (f) => f.phaseKey === "W5:U1" && !f.errorSig.startsWith("SHOULD-NOT"),
    ),
  );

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
    "NextUnit must reject reusing the same unitId",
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
    false,
  );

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
  assert.equal(
    streakState.consecutiveFailureCount,
    1,
    "different errorSig must reset consecutiveFailureCount to 1",
  );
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
    "different gate with same errorSig must reset consecutiveFailureCount to 1",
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
    const completedCi: PipelinePlan = {
      ...ciPlan.value,
      Ci: { ...ciPlan.value.Ci!, completed: true },
    };
    const tooManyRci = Array.from({ length: 4 }, (_, i) => ({
      nodeId: `RC${i + 1}`,
      role: "W0.RCi" as WorkerRole,
      dependsOn: [],
    }));
    assert.equal(
      configureBandResult(completedCi, 0, { band: "RCi", nodes: tooManyRci }).ok,
      false,
      "RCi exceeding Ci thread count must be rejected",
    );
  }
});
