import assert from "node:assert/strict";
import test from "node:test";
import {
  authorizeUnitWriteScope,
  checkResumeStage,
  cleanupTarget,
} from "../../packages/dsh-software-engineer/src/core.config.js";
import {
  type AttemptGraphEntry,
  formatRunGraphFbp,
} from "../../packages/dsh-software-engineer/src/core.graph.js";
import {
  type AttemptEvidence,
  checkWaveComplete,
  completeBandDecision,
  configureBandResult,
  isPipelinePlan,
  type PipelinePlan,
  resolveImplUnitStep,
  retryRejectedResearchDecision,
  rewindPipelineDecision,
} from "../../packages/dsh-software-engineer/src/core.pipeline.js";
import { parsePluginInput } from "../../packages/dsh-software-engineer/src/core.state.js";
import {
  canonicalizeWorkspacePathPure,
  normalizeSlotDir,
  type PluginState,
  type PositiveEpoch,
  type SlotDir,
  type WorkerRole,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import { baseImplState, stepErr, stepOk } from "./dsl.workflow.js";

test("Unit WF-4: Pure band completion, selective retry, handoff unit resolution, and POSIX path normalization", () => {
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
  if (!plan0.ok) {
    return;
  }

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
    0,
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
    0,
  );
  assert.equal(ciGood.ok, true);
  if (!ciGood.ok) {
    return;
  }

  const plan1 = configureBandResult(ciGood.value, 0, {
    band: "RCi",
    nodes: [
      { nodeId: "RC1", role: "W0.RCi", dependsOn: ["C1"] },
      { nodeId: "RC2", role: "W0.RCi", dependsOn: ["C2"] },
      { nodeId: "RC3", role: "W0.RCi", dependsOn: ["C3"] },
    ],
  });
  assert.equal(plan1.ok, true);
  if (!plan1.ok) {
    return;
  }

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
    0,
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
    "a2",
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
    false,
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
    false,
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

  // 6. REVIEW band requires PROVED formal evidence on FVi; pure POSIX path normalizer boundary checks
  const reviewPlan = {
    FVi: { nodes: [{ nodeId: "FV1", role: "W2.FVi" as const, dependsOn: [] }], completed: true },
    W3_AUDIT: {
      nodes: [{ nodeId: "A1", role: "W3.AUDIT" as const, dependsOn: [] }],
      completed: true,
    },
    AFVi: { nodes: [], completed: true, skipReason: "none" },
    Pi: { nodes: [{ nodeId: "P1", role: "W3.Pi" as const, dependsOn: [] }], completed: true },
    REVIEW: {
      nodes: [{ nodeId: "REV1", role: "W3.REVIEW" as const, dependsOn: [] }],
      completed: false,
    },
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
    0,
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
    0,
  );
  assert.equal(reviewAllowed.ok, true);
  assert.equal(canonicalizeWorkspacePathPure("a/b/../c/"), "a/c");
  assert.equal(canonicalizeWorkspacePathPure("a/../../b"), null);
  assert.equal(normalizeSlotDir("other/slot"), null);
});

test("Unit WF-5: core.config cleanupTarget, checkResumeStage matrix, and authorizeUnitWriteScope TRACE_MISMATCH lock", () => {
  assert.equal(cleanupTarget(".wave/s1"), ".wave/s1");
  assert.equal(cleanupTarget(".wave/s1", false), ".wave/s1");
  assert.equal(cleanupTarget(".wave/s1", true), ".wave/s1/scratchs");

  assert.equal(checkResumeStage(undefined, "Impl"), null);
  assert.equal(checkResumeStage("all", "Pipeline"), null);
  assert.ok(checkResumeStage("context", "Pipeline") !== null);
  assert.ok(checkResumeStage("context", "Impl") !== null);
  assert.ok(checkResumeStage("trigger", "Impl") !== null);
  assert.ok(checkResumeStage("trigger", "Migration") !== null);
  assert.equal(checkResumeStage("trigger", "Pipeline"), null);
  assert.equal(checkResumeStage("trigger", "WaitingSignOff"), null);
  assert.ok(checkResumeStage("impl", "Pipeline") !== null);
  assert.ok(checkResumeStage("impl", "WaitingSignOff") !== null);
  assert.equal(checkResumeStage("impl", "Impl"), null);
  assert.equal(checkResumeStage("impl", "Migration"), null);

  const baseScopeParams = {
    stateTag: "Impl",
    lastErrorSig: null as string | null,
    codeWritePaths: ["src/core.ts"],
    testWritePaths: ["tests/core.conformance.test.ts"],
  };
  assert.equal(
    authorizeUnitWriteScope({
      ...baseScopeParams,
      role: "Ui.code",
      scope: { tag: "Prefixes", prefixes: ["src/core.ts"] },
    }).ok,
    true,
  );
  assert.equal(
    authorizeUnitWriteScope({
      ...baseScopeParams,
      role: "Ui.code",
      scope: { tag: "Prefixes", prefixes: ["tests/core.conformance.test.ts"] },
    }).ok,
    false,
  );
  assert.equal(
    authorizeUnitWriteScope({
      ...baseScopeParams,
      role: "Ui.tests",
      scope: { tag: "Prefixes", prefixes: ["tests/core.conformance.test.ts"] },
    }).ok,
    true,
  );
  assert.equal(
    authorizeUnitWriteScope({
      ...baseScopeParams,
      role: "Ui.repair.code",
      scope: { tag: "Prefixes", prefixes: ["tests/core.conformance.test.ts"] },
    }).ok,
    true,
  );
  assert.equal(
    authorizeUnitWriteScope({
      ...baseScopeParams,
      role: "Ui.repair.sec",
      scope: { tag: "Prefixes", prefixes: ["src/core.ts", "tests/core.conformance.test.ts"] },
    }).ok,
    true,
  );
  const locked = authorizeUnitWriteScope({
    ...baseScopeParams,
    lastErrorSig: "TRACE_MISMATCH:checkout",
    role: "Ui.repair.code",
    scope: { tag: "Prefixes", prefixes: ["tests/core.conformance.test.ts"] },
  });
  assert.equal(locked.ok, false);
  if (!locked.ok) {
    assert.match(locked.error.message, /TRACE_MISMATCH/);
  }
  assert.equal(
    authorizeUnitWriteScope({
      ...baseScopeParams,
      lastErrorSig: "TRACE_MISMATCH:checkout",
      role: "Ui.repair.code",
      scope: { tag: "Prefixes", prefixes: ["src/core.ts"] },
    }).ok,
    true,
  );
  assert.equal(
    authorizeUnitWriteScope({
      ...baseScopeParams,
      stateTag: "Pipeline",
      lastErrorSig: "TRACE_MISMATCH:checkout",
      role: "Ui.repair.code",
      scope: { tag: "Prefixes", prefixes: ["tests/core.conformance.test.ts"] },
    }).ok,
    true,
  );
  assert.equal(
    authorizeUnitWriteScope({
      ...baseScopeParams,
      role: "GATE_BEH",
      scope: { tag: "ReadOnly" },
    }).ok,
    true,
  );
  assert.equal(
    authorizeUnitWriteScope({
      ...baseScopeParams,
      role: "GATE_BEH",
      scope: { tag: "Prefixes", prefixes: ["src/core.ts"] },
    }).ok,
    false,
  );
});

test("Unit WF-6: core.graph formatRunGraphFbp empty bands, phase filtering, and failure visibility", () => {
  const pipeState: PluginState = {
    tag: "Pipeline",
    slotDir: ".wave/g1" as SlotDir,
    wave: 0,
    verificationTier: "pbt_fuzz",
    workerScopes: {},
    failureCounts: {},
    lastErrorSig: null,
  };
  const emptyPipe = formatRunGraphFbp({
    runId: "r1",
    state: pipeState,
    pipelinePlan: {},
    attempts: {},
  });
  assert.doesNotMatch(emptyPipe, /BANDS:/);
  assert.doesNotMatch(emptyPipe, /ATTEMPTS:/);
  assert.doesNotMatch(emptyPipe, /FAILURES:/);

  const attempts: Record<string, AttemptGraphEntry> = {
    a1: { nodeId: "N1", role: "W0.Ci", phaseKey: "W0", status: "settled", result: "done" },
    a2: {
      nodeId: "N2",
      role: "W0.Ci",
      phaseKey: "W1",
      status: "settled",
      result: "failed",
      errorSig: "E1",
    },
  };
  const allPhases = formatRunGraphFbp({ runId: "r1", state: pipeState, attempts });
  assert.match(allPhases, /N1/);
  assert.match(allPhases, /N2/);
  assert.match(allPhases, /FAILURES:/);

  const onlyW0 = formatRunGraphFbp({ runId: "r1", state: pipeState, attempts, currentPhase: "W0" });
  assert.match(onlyW0, /N1/);
  assert.doesNotMatch(onlyW0, /N2/);
  assert.doesNotMatch(onlyW0, /FAILURES:/);

  const streakOnly = formatRunGraphFbp({
    runId: "r1",
    state: { ...pipeState, consecutiveFailureCount: 1, lastErrorSig: "E-STREAK" },
    attempts: {},
  });
  assert.match(streakOnly, /FAILURES:/);
});

test("Unit WF-7: core.state boundary guards (overlapping write scopes, invalid waves, slot mismatch, active-scope locks)", () => {
  const implEmpty = baseImplState({ workerScopes: {} });
  const withCode = stepOk(implEmpty, {
    tag: "RegisterWorkerScope",
    sessionId: "s1",
    role: "Ui.code",
    writeScope: { tag: "Prefixes", prefixes: ["src/core"] },
  });
  stepErr(withCode, {
    tag: "RegisterWorkerScope",
    sessionId: "s2",
    role: "Ui.code",
    writeScope: { tag: "Prefixes", prefixes: ["src/core/sub.ts"] },
  });
  stepErr(withCode, {
    tag: "RegisterWorkerScope",
    sessionId: "s2",
    role: "Ui.code",
    writeScope: { tag: "Prefixes", prefixes: ["src"] },
  });
  stepErr(withCode, {
    tag: "RegisterWorkerScope",
    sessionId: "s2",
    role: "Ui.code",
    writeScope: { tag: "Prefixes", prefixes: ["src/core"] },
  });
  const sameWorkerAgain = stepOk(withCode, {
    tag: "RegisterWorkerScope",
    sessionId: "s1",
    role: "Ui.code",
    writeScope: { tag: "Prefixes", prefixes: ["src/core"] },
  });
  assert.equal(
    Object.keys(sameWorkerAgain.tag === "Impl" ? sameWorkerAgain.workerScopes : {}).length,
    1,
  );

  const releasedNone = stepOk(withCode, { tag: "UnregisterWorkerScope", sessionId: "nonexistent" });
  assert.deepEqual(releasedNone, withCode);

  const pipeW1: PluginState = {
    tag: "Pipeline",
    slotDir: ".wave/w1" as SlotDir,
    wave: 1,
    verificationTier: "pbt_fuzz",
    workerScopes: {},
    failureCounts: {},
    lastErrorSig: null,
  };
  stepErr(pipeW1, { tag: "RewindPipeline", wave: 0, reason: "wrong wave" });
  stepErr(pipeW1, {
    tag: "StartImplUnit",
    slotDir: ".wave/w1",
    unitId: "U1",
    verificationTier: "pbt_fuzz",
    requiredGates: ["GATE_BEH"],
    continuation: "Final",
  });
  stepErr({ ...pipeW1, wave: 3 }, { tag: "RewindPipeline", wave: 1, reason: "bad target" });
  const rewoundW2 = stepOk(
    { ...pipeW1, wave: 3 },
    { tag: "RewindPipeline", wave: 2, reason: "design fix" },
  );
  assert.equal(rewoundW2.tag === "Pipeline" ? rewoundW2.wave : -1, 2);
  const implFromW4 = stepOk(
    { ...pipeW1, wave: 4 },
    {
      tag: "StartImplUnit",
      slotDir: ".wave/w1",
      unitId: "U1",
      verificationTier: "pbt_fuzz",
      requiredGates: ["GATE_BEH"],
      continuation: "Final",
    },
  );
  assert.equal(implFromW4.tag, "Impl");

  const committedNext = baseImplState({
    workerScopes: {},
    passedGates: ["GATE_BEH"],
    unitOutcome: { tag: "Committed" },
    continuation: "NextUnit",
  });
  stepErr(committedNext, {
    tag: "NextUnit",
    slotDir: ".wave/other",
    unitId: "U2",
    verificationTier: "pbt_fuzz",
    requiredGates: ["GATE_BEH"],
    continuation: "Final",
  });

  stepErr(baseImplState(), { tag: "SkipCleanUnit", reason: "still active workers" });

  stepErr(
    baseImplState({ workerScopes: {}, unitOutcome: { tag: "Active" }, continuation: "Final" }),
    {
      tag: "CleanupCompleted",
    },
  );
  stepErr(committedNext, { tag: "CleanupCompleted" });
  stepErr(
    baseImplState({
      passedGates: ["GATE_BEH"],
      unitOutcome: { tag: "Committed" },
      continuation: "Final",
    }),
    {
      tag: "CleanupCompleted",
    },
  );

  const migBase: PluginState = {
    tag: "Migration",
    slotDir: ".wave/mig" as SlotDir,
    allowedTargets: ["src/a.ts"],
    targetsToDelete: ["src/old.ts"],
    commitStatus: "Pending",
    gateEpoch: 1 as PositiveEpoch,
    gateAttempts: {},
    passedGates: ["GATE_BEH", "GATE_RUN", "GATE_SEC", "GATE_DOCS"],
    workerScopes: {},
  };
  stepErr({ ...migBase, commitStatus: "Committed" }, { tag: "RecordMigrationCommit" });
  stepErr(
    { ...migBase, workerScopes: { g1: { role: "GATE_BEH", writeScope: { tag: "ReadOnly" } } } },
    { tag: "RecordMigrationCommit" },
  );
});

function rewindFixture() {
  const plan: PipelinePlan = {};
  const attempts: Record<string, AttemptEvidence> = {};

  function band(
    name: keyof PipelinePlan,
    role: WorkerRole,
    edges: Record<string, string[]>,
    contentVerdict = "PASS",
  ) {
    const nodes = Object.entries(edges).map(([nodeId, dependsOn]) => ({ nodeId, role, dependsOn }));
    plan[name] = { nodes, completed: true };
    for (const node of nodes) {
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
  for (const affectedNodeIds of [
    [],
    ["C1", "C1"],
    ["../C1"],
    "C1",
    Array.from({ length: 129 }, (_, i) => `C${i}`),
  ]) {
    assert.equal(parsePluginInput({ ...input, affectedNodeIds }).ok, false);
  }
  const selective = { ...input, affectedNodeIds: ["C1"] };
  assert.deepEqual(parsePluginInput(selective), { ok: true, value: selective });
  const allCurrent = new Set(Object.keys(attempts));
  assert.deepEqual(rewindPipelineDecision(plan, 0, undefined, attempts, 0, allCurrent), {
    ok: true,
    value: {},
  });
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
  const failed = {
    ...attempts,
    failed: { ...attempts.RC2!, phaseKey: current, contentVerdict: "FAIL" },
  };
  const retry = retryRejectedResearchDecision(reviewOnly.value, 0, failed, current, "C2", "failed");
  assert.ok(retry.ok);
  assert.deepEqual(retry.value.pipelinePlan.Ci?.reusedNodeIds, ["C1", "C3"]);
  assert.equal(
    completeBandDecision(retry.value.pipelinePlan, 0, "Ci", failed, current, 1).ok,
    false,
  );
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
  const review = {
    ...plan,
    FVi: localized.value.FVi!,
    REVIEW: { ...plan.REVIEW!, completed: false },
  };
  const phase = "pipeline:1:W3";
  const reviewAttempts = { ...attempts, freshReview: { ...attempts.review!, phaseKey: phase } };
  assert.equal(
    completeBandDecision(review, 3, "REVIEW", reviewAttempts, phase, 1).ok,
    false,
    "old AFVi must not pass",
  );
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
    const rejected = rewindPipelineDecision(
      plan,
      2,
      ["s1"],
      changed,
      0,
      new Set(Object.keys(changed)),
    );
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
