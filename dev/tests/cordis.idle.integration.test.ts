import assert from "node:assert/strict";
import test from "node:test";
import { mountCordisHarness, withTempGitRepo } from "./dsl.cordis.js";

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
          "```text",
          "[Auth.Session] State: Anonymous",
          "  → In: Login -> Anonymous -> Active",
          "  → In: Expire -> Active -> Expired",
          "```",
        ].join("\n") + "\n";
      // Allowed during CONTEXT turn: mkdir .wave/<slug>, valid structured .wave/<slug>/.context, read-only GetRun
      assert.equal(
        h.checkGuard({
          name: "bash",
          arguments: { command: "mkdir -p .wave/auth-fix" },
          agent: root.agent,
        }),
        undefined,
      );
      assert.equal(
        h.checkGuard({
          name: "write",
          arguments: { file_path: ".wave/auth-fix/.context", content: validAuthContext },
          agent: root.agent,
        }),
        undefined,
      );
      assert.equal(
        h.checkGuard({
          name: "workflow_transition",
          arguments: { tag: "GetRun" },
          agent: root.agent,
        }),
        undefined,
      );

      // Denied during CONTEXT turn: StartPipeline, StartImplUnit, subagents, repo writes, mutating shell
      assert.match(
        h.checkGuard({
          name: "workflow_transition",
          arguments: {
            tag: "StartPipeline",
            slotDir: ".wave/auth-fix",
            verificationTier: "pbt_fuzz",
          },
          agent: root.agent,
        })?.reason ?? "",
        /CONTEXT only prepares \.wave\/<slot>\/\.context/,
      );
      assert.match(
        h.checkGuard({
          name: "workflow_transition",
          arguments: {
            tag: "StartImplUnit",
            slotDir: ".wave/auth-fix",
            fileName: ".01.impl",
            unitId: "U1",
          },
          agent: root.agent,
        })?.reason ?? "",
        /CONTEXT only prepares \.wave\/<slot>\/\.context/,
      );
      for (const tool of ["subagent", "subagent_fork", "workflow", "run_code"]) {
        assert.match(
          h.checkGuard({ name: tool, arguments: {}, agent: root.agent })?.reason ?? "",
          /CONTEXT only prepares \.wave\/<slot>\/\.context directly/,
        );
      }
      assert.match(
        h.checkGuard({
          name: "write",
          arguments: { file_path: "src/app.ts", content: "export const x = 1;\n" },
          agent: root.agent,
        })?.reason ?? "",
        /only writes \.wave\/<slot>\/\.context/,
      );
      assert.match(
        h.checkGuard({ name: "bash", arguments: { command: "git add ." }, agent: root.agent })
          ?.reason ?? "",
        /read-only outside \.wave\/<slot>\/\.context/,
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
          arguments: {
            tag: "StartPipeline",
            slotDir: ".wave/auth-fix",
            verificationTier: "pbt_fuzz",
          },
          agent: root.agent,
        }),
      );
      assert.ok(
        h.checkGuard({
          name: "write",
          arguments: { file_path: "src/app.ts", content: "x" },
          agent: root.agent,
        }),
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
        undefined,
      );

      // Turn 3: explicit EXECUTE allows StartPipeline, denies writes/subagents/other starts before activation
      await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          {
            id: "m3",
            role: "user",
            content: [{ type: "text", text: "EXECUTE auth-fix" }],
            source: { kind: "user" },
          },
        ],
        turn: 3,
        step: 0,
        signal: h.sig,
        modelSelection: sel,
      });
      assert.equal(
        h.checkGuard({
          name: "workflow_transition",
          arguments: {
            tag: "StartPipeline",
            slotDir: ".wave/auth-fix",
            verificationTier: "pbt_fuzz",
          },
          agent: root.agent,
        }),
        undefined,
      );
      assert.match(
        h.checkGuard({
          name: "write",
          arguments: { file_path: "src/app.ts", content: "export const x = 1;\n" },
          agent: root.agent,
        })?.reason ?? "",
        /EXECUTE must activate the workflow via StartPipeline/,
      );
      assert.match(
        h.checkGuard({ name: "subagent", arguments: {}, agent: root.agent })?.reason ?? "",
        /EXECUTE must call StartPipeline first/,
      );
      assert.match(
        h.checkGuard({ name: "bash", arguments: { command: "git add ." }, agent: root.agent })
          ?.reason ?? "",
        /read-only outside/,
      );

      // Turn 4: explicit IMPL in trigger stage allows ordinary edits, denies StartPipeline/StartImplUnit
      await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          {
            id: "m4",
            role: "user",
            content: [{ type: "text", text: "IMPL auth-fix" }],
            source: { kind: "user" },
          },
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
        undefined,
      );
      assert.match(
        h.checkGuard({
          name: "workflow_transition",
          arguments: {
            tag: "StartPipeline",
            slotDir: ".wave/auth-fix",
            verificationTier: "pbt_fuzz",
          },
          agent: root.agent,
        })?.reason ?? "",
        /treats IMPL as ordinary implementation/,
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
          {
            id: "a1",
            role: "user",
            content: [{ type: "text", text: "IMPL auth-fix" }],
            source: { kind: "user" },
          },
        ],
        turn: 1,
        step: 0,
        signal: hAll.sig,
        modelSelection: sel,
      });
      assert.equal(
        hAll.checkGuard({
          name: "workflow_transition",
          arguments: {
            tag: "StartImplUnit",
            slotDir: ".wave/auth-fix",
            fileName: ".01.impl",
            unitId: "U1",
          },
          agent: root.agent,
        }),
        undefined,
      );
      assert.match(
        hAll.checkGuard({
          name: "workflow_transition",
          arguments: {
            tag: "StartPipeline",
            slotDir: ".wave/auth-fix",
            verificationTier: "pbt_fuzz",
          },
          agent: root.agent,
        })?.reason ?? "",
        /IMPL must activate the workflow via StartImplUnit/,
      );
      assert.match(
        hAll.checkGuard({
          name: "write",
          arguments: { file_path: "src/app.ts", content: "export const x = 1;\n" },
          agent: root.agent,
        })?.reason ?? "",
        /IMPL must activate the workflow via StartImplUnit/,
      );
      assert.match(
        hAll.checkGuard({ name: "subagent", arguments: {}, agent: root.agent })?.reason ?? "",
        /IMPL must call StartImplUnit first/,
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
        undefined,
      );
      assert.match(
        hAll.checkGuard({
          name: "workflow_transition",
          arguments: {
            tag: "StartImplUnit",
            slotDir: ".wave/auth-fix",
            fileName: ".01.impl",
            unitId: "U1",
          },
          agent: root.agent,
        })?.reason ?? "",
        /MIGRATION_MAP must activate the workflow via StartMigration/,
      );
      assert.match(
        hAll.checkGuard({
          name: "write",
          arguments: { file_path: "src/a.ts", content: "x" },
          agent: root.agent,
        })?.reason ?? "",
        /MIGRATION_MAP must activate the workflow via StartMigration/,
      );
    } finally {
      await hAll.dispose();
    }
  });
});
