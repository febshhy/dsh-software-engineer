import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  parseDocumentJson,
  parseResultBlock,
} from "../../packages/dsh-software-engineer/src/core.documents.js";
import {
  extractSpecifiers,
  importLanguage,
  importSpecifiers,
} from "../../packages/dsh-software-engineer/src/core.imports.js";
import {
  parseClosingResult,
  validateRoleArtifact,
} from "../../packages/dsh-software-engineer/src/core.pipeline.js";
import { validateMarkdownProtocolBlocks } from "../../packages/dsh-software-engineer/src/core.trace.js";
import { verifyCoreImportBoundary } from "../../packages/dsh-software-engineer/src/host.trace.js";
import {
  loadBundledSkills,
  loadCanonicalPrompt,
} from "../../packages/dsh-software-engineer/src/store.assets.js";
import { parseHandoffBytes } from "../../packages/dsh-software-engineer/src/store.handoff.js";
import { parseGateObserveMetrics } from "../../packages/dsh-software-engineer-ui/src/extract.js";
import { parseVerifiedJournalFrame } from "../../packages/dsh-software-engineer-ui/src/indexer.js";
import { makeHandoffBytes as validHandoffJson } from "./dsl.workflow.js";

const CHECKOUT_TESTS = `[Web.Checkout] In: Click(Submit)
  → Ready -> Submitting
  → Fx(charge): POST /orders/:id/submit
    → [Orders.Order] In: Submit
      → Draft -> AwaitingPayment
      → Fx: ChargeCard
        → paymentPort.fake
          → [Orders.Order] In: PaymentSucceeded (Fact)
            → AwaitingPayment -> Paid
            → Fx: SendReceipt -> emailPort.fake
            → Fx: ReserveStock -> [Inventory.Stock] In: Reserve -> Available -> Reserved
            → Fx: NotifyPaid -> [Web.Checkout] In: ChargeOk(id)
              → Submitting -> Done
              → Fx: Navigate(/receipt/:id) -> routerPort.fake`;

function makePlan(protocolTraces: unknown): Uint8Array {
  return validHandoffJson({ protocolTraces });
}

const REPO_ROOT = process.cwd();
const MAIN_PKG = path.join(REPO_ROOT, "packages/dsh-software-engineer");

test("Unit D1: Handoff schema parser enforces sequence, unique IDs, valid gates, and acyclic dependsOn", () => {
  const okPlan = parseHandoffBytes(validHandoffJson(), 1);
  assert.equal(okPlan.ok, true);
  assert.equal(okPlan.value.units.length, 1);

  assert.equal(parseHandoffBytes(validHandoffJson({ sequence: 2 }), 1).ok, false);
  const u1 = JSON.parse(validHandoffJson().toString("utf8")).units[0];
  assert.equal(parseHandoffBytes(validHandoffJson({ units: [u1, u1] }), 1).ok, false);
  assert.equal(
    parseHandoffBytes(validHandoffJson({ units: [{ ...u1, requiredGates: ["GATE_FAKE"] }] }), 1).ok,
    false,
  );
  assert.equal(
    parseHandoffBytes(validHandoffJson({ units: [{ ...u1, id: "U1", dependsOn: ["U1"] }] }), 1).ok,
    false,
    "self-cycle must fail",
  );
  assert.equal(
    parseHandoffBytes(validHandoffJson({ units: [{ ...u1, id: "U1", dependsOn: ["U99"] }] }), 1).ok,
    false,
    "unknown dep must fail",
  );
  assert.equal(
    parseHandoffBytes(
      validHandoffJson({
        units: [
          { ...u1, id: "U1", dependsOn: ["U2"] },
          { ...u1, id: "U2", dependsOn: ["U1"] },
        ],
      }),
      1,
    ).ok,
    false,
  );
});

test("Unit D2: All 5 GATE verifiers + non-gate anti-fabrication rules and ROLE_ARTIFACT_MARKERS", () => {
  function gateBlock(observe: Record<string, unknown>, verdict = "PASS") {
    return [
      {
        type: "text" as const,
        text: `---RESULT---\nSTATUS: done\nOBSERVE: ${JSON.stringify(observe)}\nVERDICT: ${verdict}\nSUMMARY: checked\n---END---`,
      },
    ];
  }

  const validPayloads: Record<
    "GATE_BEH" | "GATE_PERF" | "GATE_RUN" | "GATE_SEC" | "GATE_DOCS",
    Record<string, unknown>
  > = {
    GATE_BEH: {
      exitStatuses: [0],
      diagnostics: [],
      TEST_PASSED: 4,
      TEST_FAILED: 0,
      TEST_IGNORED: 0,
      REGRESSIONS: 0,
      LINT_WARNS: 0,
      RACE_DETECTED: 0,
      DEAD_COMMENTS: 0,
      LINT_SUPPRESSIONS: 0,
    },
    GATE_PERF: {
      exitStatuses: [0],
      diagnostics: [],
      SIZE_BEFORE: 100,
      SIZE_AFTER: 100,
      SIZE_DELTA: 0,
      PEAK_RSS: 4096,
      COMPILE_TIME: 120,
      BENCH_PASS_FAIL: "PASS",
    },
    GATE_RUN: {
      exitStatuses: [0],
      diagnostics: [],
      HELP_EXIT_CODE: 0,
      STARTUP_MS: 20,
      STARTUP_RSS_KB: 1024,
      LOG_LINES_SAMPLE: ["ready"],
      BAD_ARG_OUTPUT: "usage",
      SHUTDOWN_EXIT: 0,
      UI_SMOKE: "PASS",
    },
    GATE_SEC: {
      exitStatuses: [0],
      diagnostics: [],
      FUZZ_CRASHES: 0,
      AUDIT_VULNS: 0,
      UNSAFE_BLOCKS: 0,
      STUB_MARKERS: 0,
      NEW_DEPS: [],
      SECRET_HITS: 0,
    },
    GATE_DOCS: {
      exitStatuses: [0],
      diagnostics: [],
      DOCS_DIFF_STAT: "1 file",
      FILE_SIZES: { "README.md": 1024 },
      LEAKAGE_HITS: 0,
    },
  };
  for (const [gate, obs] of Object.entries(validPayloads) as Array<
    [keyof typeof validPayloads, Record<string, unknown>]
  >) {
    assert.equal(
      parseClosingResult("completed", gateBlock(obs), gate).verdict,
      "PASS",
      `${gate} valid payload must pass`,
    );
    assert.equal(
      parseClosingResult("completed", gateBlock({ ...obs, exitStatuses: [1] }), gate).verdict,
      "FAIL",
      `${gate} non-zero exit must fail`,
    );
    assert.equal(
      parseClosingResult("completed", gateBlock({ ...obs, incomplete: true }), gate).verdict,
      "FAIL",
      `${gate} incomplete flag must fail`,
    );
  }

  // OBSERVE after VERDICT, TEST_FAILED > 0, SECRET_HITS > 0, placeholder TBD, >4096 bytes, non-completed stopReason
  assert.equal(
    parseClosingResult(
      "completed",
      [
        {
          type: "text",
          text: `---RESULT---\nSTATUS: done\nVERDICT: PASS\nOBSERVE: ${JSON.stringify(validPayloads.GATE_BEH)}\n---END---`,
        },
      ],
      "GATE_BEH",
    ).verdict,
    "FAIL",
    "OBSERVE after VERDICT must fail",
  );
  assert.equal(
    parseClosingResult(
      "completed",
      gateBlock({ ...validPayloads.GATE_BEH, TEST_FAILED: 1 }),
      "GATE_BEH",
    ).verdict,
    "FAIL",
  );
  assert.equal(
    parseClosingResult(
      "completed",
      gateBlock({ ...validPayloads.GATE_SEC, SECRET_HITS: 1 }),
      "GATE_SEC",
    ).verdict,
    "FAIL",
  );
  assert.equal(
    parseClosingResult(
      "completed",
      gateBlock({ ...validPayloads.GATE_DOCS, DOCS_DIFF_STAT: "TBD" }),
      "GATE_DOCS",
    ).verdict,
    "FAIL",
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [
        {
          type: "text",
          text: `---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ${"a".repeat(4200)}\n---END---`,
        },
      ],
      "Ui.code",
    ).verdict,
    "FAIL",
  );
  assert.equal(
    parseClosingResult(
      "aborted",
      [{ type: "text", text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ok\n---END---" }],
      "Ui.code",
    ).verdict,
    "FAIL",
  );

  // Non-gate closing result invariants
  assert.equal(
    parseClosingResult(
      "completed",
      [
        {
          type: "text",
          text: "---RESULT---\nSTATUS: evolved\nEVOLVED_TOPIC: auth\nVERDICT: PASS\n---END---",
        },
      ],
      "W0.Ci",
    ).verdict,
    "PASS",
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [
        {
          type: "text",
          text: "---RESULT---\nSTATUS: evolved\nEVOLVED_TOPIC: auth\nVERDICT: PASS\n---END---",
        },
      ],
      "W1.DESIGN_CORE",
    ).verdict,
    "FAIL",
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [
        {
          type: "text",
          text: "---RESULT---\nSTATUS: done\nINVARIANT_COUNT: 2\nVERDICT: PASS\n---END---",
        },
      ],
      "W1.DESIGN_CORE",
    ).verdict,
    "FAIL",
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [
        {
          type: "text",
          text: '---RESULT---\nSTATUS: done\nFR_UNCOVERED: ["FR-9"]\nVERDICT: PASS\n---END---',
        },
      ],
      "W2.APP_DESIGN",
    ).verdict,
    "FAIL",
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [
        {
          type: "text",
          text: "---RESULT---\nSTATUS: done\nCOMPILE_EXIT_STATUS: 1\nVERDICT: PASS\n---END---",
        },
      ],
      "W2.HARNESS",
    ).verdict,
    "FAIL",
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [
        {
          type: "text",
          text: "---RESULT---\nSTATUS: done\nBLOCKER_COUNT: 1\nVERDICT: PASS\n---END---",
        },
      ],
      "W3.Pi",
    ).verdict,
    "FAIL",
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [
        {
          type: "text",
          text: "---RESULT---\nSTATUS: done\nGAP_COUNT: 1\nVERDICT: PASS\n---END---",
        },
      ],
      "W3.REVIEW",
    ).verdict,
    "FAIL",
  );
  assert.equal(
    parseClosingResult(
      "completed",
      [
        {
          type: "text",
          text: "---RESULT---\nSTATUS: done\nUNIT_COUNT: 0\nVERDICT: PASS\n---END---",
        },
      ],
      "W4.IMPL_PROMPT",
    ).verdict,
    "FAIL",
  );

  // validateRoleArtifact (ROLE_ARTIFACT_MARKERS, placeholder ban, contradictory verdict ban)
  assert.equal(
    validateRoleArtifact("W3.REVIEW", "## Verdict: PASS\nLooks solid.", "PASS").ok,
    true,
  );
  assert.equal(validateRoleArtifact("W3.REVIEW", "Missing heading").ok, false);
  assert.equal(validateRoleArtifact("W3.REVIEW", "## Verdict: PASS\nTBD detail", "PASS").ok, false);
  assert.equal(
    validateRoleArtifact("W3.REVIEW", "## Verdict: FAIL\nContradicts closing", "PASS").ok,
    false,
  );
});

test("CONTEXT and fresh EXECUTE sessions share a structured, domain-first handoff", () => {
  const canonical = loadCanonicalPrompt(
    fs.readFileSync(path.join(MAIN_PKG, "prompts/meta.md"), "utf8"),
    "routes",
  );
  for (const stage of ["context", "trigger", "all"] as const) {
    const idle = canonical.idleForStage(stage);
    assert.match(idle, /## Problem, Goals & Constraints/);
    assert.match(idle, /## Domains/);
    assert.match(idle, /### Domain: <DomainName>/);
    assert.match(idle, /#### Object: <ObjectName>/);
    assert.match(idle, /world model/);
    assert.match(idle, /one cohesive fenced `text` message-protocol block/);
    assert.match(idle, /closed reception/i);
    assert.match(idle, /State, Behaviour, and Side Effects/);
    assert.match(idle, /NEVER enterprise OOP/);
    assert.doesNotMatch(idle, /\bDDD\b|Domain-Driven Design/i);
    assert.match(idle, /message-protocol/);
    assert.match(idle, /plain, easy-to-read language/);
    assert.match(idle, /real, high-signal clarifying questions/);
    assert.match(idle, /web search or current repository search only when explicitly asked/);
    assert.match(idle, /Extract and synthesize the user's underlying intent/i);
    assert.match(idle, /never copy-paste or dump raw prompt text verbatim/i);
    assert.match(idle, /report its path, tell the user how to run `EXECUTE <slug>`/);
    assert.match(idle, /CONTEXT never starts a workflow/);
    assert.match(idle, /EvaluateDiagrams/);
    assert.match(idle, /Never start EXECUTE or IMPL, spawn subagents/);
  }
  assert.doesNotMatch(canonical.idleForStage("impl"), /CONTEXT <slug>/);
  for (const stage of ["trigger", "all"] as const) {
    const idle = canonical.idleForStage(stage);
    assert.match(idle, /Use saved `## Problem, Goals & Constraints` and `## Domains` when omitted/);
    assert.match(idle, /explicit request or default `pbt_fuzz`.*StartPipeline\(slotDir/);
    const prompt = canonical.coordinatorForStage(stage);
    const template = prompt.split("### 0c. Pipeline Context")[1]!.split("### 0d.")[0]!;
    assert.match(template, /## Problem, Goals & Constraints/);
    assert.match(template, /## Domains/);
    assert.match(template, /### Domain: <DomainName>/);
    assert.match(template, /#### Object: <ObjectName>/);
    assert.match(template, /\[<DomainName>\.<ObjectName>\] State:/);
    assert.match(template, /→ In: <Event>/);
    assert.match(template, /→ Fx: <Intent>/);
    assert.match(template, /closed reception/i);
  }
  assert.match(
    canonical.workerForRole("W2.APP_DESIGN"),
    /fenced `text` traces.*state and sequence SVGs/,
  );
  assert.match(canonical.workerForRole("W2.APP_DESIGN"), /closed reception/i);
  assert.match(
    canonical.workerForRole("W1.DESIGN_CORE"),
    /Derive stable FR-001\.\.FR-NNN IDs directly from `\.context`/,
  );
  assert.match(canonical.workerForRole("W1.DESIGN_CORE"), /closed reception/i);
  assert.match(canonical.workerForRole("W3.Pi"), /closed reception/i);
});

test("Unit D3: Boundary 2<->3 parity — prompts/meta.md, stage prompts, and 4 bundled skills", () => {
  const metaRaw = fs.readFileSync(path.join(MAIN_PKG, "prompts/meta.md"), "utf8");
  const canonical = loadCanonicalPrompt(metaRaw, "| role | routes | min | max |");

  for (const token of [
    "StartPipeline",
    "ConfigureBand",
    "PrepareWorker",
    "PrepareRepair",
    "RecordGatePass",
    "RecordGateFail",
    "RecordCommit",
    "CleanupCompleted",
    "HARNESS",
  ]) {
    assert.ok(metaRaw.includes(token), `prompts/meta.md must document protocol token ${token}`);
  }
  assert.ok(
    !metaRaw.includes("scratchs/pbt_fuzz"),
    "prompts/meta.md must not reference removed Phase-1 scratchs/pbt_fuzz",
  );

  const stageTexts = new Set(
    (["all", "context", "trigger", "impl"] as const).map((stage) =>
      canonical.coordinatorForStage(stage),
    ),
  );
  assert.equal(stageTexts.size, 4, "each worktreeStage must render a distinct coordinator prompt");

  const skills = loadBundledSkills(path.join(MAIN_PKG, "skills"), "dsh-software-engineer");
  assert.deepEqual(skills.map((s) => s.name).sort(), [
    "cs-fundamentals",
    "design-thinking",
    "gui-design-graph",
    "message-protocol",
    "profiling",
    "ui-design-math",
  ]);
  for (const s of skills) {
    assert.ok(
      s.description.trim().length > 10,
      `skill ${s.name} must have a non-empty description`,
    );
    assert.ok(s.content.trim().length > 100, `skill ${s.name} must have non-empty content`);
  }
  const mpSkill = skills.find((s) => s.name === "message-protocol");
  assert.ok(mpSkill, "message-protocol skill must be loaded");
  assert.match(mpSkill.content, /Closed reception/i);
});

test("Unit D4: Handoff metadata and banned ephemeral subdir rejection", () => {
  // 5. store.handoff: metadata null/array & banned ephemeral subdir rejection
  assert.equal(
    parseHandoffBytes(
      Buffer.from(JSON.stringify({ schemaVersion: 2, metadata: null, units: [] })),
      1,
    ).ok,
    false,
  );
  assert.equal(
    parseHandoffBytes(Buffer.from(JSON.stringify({ schemaVersion: 2, metadata: [], units: [] })), 1)
      .ok,
    false,
  );
  const badSubdirHandoff = parseHandoffBytes(
    Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        metadata: { slotDir: ".wave/c12", handoffFile: ".01.impl", verificationTier: "pbt_fuzz" },
        units: [
          {
            id: "U1",
            sequence: 1,
            title: "Bad path",
            requiredGates: ["GATE_BEH"],
            dependsOn: [],
            codeWritePaths: ["src/tmp/scratch.ts"],
            testWritePaths: ["tests/u1.test.ts"],
          },
        ],
      }),
    ),
    1,
  );
  assert.equal(badSubdirHandoff.ok, false);

  // 9. Handoff v2 banned ephemeral subdir law (valid v2 schema except src/tmp/ path)
  const baseUnit = JSON.parse(validHandoffJson().toString("utf8")).units[0];
  const validExceptTmp = parseHandoffBytes(
    validHandoffJson({
      units: [
        {
          ...baseUnit,
          roleInputs: {
            ...baseUnit.roleInputs,
            tests: { ...baseUnit.roleInputs.tests, writePaths: ["tests/fuzz/u1.test.ts"] },
          },
        },
      ],
    }),
    1,
  );
  assert.equal(validExceptTmp.ok, false);
  if (!validExceptTmp.ok) {
    assert.match(validExceptTmp.error.message, /ephemeral|tests\/fuzz/i);
  }
});

test("Worker result fields preserve colons, order, exact framing and the UTF-8 byte limit", () => {
  const frame = (body: string) => `---RESULT---\nSTATUS: done\n${body}\n---END---`;
  const summary = "SUMMARY: abc: def";
  assert.equal(parseResultBlock(frame(summary))?.fields.SUMMARY, "abc: def");
  for (const extra of [
    "STATUS: failed",
    "SUMMARY: ---END---",
    "NOTE: ---RESULT---",
    "A1: 1",
    "bad: key",
    "unkeyed",
  ]) {
    assert.equal(parseResultBlock(frame(extra)), null, extra);
  }
  const exact = frame(summary + "x".repeat(4096 - Buffer.byteLength(frame(summary))));
  assert.ok(parseResultBlock(exact));
  assert.equal(parseResultBlock(exact.replace("abc", "ébc")), null);
});

test("Strict document JSON distinguishes scopes, escaped keys and quoted punctuation", () => {
  const text = JSON.stringify([{ a: '"key": [{},]' }, { a: { a: 1 } }]);
  assert.deepEqual(parseDocumentJson(text), { ok: true, value: JSON.parse(text) });
  assert.equal(parseDocumentJson('{"obj":{"a":1,"\\u0061" :2}}').ok, false);
  for (const depth of [12, 13]) {
    assert.equal(parseDocumentJson("[".repeat(depth) + "]".repeat(depth)).ok, depth === 12);
  }
});

test("Gate observations reject ambiguous metrics and require evidence before the verdict", () => {
  function gate(fields: string) {
    return parseClosingResult(
      "completed",
      [
        { type: "text", text: "---RESULT---\nSTATUS: done" },
        { type: "text", text: `${fields}\n---END---` },
      ],
      "GATE_DOCS",
    ).verdict;
  }

  const evidence =
    'OBSERVE: {"exitStatuses":[0],"diagnostics":[],"DOCS_DIFF_STAT":"1 file","FILE_SIZES":{"README.md":10},"LEAKAGE_HITS":0}';
  assert.equal(gate(`${evidence}\nVERDICT: PASS`), "PASS");
  assert.equal(gate(`VERDICT: PASS\n${evidence}`), "FAIL");
  const duplicate = evidence.replace('{"exitStatuses"', '{"exitStatuses":[1],"exitStatuses"');
  assert.equal(gate(`${duplicate}\nVERDICT: PASS`), "FAIL");
});

test("Stage rendering ignores headings in fenced examples and preserves numbered worker inputs", () => {
  const raw = fs.readFileSync("packages/dsh-software-engineer/prompts/meta.md", "utf8");
  const sample = "````text\n```\n## W5 Example only\n````";
  const prompt = loadCanonicalPrompt(
    raw.replace("## Identity", `## Identity\n${sample}`),
    "routes",
  );
  assert.ok(prompt.coordinatorForStage("trigger").includes(sample));
  assert.match(prompt.coordinator, /Dispatch: W0\.Ci[^]*?SKILLS_TURN1\s*:/);
  assert.doesNotMatch(prompt.coordinator, /Result fields: .*TASK_INPUTS/);
});

test("Static specifiers include re-exports, calls and template expressions", () => {
  const source = `export * as h from './host'; export {a} from './store';
    const a = import(/* note */ 'node:fs', { with: {} });
    const b = \`value: \${require("node:\\x6es")}\`;
    const c = require(\`node:net\`);`;
  assert.deepEqual(
    [...importSpecifiers("js", source)],
    ["./host", "./store", "node:fs", "node:ns", "node:net"],
  );
});

test("Language-specific imports preserve aliases, groups and source order", () => {
  assert.deepEqual(
    [...importSpecifiers("go", 'import (alias "os"; /* "net" */ _ `io/fs`)')],
    ["os", "io/fs"],
  );
  assert.deepEqual(
    [...importSpecifiers("rs", "/* use std::fs; */ pub use std::{fmt, net::TcpStream as T};")],
    ["std::fmt", "std::net::TcpStream"],
  );
  assert.deepEqual(
    [...importSpecifiers("py", '"""\nimport os\n"""\nimport a as b, socket\nfrom .host import x')],
    ["a", "socket", ".host"],
  );
});

test("Unit D5: handoff decodes protocolTraces (Traces | None) and rejects invalid", () => {
  const validTraces = parseHandoffBytes(
    makePlan({
      tag: "Traces",
      flows: [{ id: "checkout-ok", trace: CHECKOUT_TESTS }],
    }),
    1,
  );
  assert.equal(validTraces.ok, true);

  const validNone = parseHandoffBytes(makePlan({ tag: "None", reason: "pure math helper" }), 1);
  assert.equal(validNone.ok, true);

  assert.equal(parseHandoffBytes(makePlan(undefined), 1).ok, false);
  assert.equal(
    parseHandoffBytes(
      makePlan({
        tag: "Traces",
        flows: [{ id: "bad-live", trace: "[A.B] In: X -> paymentPort.live" }],
      }),
      1,
    ).ok,
    false,
  );

  const missingConformanceObj = JSON.parse(
    Buffer.from(
      makePlan({
        tag: "Traces",
        flows: [{ id: "checkout-ok", trace: CHECKOUT_TESTS }],
      }),
    ).toString("utf8"),
  ) as { units: Array<{ roleInputs: { tests: { writePaths: string[] } } }> };
  missingConformanceObj.units[0]!.roleInputs.tests.writePaths = ["tests/checkout.smoke.test.ts"];
  const rejected = parseHandoffBytes(Buffer.from(JSON.stringify(missingConformanceObj), "utf8"), 1);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.match(rejected.error.message, /must include a \*\.conformance\.test\.<ext> path/);
  }
});

test("whole-codebase parser hardening: CRLF/BOM result blocks, info-string mermaid fences, Rust/Python import lexing, and nested OBSERVE JSON", () => {
  // 1. CRLF + BOM in worker ---RESULT--- block
  const crlfResult = parseResultBlock(
    "\uFEFF---RESULT---\r\nSTATUS: done\r\nSUMMARY: ok\r\n---END---\r\n",
  );
  assert.ok(crlfResult);
  assert.equal(crlfResult.status, "done");
  assert.equal(crlfResult.fields.SUMMARY, "ok");

  // 2. Markdown protocol validator blocks mermaid with info-string attrs and accepts indented text fences with attrs
  const mermaidBypass = validateMarkdownProtocolBlocks(
    "W2.APP_DESIGN",
    '```mermaid title="flow"\ngraph LR\n  A-->B\n```',
  );
  assert.equal(mermaidBypass.ok, false);
  const validAttrFence = validateMarkdownProtocolBlocks(
    "W2.APP_DESIGN",
    '  ```text title="Order Flow"\n  [Orders.Order] State: Draft\n    → In: Pay\n      → Draft -> Paid\n  ```',
  );
  assert.equal(validAttrFence.ok, true);

  // 3. Nested JSON inside GATE_DOCS OBSERVE summary still extracts outer metrics
  const gateMetrics = parseGateObserveMetrics([
    {
      role: "GATE_DOCS",
      verdict: "PASS",
      summary:
        'OBSERVE={"FILE_SIZES":{"README.md":1200},"LEAKAGE_HITS":0,"DOCS_DIFF_STAT":"1 file"}',
    },
  ]);
  assert.equal(gateMetrics.length, 1);
  assert.equal(gateMetrics[0]?.metrics.LEAKAGE_HITS, 0);

  // 4. Rust nested block comments, Rust raw strings, and Python escaped triple-quotes do not produce false imports
  assert.equal(importLanguage("core.rs"), "rs");
  assert.equal(importLanguage("core.py"), "py");
  const rsCode =
    '/* outer /* inner */ use std::fs; */\nlet s = r#"use std::net::TcpStream;"#;\nuse crate::model;\n';
  const pyCode = 'doc = """hello \\"\\"\\" import subprocess """\nimport dataclasses\n';
  const rsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "imports-hardening-"));
  try {
    fs.writeFileSync(path.join(rsTmp, "core.rs"), rsCode, "utf8");
    fs.writeFileSync(path.join(rsTmp, "core.py"), pyCode, "utf8");
    assert.equal(verifyCoreImportBoundary(rsTmp, ["core.rs", "core.py"]).ok, true);
  } finally {
    fs.rmSync(rsTmp, { recursive: true, force: true });
  }
  assert.equal(typeof extractSpecifiers, "function");

  // 5. Role artifact verdict check ignores fenced example headings and handles leading BOM
  const fencedVerdictDoc = [
    "\uFEFF# Review",
    "```markdown",
    "## Verdict: PASS",
    "```",
    "## Verdict: FAIL",
  ].join("\n");
  assert.equal(validateRoleArtifact("W3.REVIEW", fencedVerdictDoc, "PASS").ok, false);
  assert.equal(validateRoleArtifact("W3.REVIEW", fencedVerdictDoc, "FAIL").ok, true);

  // 6. Verified journal frame fails closed (returns null, never throws) on valid-SHA256 non-JSON payload
  const corruptData = "not-json{";
  const sha = createHash("sha256").update(corruptData, "utf8").digest("hex");
  assert.equal(parseVerifiedJournalFrame(`v1 ${sha}\n${corruptData}`), null);
});
