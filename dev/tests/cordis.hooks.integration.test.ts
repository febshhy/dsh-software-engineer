import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { routesForRole } from "../../packages/dsh-software-engineer/src/guards.js";
import { createHandoffReader } from "../../packages/dsh-software-engineer/src/store.handoff.js";
import type { WorkflowUiObserver } from "../../packages/dsh-software-engineer-ui/src/index.js";
import { mountCordisHarness, withTempGitRepo } from "./dsl.cordis.js";
import { seedHandoff } from "./dsl.workflow.js";

test("Handoff reuse checks source bytes, sequence and current write paths on cache hits", async () => {
  await withTempGitRepo("dsh-int-cache-", async (ws) => {
    const slot = seedHandoff(ws, "cached");
    const read = createHandoffReader();
    const load = () => read(ws, ".wave/cached", ".01.impl");
    const first = load();
    assert.equal(load().plan, first.plan);
    assert.ok(Object.isFrozen(first.plan.units[0]!.roleInputs.code.writePaths));
    const file = path.join(slot, ".01.impl");
    fs.copyFileSync(file, path.join(slot, ".02.impl"));
    assert.throws(() => read(ws, ".wave/cached", ".02.impl"));
    fs.symlinkSync(slot, path.join(ws, "src"));
    assert.throws(load, /symbolic link/);
    fs.unlinkSync(path.join(ws, "src"));
    fs.appendFileSync(file, " ");
    assert.notEqual(load().digest, first.digest);
  });
});

test("Integration I1: Cordis waterfall hooks (agent/pre-step & llm/stream) enforce normal execution, worker routes, mid-run route lock, and detach on disposal", async () => {
  await withTempGitRepo("dsh-int-hooks-", async (ws) => {
    seedHandoff(ws, "hook-slot");
    const h = await mountCordisHarness({ ws });
    const root = h.registerRoot("root-hooks");
    const fast = { provider: "openai-fast", model: "gpt-5.4", speed: "fast" };
    const idle = await h.dispatchPreStep({
      agent: root.agent,
      messages: [],
      turn: 0,
      step: 1,
      signal: h.sig,
      modelSelection: fast,
    });
    assert.equal(idle.kind, "enter");
    assert.equal(root.notices.length, 0);
    for (const sessionId of [root.agent.id, undefined]) {
      const chunks = [];
      for await (const chunk of h.dispatchLlmStream({ sessionId, ...fast }, ["idle"])) {
        chunks.push(chunk);
      }
      assert.deepEqual(chunks, ["idle"]);
    }
    const tool = h.tools.get("workflow_transition")!;
    assert.equal(tool.isConcurrencySafe?.({ tag: "GetRun" }), false);
    for (const tag of ["ReadGraph", "ReadHandoff"]) {
      assert.equal(tool.isConcurrencySafe?.({ tag }), true);
    }

    const started = await h.transition(root.agent, {
      tag: "StartImplUnit",
      slotDir: ".wave/hook-slot",
      fileName: ".01.impl",
      unitId: "U1",
      verificationTier: "pbt_fuzz",
    });
    assert.equal(started.ok, true, started.summary);
    const runId = started.data!.runId as string;

    // 1. Forbidden fast/priority execution rejected on both real Cordis waterfall events
    const fastPre = await h.dispatchPreStep({
      agent: root.agent,
      messages: [],
      turn: 1,
      step: 1,
      signal: h.sig,
      modelSelection: { provider: "openai", model: "gpt-5.4", speed: "fast" },
    });
    assert.equal(fastPre.kind, "reject");
    assert.ok(root.notices.length >= 1, "rejected pre-step must inject a notice");

    await assert.rejects(async () => {
      for await (const _ of h.dispatchLlmStream(
        { sessionId: root.agent.id, provider: "openai-fast", model: "gpt-5.4", messages: [] },
        ["x"],
      )) {
        /* unreachable */
      }
    }, /Workflow request rejected/);

    // 2. Root binds initial route and rejects mid-run route change
    const rootOk = await h.dispatchPreStep({
      agent: root.agent,
      messages: [],
      turn: 1,
      step: 2,
      signal: h.sig,
      modelSelection: { provider: "openai", model: "gpt-5.4", reasoningEffort: "high" },
    });
    assert.equal(rootOk.kind, "enter");

    const rootSwitch = await h.dispatchPreStep({
      agent: root.agent,
      messages: [],
      turn: 1,
      step: 3,
      signal: h.sig,
      modelSelection: { provider: "anthropic", model: "claude-opus-4-6", reasoningEffort: "high" },
    });
    assert.equal(rootSwitch.kind, "reject");

    // llm/stream passes on bound route, throws on switched route
    const chunks: unknown[] = [];
    for await (const c of h.dispatchLlmStream(
      {
        sessionId: root.agent.id,
        provider: "openai",
        model: "gpt-5.4",
        reasoningEffort: "high",
        messages: [],
      },
      ["ok"],
    )) {
      chunks.push(c);
    }
    assert.deepEqual(chunks, ["ok"]);

    await assert.rejects(async () => {
      for await (const _ of h.dispatchLlmStream(
        {
          sessionId: root.agent.id,
          provider: "anthropic",
          model: "claude-opus-4-6",
          reasoningEffort: "high",
          messages: [],
        },
        ["bad"],
      )) {
        /* unreachable */
      }
    }, /Workflow request rejected/);

    // 3. Worker pre-step: allowed route enters, wrong model rejected, escaped cwd rejected
    const prep = await h.transition(root.agent, {
      tag: "PrepareWorker",
      runId,
      nodeId: "U1.code",
      role: "Ui.code",
      writeScope: { tag: "Prefixes", prefixes: ["src/u1.ts"] },
    });
    assert.equal(prep.ok, true, prep.summary);
    const child = h.registerChild("child-route", root.agent, prep.data!.name as string);
    h.emit("subagent/start", {
      runId: "act-route",
      id: child.agent.id,
      parentSessionId: root.agent.id,
      local: true,
    });

    const allowedRoute = routesForRole("Ui.code")[0]!;
    const workerOk = await h.dispatchPreStep({
      agent: child.agent,
      messages: [],
      turn: 1,
      step: 1,
      signal: h.sig,
      modelSelection: {
        provider: allowedRoute.provider,
        model: allowedRoute.model,
        reasoningEffort: allowedRoute.minEffort,
      },
    });
    assert.equal(workerOk.kind, "enter");

    const workerWrongModel = await h.dispatchPreStep({
      agent: child.agent,
      messages: [],
      turn: 1,
      step: 2,
      signal: h.sig,
      modelSelection: { provider: "unknown-provider", model: "tiny-model", reasoningEffort: "low" },
    });
    assert.equal(workerWrongModel.kind, "reject");

    h.agentDirs.set(child.agent.id, os.tmpdir());
    const workerEscapedCwd = await h.dispatchPreStep({
      agent: child.agent,
      messages: [],
      turn: 1,
      step: 3,
      signal: h.sig,
      modelSelection: {
        provider: allowedRoute.provider,
        model: allowedRoute.model,
        reasoningEffort: allowedRoute.minEffort,
      },
    });
    assert.equal(workerEscapedCwd.kind, "reject");

    // 4. Disposing plugin detaches waterfall listeners cleanly
    await h.dispose();
    const postDispose = await h.dispatchPreStep({
      agent: root.agent,
      messages: [],
      turn: 2,
      step: 1,
      signal: h.sig,
      modelSelection: { provider: "openai", model: "gpt-5.4", speed: "fast" },
    });
    assert.equal(postDispose.kind, "enter", "disposed fiber must detach agent/pre-step listener");
  });
});

test("Integration I2: Cordis serial agent/turn-stopping steers unfinished root turns up to per-turn cap and stays silent when idle or delegated", async () => {
  await withTempGitRepo("dsh-int-stop-", async (ws) => {
    seedHandoff(ws, "stop-slot");
    const h = await mountCordisHarness({ ws });
    const root = h.registerRoot("root-stop");

    // Idle: never steers
    await h.dispatchTurnStopping({ agent: root.agent, turn: 1, signal: h.sig });
    assert.equal(root.steers.length, 0);

    const started = await h.transition(root.agent, {
      tag: "StartImplUnit",
      slotDir: ".wave/stop-slot",
      fileName: ".01.impl",
      unitId: "U1",
      verificationTier: "pbt_fuzz",
    });
    const runId = started.data!.runId as string;

    // Active unfinished run: capped at 2 steers per turn, fresh budget on turn 2
    await h.dispatchTurnStopping({ agent: root.agent, turn: 1, signal: h.sig });
    await h.dispatchTurnStopping({ agent: root.agent, turn: 1, signal: h.sig });
    await h.dispatchTurnStopping({ agent: root.agent, turn: 1, signal: h.sig });
    assert.equal(root.steers.length, 2, "must cap stop steers at 2 per turn");

    await h.dispatchTurnStopping({ agent: root.agent, turn: 2, signal: h.sig });
    assert.equal(root.steers.length, 3, "must allow fresh steer on next turn");

    // Delegated child: never steered
    const child = h.registerChild("child-stop", root.agent, "some-worker");
    await h.dispatchTurnStopping({ agent: child.agent, turn: 1, signal: h.sig });
    assert.equal(child.steers.length, 0);

    // Reset to Idle: stops steering
    assert.equal((await h.transition(root.agent, { tag: "Reset", runId })).ok, true);
    await h.dispatchTurnStopping({ agent: root.agent, turn: 3, signal: h.sig });
    assert.equal(root.steers.length, 3);

    await h.dispose();
  });
});

test("Integration I3: Cordis tools.guard (with frozen arguments) enforces coordinator authority, multi-session slot access, spawn cwd confinement, and poll cooldown", async () => {
  await withTempGitRepo("dsh-int-guard-", async (ws) => {
    fs.writeFileSync(path.join(seedHandoff(ws, "slot-a"), ".context"), "ctx-a\n", "utf8");
    fs.writeFileSync(path.join(seedHandoff(ws, "slot-b"), ".context"), "ctx-b\n", "utf8");
    const h = await mountCordisHarness({ ws, config: { pollCooldownMs: 60_000 } });
    const rootA = h.registerRoot("root-a");
    const rootB = h.registerRoot("root-b");

    const runA = await h.transition(rootA.agent, {
      tag: "StartPipeline",
      slotDir: ".wave/slot-a",
      verificationTier: "pbt_fuzz",
    });
    const runB = await h.transition(rootB.agent, {
      tag: "StartPipeline",
      slotDir: ".wave/slot-b",
      verificationTier: "pbt_fuzz",
    });
    assert.equal(runA.ok, true);
    assert.equal(runB.ok, true);

    // 1. Unauthenticated and delegated callers cannot invoke workflow_transition
    assert.ok(h.checkGuard({ name: "workflow_transition", arguments: { tag: "GetRun" } }));
    const childA = h.registerChild("child-a", rootA.agent, "worker-a");
    assert.ok(
      h.checkGuard({
        name: "workflow_transition",
        arguments: { tag: "GetRun" },
        agent: childA.agent,
      }),
    );

    // 2. Multi-session slot access: rootA can read .wave/slot-b and .wave/slot-a
    assert.equal(
      h.checkGuard({
        name: "read",
        arguments: { file_path: ".wave/slot-b/.context" },
        agent: rootA.agent,
      }),
      undefined,
    );
    assert.equal(
      h.checkGuard({
        name: "read",
        arguments: { file_path: ".wave/slot-a/.context" },
        agent: rootA.agent,
      }),
      undefined,
    );

    // 3. Subagent spawn cwd confinement
    assert.equal(
      (
        await h.transition(rootA.agent, {
          tag: "ConfigureBand",
          runId: runA.data!.runId,
          band: "Ci",
          nodes: ["C1", "C2", "C3"].map((nodeId) => ({ nodeId, role: "W0.Ci", dependsOn: [] })),
        })
      ).ok,
      true,
    );
    const prep = await h.transition(rootA.agent, {
      tag: "PrepareWorker",
      runId: runA.data!.runId,
      nodeId: "C1",
      role: "W0.Ci",
      writeScope: { tag: "Prefixes", prefixes: [".wave/slot-a/scratchs/c1.md"] },
    });
    assert.equal(prep.ok, true);
    assert.ok(
      h.checkGuard({
        name: "subagent",
        arguments: { name: prep.data!.name, cwd: "/tmp" },
        agent: rootA.agent,
      }),
      "spawn with cwd outside workspace must be denied",
    );

    // 4. Poll cooldown throttles back-to-back list_agents calls
    assert.equal(
      h.checkGuard({ name: "list_agents", arguments: {}, agent: rootA.agent }),
      undefined,
      "first poll must be allowed",
    );
    assert.ok(
      h.checkGuard({ name: "list_agents", arguments: {}, agent: rootA.agent }),
      "immediate second poll within pollCooldownMs must be denied",
    );

    await h.dispose();
  });
});

test("GetRun covers a wide band and blocks duplicate successful or unrecorded dispatch", async () => {
  await withTempGitRepo("dsh-int-wide-", async (ws) => {
    const h = await mountCordisHarness({ ws });
    const { agent } = h.registerRoot("wide");
    try {
      const start = await h.transition(agent, { tag: "StartPipeline", slotDir: ".wave/wide" });
      const runId = start.data!.runId;
      const nodes = Array.from({ length: 17 }, (_, i) => ({
        nodeId: `C${i}`,
        role: "W0.Ci",
        dependsOn: [],
      }));
      assert.ok((await h.transition(agent, { tag: "ConfigureBand", runId, band: "Ci", nodes })).ok);

      function prepare(nodeId: string) {
        return h.transition(agent, {
          tag: "PrepareWorker",
          runId,
          nodeId,
          role: "W0.Ci",
          writeScope: { tag: "Prefixes", prefixes: [`.wave/wide/scratchs/${nodeId}.md`] },
        });
      }

      const pending = [];
      for (const node of nodes) {
        const prep = await prepare(node.nodeId);
        assert.ok(prep.ok, prep.summary);
        pending.push(prep.data!);
      }
      const resume = async () =>
        (await h.transition(agent, { tag: "GetRun" })).data!.attempts as { attemptId: string }[];
      assert.deepEqual(
        (await resume()).map((a) => a.attemptId),
        pending.map((a) => a.attemptId),
      );
      for (const [i, prep] of pending.entries()) {
        const child = h.registerChild(`child-${i}`, agent, prep.name as string);
        const info = {
          runId: `activation-${i}`,
          id: child.agent.id,
          parentSessionId: agent.id,
          local: true,
        };
        h.emit("subagent/start", info);
        h.emit("subagent/end", {
          ...info,
          stopReason: "completed",
          lastAssistantMessage: [
            { type: "text", text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\n---END---" },
          ],
        });
        if (!i) {
          assert.equal((await prepare("C0")).ok, false);
        }
        assert.ok(
          (
            await h.transition(agent, {
              tag: "RecordWorkerResult",
              runId,
              attemptId: prep.attemptId,
              status: "done",
            })
          ).ok,
        );
      }
      assert.equal((await resume()).length, 17);
      assert.equal((await prepare("C0")).ok, false);
      assert.ok((await h.transition(agent, { tag: "CompleteBand", runId, band: "Ci" })).ok);
    } finally {
      await h.dispose();
    }
  });
});

test("Gate admission cancellation preserves sibling passes and permits same-epoch retry", async () => {
  await withTempGitRepo("dsh-int-cancel-", async (ws) => {
    const h = await mountCordisHarness({ ws });
    const { agent } = h.registerRoot("cancel");
    try {
      const start = await h.transition(agent, {
        tag: "StartMigration",
        slotDir: ".wave/move",
        allowedTargets: ["next.ts"],
        targetsToDelete: ["old.ts"],
      });
      assert.ok(start.ok, start.summary);
      const runId = start.data!.runId;

      function prepare(role: string) {
        return h.transition(agent, {
          tag: "PrepareWorker",
          runId,
          role,
          nodeId: `gate.${role}`,
          epoch: 1,
          unitId: "migration",
          writeScope: { tag: "ReadOnly" },
        });
      }

      const beh = await prepare("GATE_BEH");
      const sec = await prepare("GATE_SEC");
      assert.ok(beh.ok, beh.summary);
      assert.ok(sec.ok, sec.summary);
      const child = h.registerChild("gate-child", agent, beh.data!.name as string);
      const info = {
        runId: "activation",
        id: child.agent.id,
        parentSessionId: agent.id,
        local: true,
      };
      h.emit("subagent/start", info);
      const metrics = {
        exitStatuses: [0],
        diagnostics: [],
        TEST_PASSED: 1,
        TEST_FAILED: 0,
        TEST_IGNORED: 0,
        REGRESSIONS: 0,
        LINT_WARNS: 0,
        RACE_DETECTED: 0,
        DEAD_COMMENTS: 0,
        LINT_SUPPRESSIONS: 0,
      };
      h.emit("subagent/end", {
        ...info,
        stopReason: "completed",
        lastAssistantMessage: [
          {
            type: "text",
            text: `---RESULT---\nSTATUS: done\nOBSERVE: ${JSON.stringify(metrics)}\nVERDICT: PASS\n---END---`,
          },
        ],
      });
      const pass = await h.transition(agent, {
        tag: "RecordGatePass",
        runId,
        unitId: "migration",
        gate: "GATE_BEH",
        epoch: 1,
        attemptId: beh.data!.attemptId,
      });
      assert.ok(pass.ok, pass.summary);
      const cancel = await h.transition(agent, {
        tag: "CancelWorker",
        runId,
        attemptId: sec.data!.attemptId,
        reason: "spawn unavailable",
      });
      assert.equal(cancel.data?.epoch, 1);
      assert.deepEqual(cancel.data?.passedGates, ["GATE_BEH"]);
      assert.equal(cancel.data?.failureSummary, undefined);
      assert.ok((await prepare("GATE_SEC")).ok);
    } finally {
      await h.dispose();
    }
  });
});

test("Integration I4: RunJournal persists across Cordis restart with monotonic UI sequence and fail-closed SHA-256 tamper detection", async () => {
  await withTempGitRepo("dsh-int-journal-", async (ws) => {
    seedHandoff(ws, "journal-slot");

    // First process lifecycle
    const h1 = await mountCordisHarness({ ws, withUi: true });
    const root1 = h1.registerRoot("root-journal");
    const obs1 = h1.ctx.get("workflowUiObserver") as WorkflowUiObserver;
    const seqs1: number[] = [];
    obs1.subscribe(root1.agent.id, (s) => seqs1.push(s.sequence));

    const started = await h1.transition(root1.agent, {
      tag: "StartImplUnit",
      slotDir: ".wave/journal-slot",
      fileName: ".01.impl",
      unitId: "U1",
      verificationTier: "pbt_fuzz",
    });
    assert.equal(started.ok, true);
    const runId = started.data!.runId as string;
    const prep = await h1.transition(root1.agent, {
      tag: "PrepareWorker",
      runId,
      nodeId: "U1.code",
      role: "Ui.code",
      writeScope: { tag: "Prefixes", prefixes: ["src/u1.ts"] },
    });
    assert.equal(prep.ok, true);
    const maxSeqBeforeRestart = Math.max(...seqs1);
    assert.ok(maxSeqBeforeRestart >= 2);
    await h1.dispose();

    // Second process lifecycle (fresh Context on same workspace)
    const h2 = await mountCordisHarness({ ws, withUi: true });
    const root2 = h2.registerRoot("root-journal");
    const obs2 = h2.ctx.get("workflowUiObserver") as WorkflowUiObserver;
    const seqs2: number[] = [];
    obs2.subscribe(root2.agent.id, (s) => seqs2.push(s.sequence));

    const reloaded = await h2.transition(root2.agent, { tag: "GetRun" });
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.data!.runId, runId);
    assert.equal(reloaded.data!.stateTag, "Impl");

    const cancel = await h2.transition(root2.agent, {
      tag: "CancelWorker",
      runId,
      attemptId: prep.data!.attemptId,
      reason: "restart test",
    });
    assert.equal(cancel.ok, true);
    assert.ok(
      Math.max(...seqs2) > maxSeqBeforeRestart,
      "post-restart UI sequence must continue strictly above pre-restart journal head",
    );
    await h2.dispose();

    // Tamper with latest persisted journal frame and verify fail-closed SHA-256 reload
    const journalsRoot = path.join(ws, ".wave", ".dsh-workflows");
    const sessionDir = fs.readdirSync(journalsRoot)[0];
    assert.ok(sessionDir, "persisted journal session directory must exist");
    const frameDir = path.join(journalsRoot, sessionDir);
    const frames = fs
      .readdirSync(frameDir)
      .filter((f) => !f.startsWith("."))
      .sort();
    assert.ok(frames.length > 0, "persisted journal frame must exist");
    fs.appendFileSync(path.join(frameDir, frames.at(-1)!), "TAMPERED", "utf8");

    const h3 = await mountCordisHarness({ ws });
    const root3 = h3.registerRoot("root-journal");
    assert.ok(
      h3.checkGuard({
        name: "write",
        arguments: { file_path: "src/u1.ts", content: "x" },
        agent: root3.agent,
      }),
    );

    await h3.dispose();
  });
});
