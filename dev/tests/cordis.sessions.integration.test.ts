import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mountCordisHarness, withTempGitRepo } from "./dsl.cordis.js";
import { seedHandoff } from "./dsl.workflow.js";

test("greenfield StartPipeline checks .wave/ gitignore before clean-worktree check and works with .git/info/exclude", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-int-greenfield-"));
  try {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    fs.mkdirSync(path.join(dir, ".wave", "wifi-profiler"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".wave", "wifi-profiler", ".context"),
      "CURRENT_NAME: wifi-profiler\n",
      "utf8",
    );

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
          {
            id: "u1",
            role: "user",
            content: [{ type: "text", text: "EXECUTE demo" }],
            source: { kind: "user" },
          },
        ],
        turn: 1,
        step: 1,
        signal: h.sig,
        modelSelection: sel,
      });
      const step1Notice = step1.messages?.find(
        (m) => m.source?.kind === "dsh-software-engineer-guard",
      );
      assert.ok(step1Notice);
      const step1Text =
        typeof step1Notice.content[0]?.text === "string" ? step1Notice.content[0].text : "";
      assert.doesNotMatch(step1Text, /stop and wait for active Coordinator instructions/i);
      assert.match(step1Text, /continue immediately/i);

      // StartPipeline returns immediate continuation summary
      const started = await h.transition(root.agent, {
        tag: "StartPipeline",
        slotDir: ".wave/demo",
        verificationTier: "pbt_fuzz",
      });
      assert.equal(started.ok, true);
      assert.match(
        String(started.summary ?? ""),
        /Continue immediately as the active Coordinator/i,
      );

      // Turn 1 Step 2 (tool-result continuation, messages: []): injects active Pipeline Coordinator directive immediately
      const step2 = await h.dispatchPreStep({
        agent: root.agent,
        messages: [],
        turn: 1,
        step: 2,
        signal: h.sig,
        modelSelection: sel,
      });
      const step2Notices =
        step2.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(step2Notices.length, 1);
      assert.match(
        typeof step2Notices[0]?.content[0]?.text === "string"
          ? step2Notices[0].content[0].text
          : "",
        /active Pipeline Coordinator/,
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
      assert.equal(
        step3.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard").length ?? 0,
        0,
      );

      // If agent mistakenly tries to stop right after activation, turn-stopping steers once to continue
      await h.dispatchTurnStopping({ agent: root.agent, turn: 1, signal: h.sig });
      assert.equal(root.steers.length, 1);
      assert.match(
        typeof root.steers[0]?.content[0]?.text === "string" ? root.steers[0].content[0].text : "",
        /Continue immediately as the active Pipeline Coordinator/i,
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
        Array.isArray(resumable)
          && resumable.some((r) => r.slotDir === slotDir && r.runId === runId && r.wave === 0),
      );

      // RESUME idle command enforces ResumeRun before writes/spawns
      await h.dispatchPreStep({
        agent: s2.agent,
        messages: [
          {
            id: "r1",
            role: "user",
            content: [{ type: "text", text: "RESUME chain" }],
            source: { kind: "user" },
          },
        ],
        turn: 1,
        step: 1,
        signal: h.sig,
        modelSelection: { provider: "openai", model: "gpt-5.4", reasoningEffort: "medium" },
      });
      assert.ok(
        h.checkGuard({
          name: "write",
          arguments: { file_path: "src/a.ts", content: "x" },
          agent: s2.agent,
        }),
        "RESUME turn must block writes before ResumeRun",
      );

      // Session 2 resumes the slot; stale in-flight C1 from Session 1 is cancelled
      const res2 = await h.transition(s2.agent, { tag: "ResumeRun", slotDir });
      assert.equal(res2.ok, true, res2.summary);
      assert.equal(res2.data!.runId, runId);
      assert.equal(res2.data!.stateTag, "Pipeline");
      assert.equal(res2.data!.wave, 0);
      const attempts2 = res2.data!.attempts as Array<{
        attemptId: string;
        status: string;
        outcome?: string;
      }>;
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
      h.emit("subagent/start", {
        runId: "a2",
        id: child2.agent.id,
        parentSessionId: s2.agent.id,
        local: true,
      });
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
        true,
      );
      assert.equal(
        (await h.transition(s2.agent, { tag: "CompleteBand", runId, band: "Ci" })).ok,
        true,
      );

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
      const unitArgs = {
        tag: "ReadHandoff",
        slotDir: ".wave/compact",
        fileName: ".01.impl",
        unitId: "U1",
      };
      const unitResult = await h.transition(root.agent, unitArgs);
      assert.equal(unitResult.ok, true, unitResult.summary);
      const unitRendered = tool.output!.render(unitArgs, unitResult as never);
      const unitText = String(unitRendered[0]!.text ?? "");
      assert.match(unitText, /^HANDOFF: \.01\.impl \| UNIT: U1 /);
      assert.match(unitText, /## Code \(writePaths:/);
      assert.match(unitText, /## Tests \(writePaths:/);
      assert.ok(
        unitText.length < JSON.stringify(unitResult).length,
        `compact unit text (${unitText.length}) must be smaller than raw JSON (${JSON.stringify(unitResult).length})`,
      );

      const indexArgs = {
        tag: "ReadHandoff",
        slotDir: ".wave/compact",
        fileName: ".01.impl",
        offset: 0,
        limit: 10,
      };
      const indexResult = await h.transition(root.agent, indexArgs);
      assert.equal(indexResult.ok, true, indexResult.summary);
      const indexRendered = tool.output!.render(indexArgs, indexResult as never);
      const indexText = String(indexRendered[0]!.text ?? "");
      assert.match(indexText, /^HANDOFF INDEX: \.01\.impl \(seq 1, showing 1-2 of 2\)/);
      assert.match(indexText, /- U1 \(/);
      assert.match(indexText, /- U2 \(/);
      assert.ok(
        indexText.length < JSON.stringify(indexResult).length,
        `compact index text (${indexText.length}) must be smaller than raw JSON (${JSON.stringify(indexResult).length})`,
      );
    } finally {
      await h.dispose();
    }
  });
});
