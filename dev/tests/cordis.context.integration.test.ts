import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { mountCordisHarness, withTempGitRepo } from "./dsl.cordis.js";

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
            content: [
              { type: "text", text: "<system-reminder>\nWorkspace info\n</system-reminder>" },
            ],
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
              {
                type: "text",
                text: "CONTEXT \n## DOMAIN\nLinux 802.11 telemetry\n## DELIVERABLES\nWorking CLI",
              },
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
      const injected =
        preStep1.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(injected.length, 1);
      const directiveText =
        typeof injected[0]?.content[0]?.text === "string" ? injected[0].content[0].text : "";
      assert.match(
        directiveText,
        /ONLY permitted file output is creating or updating `\.wave\/<slug>\/\.context`/,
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
      assert.equal(
        preStep2.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard").length,
        1,
      );

      // agy_tool write_file outside .wave/<slug>/.context is denied
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: { tool: "write_file", input: { Path: "Makefile", Content: "all:\n" } },
          agent: root.agent,
        })?.reason ?? "",
        /only writes \.wave\/<slot>\/\.context/,
      );
      // agy_tool run_command building code is denied
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "run_command",
            input: { CommandLine: "odin build src -out:wifi-scan" },
          },
          agent: root.agent,
        })?.reason ?? "",
        /Worktree stage 'context'|read-only/i,
      );
      // agy_tool invoke_subagent is denied
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "invoke_subagent",
            input: { TypeName: "self", Role: "Builder", Prompt: "build" },
          },
          agent: root.agent,
        })?.reason ?? "",
        /CONTEXT only prepares \.wave\/<slot>\/\.context directly/,
      );
      // Unexpected section or incomplete .context is denied
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "write_file",
            input: {
              Path: ".wave/wifi-scan/.context",
              Content: "## DOMAIN\nLinux 802.11 telemetry\n",
            },
          },
          agent: root.agent,
        })?.reason ?? "",
        /Invalid \.context format: unexpected top-level section/,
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
        /Invalid \.context format: missing required section\(s\)/,
      );
      // agy_tool write_file to .wave/wifi-scan/.context with valid 2-section world-model format is allowed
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
          "```text",
          "[Rf.RfSampler] State: Idle",
          "  → In: Tick",
          "    → Idle -> Sampled",
          "    → Fx: ReadNl80211Counters -> nl80211Port -> [Rf.RfSampler] In: SampleReady",
          "```",
        ].join("\n") + "\n";
      assert.equal(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "write_file",
            input: { Path: ".wave/wifi-scan/.context", Content: validWifiContext },
          },
          agent: root.agent,
        }),
        undefined,
      );
      // Overwriting an existing .context with invalid content is still denied
      fs.mkdirSync(path.join(ws, ".wave", "wifi-scan"), { recursive: true });
      fs.writeFileSync(path.join(ws, ".wave", "wifi-scan", ".context"), validWifiContext, "utf8");
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "write_file",
            input: {
              Path: ".wave/wifi-scan/.context",
              Content: "## Problem, Goals & Constraints\n\n## Domains\n",
            },
          },
          agent: root.agent,
        })?.reason ?? "",
        /'## Problem, Goals & Constraints' cannot be empty/,
      );
      // Enterprise OOP wrapper names are rejected
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "write_file",
            input: {
              Path: ".wave/wifi-scan/.context",
              Content: validWifiContext.replace(
                "#### Object: RfSampler",
                "#### Object: RfSamplerService",
              ),
            },
          },
          agent: root.agent,
        })?.reason ?? "",
        /name concrete problem-space domain objects, not software\/enterprise OOP wrappers/,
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
              ].join("\n"),
            },
          },
          agent: root.agent,
        })?.reason ?? "",
        /must include a message-protocol block/,
      );

      // Partial edit_file on .context allows normal prose/object edits but blocks OOP wrappers & mermaid
      assert.equal(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "edit_file",
            input: {
              Path: ".wave/wifi-scan/.context",
              Target: "Telemetry",
              Replacement: "RF telemetry",
            },
          },
          agent: root.agent,
        }),
        undefined,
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
        /name concrete problem-space domain objects, not software\/enterprise OOP wrappers/,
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
      const execInjected =
        execStep.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(execInjected.length, 1);
      assert.match(
        typeof execInjected[0]?.content[0]?.text === "string"
          ? execInjected[0].content[0].text
          : "",
        /StartPipeline/,
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "write_file",
            input: { Path: "src/main.odin", Content: "package main\n" },
          },
          agent: root.agent,
        })?.reason ?? "",
        /EXECUTE must activate the workflow via StartPipeline/,
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: { tool: "run_command", input: { CommandLine: "make" } },
          agent: root.agent,
        })?.reason ?? "",
        /read-only/i,
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "invoke_subagent",
            input: { TypeName: "self", Role: "Builder", Prompt: "build" },
          },
          agent: root.agent,
        })?.reason ?? "",
        /EXECUTE must call StartPipeline first/,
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
        messages: [
          {
            id: "u3",
            role: "user",
            content: [{ type: "text", text: "continue" }],
            source: { kind: "user" },
          },
        ],
        turn: 3,
        step: 1,
        signal: h.sig,
        modelSelection: sel,
      });
      const activeInjected =
        activeStep.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(activeInjected.length, 1);
      assert.match(
        typeof activeInjected[0]?.content[0]?.text === "string"
          ? activeInjected[0].content[0].text
          : "",
        /active Pipeline Coordinator/,
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "invoke_subagent",
            input: { TypeName: "self", Role: "Builder", Prompt: "build" },
          },
          agent: root.agent,
        })?.reason ?? "",
        /Use reserved native worker attempts/,
      );
      assert.match(
        h.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "write_file",
            input: { Path: "src/main.odin", Content: "package main\n" },
          },
          agent: root.agent,
        })?.reason ?? "",
        /WRITE_SCOPE violation/,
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
          {
            id: "u4",
            role: "user",
            content: [{ type: "text", text: "IMPL wifi-scan" }],
            source: { kind: "user" },
          },
        ],
        turn: 1,
        step: 1,
        signal: hAll.sig,
        modelSelection: sel,
      });
      const implInjected =
        implStep.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(implInjected.length, 1);
      assert.match(
        typeof implInjected[0]?.content[0]?.text === "string"
          ? implInjected[0].content[0].text
          : "",
        /StartImplUnit/,
      );
      assert.match(
        hAll.checkGuard({
          name: "agy_tool",
          arguments: {
            tool: "edit_file",
            input: { Path: "src/main.odin", Target: "a", Replacement: "b" },
          },
          agent: root.agent,
        })?.reason ?? "",
        /IMPL must activate the workflow via StartImplUnit/,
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
      const migInjected =
        migStep.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(migInjected.length, 1);
      assert.match(
        typeof migInjected[0]?.content[0]?.text === "string" ? migInjected[0].content[0].text : "",
        /StartMigration/,
      );
      assert.match(
        hAll.checkGuard({
          name: "agy_tool",
          arguments: { tool: "delete_file", input: { Path: "src/old.odin" } },
          agent: root.agent,
        })?.reason ?? "",
        /MIGRATION_MAP must activate the workflow via StartMigration/,
      );
    } finally {
      await hAll.dispose();
    }
  });
});

test("Bidirectional Core <-> Workflow UI communication surfaces diagram warnings and supports self-evaluation & self-improvement", async () => {
  await withTempGitRepo("se-cordis-diag-comm-", async (ws) => {
    const h = await mountCordisHarness({ ws, withUi: true });
    try {
      const root = h.registerRoot("root-diag");
      const slotDir = path.join(ws, ".wave", "self-eval");
      fs.mkdirSync(slotDir, { recursive: true });

      // 1. Write a .context with a dead-end state warning ('PendingReview' has no outgoing transition)
      const contextWithWarning = [
        "# Context: self-eval",
        "",
        "## Problem, Goals & Constraints",
        "- Track order submissions cleanly.",
        "",
        "## Domains",
        "### Domain: Orders",
        "#### Object: Order",
        "```text",
        "[Orders.Order] State: Draft",
        "  → In: Submit",
        "    → Draft -> PendingReview",
        "```",
      ].join("\n");
      fs.writeFileSync(path.join(slotDir, ".context"), contextWithWarning, "utf8");

      // Core calls EvaluateDiagrams -> queries Workflow UI -> receives warnings + actionable self-improvement suggestions
      const eval1 = await h.transitionOk(root.agent, { tag: "EvaluateDiagrams" });
      assert.equal(eval1.data?.available, true);
      assert.equal(eval1.data?.status, "warnings");
      assert.equal(eval1.data?.hasWarnings, true);
      assert.ok(Number(eval1.data?.warningCount) >= 1);
      assert.match(String(eval1.data?.selfImprovementNotice ?? ""), /dead-end-state/);
      assert.match(String(eval1.data?.selfImprovementNotice ?? ""), /PendingReview/);

      // GetRun also exposes diagramHealth from Workflow UI
      const run1 = await h.transitionOk(root.agent, { tag: "GetRun" });
      const health1 = run1.data?.diagramHealth as Record<string, unknown> | undefined;
      assert.ok(health1, "GetRun should include diagramHealth from Workflow UI");
      assert.equal(health1?.hasWarnings, true);
      assert.equal(health1?.status, "warnings");

      // Next agent/pre-step automatically injects a non-blocking self-evaluation & self-improvement notice
      const sel = { provider: "anthropic", model: "claude-opus-4-6", reasoningEffort: "high" };
      const step1 = await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          {
            id: "diag-u1",
            role: "user",
            content: [{ type: "text", text: "Continue refining the context." }],
            source: { kind: "user" },
          },
        ],
        turn: 1,
        step: 1,
        signal: h.sig,
        modelSelection: sel,
      });
      const diagNotices1 =
        step1.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(diagNotices1.length, 1);
      assert.match(
        typeof diagNotices1[0]?.content[0]?.text === "string"
          ? diagNotices1[0].content[0].text
          : "",
        /Workflow UI diagram self-evaluation detected/,
      );

      // Repeated pre-step with unchanged warning fingerprint does not spam duplicate notices
      const step1Dup = await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          {
            id: "diag-u2",
            role: "user",
            content: [{ type: "text", text: "Check again." }],
            source: { kind: "user" },
          },
        ],
        turn: 1,
        step: 2,
        signal: h.sig,
        modelSelection: sel,
      });
      const diagNoticesDup =
        step1Dup.messages?.filter((m) => m.source?.kind === "dsh-software-engineer-guard") ?? [];
      assert.equal(diagNoticesDup.length, 0);

      // 2. Agent self-improves .context by adding an outgoing transition to terminal state 'Completed'
      const improvedContext = [
        "# Context: self-eval",
        "",
        "## Problem, Goals & Constraints",
        "- Track order submissions cleanly.",
        "",
        "## Domains",
        "### Domain: Orders",
        "#### Object: Order",
        "```text",
        "[Orders.Order] State: Draft",
        "  → In: Submit",
        "    → Draft -> PendingReview",
        "  → In: Approve",
        "    → PendingReview -> Completed",
        "```",
      ].join("\n");
      fs.writeFileSync(path.join(slotDir, ".context"), improvedContext, "utf8");

      const eval2 = await h.transitionOk(root.agent, { tag: "EvaluateDiagrams" });
      assert.equal(eval2.data?.available, true);
      assert.equal(eval2.data?.status, "healthy");
      assert.equal(eval2.data?.hasWarnings, false);
      assert.equal(eval2.data?.hasErrors, false);
      assert.equal(eval2.data?.warningCount, 0);
      assert.equal(eval2.data?.selfImprovementNotice, undefined);

      // 3. Even WITHOUT calling EvaluateDiagrams, introducing a new warning is auto-detected on the next pre-step (no stale cache)
      const regressedContext = [
        "# Context: self-eval",
        "",
        "## Problem, Goals & Constraints",
        "- Track order submissions cleanly.",
        "",
        "## Domains",
        "### Domain: Orders",
        "#### Object: Order",
        "```text",
        "[Orders.Order] State: Draft",
        "  → In: Submit",
        "    → Draft -> WaitingManualCheck",
        "```",
      ].join("\n");
      fs.writeFileSync(path.join(slotDir, ".context"), regressedContext, "utf8");
      const stepAfterRegression = await h.dispatchPreStep({
        agent: root.agent,
        messages: [
          {
            id: "diag-u3",
            role: "user",
            content: [{ type: "text", text: "Check next step." }],
            source: { kind: "user" },
          },
        ],
        turn: 2,
        step: 1,
        signal: h.sig,
        modelSelection: sel,
      });
      const autoNotices =
        stepAfterRegression.messages?.filter(
          (m) => m.source?.kind === "dsh-software-engineer-guard",
        ) ?? [];
      assert.equal(autoNotices.length, 1);
      assert.match(
        typeof autoNotices[0]?.content[0]?.text === "string" ? autoNotices[0].content[0].text : "",
        /WaitingManualCheck/,
      );
    } finally {
      await h.dispose();
    }
  });
});
