import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateContextTemplate } from "../../packages/dsh-software-engineer/src/guards.routes.js";
import {
  resetObservedTraces,
  verifyCoreImportBoundary,
  verifyObservedTraces,
} from "../../packages/dsh-software-engineer/src/host.trace.js";
import { createUiShell } from "../../packages/dsh-software-engineer-ui/src/client.js";
import {
  parseSnapshot,
  type WorkflowUiSnapshot,
} from "../../packages/dsh-software-engineer-ui/src/core.js";
import { parseContextDocument } from "../../packages/dsh-software-engineer-ui/src/extract.js";
import { precomputeSnapshotLayouts } from "../../packages/dsh-software-engineer-ui/src/indexer.elk.js";
import {
  indexSlotArtifactsReadOnly,
  indexWorkspaceTasksReadOnly,
} from "../../packages/dsh-software-engineer-ui/src/indexer.js";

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

test("Integration UI-1: host verifyObservedTraces and resetObservedTraces are deterministic", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-trace-"));
  try {
    const traces = {
      tag: "Traces" as const,
      flows: [{ id: "checkout-ok", trace: CHECKOUT_TESTS }],
    };

    const missing = verifyObservedTraces(ws, traces);
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.match(missing.error, /^TRACE_UNCOVERED:checkout-ok/);
    }

    const dir = path.join(ws, ".dsh-traces");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "checkout-ok.trace"), CHECKOUT_TESTS, "utf8");
    const matched = verifyObservedTraces(ws, traces);
    assert.equal(matched.ok, true);

    fs.writeFileSync(
      path.join(dir, "checkout-ok.trace"),
      CHECKOUT_TESTS.replace("Draft -> AwaitingPayment", "Draft -> Paid"),
      "utf8",
    );
    const mismatched = verifyObservedTraces(ws, traces);
    assert.equal(mismatched.ok, false);
    if (!mismatched.ok) {
      assert.match(mismatched.error, /^TRACE_MISMATCH:checkout-ok@0\/1\/0\/0/);
    }

    resetObservedTraces(ws);
    assert.equal(fs.existsSync(dir), false);
    assert.equal(verifyObservedTraces(ws, { tag: "None", reason: "no flows" }).ok, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("Integration UI-2: host verifyCoreImportBoundary enforces pure Core across toolchains", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-boundary-"));
  try {
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src/core.order.ts"), `export const x = 1;\n`, "utf8");
    fs.writeFileSync(
      path.join(ws, "src/shell.order.ts"),
      `import fs from "node:fs";\nexport const read = fs.readFileSync;\n`,
      "utf8",
    );
    assert.equal(
      verifyCoreImportBoundary(ws, ["src/core.order.ts", "src/shell.order.ts"]).ok,
      true,
    );

    fs.writeFileSync(
      path.join(ws, "src/core.order.ts"),
      `import fs from "node:fs";\nexport const f = fs;\n`,
      "utf8",
    );
    const tsBad = verifyCoreImportBoundary(ws, ["src/core.order.ts"]);
    assert.equal(tsBad.ok, false);
    if (!tsBad.ok) {
      assert.match(tsBad.error, /^CORE_BOUNDARY_VIOLATION:src\/core\.order\.ts:node:fs$/);
    }

    fs.writeFileSync(
      path.join(ws, "src/core.order.ts"),
      `import { run } from "./shell.order.js";\nexport const r = run;\n`,
      "utf8",
    );
    const layerBad = verifyCoreImportBoundary(ws, ["src/core.order.ts"]);
    assert.equal(layerBad.ok, false);
    if (!layerBad.ok) {
      assert.match(
        layerBad.error,
        /^CORE_BOUNDARY_VIOLATION:src\/core\.order\.ts:\.\/shell\.order\.js$/,
      );
    }

    fs.writeFileSync(path.join(ws, "src/core_order.rs"), `use std::fs::read_to_string;\n`, "utf8");
    assert.equal(verifyCoreImportBoundary(ws, ["src/core_order.rs"]).ok, false);

    fs.writeFileSync(path.join(ws, "src/core_order.py"), `import subprocess\n`, "utf8");
    assert.equal(verifyCoreImportBoundary(ws, ["src/core_order.py"]).ok, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("Integration UI-3: valid world-model .context renders accurate UI counts, subheadings, ELK FSMs, and CFSM In: labels", async () => {
  const richOrderBlock = [
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → Draft -> AwaitingPayment",
    "    → Fx: ChargeCard -> [Billing.Charge] In: Create",
    "  → In: Submit -> Err: EmptyOrder (S unchanged, Fx = [])",
    "  → In: Cancel",
    "    → Draft -> Cancelled",
    "",
    "[Orders.Order] State: AwaitingPayment",
    "  → In: PaymentSucceeded (Fact)",
    "    → AwaitingPayment -> Paid",
    "    → Fx: ReserveStock -> [Inventory.Stock] In: Reserve",
    "    → Fx: SendReceipt",
    "  → In: PaymentSucceeded (Fact, duplicate)",
    "    → Paid -> Paid (Fx = [])",
    "  → In: PaymentFailed (Fact)",
    "    → AwaitingPayment -> Failed",
    "    → Fx: ReleaseHold -> [Billing.Charge] In: Void",
  ].join("\n");
  assert.ok(richOrderBlock.length > 512, "fixture must exceed legacy 512-char cap");

  const contextMd = [
    "# Context: checkout-world",
    "",
    "## Problem, Goals & Constraints",
    "### Problem",
    "Duplicate payment webhooks currently reserve inventory twice.",
    "### Goals",
    "- Order transitions cleanly from Draft to Paid and reserves Stock once.",
    "### Constraints",
    "- Duplicate PaymentSucceeded facts must be idempotent no-ops.",
    "",
    "## Domains",
    "",
    "### Domain: Orders",
    "Order lifecycle rules.",
    "",
    "#### Object: Order",
    "```text",
    richOrderBlock,
    "```",
    "",
    "### Domain: Inventory",
    "Stock reservation rules.",
    "",
    "#### Object: Stock",
    "```text",
    "[Inventory.Stock] State: Available",
    "  → In: Reserve",
    "    → Available -> Reserved",
    "```",
  ].join("\n");

  assert.equal(validateContextTemplate(contextMd), null);
  const summary = parseContextDocument(contextMd);
  assert.equal(summary.domainObjects.length, 2);
  const precomputedLayouts = await precomputeSnapshotLayouts({
    contextDomainObjects: summary.domainObjects,
  });
  const snap: WorkflowUiSnapshot = {
    schemaVersion: 1,
    sequence: 1,
    runId: "run-world",
    stateTag: "Pipeline",
    slotDir: ".wave/checkout-world",
    worktreeStage: "all",
    requiredGates: [],
    passedGates: [],
    bands: [],
    attempts: [],
    handoffUnits: [],
    artifacts: [],
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
    contextSummary: summary,
    precomputedLayouts,
  };
  const c = createUiShell("session-world", {
    rpc: {
      fetchSnapshot: async () => snap,
      subscribe: () => () => {},
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  c.dispatch({ tag: "SelectPhase", phase: "context" });
  const html = c.renderHtml();
  c.dispose();

  assert.match(html, /Phase 0 · Problem, Goals &amp; Constraints/);
  assert.match(html, /<h4 class="guidePhaseHeading">Problem<\/h4>/);
  assert.match(html, /<h4 class="guidePhaseHeading">Goals<\/h4>/);
  assert.match(html, /<h4 class="guidePhaseHeading">Constraints<\/h4>/);
  assert.doesNotMatch(html, /### Problem/);
  assert.match(html, /Orders\.Order<\/strong> — 5 states · 6 transitions · 4 fx/);
  assert.match(html, /Inventory\.Stock<\/strong> — 2 states · 1 transitions · 0 fx/);
  assert.match(html, /data-layout-engine="elk"/);
  assert.match(html, /Err: EmptyOrder/);
  assert.match(html, /Object interactions · Domains/);
  assert.match(html, /ReserveStock/);
  assert.match(html, /In: Reserve/);
  assert.match(html, /ChargeCard/);
  assert.match(html, /In: Create/);

  // Verify EXECUTE provness/ indexing: explicit Verdict precedence (even with "0 failed / 0 counterexamples" in output), numeric v10 > v2 sort, pbt_fuzz tool detection, and wave 3 app-* attribution
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trace14-exec-ui-"));
  try {
    const slotDir = ".wave/checkout-world";
    fs.mkdirSync(path.join(tmp, slotDir), { recursive: true });
    fs.mkdirSync(path.join(tmp, "provness", "checkout-world", "order-idempotency", "v2"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(tmp, "provness", "checkout-world", "order-idempotency", "v10"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmp, "provness", "checkout-world", "order-idempotency", "v2", "result.md"),
      "# order-idempotency\n## Verdict: COUNTEREXAMPLE\n## Invariant\nDuplicate facts are no-ops\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmp, "provness", "checkout-world", "order-idempotency", "v10", "result.md"),
      "# order-idempotency\n## Verdict: PROVED\n## Invariant\nDuplicate facts are no-ops\n## Output\npbt_fuzz: 1000 cases, 0 failed, 0 counterexamples\n",
      "utf8",
    );
    const indexed = indexSlotArtifactsReadOnly(tmp, slotDir);
    assert.equal(indexed.invariants.length, 1);
    assert.equal(indexed.invariants[0]?.version, "v10");
    assert.equal(indexed.invariants[0]?.status, "PROVED");
    assert.equal(indexed.invariants[0]?.tool, "pbt_fuzz");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("large multi-domain .context (>16KB, >256 steps) indexes and renders ELK diagrams in idle task card", async () => {
  const objectBlocks: string[] = [];
  for (let i = 1; i <= 12; i++) {
    const nextIdx = (i % 12) + 1;
    const transitions: string[] = [];
    for (let t = 1; t <= 8; t++) {
      transitions.push(
        `  → In: Step${t}(payload_${t})`,
        `    → S${t - 1} -> S${t}`,
        `    → Fx: Emit${t} -> [Domain${nextIdx}.Obj${nextIdx}] In: Step1`,
      );
    }
    objectBlocks.push(
      `### Domain: Domain${i}`,
      `Domain ${i} world rules and operational invariants for high-volume context testing.`,
      "",
      `#### Object: Obj${i}`,
      "```text",
      `[Domain${i}.Obj${i}] State: S0 | S1 | S2 | S3 | S4 | S5 | S6 | S7 | S8`,
      ...transitions,
      "```",
      "",
    );
  }
  const largeContext = [
    "# Context: large-world",
    "",
    "## Problem, Goals & Constraints",
    "",
    "### Problem",
    "Multi-domain world model exceeding 16KB and 256 protocol steps must still render all context diagrams.",
    "### Constraints",
    ...Array.from(
      { length: 80 },
      (_, idx) =>
        `- Constraint ${idx + 1}: deterministic idempotent world transitions and strict auditability across all domains.`,
    ),
    "",
    "## Domains",
    "",
    ...objectBlocks,
  ].join("\n");

  assert.ok(
    Buffer.byteLength(largeContext, "utf8") > 16_384,
    "fixture must exceed legacy 16KB cap",
  );
  assert.equal(validateContextTemplate(largeContext), null);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-large-ctx-"));
  try {
    const slotDir = path.join(tmp, ".wave", "large-world");
    fs.mkdirSync(slotDir, { recursive: true });
    fs.writeFileSync(path.join(slotDir, ".context"), largeContext, "utf8");

    const tasks = indexWorkspaceTasksReadOnly(tmp);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.slug, "large-world");
    assert.equal(tasks[0]?.stage, "Context");
    assert.ok(tasks[0]?.problem, "expected indexed task problem summary");
    assert.equal(tasks[0]?.domainObjects?.length, 12);

    const precomputedLayouts = await precomputeSnapshotLayouts({ tasks });
    assert.equal(Object.keys(precomputedLayouts).length, 26);

    const parsed = parseSnapshot({
      schemaVersion: 1,
      sequence: 1,
      runId: null,
      stateTag: "Idle",
      worktreeStage: "all",
      requiredGates: [],
      passedGates: [],
      bands: [],
      attempts: [],
      handoffUnits: [],
      artifacts: [],
      activeScopes: [],
      failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
      tasks,
      precomputedLayouts,
    });
    assert.ok(parsed.ok);
    assert.equal(parsed.value.tasks?.[0]?.domainObjects?.length, 12);
    assert.equal(Object.keys(parsed.value.precomputedLayouts ?? {}).length, 26);

    const c = createUiShell("session-large-ctx", {
      rpc: { fetchSnapshot: async () => parsed.value, subscribe: () => () => {} },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.dispatch({ tag: "SelectPhase", phase: "context" });
    const html = c.renderHtml();
    c.dispose();

    const elkCount = (html.match(/data-layout-engine="elk"/g) ?? []).length;
    assert.equal(elkCount, 26);
    assert.match(html, /Object interactions · Domains/);
    assert.match(html, /Domain1\.Obj1/);
    assert.match(html, /Domain12\.Obj12/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("large design-doc protocol block (>4KB, >256 steps) and >48-unit DAG index and render ELK diagrams", async () => {
  const transitions: string[] = [];
  for (let i = 1; i <= 90; i++) {
    transitions.push(
      `  → In: Step${i}(arg_${i})`,
      `    → S${i - 1} -> S${i}`,
      `    → Fx: Emit${i} -> [Sink.Core] In: Accept${i}`,
    );
  }
  const bigProtocol = [
    "[Engine.Core] State: S0",
    ...transitions,
    "[Sink.Core] State: Ready",
    "  → In: Accept1",
    "    → Ready -> Done",
  ].join("\n");
  assert.ok(bigProtocol.length > 4_000, "protocol block must exceed legacy 4KB cap");

  const archMd = [
    "# App Architecture",
    "",
    "## Message Protocol",
    "",
    "```text",
    bigProtocol,
    "```",
  ].join("\n");

  const units = Array.from({ length: 52 }, (_, idx) => ({
    id: `U${idx + 1}`,
    slug: `unit-${idx + 1}`,
    dependsOn: idx > 0 ? [`U${idx}`] : [],
    requiredGates: ["GATE_BEH"],
    roleInputs: { code: { writePaths: [`src/u${idx + 1}.ts`] } },
  }));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-large-diagrams-"));
  try {
    const slotDir = ".wave/big-design";
    fs.mkdirSync(path.join(tmp, slotDir, "designs"), { recursive: true });
    fs.writeFileSync(path.join(tmp, slotDir, "designs", "02-app-architecture.md"), archMd, "utf8");
    fs.writeFileSync(
      path.join(tmp, slotDir, ".01.impl"),
      JSON.stringify({ schemaVersion: 1, units }),
      "utf8",
    );

    const indexed = indexSlotArtifactsReadOnly(tmp, slotDir);
    assert.equal(indexed.protocols.length, 1);
    assert.equal(indexed.handoffUnits.length, 52);

    const precomputedLayouts = await precomputeSnapshotLayouts({
      protocols: indexed.protocols,
      handoffUnits: indexed.handoffUnits,
    });
    assert.ok(precomputedLayouts["unit-dag"], "expected ELK layout for 52-unit DAG");
    assert.equal(precomputedLayouts["unit-dag"]?.nodes.length, 52);

    const parsed = parseSnapshot({
      schemaVersion: 1,
      sequence: 1,
      runId: "run-big",
      stateTag: "Impl",
      slotDir,
      worktreeStage: "all",
      requiredGates: [],
      passedGates: [],
      bands: [],
      attempts: [],
      handoffUnits: indexed.handoffUnits,
      artifacts: indexed.artifacts,
      protocols: indexed.protocols,
      activeScopes: [],
      failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
      precomputedLayouts,
    });
    assert.ok(parsed.ok);
    assert.equal(parsed.value.precomputedLayouts?.["unit-dag"]?.nodes.length, 52);

    const c = createUiShell("session-big-diagrams", {
      rpc: { fetchSnapshot: async () => parsed.value, subscribe: () => () => {} },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.dispatch({ tag: "SelectPhase", phase: "execute" });
    const execHtml = c.renderHtml();
    c.dispatch({ tag: "SelectPhase", phase: "impl" });
    const implHtml = c.renderHtml();
    c.dispose();

    assert.match(execHtml, /Engine\.Core/);
    assert.match(execHtml, /data-layout-engine="elk"/);
    assert.doesNotMatch(execHtml, /protocolFallback/);
    assert.match(implHtml, /class="dagEdges" data-layout-engine="elk"/);
    assert.match(implHtml, /data-unit="U52"/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ELK diagrams enforce start/terminal ordering, UML sequence diagrams, contextual legends, and fullscreen toolbar ergonomics", async () => {
  const trace = [
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → Draft -> AwaitingPayment",
    "    → Fx: ChargeCard -> paymentPort.live -> [Orders.Order] In: PaymentSucceeded (Fact)",
    "  → In: PaymentSucceeded (Fact)",
    "    → AwaitingPayment -> Paid",
    "    → Fx: ReserveStock -> [Inventory.Stock] In: Reserve",
    "  → In: PaymentSucceeded (duplicate) -> Paid -> Paid (Fx = [])",
    "  → In: Submit -> Err: AlreadySubmitted (S unchanged, Fx = [])",
    "[Inventory.Stock] State: Available",
    "  → In: Reserve",
    "    → Available -> Reserved",
  ].join("\n");

  const protocols = [
    { sourcePath: "designs/02-app-architecture.md", label: "Order Flow", text: trace },
  ];
  const layouts = await precomputeSnapshotLayouts({ protocols });
  const orderLayoutKey = Object.keys(layouts).find((k) => k.endsWith(":Orders.Order"));
  assert.ok(orderLayoutKey, "expected ELK layout for Orders.Order state machine");
  const orderLayout = layouts[orderLayoutKey]!;
  const draftNode = orderLayout.nodes.find((n) => n.label === "Draft");
  const paidNode = orderLayout.nodes.find((n) => n.label === "Paid");
  assert.ok(draftNode && paidNode, "expected Draft and Paid nodes");
  assert.ok(
    draftNode.x < paidNode.x,
    `expected Draft (x=${draftNode.x}) to precede terminal Paid (x=${paidNode.x})`,
  );

  const parsed = parseSnapshot({
    schemaVersion: 1,
    sequence: 1,
    runId: "run-elk-ergo",
    stateTag: "Pipeline",
    slotDir: ".wave/elk-ergo",
    worktreeStage: "all",
    requiredGates: [],
    passedGates: [],
    bands: [],
    attempts: [],
    handoffUnits: [],
    artifacts: [],
    protocols,
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
    precomputedLayouts: layouts,
  });
  assert.ok(parsed.ok);
  const c = createUiShell("session-elk-ergo", {
    rpc: { fetchSnapshot: async () => parsed.value, subscribe: () => () => {} },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  c.dispatch({ tag: "SelectPhase", phase: "execute" });
  const html = c.renderHtml();
  c.dispose();

  // Consensus UML sequence diagram + lifelines + numbered causal messages + port styling
  assert.match(html, /data-layout-engine="sequence"/);
  assert.match(html, /class="seqLifeline"/);
  assert.match(html, /protocolPortNode/);
  assert.match(html, /1\. ChargeCard/);
  // Contextual legend + fullscreen toolbar title & shortcut ergonomics
  assert.match(html, /class="diagramLegend"/);
  assert.match(html, /diagramLegend-start/);
  assert.match(html, /diagramLegend-terminal/);
  assert.match(html, /diagramLegend-error/);
  assert.match(html, /diagramLegend-port/);
  assert.match(html, /class="diagramToolbarTitle"/);
  assert.match(html, /class="diagramToolbarHint"/);
  assert.match(html, /aria-keyshortcuts="f"/);
  assert.match(html, /aria-keyshortcuts="1"/);
});
