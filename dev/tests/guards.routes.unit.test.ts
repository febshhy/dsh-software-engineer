import assert from "node:assert/strict";
import test from "node:test";
import {
  ALL_WORKER_ROLES,
  type CordisGuardSnapshot,
  type PluginState,
  type PositiveEpoch,
  type SlotDir,
  type ToolCallCheck,
  type WorkerRole,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import {
  classifyIdleTurnCommand,
  evaluateCordisToolGuard,
} from "../../packages/dsh-software-engineer/src/guards.cordis.js";
import {
  canonicalizeWorkspacePath,
  evaluatePoll,
  evaluatePreStep,
  evaluatePreToolPure,
  evaluateRequestPolicy,
  routesForRole,
} from "../../packages/dsh-software-engineer/src/guards.js";
import { assertDeny, baseImplState } from "./dsl.workflow.js";

test("Unit G4: Model routes, effort caps, 2-strike escalation laws, and request policy", () => {
  const slotDir = ".wave/c6" as SlotDir;
  for (const role of ALL_WORKER_ROLES) {
    const routes = routesForRole(role);
    assert.ok(routes.length > 0, `role ${role} must declare at least one model route`);
    assert.ok(
      routes.some((r) => r.provider === "agy-acp"),
      `role ${role} must support Gemini-only (agy-acp)`,
    );
    assert.ok(
      routes.some((r) => r.provider === "openai-codex"),
      `role ${role} must support ChatGPT-only (openai-codex)`,
    );
    assert.ok(
      routes.every((r) => r.model !== "gemini-4-neon"),
      `role ${role} must not route to expensive gemini-4-neon`,
    );
    const route = routes[0]!;
    const waveMatch = /^W([0-4])\./.exec(role);
    const state: PluginState = waveMatch
      ? {
          tag: "Pipeline",
          slotDir,
          wave: Number(waveMatch[1]) as 0 | 1 | 2 | 3 | 4,
          verificationTier: "pbt_fuzz",
          workerScopes: {
            [`w-${role}`]: { role: role as WorkerRole, writeScope: { tag: "ReadOnly" } },
          },
          failureCounts: {},
          lastErrorSig: null,
        }
      : baseImplState({
          slotDir,
          workerScopes: {
            [`w-${role}`]: { role: role as WorkerRole, writeScope: { tag: "ReadOnly" } },
          },
        });
    assert.equal(
      evaluatePreStep(state, {
        sessionId: `w-${role}`,
        provider: route.provider,
        modelId: route.model,
        effort: route.minEffort,
        humanOverride: false,
      }).kind,
      "allow",
    );
    assert.equal(
      evaluatePreStep(state, {
        sessionId: `w-${role}`,
        provider: "invalid-provider",
        modelId: "invalid-model",
        effort: "low",
        humanOverride: false,
      }).kind,
      "deny",
    );
  }

  // Effort cap & 2-strike escalation laws
  const repairRoute = routesForRole("Ui.repair.code")[0]!;
  const secRoute = routesForRole("Ui.repair.sec")[0]!;
  const freshImpl = baseImplState({
    consecutiveFailureCount: 1,
    lastErrorSig: "E1",
    lastFailedGate: "GATE_BEH",
  });
  const twoStrikeBeh = baseImplState({
    consecutiveFailureCount: 2,
    lastErrorSig: "E1",
    lastFailedGate: "GATE_BEH",
  });
  const twoStrikeSec = baseImplState({
    consecutiveFailureCount: 2,
    lastErrorSig: "S1",
    lastFailedGate: "GATE_SEC",
  });

  assertDeny(
    evaluatePreStep(twoStrikeBeh, {
      sessionId: "w-repair",
      provider: repairRoute.provider,
      modelId: repairRoute.model,
      effort: "xhigh",
      humanOverride: false,
    }),
    /Effort cap/,
  );
  assert.equal(
    evaluatePreStep(twoStrikeBeh, {
      sessionId: "w-repair",
      provider: repairRoute.provider,
      modelId: repairRoute.model,
      effort: "xhigh",
      humanOverride: true,
    }).kind,
    "allow",
  );
  assertDeny(
    evaluatePreStep(freshImpl, {
      sessionId: "w-repair",
      provider: repairRoute.provider,
      modelId: repairRoute.model,
      effort: "high",
      humanOverride: false,
    }),
    /Escalation rule/,
  );
  assertDeny(
    evaluatePreStep(twoStrikeSec, {
      sessionId: "w-repair",
      provider: repairRoute.provider,
      modelId: repairRoute.model,
      effort: "high",
      humanOverride: false,
    }),
    /Escalation rule/,
  );
  assert.equal(
    evaluatePreStep(twoStrikeBeh, {
      sessionId: "w-repair",
      provider: repairRoute.provider,
      modelId: repairRoute.model,
      effort: "high",
      humanOverride: false,
    }).kind,
    "allow",
  );
  const secState = baseImplState({
    consecutiveFailureCount: 2,
    lastErrorSig: "S1",
    lastFailedGate: "GATE_SEC",
    workerScopes: {
      "w-sec": {
        role: "Ui.repair.sec",
        writeScope: { tag: "Prefixes", prefixes: ["src/core.ts"] },
      },
    },
  });
  assertDeny(
    evaluatePreStep(secState, {
      sessionId: "w-sec",
      provider: secRoute.provider,
      modelId: secRoute.model,
      effort: "high",
      humanOverride: false,
    }),
    /Effort ceiling/,
  );

  // Request policy forbids fast / priority / ultrafast (top-level AND nested in POLICY_CONTAINERS)
  assert.equal(evaluateRequestPolicy({ provider: "openai", model: "gpt-5.4" }).kind, "allow");
  assert.equal(
    evaluateRequestPolicy({ provider: "openai", model: "gpt-5.4", fast: true }).kind,
    "deny",
  );
  assert.equal(
    evaluateRequestPolicy({ provider: "openai", model: "gpt-5.4", serviceTier: "priority" }).kind,
    "deny",
  );
  assert.equal(
    evaluateRequestPolicy({ provider: "openai-ultrafast", model: "gpt-5.4" }).kind,
    "deny",
  );
  assert.equal(
    evaluateRequestPolicy({ provider: "openai", model: "gpt-5.4", providerOptions: { fast: true } })
      .kind,
    "deny",
  );
  assert.equal(
    evaluateRequestPolicy({
      provider: "openai",
      model: "gpt-5.4",
      provider_options: { serviceTier: "priority" },
    }).kind,
    "deny",
  );
  assert.equal(
    evaluateRequestPolicy({ provider: "openai", model: "gpt-5.4", metadata: { speed: "fast" } })
      .kind,
    "deny",
  );
});

test("Unit G5: Multi-session Cordis tool guard allows shared slots while enforcing ReadHandoff, workspace ownership, and attempt reservation", () => {
  function baseSnap(overrides?: Partial<CordisGuardSnapshot>): CordisGuardSnapshot {
    return {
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
    };
  }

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
    "allow",
  );
  assert.equal(
    evaluateCordisToolGuard(baseSnap({ isActive: false }), {
      ...readCheck,
      operation: "exec",
      targetPath: "",
      command: 'gh pr create --body "Slot .wave/<slug> is shared"',
    }).kind,
    "allow",
  );
  assertDeny(
    evaluateCordisToolGuard(baseSnap({ ownsTargetSlot: false }), {
      ...readCheck,
      targetPath: ".wave/other/.01.impl",
    }),
    /different workflow slot/,
  );
  assertDeny(
    evaluateCordisToolGuard(baseSnap(), { ...readCheck, targetPath: ".wave/c3/.01.impl" }),
    /Use ReadHandoff/,
  );
  assertDeny(
    evaluateCordisToolGuard(baseSnap({ callerInOwnedWorkspace: false }), readCheck),
    /owned workspace/,
  );
  assertDeny(
    evaluateCordisToolGuard(
      baseSnap({ toolName: "working_directory", args: { cd: "/tmp" } }),
      null,
    ),
    /change directories/,
  );
  assertDeny(
    evaluateCordisToolGuard(baseSnap({ toolName: "workflow" }), null),
    /reserved native worker attempts/,
  );
  assertDeny(
    evaluateCordisToolGuard(baseSnap({ toolName: "run_code" }), null),
    /reserved native worker attempts/,
  );
  assertDeny(
    evaluateCordisToolGuard(baseSnap({ toolName: "subagent", args: { name: "w-code" } }), null),
    /Prepare a fresh worker attempt/,
  );
  assertDeny(
    evaluateCordisToolGuard(
      baseSnap({
        toolName: "subagent",
        args: { name: "w-code" },
        spawnAttempt: { name: "w-code", status: "reserved", hasSession: false, role: "Ui.code" },
        spawnCwdValid: false,
      }),
      null,
    ),
    /owned workspace/,
  );
  assertDeny(
    evaluateCordisToolGuard(
      baseSnap({ toolName: "send_message", args: { agent: "w-repair" } }),
      null,
    ),
    /PrepareRepair is required/,
  );
});

test("Unit G6: guards.routes and guards.shell exact boundaries", () => {
  const impl3 = baseImplState({ consecutiveFailureCount: 3, lastErrorSig: "ERR-12" });
  // 4. guards.routes + guards.shell exact boundaries
  assertDeny(
    evaluatePoll(
      { toolName: "wait_agent", targetKey: "*", timeoutMs: 4999 },
      { maxOpenAiPayloadBytes: 12000, minWaitTimeoutMs: 5000 },
    ),
    /below minimum/,
  );
  assert.equal(
    evaluatePoll(
      { toolName: "wait_agent", targetKey: "*", timeoutMs: 5000 },
      { maxOpenAiPayloadBytes: 12000, minWaitTimeoutMs: 5000 },
    ).kind,
    "allow",
  );
  assertDeny(
    evaluatePreToolPure(impl3, {
      sessionId: "w-code",
      isCoordinator: false,
      operation: "write",
      targetPath: ".github/workflows/ci.yml",
      isExistingFile: true,
    }),
    /policy|protected|outside/i,
  );
  assert.equal(
    evaluatePreToolPure(
      baseImplState({
        workerScopes: {
          "w-code": { role: "Ui.code", writeScope: { tag: "Prefixes", prefixes: ["src/"] } },
        },
      }),
      {
        sessionId: "w-code",
        isCoordinator: false,
        operation: "exec",
        targetPath: "",
        command: "cargo test -p mycrate",
        isExistingFile: false,
      },
    ).kind,
    "allow",
  );
});

test("Unit G7: guards.cordis idle turn classification and pre-activation boundaries", () => {
  assert.equal(
    classifyIdleTurnCommand([
      {
        source: { kind: "dsh-software-engineer-guard" },
        content: [{ type: "text", text: "EXECUTE now" }],
      },
      { source: { kind: "time-context" }, content: [{ type: "text", text: "IMPL x" }] },
      {
        content: [
          { type: "image", text: "CONTEXT bad" },
          { type: "text", text: "<system-reminder>hi</system-reminder>" },
        ],
      },
    ]),
    null,
  );
  assert.equal(
    classifyIdleTurnCommand([{ content: [{ type: "text", text: "CONTEXT demo" }] }]),
    "context",
  );
  assert.equal(
    classifyIdleTurnCommand([{ content: [{ type: "text", text: "EXECUTE demo" }] }]),
    "execute",
  );
  assert.equal(
    classifyIdleTurnCommand([{ content: [{ type: "text", text: "IMPL demo .01.impl" }] }]),
    "impl",
  );
  assert.equal(
    classifyIdleTurnCommand([{ content: [{ type: "text", text: "MIGRATION_MAP: a -> b" }] }]),
    "migration",
  );
  assert.equal(
    classifyIdleTurnCommand([{ content: [{ type: "text", text: "RESUME demo" }] }]),
    "resume",
  );
  assert.equal(
    classifyIdleTurnCommand([{ content: [{ type: "text", text: "Hello there" }] }]),
    "other",
  );

  function idleSnap(overrides: Partial<CordisGuardSnapshot>): CordisGuardSnapshot {
    return {
      toolName: "write",
      args: {},
      isActive: false,
      state: { tag: "Idle" },
      isCoordinator: true,
      callerInOwnedWorkspace: true,
      ownsTargetSlot: true,
      spawnCwdValid: true,
      worktreeStage: "all",
      ...overrides,
    };
  }

  assertDeny(
    evaluateCordisToolGuard(
      idleSnap({
        toolName: "workflow_transition",
        args: { tag: "StartPipeline" },
        idleTurnCommand: "context",
      }),
      null,
    ),
    /CONTEXT only prepares/,
  );
  assertDeny(
    evaluateCordisToolGuard(idleSnap({ toolName: "run_code", idleTurnCommand: "context" }), null),
    /CONTEXT only prepares/,
  );
  assertDeny(
    evaluateCordisToolGuard(idleSnap({ toolName: "write", idleTurnCommand: "context" }), {
      sessionId: "root",
      isCoordinator: true,
      operation: "write",
      targetPath: "src/app.ts",
      isExistingFile: false,
    }),
    /context/i,
  );

  assertDeny(
    evaluateCordisToolGuard(
      idleSnap({
        toolName: "workflow_transition",
        args: { tag: "StartImplUnit" },
        idleTurnCommand: "impl",
        worktreeStage: "trigger",
      }),
      null,
    ),
    /trigger/,
  );
  assert.equal(
    evaluateCordisToolGuard(
      idleSnap({
        toolName: "workflow_transition",
        args: { tag: "ReadHandoff" },
        idleTurnCommand: "impl",
        worktreeStage: "trigger",
      }),
      null,
    ).kind,
    "allow",
  );

  for (const [cmd, expectedTag, wrongTag] of [
    ["execute", "StartPipeline", "StartImplUnit"],
    ["impl", "StartImplUnit", "StartPipeline"],
    ["resume", "ResumeRun", "StartPipeline"],
    ["migration", "StartMigration", "StartPipeline"],
  ] as const) {
    assert.equal(
      evaluateCordisToolGuard(
        idleSnap({
          toolName: "workflow_transition",
          args: { tag: expectedTag },
          idleTurnCommand: cmd,
        }),
        null,
      ).kind,
      "allow",
    );
    assertDeny(
      evaluateCordisToolGuard(
        idleSnap({
          toolName: "workflow_transition",
          args: { tag: wrongTag },
          idleTurnCommand: cmd,
        }),
        null,
      ),
      new RegExp(expectedTag),
    );
    assertDeny(
      evaluateCordisToolGuard(idleSnap({ toolName: "run_code", idleTurnCommand: cmd }), null),
      new RegExp(expectedTag),
    );
    assertDeny(
      evaluateCordisToolGuard(idleSnap({ toolName: "write", idleTurnCommand: cmd }), {
        sessionId: "root",
        isCoordinator: true,
        operation: "write",
        targetPath: "src/app.ts",
        isExistingFile: false,
      }),
      new RegExp(expectedTag),
    );
    assertDeny(
      evaluateCordisToolGuard(idleSnap({ toolName: "delete", idleTurnCommand: cmd }), {
        sessionId: "root",
        isCoordinator: true,
        operation: "delete",
        targetPath: "src/app.ts",
        isExistingFile: true,
      }),
      new RegExp(expectedTag),
    );
  }

  for (const op of ["read", "write", "delete"] as const) {
    assertDeny(
      evaluateCordisToolGuard(idleSnap({ ownsTargetSlot: false }), {
        sessionId: "root",
        isCoordinator: true,
        operation: op,
        targetPath: ".wave/other/.01.impl",
        isExistingFile: true,
      }),
      /different workflow slot/,
    );
  }
});

test("Unit G8: guards.routes exact boundaries (nesting depth, provider+model tuple, root canonicalization, Migration cleanup)", () => {
  let depth6: Record<string, unknown> = { ok: true };
  for (let i = 0; i < 5; i++) {
    depth6 = { metadata: depth6 };
  }
  assert.equal(
    evaluateRequestPolicy({
      provider: "agy-acp",
      model: "gemini-4-helium",
      providerOptions: depth6,
    }).kind,
    "allow",
  );
  const depth7 = { metadata: depth6 };
  assertDeny(
    evaluateRequestPolicy({
      provider: "agy-acp",
      model: "gemini-4-helium",
      providerOptions: depth7,
    }),
    /deeply nested/,
  );
  assertDeny(
    evaluateRequestPolicy({ provider: "agy-acp", model: "gemini-4-helium", providerOptions: null }),
    /Cannot verify provider execution settings/,
  );
  assertDeny(
    evaluateRequestPolicy({ provider: "agy-acp", model: "gemini-4-helium", providerOptions: [] }),
    /Cannot verify provider execution settings/,
  );

  const impl = baseImplState();
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "coord",
      isCoordinator: true,
      operation: "spawn",
      targetPath: "",
      isExistingFile: false,
      spawn: {
        toolName: "subagent",
        subagentName: "w-code",
        provider: "openai-codex",
        model: "wrong-model",
        reasoningEffort: "low",
        prompt: "ROLE: Ui.code",
      },
    }),
    /Model route mismatch/,
  );
  assertDeny(
    evaluatePreToolPure(impl, {
      sessionId: "coord",
      isCoordinator: true,
      operation: "spawn",
      targetPath: "",
      isExistingFile: false,
      spawn: {
        toolName: "subagent",
        subagentName: "w-code",
        provider: "wrong-provider",
        model: "gpt-6.3-astra",
        reasoningEffort: "low",
        prompt: "ROLE: Ui.code",
      },
    }),
    /Model route mismatch/,
  );

  assert.equal(canonicalizeWorkspacePath("/ws", "/ws"), "");
  assert.equal(canonicalizeWorkspacePath("/ws/", "/ws"), "");

  const migAllGates: PluginState = {
    tag: "Migration",
    slotDir: ".wave/m1" as SlotDir,
    allowedTargets: ["src/a.ts"],
    targetsToDelete: ["src/old.ts"],
    commitStatus: "Pending",
    gateEpoch: 1 as PositiveEpoch,
    gateAttempts: {},
    passedGates: ["GATE_BEH", "GATE_RUN", "GATE_SEC", "GATE_DOCS"],
    workerScopes: {},
  };
  const rmCmd: ToolCallCheck = {
    sessionId: "coord",
    isCoordinator: true,
    operation: "exec",
    targetPath: "",
    command: "rm -rf -- .wave/m1",
    isExistingFile: false,
  };
  assertDeny(evaluatePreToolPure(migAllGates, rmCmd), /Shell guard|cleanup|commit/i);
  assertDeny(
    evaluatePreToolPure(
      { ...migAllGates, commitStatus: "Committed", passedGates: ["GATE_BEH"] },
      rmCmd,
    ),
    /Shell guard|cleanup|gate/i,
  );
  assert.equal(
    evaluatePreToolPure({ ...migAllGates, commitStatus: "Committed" }, rmCmd).kind,
    "allow",
  );
});
