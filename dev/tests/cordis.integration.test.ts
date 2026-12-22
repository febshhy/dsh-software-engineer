import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHandoffReader } from "../../packages/dsh-software-engineer/src/store.handoff.js";
import { routesForRole } from "../../packages/dsh-software-engineer/src/guards.js";
import type { AgentLike } from "../../packages/dsh-software-engineer/src/host.types.js";
import type { WorkflowUiObserverService } from "../../packages/dsh-software-engineer-ui/src/index.js";
import { mountCordisHarness, withTempGitRepo } from "./cordis.harness.js";
import { seedHandoff } from "./workflow.fixtures.js";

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
      for await (const chunk of h.dispatchLlmStream({ sessionId, ...fast }, ["idle"])) chunks.push(chunk);
      assert.deepEqual(chunks, ["idle"]);
    }
    const tool = h.tools.get("workflow_transition")!;
    assert.equal(tool.isConcurrencySafe?.({ tag: "GetRun" }), false);
    for (const tag of ["ReadGraph", "ReadHandoff"]) assert.equal(tool.isConcurrencySafe?.({ tag }), true);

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
        ["x"]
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
      { sessionId: root.agent.id, provider: "openai", model: "gpt-5.4", reasoningEffort: "high", messages: [] },
      ["ok"]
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
        ["bad"]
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
    h.emit("subagent/start", { runId: "act-route", id: child.agent.id, parentSessionId: root.agent.id, local: true });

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
    assert.ok(h.checkGuard({ name: "workflow_transition", arguments: { tag: "GetRun" }, agent: childA.agent }));

    // 2. Multi-session slot access: rootA can read .wave/slot-b and .wave/slot-a
    assert.equal(
      h.checkGuard({ name: "read", arguments: { file_path: ".wave/slot-b/.context" }, agent: rootA.agent }),
      undefined
    );
    assert.equal(
      h.checkGuard({ name: "read", arguments: { file_path: ".wave/slot-a/.context" }, agent: rootA.agent }),
      undefined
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
      true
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
      h.checkGuard({ name: "subagent", arguments: { name: prep.data!.name, cwd: "/tmp" }, agent: rootA.agent }),
      "spawn with cwd outside workspace must be denied"
    );

    // 4. Poll cooldown throttles back-to-back list_agents calls
    assert.equal(
      h.checkGuard({ name: "list_agents", arguments: {}, agent: rootA.agent }),
      undefined,
      "first poll must be allowed"
    );
    assert.ok(
      h.checkGuard({ name: "list_agents", arguments: {}, agent: rootA.agent }),
      "immediate second poll within pollCooldownMs must be denied"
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
      const nodes = Array.from({ length: 17 }, (_, i) => ({ nodeId: `C${i}`, role: "W0.Ci", dependsOn: [] }));
      assert.ok((await h.transition(agent, { tag: "ConfigureBand", runId, band: "Ci", nodes })).ok);
      const prepare = (nodeId: string) =>
        h.transition(agent, {
          tag: "PrepareWorker",
          runId,
          nodeId,
          role: "W0.Ci",
          writeScope: { tag: "Prefixes", prefixes: [`.wave/wide/scratchs/${nodeId}.md`] },
        });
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
        pending.map((a) => a.attemptId)
      );
      for (const [i, prep] of pending.entries()) {
        const child = h.registerChild(`child-${i}`, agent, prep.name as string);
        const info = { runId: `activation-${i}`, id: child.agent.id, parentSessionId: agent.id, local: true };
        h.emit("subagent/start", info);
        h.emit("subagent/end", {
          ...info,
          stopReason: "completed",
          lastAssistantMessage: [{ type: "text", text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\n---END---" }],
        });
        if (!i) assert.equal((await prepare("C0")).ok, false);
        assert.ok(
          (await h.transition(agent, { tag: "RecordWorkerResult", runId, attemptId: prep.attemptId, status: "done" }))
            .ok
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
      const prepare = (role: string) =>
        h.transition(agent, {
          tag: "PrepareWorker",
          runId,
          role,
          nodeId: `gate.${role}`,
          epoch: 1,
          unitId: "migration",
          writeScope: { tag: "ReadOnly" },
        });
      const beh = await prepare("GATE_BEH");
      const sec = await prepare("GATE_SEC");
      assert.ok(beh.ok, beh.summary);
      assert.ok(sec.ok, sec.summary);
      const child = h.registerChild("gate-child", agent, beh.data!.name as string);
      const info = { runId: "activation", id: child.agent.id, parentSessionId: agent.id, local: true };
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
    const obs1 = h1.ctx.get("workflowUiObserver") as WorkflowUiObserverService;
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
    const obs2 = h2.ctx.get("workflowUiObserver") as WorkflowUiObserverService;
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
      "post-restart UI sequence must continue strictly above pre-restart journal head"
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
      h3.checkGuard({ name: "write", arguments: { file_path: "src/u1.ts", content: "x" }, agent: root3.agent })
    );

    await h3.dispose();
  });
});

test("Default planning releases documents for independent sessions without activating implementation", async () => {
  await withTempGitRepo("dsh-int-preview-", async (ws) => {
    seedHandoff(ws, "shared", ".01.impl", 1);
    const h = await mountCordisHarness({ ws, config: {} });
    const owner = h.registerRoot("planner");
    const next = h.registerRoot("next");
    const slotDir = ".wave/shared";
    const read = { tag: "ReadHandoff", slotDir, fileName: ".01.impl", unitId: "U1" };
    try {
      const started = await h.transition(owner.agent, { tag: "StartPipeline", slotDir, verificationTier: "pbt_fuzz" });
      assert.equal(started.data?.worktreeStage, "trigger");
      assert.equal((await h.transition(next.agent, read)).ok, true);
      const concurrent = await h.transition(next.agent, {
        tag: "StartPipeline",
        slotDir,
        verificationTier: "pbt_fuzz",
      });
      assert.equal(concurrent.ok, true);
      assert.equal((await h.transition(next.agent, { tag: "Reset", runId: concurrent.data?.runId })).ok, true);
      assert.equal((await h.transition(owner.agent, { tag: "Reset", runId: started.data?.runId })).ok, true);
      const result = await h.transition(next.agent, read);
      assert.equal(result.ok, true, result.summary);
      assert.equal((result.data?.unit as { id: string }).id, "U1");
      assert.equal((await h.transition(next.agent, { ...read, runId: started.data?.runId })).ok, false);
      assert.equal(
        (await h.transition(next.agent, { ...read, tag: "StartImplUnit", verificationTier: "pbt_fuzz" })).ok,
        false
      );
      assert.equal((await h.transition(next.agent, { tag: "GetRun" })).data?.stateTag, "Idle");
      assert.equal(
        h.checkGuard({ name: "write", arguments: { file_path: "src/code.ts", content: "ok" }, agent: next.agent }),
        undefined
      );
      await h.dispatchTurnStopping({ agent: next.agent, turn: 1, signal: h.sig });
      assert.equal(next.steers.length, 0);
    } finally {
      await h.dispose();
    }
  });
});

test("Integration I5: ReadHandoff pagination/symlink safety and real Git CLI RecordCommit + CleanupCompleted contracts", async () => {
  await withTempGitRepo("dsh-int-git-", async (ws) => {
    const slotDir = seedHandoff(ws, "git-slot", ".01.impl", 1);
    const outsideFile = path.join(os.tmpdir(), `dsh-escape-${Date.now()}.json`);
    fs.writeFileSync(outsideFile, "{}", "utf8");

    const h = await mountCordisHarness({ ws, config: { worktreeStage: "all", preserveDesignCache: true } });
    const root = h.registerRoot("root-git");

    try {
      const started = await h.transition(root.agent, {
        tag: "StartImplUnit",
        slotDir: ".wave/git-slot",
        fileName: ".01.impl",
        unitId: "U1",
        verificationTier: "pbt_fuzz",
      });
      assert.equal(started.ok, true, started.summary);
      const runId = started.data!.runId as string;

      seedHandoff(ws, "git-slot", ".02.impl", 3);
      fs.symlinkSync(outsideFile, path.join(slotDir, ".03.impl"));
      const page = await h.transition(root.agent, {
        tag: "ReadHandoff",
        runId,
        slotDir: ".wave/git-slot",
        fileName: ".02.impl",
        limit: 2,
        offset: 1,
      });
      assert.equal(page.ok, true, page.summary);
      assert.equal((page.data!.units as unknown[]).length, 2);

      const symReject = await h.transition(root.agent, {
        tag: "ReadHandoff",
        runId,
        slotDir: ".wave/git-slot",
        fileName: ".03.impl",
      });
      assert.equal(symReject.ok, false, "symlinked handoff outside workspace must be rejected");
      fs.rmSync(path.join(slotDir, ".02.impl"));
      fs.rmSync(path.join(slotDir, ".03.impl"));

      const codePrep = await h.transition(root.agent, {
        tag: "PrepareWorker",
        runId,
        nodeId: "U1.code",
        role: "Ui.code",
        writeScope: { tag: "Prefixes", prefixes: ["src/u1.ts"] },
      });
      const testPrep = await h.transition(root.agent, {
        tag: "PrepareWorker",
        runId,
        nodeId: "U1.tests",
        role: "Ui.tests",
        writeScope: { tag: "Prefixes", prefixes: ["tests/u1.conformance.test.ts"] },
      });

      const cCode = h.registerChild("c-code", root.agent, codePrep.data!.name as string);
      const cTest = h.registerChild("c-test", root.agent, testPrep.data!.name as string);
      h.emit("subagent/start", { runId: "a1", id: cCode.agent.id, parentSessionId: root.agent.id, local: true });
      h.emit("subagent/start", { runId: "a2", id: cTest.agent.id, parentSessionId: root.agent.id, local: true });

      fs.mkdirSync(path.join(ws, "src"), { recursive: true });
      fs.mkdirSync(path.join(ws, "tests"), { recursive: true });
      fs.writeFileSync(path.join(ws, "src/u1.ts"), "export const u1 = 1;\n", "utf8");
      fs.writeFileSync(path.join(ws, "tests/u1.conformance.test.ts"), "export const t1 = true;\n", "utf8");

      const okMsg = [
        { type: "text" as const, text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ok\n---END---" },
      ];
      h.emit("subagent/end", {
        runId: "a1",
        id: cCode.agent.id,
        parentSessionId: root.agent.id,
        local: true,
        stopReason: "completed",
        lastAssistantMessage: okMsg,
      });
      h.emit("subagent/end", {
        runId: "a2",
        id: cTest.agent.id,
        parentSessionId: root.agent.id,
        local: true,
        stopReason: "completed",
        lastAssistantMessage: okMsg,
      });
      await h.transition(root.agent, {
        tag: "RecordWorkerResult",
        runId,
        attemptId: codePrep.data!.attemptId,
        status: "done",
      });
      await h.transition(root.agent, {
        tag: "RecordWorkerResult",
        runId,
        attemptId: testPrep.data!.attemptId,
        status: "done",
      });

      const gPrep = await h.transition(root.agent, {
        tag: "PrepareWorker",
        runId,
        nodeId: "U1.gate.beh",
        role: "GATE_BEH",
        unitId: "U1",
        epoch: 1,
        writeScope: { tag: "ReadOnly" },
      });
      const cGate = h.registerChild("c-gate", root.agent, gPrep.data!.name as string);
      h.emit("subagent/start", { runId: "a3", id: cGate.agent.id, parentSessionId: root.agent.id, local: true });
      h.emit("subagent/end", {
        runId: "a3",
        id: cGate.agent.id,
        parentSessionId: root.agent.id,
        local: true,
        stopReason: "completed",
        lastAssistantMessage: [
          {
            type: "text",
            text: '---RESULT---\nSTATUS: done\nOBSERVE: {"exitStatuses":[0],"diagnostics":[],"TEST_PASSED":1,"TEST_FAILED":0,"TEST_IGNORED":0,"REGRESSIONS":0,"LINT_WARNS":0,"RACE_DETECTED":0,"DEAD_COMMENTS":0,"LINT_SUPPRESSIONS":0}\nVERDICT: PASS\nSUMMARY: green\n---END---',
          },
        ],
      });
      assert.equal(
        (
          await h.transition(root.agent, {
            tag: "RecordGatePass",
            runId,
            unitId: "U1",
            gate: "GATE_BEH",
            epoch: 1,
            attemptId: gPrep.data!.attemptId,
          })
        ).ok,
        true
      );

      // RecordCommit fails while tree is dirty / HEAD unchanged
      assert.equal((await h.transition(root.agent, { tag: "RecordCommit", runId })).ok, false);

      execFileSync("git", ["add", "--", "src/u1.ts", "tests/u1.conformance.test.ts"], { cwd: ws });
      execFileSync("git", ["commit", "-q", "-m", "feat: u1"], { cwd: ws });
      assert.equal((await h.transition(root.agent, { tag: "RecordCommit", runId })).ok, true);

      const scratch = path.join(slotDir, "scratchs");
      fs.mkdirSync(scratch);
      const cleanup = (target: string) =>
        h.checkGuard({ name: "bash", arguments: { command: `rm -rf -- '${target}'` }, agent: root.agent });
      assert.ok(cleanup(".wave/git-slot"));
      assert.equal(cleanup(".wave/git-slot/scratchs"), undefined);
      await h.dispatchTurnStopping({ agent: root.agent, turn: 2, signal: h.sig });
      assert.match(JSON.stringify(root.steers), /git-slot\/scratchs/);
      assert.equal((await h.transition(root.agent, { tag: "CleanupCompleted", runId })).ok, false);
      fs.rmdirSync(scratch);
      assert.equal((await h.transition(root.agent, { tag: "CleanupCompleted", runId })).ok, true);
      assert.ok(fs.existsSync(path.join(slotDir, ".01.impl")));
    } finally {
      fs.rmSync(outsideFile, { force: true });
      await h.dispose();
    }
  });
});

test("Integration I6: UI remote HTTP endpoint enforces admission, owner-only access, sessionId validation, workspace isolation, and symlink safety", async () => {
  await withTempGitRepo("dsh-int-ui-a-", async (wsA) => {
    await withTempGitRepo("dsh-int-ui-b-", async (wsB) => {
      const slotA = seedHandoff(wsA, "ui-a");
      fs.mkdirSync(path.join(slotA, "designs"), { recursive: true });
      fs.writeFileSync(path.join(slotA, "designs", "core.md"), "# Core\n", "utf8");
      const secretFile = path.join(os.tmpdir(), `dsh-secret-${Date.now()}.md`);
      fs.writeFileSync(secretFile, "# Secret\n", "utf8");
      fs.symlinkSync(secretFile, path.join(slotA, "designs", "escape.md"));

      let peerMode: "owner" | "guest" | "unauth" = "owner";
      const h = await mountCordisHarness({
        ws: wsA,
        withUi: true,
        withConnection: true,
        admit: () => (peerMode === "unauth" ? { rejection: 401 } : { peer: { principal: { kind: peerMode } } }),
      });

      try {
        const rootA = h.registerRoot("sess-a", wsA);
        h.registerRoot("sess-b", wsB);
        await h.transition(rootA.agent, {
          tag: "StartImplUnit",
          slotDir: ".wave/ui-a",
          fileName: ".01.impl",
          unitId: "U1",
          verificationTier: "pbt_fuzz",
        });

        const route = h.httpRoutes.get("/api/software-engineer/snapshot")!;
        assert.ok(route);

        // 401 unauthenticated & 403 non-owner
        peerMode = "unauth";
        assert.equal(
          (await route(new Request("http://localhost/api/software-engineer/snapshot?sessionId=sess-a"))).status,
          401
        );
        peerMode = "guest";
        assert.equal(
          (await route(new Request("http://localhost/api/software-engineer/snapshot?sessionId=sess-a"))).status,
          403
        );
        peerMode = "owner";

        // 400 invalid sessionId
        assert.equal((await route(new Request("http://localhost/api/software-engineer/snapshot"))).status, 400);
        assert.equal(
          (await route(new Request(`http://localhost/api/software-engineer/snapshot?sessionId=${"a".repeat(513)}`)))
            .status,
          400
        );
        assert.equal(
          (await route(new Request("http://localhost/api/software-engineer/snapshot?sessionId=bad%00id"))).status,
          400
        );

        // 200 owner on sess-a: includes real core.md, omits symlinked escape.md, sets Cache-Control: no-store
        const resA = await route(new Request("http://localhost/api/software-engineer/snapshot?sessionId=sess-a"));
        assert.equal(resA.status, 200);
        assert.equal(resA.headers.get("cache-control"), "no-store");
        const bodyA = (await resA.json()) as {
          stateTag: string;
          readOnly?: boolean;
          artifacts: Array<{ path: string; exists: boolean }>;
        };
        assert.equal(bodyA.stateTag, "Impl");
        assert.equal(
          (h.ctx.get("workflowUiObserver") as WorkflowUiObserverService).readOnly,
          true,
          "WorkflowUiObserverService must declare readOnly: true"
        );
        const coreArt = bodyA.artifacts.find((a) => a.path === ".wave/ui-a/designs/core.md");
        assert.ok(coreArt && coreArt.exists === true, "real design file must be indexed with exists: true");
        assert.ok(
          !bodyA.artifacts.some((a) => a.path.includes("escape.md")),
          "symlinked design file must not be indexed"
        );

        // 200 owner on sess-b / unknown session: returns Idle with zero leakage from sess-a
        const resB = await route(new Request("http://localhost/api/software-engineer/snapshot?sessionId=sess-b"));
        assert.equal(resB.status, 200);
        const bodyB = (await resB.json()) as { stateTag: string; artifacts: unknown[]; handoffUnits: unknown[] };
        assert.equal(bodyB.stateTag, "Idle");
        assert.equal(bodyB.artifacts.length, 0);
        assert.equal(bodyB.handoffUnits.length, 0);
      } finally {
        fs.rmSync(secretFile, { force: true });
        await h.dispose();
      }
    });
  });
});

test("Integration I7: Cordis inject activation waits for tools/connection services and cleans up routes on disposal", async () => {
  await withTempGitRepo("dsh-int-inject-", async (ws) => {
    const h = await mountCordisHarness({ ws, withUi: true, withConnection: false, deferTools: true });
    assert.equal(h.tools.size, 0, "main plugin must wait for inject: ['tools'] before activating");
    assert.equal(h.httpRoutes.size, 0, "UI plugin must wait for inject: ['connection'] before registering HTTP route");

    h.provideTools();
    h.provideConnection();
    await new Promise((r) => setTimeout(r, 20));

    assert.ok(h.tools.has("workflow_transition"), "main plugin must activate once tools service arrives");
    const route = h.httpRoutes.get("/api/software-engineer/snapshot");
    assert.ok(route, "UI HTTP route must bind once connection service arrives");
    const res = await route(new Request("http://localhost/api/software-engineer/snapshot?sessionId=unknown"));
    assert.equal(res.status, 200);

    await h.dispose();
    assert.equal(h.tools.size, 0, "disposal must unregister tools");
    assert.equal(h.guards.length, 0, "disposal must unregister tool guards");
    assert.equal(h.httpRoutes.size, 0, "disposal must unregister UI HTTP route");
  });
});

test("Integration I8: SQLite-style fault injection — truncated journal crash, orphaned worker recovery, and concurrent GetRun coalescing", async () => {
  await withTempGitRepo("dsh-int-fault-", async (ws) => {
    seedHandoff(ws, "fault-slot");

    // 1. Start run, reserve worker, simulate abrupt crash (dispose without settling worker)
    const h1 = await mountCordisHarness({ ws });
    const root1 = h1.registerRoot("root-fault");
    const started = await h1.transition(root1.agent, {
      tag: "StartImplUnit",
      slotDir: ".wave/fault-slot",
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
    const attemptId = prep.data!.attemptId as string;
    await h1.dispose();

    // 2. Restart after crash: verify concurrent GetRun calls coalesce cleanly and orphaned worker can be cancelled
    const h2 = await mountCordisHarness({ ws });
    const root2 = h2.registerRoot("root-fault");
    const parallelReads = await Promise.all(
      Array.from({ length: 12 }, () => h2.transition(root2.agent, { tag: "GetRun" }))
    );
    assert.ok(
      parallelReads.every((r) => r.ok && r.data?.runId === runId && r.data?.stateTag === "Impl"),
      "12 concurrent GetRun calls must return consistent recovered state without races"
    );

    const cancelled = await h2.transition(root2.agent, {
      tag: "CancelWorker",
      runId,
      attemptId,
      reason: "orphan recovery after crash",
    });
    assert.equal(cancelled.ok, true, "orphaned worker from prior process must be cleanly cancellable after restart");
    await h2.dispose();

    // 3. Simulate mid-write power loss by truncating the latest journal frame to half its byte length
    const journalsRoot = path.join(ws, ".wave", ".dsh-workflows");
    const sessionDir = fs.readdirSync(journalsRoot)[0];
    assert.ok(sessionDir, "journal session directory must exist");
    const frameDir = path.join(journalsRoot, sessionDir);
    const frames = fs
      .readdirSync(frameDir)
      .filter((f) => !f.startsWith("."))
      .sort();
    assert.ok(frames.length > 0, "at least one journal frame must exist");
    const latestFrame = path.join(frameDir, frames.at(-1)!);
    const rawBytes = fs.readFileSync(latestFrame);
    assert.ok(rawBytes.length > 16);
    fs.writeFileSync(latestFrame, rawBytes.subarray(0, Math.floor(rawBytes.length / 2)));

    // 4. Restart on truncated journal: must fail closed (never silently reset to unrestricted Idle)
    const h3 = await mountCordisHarness({ ws });
    const root3 = h3.registerRoot("root-fault");
    const writeBlocked = h3.checkGuard({
      name: "write",
      arguments: { file_path: "src/u1.ts", content: "bypass" },
      agent: root3.agent,
    });
    assert.ok(writeBlocked, "truncated journal frame must fail closed and block unguarded writes");
    const guardRecovery = (agent: AgentLike, tag = "GetRun") =>
      h3.checkGuard({ name: "workflow_transition", arguments: { tag }, agent });
    assert.equal(guardRecovery(root3.agent), undefined);
    assert.ok(guardRecovery(h3.registerChild("child-fault", root3.agent, "child").agent));
    assert.ok(guardRecovery(root3.agent, "Reset"));
    const getAfterTruncate = await h3.transition(root3.agent, { tag: "GetRun" });
    assert.equal(
      getAfterTruncate.ok,
      false,
      "GetRun on truncated journal must fail closed rather than fabricating Idle"
    );
    fs.writeFileSync(latestFrame, rawBytes);
    assert.equal(guardRecovery(root3.agent), undefined);
    assert.equal((await h3.transition(root3.agent, { tag: "GetRun" })).data?.runId, runId);
    assert.equal(guardRecovery(root3.agent, "ReadGraph"), undefined);
    await h3.dispose();

    // 5. Valid-SHA256 checksum but structurally invalid state payload must also fail closed (exercises store.journal.js validator)
    const badSchemaPayload = JSON.stringify({
      schemaVersion: 1,
      runId,
      ownerSessionId: "root-fault",
      state: { tag: "Impl", slotDir: ".wave/fault-slot", verificationTier: "pbt_fuzz" },
      attempts: {},
    });
    const validHash = createHash("sha256").update(badSchemaPayload).digest("hex");
    fs.writeFileSync(latestFrame, `v1 ${validHash}\n${badSchemaPayload}`, "utf8");
    const h4 = await mountCordisHarness({ ws });
    const root4 = h4.registerRoot("root-fault");
    const getAfterBadSchema = await h4.transition(root4.agent, { tag: "GetRun" });
    assert.equal(getAfterBadSchema.ok, false, "valid-checksum frame with malformed Impl schema must fail closed");
    await h4.dispose();

    // 6. Systematic N-th simulated pre-link crash: N=1..5 orphaned .pending-<pid>-<uuid> files
    //    must be ignored on reload without corrupting committed journal frames.
    fs.writeFileSync(latestFrame, rawBytes);
    for (let n = 1; n <= 5; n++) {
      const orphan = path.join(frameDir, `.pending-${process.pid}-00000000-0000-4000-8000-00000000000${n}`);
      fs.writeFileSync(orphan, `v1 ${"0".repeat(64)}\n{"truncated":true`, "utf8");
    }
    const h5 = await mountCordisHarness({ ws });
    const root5 = h5.registerRoot("root-fault");
    const getAfterOrphans = await h5.transition(root5.agent, { tag: "GetRun" });
    assert.equal(
      getAfterOrphans.ok,
      true,
      "reload must cleanly ignore orphaned .pending-* files from simulated N-th crashes"
    );
    await h5.dispose();
  });
});

test("Integration I9: Real host anti-fabrication (forged RecordGatePass on FAIL verdict) & real OS symlink guard", async () => {
  await withTempGitRepo("dsh-int-sec-", async (ws) => {
    seedHandoff(ws, "sec-slot");
    const extTarget = path.join(os.tmpdir(), `dsh-symlink-ext-${Date.now()}.ts`);
    fs.writeFileSync(extTarget, "export const secret = 1;\n", "utf8");

    const h = await mountCordisHarness({ ws });
    try {
      const root = h.registerRoot("root-sec");
      const started = await h.transition(root.agent, {
        tag: "StartImplUnit",
        slotDir: ".wave/sec-slot",
        fileName: ".01.impl",
        unitId: "U1",
        verificationTier: "pbt_fuzz",
      });
      assert.equal(started.ok, true);
      const runId = started.data!.runId as string;

      // 1. Real filesystem symlink-segment oracle (host.git.js) blocks write through symlink
      const prepCode = await h.transition(root.agent, {
        tag: "PrepareWorker",
        runId,
        nodeId: "U1.code",
        role: "Ui.code",
        writeScope: { tag: "Prefixes", prefixes: ["src/u1.ts"] },
      });
      assert.equal(prepCode.ok, true);
      const childCode = h.registerChild("child-code", root.agent, prepCode.data!.name as string);
      fs.mkdirSync(path.join(ws, "src"), { recursive: true });
      fs.symlinkSync(extTarget, path.join(ws, "src", "u1.ts"));
      assert.ok(
        h.checkGuard({ name: "write", arguments: { file_path: "src/u1.ts", content: "pwn" }, agent: childCode.agent }),
        "real OS symlink inside allowed writeScope must be denied by FileSystemPathOracle"
      );
      // Replace symlink with real regular files so Ui.code and Ui.tests can settle before GATE_BEH
      fs.unlinkSync(path.join(ws, "src", "u1.ts"));
      fs.writeFileSync(path.join(ws, "src", "u1.ts"), "export const u1 = 1;\n", "utf8");
      fs.mkdirSync(path.join(ws, "tests"), { recursive: true });
      fs.writeFileSync(path.join(ws, "tests", "u1.conformance.test.ts"), "export const t1 = true;\n", "utf8");
      const okBlock = [
        { type: "text" as const, text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ok\n---END---" },
      ];
      h.emit("subagent/start", {
        runId: "s-code",
        id: childCode.agent.id,
        parentSessionId: root.agent.id,
        local: true,
      });
      h.emit("subagent/end", {
        runId: "s-code",
        id: childCode.agent.id,
        parentSessionId: root.agent.id,
        local: true,
        stopReason: "completed",
        lastAssistantMessage: okBlock,
      });
      assert.equal(
        (
          await h.transition(root.agent, {
            tag: "RecordWorkerResult",
            runId,
            attemptId: prepCode.data!.attemptId,
            status: "done",
          })
        ).ok,
        true
      );

      const prepTests = await h.transition(root.agent, {
        tag: "PrepareWorker",
        runId,
        nodeId: "U1.tests",
        role: "Ui.tests",
        writeScope: { tag: "Prefixes", prefixes: ["tests/u1.conformance.test.ts"] },
      });
      assert.equal(prepTests.ok, true);
      const childTests = h.registerChild("child-tests", root.agent, prepTests.data!.name as string);
      h.emit("subagent/start", {
        runId: "s-tests",
        id: childTests.agent.id,
        parentSessionId: root.agent.id,
        local: true,
      });
      h.emit("subagent/end", {
        runId: "s-tests",
        id: childTests.agent.id,
        parentSessionId: root.agent.id,
        local: true,
        stopReason: "completed",
        lastAssistantMessage: okBlock,
      });
      assert.equal(
        (
          await h.transition(root.agent, {
            tag: "RecordWorkerResult",
            runId,
            attemptId: prepTests.data!.attemptId,
            status: "done",
          })
        ).ok,
        true
      );

      // 2. Host anti-fabrication: RecordGatePass on a FAIL-verdict gate worker must be rejected
      const prepGate = await h.transition(root.agent, {
        tag: "PrepareWorker",
        runId,
        nodeId: "U1.beh",
        role: "GATE_BEH",
        unitId: "U1",
        epoch: 1,
        writeScope: { tag: "ReadOnly" },
      });
      assert.equal(prepGate.ok, true);
      const gateAttemptId = prepGate.data!.attemptId as string;
      const cGate = h.registerChild("child-gate-fail", root.agent, prepGate.data!.name as string);
      h.emit("subagent/start", { runId: "g-fail", id: cGate.agent.id, parentSessionId: root.agent.id, local: true });
      h.emit("subagent/end", {
        runId: "g-fail",
        id: cGate.agent.id,
        parentSessionId: root.agent.id,
        local: true,
        stopReason: "completed",
        lastAssistantMessage: [
          {
            type: "text",
            text: '---RESULT---\nSTATUS: failed\nOBSERVE: {"exitStatuses":[1],"TEST_PASSED":0,"TEST_FAILED":1}\nVERDICT: FAIL\nSUMMARY: test failed\nERROR_SIG: E_FAIL\n---END---',
          },
        ],
      });

      const forgedPass = await h.transition(root.agent, {
        tag: "RecordGatePass",
        runId,
        unitId: "U1",
        gate: "GATE_BEH",
        epoch: 1,
        attemptId: gateAttemptId,
      });
      assert.equal(forgedPass.ok, false, "RecordGatePass on a FAIL-verdict gate attempt must be rejected");
    } finally {
      fs.rmSync(extTarget, { force: true });
      await h.dispose();
    }
  });
});

test("Idle CONTEXT, EXECUTE, IMPL, and MIGRATION_MAP turns enforce pre-activation boundaries without blocking ordinary assistance", async () => {
  await withTempGitRepo("dsh-int-idle-commands-", async (ws) => {
    const h = await mountCordisHarness({ ws, config: { worktreeStage: "trigger" } });
    try {
      const root = h.registerRoot("root-context-turn");
      const sel = { provider: "openai", model: "gpt-5.4", reasoningEffort: "high" };

      // Turn 1, Step 0: user explicitly runs CONTEXT
      await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          {
            id: "m1",
            role: "user",
            content: [{ type: "text", text: "CONTEXT auth-fix fix login timeout" }],
            source: { kind: "user" },
          },
        ],
        turn: 1,
        step: 0,
        signal: h.sig,
        modelSelection: sel,
      });

      const validAuthContext =
        [
          "# Context: auth-fix",
          "",
          "## Problem, Goals & Constraints",
          "Fix login timeout without changing public token expiry semantics.",
          "",
          "## Domains",
          "",
          "### Domain: Auth",
          "#### Object: Session",
          "- **State**: `Anonymous`, `Active`, `Expired`",
          "- **Behaviour**:",
          "  ```text",
          "  [Auth.Session] In: Login -> Anonymous -> Active",
          "  ```",
          "- **Side Effects**: none",
        ].join("\n") + "\n";
      // Allowed during CONTEXT turn: mkdir .wave/<slug>, valid structured .wave/<slug>/.context, read-only GetRun
      assert.equal(
        h.checkGuard({ name: "bash", arguments: { command: "mkdir -p .wave/auth-fix" }, agent: root.agent }),
        undefined
      );
      assert.equal(
        h.checkGuard({
          name: "write",
          arguments: { file_path: ".wave/auth-fix/.context", content: validAuthContext },
          agent: root.agent,
        }),
        undefined
      );
      assert.equal(
        h.checkGuard({ name: "workflow_transition", arguments: { tag: "GetRun" }, agent: root.agent }),
        undefined
      );

      // Denied during CONTEXT turn: StartPipeline, StartImplUnit, subagents, repo writes, mutating shell
      assert.match(
        h.checkGuard({
          name: "workflow_transition",
          arguments: { tag: "StartPipeline", slotDir: ".wave/auth-fix", verificationTier: "pbt_fuzz" },
          agent: root.agent,
        })?.reason ?? "",
        /CONTEXT only prepares \.wave\/<slot>\/\.context/
      );
      assert.match(
        h.checkGuard({
          name: "workflow_transition",
          arguments: { tag: "StartImplUnit", slotDir: ".wave/auth-fix", fileName: ".01.impl", unitId: "U1" },
          agent: root.agent,
        })?.reason ?? "",
        /CONTEXT only prepares \.wave\/<slot>\/\.context/
      );
      for (const tool of ["subagent", "subagent_fork", "workflow", "run_code"]) {
        assert.match(
          h.checkGuard({ name: tool, arguments: {}, agent: root.agent })?.reason ?? "",
          /CONTEXT only prepares \.wave\/<slot>\/\.context directly/
        );
      }
      assert.match(
        h.checkGuard({
          name: "write",
          arguments: { file_path: "src/app.ts", content: "export const x = 1;\n" },
          agent: root.agent,
        })?.reason ?? "",
        /only writes \.wave\/<slot>\/\.context/
      );
      assert.match(
        h.checkGuard({ name: "bash", arguments: { command: "git add ." }, agent: root.agent })?.reason ?? "",
        /read-only outside \.wave\/<slot>\/\.context/
      );

      // Turn 1, Step 1 (continuation step with no new user messages): boundary persists
      await h.dispatchPreStep({
        agent: root.agent,
        messages: [],
        turn: 1,
        step: 1,
        signal: h.sig,
        modelSelection: sel,
      });
      assert.ok(
        h.checkGuard({
          name: "workflow_transition",
          arguments: { tag: "StartPipeline", slotDir: ".wave/auth-fix", verificationTier: "pbt_fuzz" },
          agent: root.agent,
        })
      );
      assert.ok(
        h.checkGuard({ name: "write", arguments: { file_path: "src/app.ts", content: "x" }, agent: root.agent })
      );

      // End Turn 1 -> boundary clears
      await h.dispatchTurnStopping({ agent: root.agent, turn: 1, signal: h.sig });

      // Turn 2: ordinary lowercase message starting with "context" does not trigger CONTEXT lock
      await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          {
            id: "m2",
            role: "user",
            content: [{ type: "text", text: "context window looks fine, edit src/app.ts" }],
            source: { kind: "user" },
          },
        ],
        turn: 2,
        step: 0,
        signal: h.sig,
        modelSelection: sel,
      });
      assert.equal(
        h.checkGuard({
          name: "write",
          arguments: { file_path: "src/app.ts", content: "export const x = 1;\n" },
          agent: root.agent,
        }),
        undefined
      );

      // Turn 3: explicit EXECUTE allows StartPipeline, denies writes/subagents/other starts before activation
      await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          { id: "m3", role: "user", content: [{ type: "text", text: "EXECUTE auth-fix" }], source: { kind: "user" } },
        ],
        turn: 3,
        step: 0,
        signal: h.sig,
        modelSelection: sel,
      });
      assert.equal(
        h.checkGuard({
          name: "workflow_transition",
          arguments: { tag: "StartPipeline", slotDir: ".wave/auth-fix", verificationTier: "pbt_fuzz" },
          agent: root.agent,
        }),
        undefined
      );
      assert.match(
        h.checkGuard({
          name: "write",
          arguments: { file_path: "src/app.ts", content: "export const x = 1;\n" },
          agent: root.agent,
        })?.reason ?? "",
        /EXECUTE must activate the workflow via StartPipeline/
      );
      assert.match(
        h.checkGuard({ name: "subagent", arguments: {}, agent: root.agent })?.reason ?? "",
        /EXECUTE must call StartPipeline first/
      );
      assert.match(
        h.checkGuard({ name: "bash", arguments: { command: "git add ." }, agent: root.agent })?.reason ?? "",
        /read-only outside/
      );

      // Turn 4: explicit IMPL in trigger stage allows ordinary edits, denies StartPipeline/StartImplUnit
      await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          { id: "m4", role: "user", content: [{ type: "text", text: "IMPL auth-fix" }], source: { kind: "user" } },
        ],
        turn: 4,
        step: 0,
        signal: h.sig,
        modelSelection: sel,
      });
      assert.equal(
        h.checkGuard({
          name: "write",
          arguments: { file_path: "src/app.ts", content: "export const x = 1;\n" },
          agent: root.agent,
        }),
        undefined
      );
      assert.match(
        h.checkGuard({
          name: "workflow_transition",
          arguments: { tag: "StartPipeline", slotDir: ".wave/auth-fix", verificationTier: "pbt_fuzz" },
          agent: root.agent,
        })?.reason ?? "",
        /treats IMPL as ordinary implementation/
      );
    } finally {
      await h.dispose();
    }

    // Managed W5 IMPL and MIGRATION_MAP in worktreeStage: "all"
    const hAll = await mountCordisHarness({ ws, config: { worktreeStage: "all" } });
    try {
      const root = hAll.registerRoot("root-all-stage");
      const sel = { provider: "openai", model: "gpt-5.4", reasoningEffort: "high" };

      await hAll.dispatchPreStep({
        agent: root.agent,
        messages: [
          { id: "a1", role: "user", content: [{ type: "text", text: "IMPL auth-fix" }], source: { kind: "user" } },
        ],
        turn: 1,
        step: 0,
        signal: hAll.sig,
        modelSelection: sel,
      });
      assert.equal(
        hAll.checkGuard({
          name: "workflow_transition",
          arguments: { tag: "StartImplUnit", slotDir: ".wave/auth-fix", fileName: ".01.impl", unitId: "U1" },
          agent: root.agent,
        }),
        undefined
      );
      assert.match(
        hAll.checkGuard({
          name: "workflow_transition",
          arguments: { tag: "StartPipeline", slotDir: ".wave/auth-fix", verificationTier: "pbt_fuzz" },
          agent: root.agent,
        })?.reason ?? "",
        /IMPL must activate the workflow via StartImplUnit/
      );
      assert.match(
        hAll.checkGuard({
          name: "write",
          arguments: { file_path: "src/app.ts", content: "export const x = 1;\n" },
          agent: root.agent,
        })?.reason ?? "",
        /IMPL must activate the workflow via StartImplUnit/
      );
      assert.match(
        hAll.checkGuard({ name: "subagent", arguments: {}, agent: root.agent })?.reason ?? "",
        /IMPL must call StartImplUnit first/
      );

      await hAll.dispatchPreStep({
        agent: root.agent,
        messages: [
          {
            id: "a2",
            role: "user",
            content: [{ type: "text", text: "MIGRATION_MAP: move a -> b" }],
            source: { kind: "user" },
          },
        ],
        turn: 2,
        step: 0,
        signal: hAll.sig,
        modelSelection: sel,
      });
      assert.equal(
        hAll.checkGuard({
          name: "workflow_transition",
          arguments: {
            tag: "StartMigration",
            slotDir: ".wave/auth-fix",
            allowedTargets: ["src/a.ts"],
            targetsToDelete: [],
          },
          agent: root.agent,
        }),
        undefined
      );
      assert.match(
        hAll.checkGuard({
          name: "workflow_transition",
          arguments: { tag: "StartImplUnit", slotDir: ".wave/auth-fix", fileName: ".01.impl", unitId: "U1" },
          agent: root.agent,
        })?.reason ?? "",
        /MIGRATION_MAP must activate the workflow via StartMigration/
      );
      assert.match(
        hAll.checkGuard({ name: "write", arguments: { file_path: "src/a.ts", content: "x" }, agent: root.agent })
          ?.reason ?? "",
        /MIGRATION_MAP must activate the workflow via StartMigration/
      );
    } finally {
      await hAll.dispose();
    }
  });
});

test("CONTEXT turns inject a turn-scoped directive and block agy_tool writes, execs, and subagents outside .wave/<slug>/.context", async () => {
  await withTempGitRepo("dsh-int-agy-context-", async (ws) => {
    const h = await mountCordisHarness({ ws, config: { worktreeStage: "trigger" } });
    try {
      const root = h.registerRoot("root-agy-context");
      const sel = { provider: "antigravity", model: "gemini-4-neon", reasoningEffort: "medium" };

      const preStep1 = await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          {
            id: "sys-1",
            role: "user",
            content: [{ type: "text", text: "<system-reminder>\nWorkspace info\n</system-reminder>" }],
            source: { kind: "system-reminder" },
          },
          {
            id: "time-1",
            role: "user",
            content: [{ type: "text", text: "Time sampled: 2026-12-18" }],
            source: { kind: "time-context" },
          },
          {
            id: "u1",
            role: "user",
            content: [
              { type: "text", text: "CONTEXT \n## DOMAIN\nLinux 802.11 telemetry\n## DELIVERABLES\nWorking CLI" },
            ],
            source: { kind: "user" },
          },
        ],
        turn: 1,
        step: 1,
        signal: h.sig,
        modelSelection: sel,
      });
      assert.equal(preStep1.kind, "enter");
      const injected = preStep1.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(injected.length, 1);
      const directiveText = typeof injected[0]?.content[0]?.text === "string" ? injected[0].content[0].text : "";
      assert.match(
        directiveText,
        /ONLY permitted output in this turn is creating or updating `\.wave\/<slug>\/\.context`/
      );

      // Second step in the same turn does not duplicate the injected directive
      const preStep2 = await h.dispatchPreStep({
        agent: root.agent,
        messages: preStep1.messages ?? [],
        turn: 1,
        step: 2,
        signal: h.sig,
        modelSelection: sel,
      });
      assert.equal(preStep2.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard").length, 1);

      // agy_tool write_file outside .wave/<slug>/.context is denied
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: { tool: "write_file", input: { Path: "Makefile", Content: "all:\n" } },
          agent: root.agent,
        })?.reason ?? "",
        /only writes \.wave\/<slot>\/\.context/
      );
      // agy_tool run_command building code is denied
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: { tool: "run_command", input: { CommandLine: "odin build src -out:wifi-scan" } },
          agent: root.agent,
        })?.reason ?? "",
        /Worktree stage 'context'|read-only/i
      );
      // agy_tool invoke_subagent is denied
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: { tool: "invoke_subagent", input: { TypeName: "self", Role: "Builder", Prompt: "build" } },
          agent: root.agent,
        })?.reason ?? "",
        /CONTEXT only prepares \.wave\/<slot>\/\.context directly/
      );
      // Unexpected section or incomplete .context is denied
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "write_file",
            input: { Path: ".wave/wifi-scan/.context", Content: "## DOMAIN\nLinux 802.11 telemetry\n" },
          },
          agent: root.agent,
        })?.reason ?? "",
        /Invalid \.context format: unexpected top-level section/
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "write_file",
            input: { Path: ".wave/wifi-scan/.context", Content: "CURRENT_NAME: wifi-scan\n" },
          },
          agent: root.agent,
        })?.reason ?? "",
        /Invalid \.context format: missing required section\(s\)/
      );
      // agy_tool write_file to .wave/wifi-scan/.context with valid 2-section DDD + prose format is allowed
      const validWifiContext =
        [
          "# Context: wifi-scan",
          "",
          "## Problem, Goals & Constraints",
          "Linux 802.11 MAC/PHY telemetry acquisition and dual-hop latency probing.",
          "- Goal: sample station counters and IPv4 dual-hop latency without classification logic.",
          "- Constraint: CLOCK_MONOTONIC for all RTTs/ticks.",
          "",
          "## Domains",
          "",
          "### Domain: Rf",
          "Radio frequency telemetry acquisition boundary.",
          "",
          "#### Object: RfSampler",
          "- **State**: `Idle`, `Sampled`",
          "- **Behaviour**:",
          "  ```text",
          "  [Rf.RfSampler] In: Tick -> Idle -> Sampled",
          "  ```",
          "- **Side Effects**:",
          "  ```text",
          "  [Rf.RfSampler]",
          "    → Fx: ReadNl80211Counters -> nl80211Port -> [Rf.RfSampler] In: SampleReady",
          "  ```",
        ].join("\n") + "\n";
      assert.equal(
        h.checkGuard({
          name: "agy_tool",
          arguments: { tool: "write_file", input: { Path: ".wave/wifi-scan/.context", Content: validWifiContext } },
          agent: root.agent,
        }),
        undefined
      );
      // Overwriting an existing .context with invalid content is still denied
      fs.mkdirSync(path.join(ws, ".wave", "wifi-scan"), { recursive: true });
      fs.writeFileSync(path.join(ws, ".wave", "wifi-scan", ".context"), validWifiContext, "utf8");
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "write_file",
            input: { Path: ".wave/wifi-scan/.context", Content: "## Problem, Goals & Constraints\n\n## Domains\n" },
          },
          agent: root.agent,
        })?.reason ?? "",
        /'## Problem, Goals & Constraints' cannot be empty/
      );
      // Enterprise OOP wrapper names are rejected
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "write_file",
            input: {
              Path: ".wave/wifi-scan/.context",
              Content: validWifiContext.replace("#### Object: RfSampler", "#### Object: RfSamplerService"),
            },
          },
          agent: root.agent,
        })?.reason ?? "",
        /use real DDD domain concepts, not enterprise OOP\/infra wrappers/
      );
      // Domain object missing required facets is rejected
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "write_file",
            input: {
              Path: ".wave/wifi-scan/.context",
              Content: [
                "# Context: wifi-scan",
                "## Problem, Goals & Constraints",
                "Telemetry notes.",
                "## Domains",
                "### Domain: Rf",
                "#### Object: RfSampler",
                "- **State**: `Idle`",
              ].join("\n"),
            },
          },
          agent: root.agent,
        })?.reason ?? "",
        /missing facet\(s\): Behaviour, Side Effects/
      );

      // Partial edit_file on .context allows normal prose/object edits but blocks OOP wrappers & mermaid
      assert.equal(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "edit_file",
            input: { Path: ".wave/wifi-scan/.context", Target: "Telemetry", Replacement: "RF telemetry" },
          },
          agent: root.agent,
        }),
        undefined
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "edit_file",
            input: {
              Path: ".wave/wifi-scan/.context",
              Target: "RfSampler",
              Replacement: "#### Object: RfSamplerService",
            },
          },
          agent: root.agent,
        })?.reason ?? "",
        /use real DDD domain concepts, not enterprise OOP\/infra wrappers/
      );

      // EXECUTE turn: injects directive and blocks agy_tool write/build/subagent before StartPipeline
      const execStep = await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          {
            id: "u2",
            role: "user",
            content: [{ type: "text", text: "EXECUTE wifi-scan\n## DELIVERABLES\nWorking CLI" }],
            source: { kind: "user" },
          },
        ],
        turn: 2,
        step: 1,
        signal: h.sig,
        modelSelection: sel,
      });
      const execInjected = execStep.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(execInjected.length, 1);
      assert.match(
        typeof execInjected[0]?.content[0]?.text === "string" ? execInjected[0].content[0].text : "",
        /StartPipeline/
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: { tool: "write_file", input: { Path: "src/main.odin", Content: "package main\n" } },
          agent: root.agent,
        })?.reason ?? "",
        /EXECUTE must activate the workflow via StartPipeline/
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: { tool: "run_command", input: { CommandLine: "make" } },
          agent: root.agent,
        })?.reason ?? "",
        /read-only/i
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: { tool: "invoke_subagent", input: { TypeName: "self", Role: "Builder", Prompt: "build" } },
          agent: root.agent,
        })?.reason ?? "",
        /EXECUTE must call StartPipeline first/
      );

      // Active Pipeline: injects Coordinator directive and blocks agy_tool write/unreserved subagent
      const started = await h.transition(root.agent, {
        tag: "StartPipeline",
        slotDir: ".wave/wifi-scan",
        verificationTier: "pbt_fuzz",
      });
      assert.equal(started.ok, true);
      const activeStep = await h.dispatchPreStep({
        agent: root.agent,
        messages: [{ id: "u3", role: "user", content: [{ type: "text", text: "continue" }], source: { kind: "user" } }],
        turn: 3,
        step: 1,
        signal: h.sig,
        modelSelection: sel,
      });
      const activeInjected = activeStep.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(activeInjected.length, 1);
      assert.match(
        typeof activeInjected[0]?.content[0]?.text === "string" ? activeInjected[0].content[0].text : "",
        /active Pipeline Coordinator/
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: { tool: "invoke_subagent", input: { TypeName: "self", Role: "Builder", Prompt: "build" } },
          agent: root.agent,
        })?.reason ?? "",
        /Use reserved native worker attempts/
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: { tool: "write_file", input: { Path: "src/main.odin", Content: "package main\n" } },
          agent: root.agent,
        })?.reason ?? "",
        /WRITE_SCOPE violation/
      );
    } finally {
      await h.dispose();
    }

    // IMPL and MIGRATION_MAP in worktreeStage: "all" also inject directives and block agy_tool before activation
    const hAll = await mountCordisHarness({ ws, config: { worktreeStage: "all" } });
    try {
      const root = hAll.registerRoot("root-agy-all");
      const sel = { provider: "antigravity", model: "gemini-4-neon", reasoningEffort: "medium" };

      const implStep = await hAll.dispatchPreStep({
        agent: root.agent,
        messages: [
          { id: "u4", role: "user", content: [{ type: "text", text: "IMPL wifi-scan" }], source: { kind: "user" } },
        ],
        turn: 1,
        step: 1,
        signal: hAll.sig,
        modelSelection: sel,
      });
      const implInjected = implStep.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(implInjected.length, 1);
      assert.match(
        typeof implInjected[0]?.content[0]?.text === "string" ? implInjected[0].content[0].text : "",
        /StartImplUnit/
      );
      assert.match(
        hAll.checkGuard({
          name: "agy_tool",
          arguments: { tool: "edit_file", input: { Path: "src/main.odin", Target: "a", Replacement: "b" } },
          agent: root.agent,
        })?.reason ?? "",
        /IMPL must activate the workflow via StartImplUnit/
      );

      const migStep = await hAll.dispatchPreStep({
        agent: root.agent,
        messages: [
          {
            id: "u5",
            role: "user",
            content: [{ type: "text", text: "MIGRATION_MAP: move a -> b" }],
            source: { kind: "user" },
          },
        ],
        turn: 2,
        step: 1,
        signal: hAll.sig,
        modelSelection: sel,
      });
      const migInjected = migStep.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(migInjected.length, 1);
      assert.match(
        typeof migInjected[0]?.content[0]?.text === "string" ? migInjected[0].content[0].text : "",
        /StartMigration/
      );
      assert.match(
        hAll.checkGuard({
          name: "agy_tool",
          arguments: { tool: "delete_file", input: { Path: "src/old.odin" } },
          agent: root.agent,
        })?.reason ?? "",
        /MIGRATION_MAP must activate the workflow via StartMigration/
      );
    } finally {
      await hAll.dispose();
    }
  });
});

test("greenfield StartPipeline checks .wave/ gitignore before clean-worktree check and works with .git/info/exclude", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-int-greenfield-"));
  try {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    fs.mkdirSync(path.join(dir, ".wave", "wifi-profiler"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".wave", "wifi-profiler", ".context"), "CURRENT_NAME: wifi-profiler\n", "utf8");

    const h = await mountCordisHarness({ ws: dir, config: { worktreeStage: "all" } });
    try {
      const root = h.registerRoot("root-greenfield");
      const blocked = await h.transition(root.agent, {
        tag: "StartPipeline",
        slotDir: ".wave/wifi-profiler",
        verificationTier: "pbt_fuzz",
      });
      assert.equal(blocked.ok, false);
      assert.match(String(blocked.summary ?? ""), /Configure Git to ignore \.wave\//);
      assert.match(String(blocked.summary ?? ""), /\.git\/info\/exclude/);

      // Excluding .wave/ via .git/info/exclude keeps a 0-commit greenfield repo clean
      fs.writeFileSync(path.join(dir, ".git", "info", "exclude"), ".wave/\n", "utf8");
      const started = await h.transition(root.agent, {
        tag: "StartPipeline",
        slotDir: ".wave/wifi-profiler",
        verificationTier: "pbt_fuzz",
      });
      assert.equal(started.ok, true);
    } finally {
      await h.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("StartPipeline immediately injects active Coordinator directive on tool-result step 2 and steers if agent tries to stop", async () => {
  await withTempGitRepo("dsh-int-no-wait-", async (ws) => {
    const h = await mountCordisHarness({ ws, config: { worktreeStage: "all" } });
    try {
      const root = h.registerRoot("root-no-wait");
      const sel = { provider: "antigravity", model: "gemini-4-neon", reasoningEffort: "medium" };

      // Turn 1 Step 1 (Idle): EXECUTE directive must never instruct stopping to wait
      const step1 = await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          { id: "u1", role: "user", content: [{ type: "text", text: "EXECUTE demo" }], source: { kind: "user" } },
        ],
        turn: 1,
        step: 1,
        signal: h.sig,
        modelSelection: sel,
      });
      const step1Notice = step1.messages?.find((m) => m.source?.kind === "dsh-software-engineer-guard");
      assert.ok(step1Notice);
      const step1Text = typeof step1Notice.content[0]?.text === "string" ? step1Notice.content[0].text : "";
      assert.doesNotMatch(step1Text, /stop and wait for active Coordinator instructions/i);
      assert.match(step1Text, /continue immediately/i);

      // StartPipeline returns immediate continuation summary
      const started = await h.transition(root.agent, {
        tag: "StartPipeline",
        slotDir: ".wave/demo",
        verificationTier: "pbt_fuzz",
      });
      assert.equal(started.ok, true);
      assert.match(String(started.summary ?? ""), /Continue immediately as the active Coordinator/i);

      // Turn 1 Step 2 (tool-result continuation, messages: []): injects active Pipeline Coordinator directive immediately
      const step2 = await h.dispatchPreStep({
        agent: root.agent,
        messages: [],
        turn: 1,
        step: 2,
        signal: h.sig,
        modelSelection: sel,
      });
      const step2Notices = step2.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(step2Notices.length, 1);
      assert.match(
        typeof step2Notices[0]?.content[0]?.text === "string" ? step2Notices[0].content[0].text : "",
        /active Pipeline Coordinator/
      );

      // Turn 1 Step 3: does not duplicate directive within same turn
      const step3 = await h.dispatchPreStep({
        agent: root.agent,
        messages: [],
        turn: 1,
        step: 3,
        signal: h.sig,
        modelSelection: sel,
      });
      assert.equal(step3.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard").length ?? 0, 0);

      // If agent mistakenly tries to stop right after activation, turn-stopping steers once to continue
      await h.dispatchTurnStopping({ agent: root.agent, turn: 1, signal: h.sig });
      assert.equal(root.steers.length, 1);
      assert.match(
        typeof root.steers[0]?.content[0]?.text === "string" ? root.steers[0].content[0].text : "",
        /Continue immediately as the active Pipeline Coordinator/i
      );
    } finally {
      await h.dispose();
    }
  });
});

test("Multi-session ResumeRun chains across arbitrary new sessions, cancels stale workers, enforces worktreeStage, and clears on Reset", async () => {
  await withTempGitRepo("dsh-int-resume-", async (ws) => {
    const h = await mountCordisHarness({ ws, config: { worktreeStage: "all" } });
    const s1 = h.registerRoot("session-1");
    const s2 = h.registerRoot("session-2");
    const s3 = h.registerRoot("session-3");
    const s4 = h.registerRoot("session-4");
    const slotDir = ".wave/chain";

    try {
      // Session 1 starts pipeline, configures Ci, reserves C1, and abandons mid-band
      const start1 = await h.transition(s1.agent, {
        tag: "StartPipeline",
        slotDir,
        verificationTier: "pbt_fuzz",
      });
      assert.equal(start1.ok, true, start1.summary);
      const runId = start1.data!.runId as string;

      const cfg = await h.transition(s1.agent, {
        tag: "ConfigureBand",
        runId,
        band: "Ci",
        nodes: [{ nodeId: "C1", role: "W0.Ci", dependsOn: [] }],
      });
      assert.equal(cfg.ok, true, cfg.summary);

      const prep1 = await h.transition(s1.agent, {
        tag: "PrepareWorker",
        runId,
        nodeId: "C1",
        role: "W0.Ci",
        writeScope: { tag: "Prefixes", prefixes: [`${slotDir}/scratchs/c1_core.md`] },
      });
      assert.equal(prep1.ok, true, prep1.summary);
      const staleAttemptId = prep1.data!.attemptId as string;

      // Fresh Session 2 discovers resumable slot via GetRun()
      const idle2 = await h.transition(s2.agent, { tag: "GetRun" });
      assert.equal(idle2.ok, true);
      assert.equal(idle2.data!.stateTag, "Idle");
      const resumable = idle2.data!.resumableSlots as Array<{
        slotDir: string;
        runId: string;
        stateTag: string;
        wave?: number;
      }>;
      assert.ok(
        Array.isArray(resumable) && resumable.some((r) => r.slotDir === slotDir && r.runId === runId && r.wave === 0)
      );

      // RESUME idle command enforces ResumeRun before writes/spawns
      await h.dispatchPreStep({
        agent: s2.agent,
        messages: [
          { id: "r1", role: "user", content: [{ type: "text", text: "RESUME chain" }], source: { kind: "user" } },
        ],
        turn: 1,
        step: 1,
        signal: h.sig,
        modelSelection: { provider: "openai", model: "gpt-5.4", reasoningEffort: "medium" },
      });
      assert.ok(
        h.checkGuard({ name: "write", arguments: { file_path: "src/a.ts", content: "x" }, agent: s2.agent }),
        "RESUME turn must block writes before ResumeRun"
      );

      // Session 2 resumes the slot; stale in-flight C1 from Session 1 is cancelled
      const res2 = await h.transition(s2.agent, { tag: "ResumeRun", slotDir });
      assert.equal(res2.ok, true, res2.summary);
      assert.equal(res2.data!.runId, runId);
      assert.equal(res2.data!.stateTag, "Pipeline");
      assert.equal(res2.data!.wave, 0);
      const attempts2 = res2.data!.attempts as Array<{ attemptId: string; status: string; outcome?: string }>;
      const staleAttempt = attempts2.find((a) => a.attemptId === staleAttemptId);
      assert.equal(staleAttempt?.status, "cancelled");
      assert.equal(staleAttempt?.outcome, "session-handoff");

      // Session 2 completes C1 and CompleteBand(Ci)
      const prep2 = await h.transition(s2.agent, {
        tag: "PrepareWorker",
        runId,
        nodeId: "C1",
        role: "W0.Ci",
        writeScope: { tag: "Prefixes", prefixes: [`${slotDir}/scratchs/c1_core.md`] },
      });
      assert.equal(prep2.ok, true, prep2.summary);
      const c1Path = path.join(ws, slotDir, "scratchs", "c1_core.md");
      fs.mkdirSync(path.dirname(c1Path), { recursive: true });
      fs.writeFileSync(c1Path, "# C1\n", "utf8");
      const child2 = h.registerChild("c1-s2", s2.agent, prep2.data!.name as string);
      h.emit("subagent/start", { runId: "a2", id: child2.agent.id, parentSessionId: s2.agent.id, local: true });
      h.emit("subagent/end", {
        runId: "a2",
        id: child2.agent.id,
        parentSessionId: s2.agent.id,
        local: true,
        stopReason: "completed",
        lastAssistantMessage: [
          {
            type: "text",
            text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: context gathered\n---END---",
          },
        ],
      });
      assert.equal(
        (
          await h.transition(s2.agent, {
            tag: "RecordWorkerResult",
            runId,
            attemptId: prep2.data!.attemptId,
            status: "done",
          })
        ).ok,
        true
      );
      assert.equal((await h.transition(s2.agent, { tag: "CompleteBand", runId, band: "Ci" })).ok, true);

      // Fresh Session 3 resumes from Session 2's latest state (with Ci already completed!)
      const res3 = await h.transition(s3.agent, { tag: "ResumeRun", slotDir });
      assert.equal(res3.ok, true, res3.summary);
      assert.equal(res3.data!.runId, runId);
      const bands3 = (res3.data!.bands as Record<string, { completed?: boolean }>) ?? {};
      assert.equal(bands3.Ci?.completed, true);

      // Worktree stage enforcement: an 'impl' stage host refuses to resume a Pipeline run
      const hImpl = await mountCordisHarness({ ws, config: { worktreeStage: "impl" } });
      try {
        const sImpl = hImpl.registerRoot("session-impl");
        const denied = await hImpl.transition(sImpl.agent, { tag: "ResumeRun", slotDir });
        assert.equal(denied.ok, false);
        assert.match(String(denied.summary ?? ""), /cannot resume a W0-W4 pipeline run/i);
      } finally {
        await hImpl.dispose();
      }

      // Session 3 resets the run -> Session 4 sees no resumable slot and ResumeRun denies
      assert.equal((await h.transition(s3.agent, { tag: "Reset", runId })).ok, true);
      const idle4 = await h.transition(s4.agent, { tag: "GetRun" });
      assert.equal(idle4.data!.resumableSlots, undefined);
      const deny4 = await h.transition(s4.agent, { tag: "ResumeRun", slotDir });
      assert.equal(deny4.ok, false);
    } finally {
      await h.dispose();
    }
  });
});

test("ReadHandoff output.render emits compact unescaped plain text for both unit slices and index pages", async () => {
  await withTempGitRepo("dsh-int-compact-handoff-", async (ws) => {
    seedHandoff(ws, "compact", ".01.impl", 2);
    const h = await mountCordisHarness({ ws, config: {} });
    const root = h.registerRoot("reader");
    const tool = h.tools.get("workflow_transition")!;

    try {
      const unitArgs = { tag: "ReadHandoff", slotDir: ".wave/compact", fileName: ".01.impl", unitId: "U1" };
      const unitResult = await h.transition(root.agent, unitArgs);
      assert.equal(unitResult.ok, true, unitResult.summary);
      const unitRendered = tool.output!.render(unitArgs, unitResult as never);
      const unitText = String(unitRendered[0]!.text ?? "");
      assert.match(unitText, /^HANDOFF: \.01\.impl \| UNIT: U1 /);
      assert.match(unitText, /## Code \(writePaths:/);
      assert.match(unitText, /## Tests \(writePaths:/);
      assert.ok(
        unitText.length < JSON.stringify(unitResult).length,
        `compact unit text (${unitText.length}) must be smaller than raw JSON (${JSON.stringify(unitResult).length})`
      );

      const indexArgs = { tag: "ReadHandoff", slotDir: ".wave/compact", fileName: ".01.impl", offset: 0, limit: 10 };
      const indexResult = await h.transition(root.agent, indexArgs);
      assert.equal(indexResult.ok, true, indexResult.summary);
      const indexRendered = tool.output!.render(indexArgs, indexResult as never);
      const indexText = String(indexRendered[0]!.text ?? "");
      assert.match(indexText, /^HANDOFF INDEX: \.01\.impl \(seq 1, showing 1-2 of 2\)/);
      assert.match(indexText, /- U1 \(/);
      assert.match(indexText, /- U2 \(/);
      assert.ok(
        indexText.length < JSON.stringify(indexResult).length,
        `compact index text (${indexText.length}) must be smaller than raw JSON (${JSON.stringify(indexResult).length})`
      );
    } finally {
      await h.dispose();
    }
  });
});
