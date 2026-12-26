import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentLike } from "../../packages/dsh-software-engineer/src/host.types.js";
import type { WorkflowUiObserver } from "../../packages/dsh-software-engineer-ui/src/index.js";
import { mountCordisHarness, withTempGitRepo } from "./dsl.cordis.js";
import { seedHandoff } from "./dsl.workflow.js";

test("Default planning releases documents for independent sessions without activating implementation", async () => {
  await withTempGitRepo("dsh-int-preview-", async (ws) => {
    seedHandoff(ws, "shared", ".01.impl", 1);
    const h = await mountCordisHarness({ ws, config: {} });
    const owner = h.registerRoot("planner");
    const next = h.registerRoot("next");
    const slotDir = ".wave/shared";
    const read = { tag: "ReadHandoff", slotDir, fileName: ".01.impl", unitId: "U1" };
    try {
      const started = await h.transition(owner.agent, {
        tag: "StartPipeline",
        slotDir,
        verificationTier: "pbt_fuzz",
      });
      assert.equal(started.data?.worktreeStage, "trigger");
      assert.equal((await h.transition(next.agent, read)).ok, true);
      const concurrent = await h.transition(next.agent, {
        tag: "StartPipeline",
        slotDir,
        verificationTier: "pbt_fuzz",
      });
      assert.equal(concurrent.ok, true);
      assert.equal(
        (await h.transition(next.agent, { tag: "Reset", runId: concurrent.data?.runId })).ok,
        true,
      );
      assert.equal(
        (await h.transition(owner.agent, { tag: "Reset", runId: started.data?.runId })).ok,
        true,
      );
      const result = await h.transition(next.agent, read);
      assert.equal(result.ok, true, result.summary);
      assert.equal((result.data?.unit as { id: string }).id, "U1");
      assert.equal(
        (await h.transition(next.agent, { ...read, runId: started.data?.runId })).ok,
        false,
      );
      assert.equal(
        (
          await h.transition(next.agent, {
            ...read,
            tag: "StartImplUnit",
            verificationTier: "pbt_fuzz",
          })
        ).ok,
        false,
      );
      assert.equal((await h.transition(next.agent, { tag: "GetRun" })).data?.stateTag, "Idle");
      assert.equal(
        h.checkGuard({
          name: "write",
          arguments: { file_path: "src/code.ts", content: "ok" },
          agent: next.agent,
        }),
        undefined,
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

    const h = await mountCordisHarness({
      ws,
      config: { worktreeStage: "all", preserveDesignCache: true },
    });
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
      h.emit("subagent/start", {
        runId: "a1",
        id: cCode.agent.id,
        parentSessionId: root.agent.id,
        local: true,
      });
      h.emit("subagent/start", {
        runId: "a2",
        id: cTest.agent.id,
        parentSessionId: root.agent.id,
        local: true,
      });

      fs.mkdirSync(path.join(ws, "src"), { recursive: true });
      fs.mkdirSync(path.join(ws, "tests"), { recursive: true });
      fs.writeFileSync(path.join(ws, "src/u1.ts"), "export const u1 = 1;\n", "utf8");
      fs.writeFileSync(
        path.join(ws, "tests/u1.conformance.test.ts"),
        "export const t1 = true;\n",
        "utf8",
      );

      const okMsg = [
        {
          type: "text" as const,
          text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ok\n---END---",
        },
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
      h.emit("subagent/start", {
        runId: "a3",
        id: cGate.agent.id,
        parentSessionId: root.agent.id,
        local: true,
      });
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
        true,
      );

      // RecordCommit fails while tree is dirty / HEAD unchanged
      assert.equal((await h.transition(root.agent, { tag: "RecordCommit", runId })).ok, false);

      execFileSync("git", ["add", "--", "src/u1.ts", "tests/u1.conformance.test.ts"], { cwd: ws });
      execFileSync("git", ["commit", "-q", "-m", "feat: u1"], { cwd: ws });
      assert.equal((await h.transition(root.agent, { tag: "RecordCommit", runId })).ok, true);

      const scratch = path.join(slotDir, "scratchs");
      fs.mkdirSync(scratch);

      function cleanup(target: string) {
        return h.checkGuard({
          name: "bash",
          arguments: { command: `rm -rf -- '${target}'` },
          agent: root.agent,
        });
      }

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
        admit: () =>
          peerMode === "unauth" ? { rejection: 401 } : { peer: { principal: { kind: peerMode } } },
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
          (
            await route(
              new Request("http://localhost/api/software-engineer/snapshot?sessionId=sess-a"),
            )
          ).status,
          401,
        );
        peerMode = "guest";
        assert.equal(
          (
            await route(
              new Request("http://localhost/api/software-engineer/snapshot?sessionId=sess-a"),
            )
          ).status,
          403,
        );
        peerMode = "owner";

        // 400 invalid sessionId
        assert.equal(
          (await route(new Request("http://localhost/api/software-engineer/snapshot"))).status,
          400,
        );
        assert.equal(
          (
            await route(
              new Request(
                `http://localhost/api/software-engineer/snapshot?sessionId=${"a".repeat(513)}`,
              ),
            )
          ).status,
          400,
        );
        assert.equal(
          (
            await route(
              new Request("http://localhost/api/software-engineer/snapshot?sessionId=bad%00id"),
            )
          ).status,
          400,
        );

        // 200 owner on sess-a: includes real core.md, omits symlinked escape.md, sets Cache-Control: no-store
        const resA = await route(
          new Request("http://localhost/api/software-engineer/snapshot?sessionId=sess-a"),
        );
        assert.equal(resA.status, 200);
        assert.equal(resA.headers.get("cache-control"), "no-store");
        const bodyA = (await resA.json()) as {
          stateTag: string;
          readOnly?: boolean;
          artifacts: Array<{ path: string; exists: boolean }>;
        };
        assert.equal(bodyA.stateTag, "Impl");
        assert.equal(
          (h.ctx.get("workflowUiObserver") as WorkflowUiObserver).readOnly,
          true,
          "WorkflowUiObserver must declare readOnly: true",
        );
        const coreArt = bodyA.artifacts.find((a) => a.path === ".wave/ui-a/designs/core.md");
        assert.ok(
          coreArt && coreArt.exists === true,
          "real design file must be indexed with exists: true",
        );
        assert.ok(
          !bodyA.artifacts.some((a) => a.path.includes("escape.md")),
          "symlinked design file must not be indexed",
        );

        // 200 owner on sess-b / unknown session: returns Idle with zero leakage from sess-a
        const resB = await route(
          new Request("http://localhost/api/software-engineer/snapshot?sessionId=sess-b"),
        );
        assert.equal(resB.status, 200);
        const bodyB = (await resB.json()) as {
          stateTag: string;
          artifacts: unknown[];
          handoffUnits: unknown[];
        };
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
    const h = await mountCordisHarness({
      ws,
      withUi: true,
      withConnection: false,
      deferTools: true,
    });
    assert.equal(h.tools.size, 0, "main plugin must wait for inject: ['tools'] before activating");
    assert.equal(
      h.httpRoutes.size,
      0,
      "UI plugin must wait for inject: ['connection'] before registering HTTP route",
    );

    h.provideTools();
    h.provideConnection();
    await new Promise((r) => setTimeout(r, 20));

    assert.ok(
      h.tools.has("workflow_transition"),
      "main plugin must activate once tools service arrives",
    );
    const route = h.httpRoutes.get("/api/software-engineer/snapshot");
    assert.ok(route, "UI HTTP route must bind once connection service arrives");
    const res = await route(
      new Request("http://localhost/api/software-engineer/snapshot?sessionId=unknown"),
    );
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
      Array.from({ length: 12 }, () => h2.transition(root2.agent, { tag: "GetRun" })),
    );
    assert.ok(
      parallelReads.every((r) => r.ok && r.data?.runId === runId && r.data?.stateTag === "Impl"),
      "12 concurrent GetRun calls must return consistent recovered state without races",
    );

    const cancelled = await h2.transition(root2.agent, {
      tag: "CancelWorker",
      runId,
      attemptId,
      reason: "orphan recovery after crash",
    });
    assert.equal(
      cancelled.ok,
      true,
      "orphaned worker from prior process must be cleanly cancellable after restart",
    );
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
      "GetRun on truncated journal must fail closed rather than fabricating Idle",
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
    assert.equal(
      getAfterBadSchema.ok,
      false,
      "valid-checksum frame with malformed Impl schema must fail closed",
    );
    await h4.dispose();

    // 6. Systematic N-th simulated pre-link crash: N=1..5 orphaned .pending-<pid>-<uuid> files
    //    must be ignored on reload without corrupting committed journal frames.
    fs.writeFileSync(latestFrame, rawBytes);
    for (let n = 1; n <= 5; n++) {
      const orphan = path.join(
        frameDir,
        `.pending-${process.pid}-00000000-0000-4000-8000-00000000000${n}`,
      );
      fs.writeFileSync(orphan, `v1 ${"0".repeat(64)}\n{"truncated":true`, "utf8");
    }
    const h5 = await mountCordisHarness({ ws });
    const root5 = h5.registerRoot("root-fault");
    const getAfterOrphans = await h5.transition(root5.agent, { tag: "GetRun" });
    assert.equal(
      getAfterOrphans.ok,
      true,
      "reload must cleanly ignore orphaned .pending-* files from simulated N-th crashes",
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
        h.checkGuard({
          name: "write",
          arguments: { file_path: "src/u1.ts", content: "pwn" },
          agent: childCode.agent,
        }),
        "real OS symlink inside allowed writeScope must be denied by FileSystemPathOracle",
      );
      // Replace symlink with real regular files so Ui.code and Ui.tests can settle before GATE_BEH
      fs.unlinkSync(path.join(ws, "src", "u1.ts"));
      fs.writeFileSync(path.join(ws, "src", "u1.ts"), "export const u1 = 1;\n", "utf8");
      fs.mkdirSync(path.join(ws, "tests"), { recursive: true });
      fs.writeFileSync(
        path.join(ws, "tests", "u1.conformance.test.ts"),
        "export const t1 = true;\n",
        "utf8",
      );
      const okBlock = [
        {
          type: "text" as const,
          text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ok\n---END---",
        },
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
        true,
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
        true,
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
      h.emit("subagent/start", {
        runId: "g-fail",
        id: cGate.agent.id,
        parentSessionId: root.agent.id,
        local: true,
      });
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
      assert.equal(
        forgedPass.ok,
        false,
        "RecordGatePass on a FAIL-verdict gate attempt must be rejected",
      );
    } finally {
      fs.rmSync(extTarget, { force: true });
      await h.dispose();
    }
  });
});
