import assert from "node:assert/strict";
import test from "node:test";
import type {
  PluginState,
  SlotDir,
  ToolCallCheck,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import {
  evaluatePoll,
  evaluatePreToolPure,
  MAX_WARM_REPAIR_MESSAGE_BYTES,
  routesForRole,
} from "../../packages/dsh-software-engineer/src/guards.js";
import { assertDeny, baseImplState } from "./dsl.workflow.js";

test("Unit G3: Commit-gate, cleanup-gate, warm-repair send_message, spawn delegation, and quick-poll guard", () => {
  const check = (
    state: PluginState,
    partial: Partial<ToolCallCheck> & Pick<ToolCallCheck, "sessionId" | "operation" | "targetPath">,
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
    /Commit guard/,
  );
  assertDeny(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: 'git commit -m "feat: u1"',
    }),
    /Commit guard/,
  );
  const postGateUndrained = baseImplState({
    requiredGates: ["GATE_BEH"],
    passedGates: ["GATE_BEH"],
  });
  assertDeny(
    check(postGateUndrained, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "git add -- src/core.ts",
    }),
    /Commit guard/,
  );
  const postGate = baseImplState({
    requiredGates: ["GATE_BEH"],
    passedGates: ["GATE_BEH"],
    workerScopes: {},
  });
  assert.equal(
    check(postGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: "git add -- src/core.ts",
    }).kind,
    "allow",
  );
  assert.equal(
    check(postGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "exec",
      targetPath: "",
      command: 'git commit -m "feat: u1"',
    }).kind,
    "allow",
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
    /Shell guard|Cleanup/i,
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
    /Shell guard|Cleanup/i,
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
    "allow",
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
    "allow",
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
    /W5 Impl Mode/,
  );
  assertDeny(
    check(preGate, {
      sessionId: "w-code",
      operation: "message",
      targetPath: "",
      message: { agent: "w-tests", message: "hi" },
    }),
    /active coordinator/,
  );
  assertDeny(
    check(baseImplState({ lastFailedGate: "GATE_SEC" }), {
      sessionId: "root",
      isCoordinator: true,
      operation: "message",
      targetPath: "",
      message: { agent: "w-code", message: "patch sec" },
    }),
    /GATE_SEC/,
  );
  assertDeny(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "message",
      targetPath: "",
      message: { agent: "w-code", message: "read .wave/c3/plan.md" },
    }),
    /\.wave/,
  );
  assertDeny(
    check(preGate, {
      sessionId: "root",
      isCoordinator: true,
      operation: "message",
      targetPath: "",
      message: { agent: "w-code", message: "x".repeat(MAX_WARM_REPAIR_MESSAGE_BYTES + 1) },
    }),
    /at most/,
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
    "allow",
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
    /subagent_fork/,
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
    /ROLE header/,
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
    /\.wave/,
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
      { maxOpenAiPayloadBytes: 1024 },
    ),
    /exceeds 1024 bytes/,
  );

  // 5. Quick-poll guard (evaluatePoll)
  assertDeny(
    evaluatePoll(
      { toolName: "wait_agent", targetKey: "*", timeoutMs: 500 },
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
    evaluatePoll(
      { toolName: "job_output", targetKey: "j1", wait: true, timeoutMs: 500 },
      { maxOpenAiPayloadBytes: 12000, minWaitTimeoutMs: 5000 },
    ),
    /below minimum/,
  );
  assert.equal(
    evaluatePoll(
      { toolName: "job_output", targetKey: "j1", wait: false, timeoutMs: 500 },
      { maxOpenAiPayloadBytes: 12000, minWaitTimeoutMs: 5000 },
    ).kind,
    "allow",
  );
  assertDeny(
    evaluatePoll(
      { toolName: "list_agents", targetKey: "*", elapsedSinceLastMs: 100 },
      { maxOpenAiPayloadBytes: 12000, pollCooldownMs: 3000 },
    ),
    /cooldown/,
  );
  assert.equal(
    evaluatePoll(
      { toolName: "list_agents", targetKey: "*", elapsedSinceLastMs: 4000 },
      { maxOpenAiPayloadBytes: 12000, pollCooldownMs: 3000 },
    ).kind,
    "allow",
  );
});
