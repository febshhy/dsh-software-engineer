import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { importSpecifiers } from "../../packages/dsh-software-engineer/src/core.imports.js";
import { parseProtocolAst } from "../../packages/dsh-software-engineer/src/core.protocol.js";
import {
  parseTrace,
  validateMarkdownProtocolBlocks,
} from "../../packages/dsh-software-engineer/src/core.trace.js";
import { validateContextTemplate } from "../../packages/dsh-software-engineer/src/guards.routes.js";
import { verifyCoreImportBoundary } from "../../packages/dsh-software-engineer/src/host.trace.js";
import {
  calcAnchoredScroll,
  calcFitZoom,
  calcMinimapLayout,
  clampDiagramZoom,
  nextPathFilter,
  parsePathFilter,
  stepCyclicIndex,
} from "../../packages/dsh-software-engineer-ui/src/browser.diagrams.nav.js";
import { createUiShell } from "../../packages/dsh-software-engineer-ui/src/client.js";
import { parseSnapshot } from "../../packages/dsh-software-engineer-ui/src/core.js";
import {
  renderArchitectureDiagram,
  renderTraceabilityDiagram,
} from "../../packages/dsh-software-engineer-ui/src/diagrams.js";
import { precomputeSnapshotLayouts } from "../../packages/dsh-software-engineer-ui/src/indexer.elk.js";
import {
  architectureLayoutKey,
  traceabilityLayoutKey,
} from "../../packages/dsh-software-engineer-ui/src/layout.js";
import { VIEW_MESSAGES } from "../../packages/dsh-software-engineer-ui/src/messages.js";
import { evaluateSnapshotDiagrams } from "../../packages/dsh-software-engineer-ui/src/protocol.evaluate.js";

test("Cross-domain map, per-domain focus views, parallel edge bundling, diagnostics overlay, and interactive controls", async () => {
  const trace = [
    "[AcquisitionExecution.AcquisitionRun] State: Idle",
    "  → In: StartRun",
    "    → Idle -> Running",
    "    → Fx: OpenStorage -> [BronzeLedger.StorageShard] In: OpenStorage",
    "    → Fx: QueueBatch -> [BronzeLedger.StorageShard] In: QueueBatch",
    "    → Fx: CheckpointAndClose -> [BronzeLedger.StorageShard] In: CheckpointAndClose",
    "[BronzeLedger.StorageShard] State: Closed",
    "  → In: OpenStorage",
    "    → Closed -> Open",
  ].join("\n");

  const protocols = [
    { sourcePath: "designs/02-app-architecture.md", label: "Ingestion", text: trace },
  ];
  const layouts = await precomputeSnapshotLayouts({ protocols });
  assert.ok(
    Object.keys(layouts).some((k) => k.startsWith("domdeps:")),
    "expected ELK layout for Cross-Domain Dependency Map",
  );
  assert.ok(
    Object.keys(layouts).some((k) => k.startsWith("perdom:")),
    "expected ELK layout for Per-Domain Focused View",
  );

  const parsed = parseSnapshot({
    schemaVersion: 1,
    sequence: 1,
    runId: "run-domain-views",
    stateTag: "Pipeline",
    slotDir: ".wave/domain-views",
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
  const c = createUiShell("session-domain-views", {
    rpc: { fetchSnapshot: async () => parsed.value, subscribe: () => () => {} },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  c.dispatch({ tag: "SelectPhase", phase: "execute" });
  const html = c.renderHtml();
  c.dispose();

  // Cross-domain dependency map & per-domain focused views
  assert.match(html, /Domain dependencies/);
  assert.match(html, /Domain focus · AcquisitionExecution/);
  assert.match(html, /Domain focus · BronzeLedger/);
  assert.match(html, /protocolExternalNode/);
  // Parallel edge bundling (3 Fx edges -> 1 bundled edge labeled "3 msgs")
  assert.match(html, /3 msgs/);
  assert.match(html, /data-edge-details=/);
  // Visual diagnostics overlay (QueueBatch & CheckpointAndClose are unspecified receptions on StorageShard)
  assert.match(html, /protocolNodeWarn/);
  assert.match(html, /protocolDiagDotWarn/);
  assert.match(html, /data-node-diagnostics=/);
  assert.match(html, /diagramLegend-warning/);
  // Interactive view toggles, domain filter bar, and fullscreen inspector
  assert.match(html, /data-diagram-action="toggle-labels"/);
  assert.match(html, /data-diagram-action="cycle-filter"/);
  assert.match(html, /data-diagram-domain-bar/);
  assert.match(html, /data-diagram-inspector/);
  // Dead-end sink state detection (Running/Open have no outgoing transitions and are non-terminal), search, warning stepper, minimap, drill-down
  assert.match(html, /Dead-end state: no outgoing transitions/);
  assert.match(html, /data-diagram-search/);
  assert.match(html, /data-diagram-action="next-warning"/);
  assert.match(html, /data-diagram-minimap/);
  assert.match(html, /data-machine-symbol="BronzeLedger\.StorageShard"/);
  // Proposal #6: phase-header protocol health pill
  assert.match(html, /data-diagram-jump-health/);
});

test("Workflow UI ergonomics: guide shortcuts, cross-diagram nav, W5 coverage checklist, and rewind revision delta", async () => {
  const expectedTrace = [
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → Draft -> AwaitingPayment",
    "  → In: PayOk (Fact)",
    "    → AwaitingPayment -> Paid",
    "  → In: PayFail (Fact)",
    "    → AwaitingPayment -> Failed",
  ].join("\n");
  const observedTrace = [
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → Draft -> AwaitingPayment",
    "  → In: PayOk (Fact)",
    "    → AwaitingPayment -> Paid",
  ].join("\n");

  const protocols = [
    { sourcePath: ".wave/demo/.01.impl", label: "Order Flow · order-flow", text: expectedTrace },
  ];
  const handoffUnits = [
    {
      id: "U1",
      slug: "orders-core",
      dependsOn: [],
      requiredGates: ["GATE_BEH" as const],
      writePaths: ["src/orders.ts"],
      frIds: ["FR-001"],
    },
  ];
  const overview = {
    frs: [{ id: "FR-001", statement: "Orders core submission", status: "addressed" as const }],
    invariants: [],
    modules: [{ name: "orders", action: "create" }],
  };
  const architecture = {
    modules: [
      { name: "orders", action: "create", types: ["Order"], errors: [], ports: ["payPort"] },
    ],
    surfaces: [],
    errorBuckets: { ParseError: 0, DomainError: 1, InfraError: 0, Defect: 0 },
    securityFindings: [],
  };
  const layouts = await precomputeSnapshotLayouts({
    protocols,
    handoffUnits,
    overview,
    architecture,
  });
  const parsed = parseSnapshot({
    schemaVersion: 1,
    sequence: 5,
    runId: "run-ui-ergo",
    stateTag: "Impl",
    slotDir: ".wave/demo",
    worktreeStage: "all",
    unitId: "U1",
    handoffFile: ".01.impl",
    requiredGates: ["GATE_BEH"],
    passedGates: [],
    bands: [],
    attempts: [
      {
        attemptId: "a1",
        nodeId: "p1",
        role: "W3.Pi",
        status: "settled",
        verdict: "FAIL",
        invalidated: true,
      },
      {
        attemptId: "a2",
        nodeId: "p1",
        role: "W3.Pi",
        status: "settled",
        verdict: "PASS",
      },
    ],
    handoffUnits,
    artifacts: [
      {
        kind: "design",
        label: "Orders Core",
        path: ".wave/demo/designs/orders.md",
        exists: true,
        wave: 2,
        mtimeMs: 200,
      },
    ],
    overview,
    architecture,
    protocols,
    observedTraces: [
      { flowId: "order-flow", trace: observedTrace, sourcePath: ".dsh-traces/order-flow.trace" },
    ],
    lastRewind: { wave: 2, reason: "Fix missing payment failure transition" },
    lastSignOffRewindAtMs: 100,
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
    precomputedLayouts: layouts,
  });
  assert.ok(parsed.ok);

  const c = createUiShell("session-ui-ergo", {
    rpc: { fetchSnapshot: async () => parsed.value, subscribe: () => () => {} },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  c.dispatch({ tag: "SelectPhase", phase: "execute" });
  const execHtml = c.renderHtml();
  c.dispatch({ tag: "SelectPhase", phase: "impl" });
  const implHtml = c.renderHtml();
  c.dispatch({ tag: "OpenGuide" });
  const guideHtml = c.renderHtml();
  c.dispose();

  // #5: Updated guide shortcuts
  assert.match(guideHtml, /F \(in diagram\)/);
  assert.match(guideHtml, /Search nodes in fullscreen/);
  // #7: Cross-diagram navigation attributes on Traceability & Architecture nodes
  assert.match(execHtml, /data-nav-unit="U1"/);
  assert.match(execHtml, /data-nav-artifact="\.wave\/demo\/designs\/orders\.md"/);
  // #8: W5 observed vs expected protocol coverage checklist
  assert.match(implHtml, /data-protocol-coverage/);
  assert.match(implHtml, /Uncovered transitions \(1\)/);
  assert.match(implHtml, /PayFail/);
  // #9: Rewind revision delta card
  assert.match(execHtml, /Rewind revision delta/);
  assert.match(execHtml, /FAIL → <strong>PASS<\/strong>/);
  assert.match(execHtml, /1 updated files/);
});

test("Whole-process proposals: write-time semantic lint, banner copy chips, duration/retry telemetry, and host/UI parser parity", async () => {
  // #1: Semantic protocol linting at write time (.context & W1/W2 markdown)
  const factRejectedMd = [
    "# Design",
    "```text",
    "[Orders.Order] State: Paid",
    "  → In: PaymentFailed (Fact) -> Err: AlreadyPaid",
    "```",
  ].join("\n");
  const factRes = validateMarkdownProtocolBlocks("W2.APP_DESIGN", factRejectedMd);
  assert.equal(factRes.ok, false);
  assert.match(factRes.error, /fact-rejected/);

  const dupMutatesCtx = [
    "# Context: demo",
    "",
    "## Problem, Goals & Constraints",
    "Orders must be idempotent.",
    "",
    "## Domains",
    "### Domain: Orders",
    "#### Object: Order",
    "```text",
    "[Orders.Order] State: Paid",
    "  → In: PayOk (duplicate) -> Paid -> Refunded",
    "```",
  ].join("\n");
  const dupErr = validateContextTemplate(dupMutatesCtx);
  assert.ok(
    dupErr && /idempotency-violation/.test(dupErr),
    `expected idempotency-violation, got ${dupErr}`,
  );

  const directCrossMd = [
    "# Design",
    "```text",
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → [Inventory.Stock] In: Reserve -> Available -> Reserved",
    "```",
  ].join("\n");
  const crossRes = validateMarkdownProtocolBlocks("W2.APP_DESIGN", directCrossMd);
  assert.equal(crossRes.ok, false);
  assert.match(crossRes.error, /direct-cross-node-call/);

  // #2 & #3: Banner one-click command chips + duration & retry/escalation telemetry
  const signOffSnap = parseSnapshot({
    schemaVersion: 1,
    sequence: 4,
    runId: "run-proc",
    stateTag: "WaitingSignOff",
    afterWave: 3,
    slotDir: ".wave/proc-demo",
    worktreeStage: "all",
    requiredGates: [],
    passedGates: [],
    bands: [{ band: "Pi", wave: 3, completed: true, nodeIds: ["p1"] }],
    attempts: [
      {
        attemptId: "a1",
        nodeId: "p1",
        role: "W3.Pi",
        status: "settled",
        verdict: "FAIL",
        model: "sonnet",
        effort: "low",
      },
      {
        attemptId: "a2",
        nodeId: "p1",
        role: "W3.Pi",
        status: "settled",
        verdict: "PASS",
        model: "opus",
        effort: "high",
      },
    ],
    handoffUnits: [],
    artifacts: [
      {
        kind: "review",
        label: "REVIEW.md",
        path: ".wave/proc-demo/REVIEW.md",
        exists: true,
        wave: 3,
      },
    ],
    timeline: [
      { seq: 1, label: "StartPipeline", kind: "wave", wave: 0 },
      { seq: 2, label: "CompleteBand", kind: "wave", wave: 3, durationMs: 1500 },
    ],
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
  });
  assert.ok(signOffSnap.ok);
  const c = createUiShell("session-proc", {
    rpc: { fetchSnapshot: async () => signOffSnap.value, subscribe: () => () => {} },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const signOffHtml = c.renderHtml();
  c.dispose();

  assert.match(signOffHtml, /data-copy-text="GO"/);
  assert.match(signOffHtml, /data-copy-text="REVISE &lt;feedback&gt;"/);
  assert.match(signOffHtml, /2×↑/);
  assert.match(signOffHtml, /#2 · 1\.5s/);

  // #4: Host parseTrace <-> UI parseProtocolAst parser parity corpus
  const validCorpus = [
    "[Orders.Order] State: Draft\n  → In: Submit\n    → Draft -> Paid\n    → Fx: SendReceipt -> mailPort.fake",
    "[Orders.Order] In: PayOk (Fact, duplicate) -> Paid -> Paid (Fx = [])",
    "[Orders.Order] Query: GetById -> readPort.db -> OrderView",
    "[Orders.Order] State: Draft\n\t→ In: Submit -> Err: EmptyOrder (S unchanged, Fx = [])",
  ];
  for (const sample of validCorpus) {
    const hostParsed = parseTrace(sample, "any");
    const uiParsed = parseProtocolAst(sample);
    assert.equal(hostParsed.ok, true, `host parseTrace failed on valid sample:\n${sample}`);
    assert.equal(
      uiParsed.diagnostics?.length ?? 0,
      0,
      `UI parseProtocolAst reported diagnostics on valid sample:\n${sample}`,
    );
    assert.ok(
      uiParsed.roots.length > 0,
      `UI parseProtocolAst produced no roots on valid sample:\n${sample}`,
    );
  }
  const invalidCorpus = [
    "[Orders.Order] State: Draft\n  → In: Submit\n\t→ Draft -> Paid",
    "[Orders.Order] State: Draft\n    In: MissingArrow",
  ];
  for (const sample of invalidCorpus) {
    const hostParsed = parseTrace(sample, "any");
    const uiParsed = parseProtocolAst(sample);
    assert.equal(hostParsed.ok, false, `host parseTrace accepted invalid sample:\n${sample}`);
    assert.ok(
      (uiParsed.diagnostics?.length ?? 0) > 0,
      `UI parseProtocolAst accepted invalid sample:\n${sample}`,
    );
  }
});

test("Hardening fixes: cross-object unspecified-reception, perDomain key isolation, sequence queries, idle/impl chips, and pure diagram math", async () => {
  // #5: Cross-object unspecified-reception enforced at write time in .context
  const missingHandlerCtx = [
    "# Context: demo",
    "",
    "## Problem, Goals & Constraints",
    "Orders reserve stock.",
    "",
    "## Domains",
    "### Domain: Orders",
    "#### Object: Order",
    "```text",
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → Draft -> Submitted",
    "    → Fx: ReserveStock -> [Inventory.Stock] In: MissingHandler",
    "```",
    "### Domain: Inventory",
    "#### Object: Stock",
    "```text",
    "[Inventory.Stock] State: Available",
    "  → In: Reserve",
    "    → Available -> Reserved",
    "```",
  ].join("\n");
  const unspecErr = validateContextTemplate(missingHandlerCtx);
  assert.ok(
    unspecErr && /unspecified-reception/.test(unspecErr),
    `expected unspecified-reception, got ${unspecErr}`,
  );

  // #1 & #11: Multi-block perDomainLayoutKey isolation + Query interactions in sequence diagram
  const block1 = [
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → Draft -> Paid",
    "    → Fx: Reserve -> [Inventory.Stock] In: Reserve",
    "[Orders.Order] Query: GetById -> readPort.db -> OrderView",
    "[Inventory.Stock] State: Available",
    "  → In: Reserve",
    "    → Available -> Reserved",
  ].join("\n");
  const block2 = [
    "[Orders.Invoice] State: Open",
    "  → In: Settle",
    "    → Open -> Settled",
    "    → Fx: Notify -> [Inventory.Stock] In: Reserve",
    "[Inventory.Stock] State: Available",
    "  → In: Reserve",
    "    → Available -> Reserved",
  ].join("\n");
  const multiProtocols = [
    { sourcePath: "designs/01-system-overview.md", label: "Overview", text: block1 },
    { sourcePath: "designs/02-app-architecture.md", label: "App", text: block2 },
  ];
  const multiLayouts = await precomputeSnapshotLayouts({ protocols: multiProtocols });
  const ordersPerDomKeys = Object.keys(multiLayouts).filter(
    (k) => k.startsWith("perdom:") && k.endsWith(":Orders"),
  );
  assert.equal(
    ordersPerDomKeys.length,
    2,
    "expected distinct perDomainLayoutKey entries per protocol block",
  );

  // #9, #10, #11, #13, #14: Idle task card chips + health pill + NextImplFile chip + sequence Query
  const implNextSnap = parseSnapshot({
    schemaVersion: 1,
    sequence: 2,
    runId: "run-next-impl",
    stateTag: "Impl",
    slotDir: ".wave/demo-slug",
    worktreeStage: "all",
    unitId: "U1",
    handoffFile: ".01.impl",
    continuation: "NextImplFile",
    requiredGates: ["GATE_BEH"],
    passedGates: [],
    bands: [],
    attempts: [],
    handoffUnits: [
      { id: "U1", dependsOn: [], requiredGates: ["GATE_BEH"], writePaths: ["src/a.ts"] },
    ],
    artifacts: [],
    protocols: multiProtocols,
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
    precomputedLayouts: multiLayouts,
  });
  assert.ok(implNextSnap.ok);
  const c1 = createUiShell("session-next-impl", {
    rpc: { fetchSnapshot: async () => implNextSnap.value, subscribe: () => () => {} },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const implHtml = c1.renderHtml();
  c1.dispose();
  assert.match(implHtml, /data-copy-text="IMPL demo-slug \.02\.impl"/);
  assert.match(implHtml, /Query: GetById/);

  // #15: Direct unit tests for pure browser.diagrams.nav.ts math helpers
  assert.equal(parsePathFilter("happy"), "happy");
  assert.equal(parsePathFilter("errors"), "errors");
  assert.equal(parsePathFilter("bogus"), "all");
  assert.equal(nextPathFilter("all"), "happy");
  assert.equal(nextPathFilter("happy"), "errors");
  assert.equal(nextPathFilter("errors"), "all");
  assert.equal(clampDiagramZoom(0.01), 0.15);
  assert.equal(clampDiagramZoom(9), 4);
  assert.equal(calcFitZoom({ width: 1000, height: 200 }, { width: 520, height: 400 }, false), 0.5);
  assert.equal(calcFitZoom({ width: 200, height: 100 }, { width: 1032, height: 532 }, true), 2.5);
  assert.deepEqual(calcAnchoredScroll({ x: 100, y: 50 }, { x: 50, y: 25 }, 1, 2), {
    scrollLeft: 150,
    scrollTop: 75,
  });
  assert.equal(stepCyclicIndex(Number.NaN, 1, 3), 0);
  assert.equal(stepCyclicIndex(0, -1, 3), 2);
  assert.equal(stepCyclicIndex(2, 1, 3), 0);
  assert.equal(stepCyclicIndex(0, 1, 0), -1);
  assert.equal(
    calcMinimapLayout({ width: 400, height: 300, left: 0, top: 0 }, { width: 400, height: 300 }),
    null,
  );
  const mm = calcMinimapLayout(
    { width: 1480, height: 740, left: 296, top: 148 },
    { width: 740, height: 370 },
  );
  assert.ok(mm && mm.mapW === 148 && mm.vpLeft === 30 && mm.vpW === 74);
});

const declarations = `
  // import "node:fs";
  /* import x from 'node:net' */
  const example = 'import "node:http"';
  const pattern = /import "node:tls"/;
  const doc = \`require('node:os')\`;
  import "node:fs"; import x from "./pure";
  import type { A, B as C } from './types';
  import d, * as ns from './mixed';
  import { x as y } /* note */ from "./shell";
`;

test("Core import policy ignores examples but checks every statement in order", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "core-imports-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const check = (source: string) => {
    fs.writeFileSync(path.join(dir, "core.ts"), source);
    return verifyCoreImportBoundary(dir, ["core.ts", "."]);
  };
  assert.ok(check(`// import "node:fs";\nconst example = 'require("fs")';`).ok);
  const bad = check(declarations);
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.equal(bad.error, "CORE_BOUNDARY_VIOLATION:core.ts:node:fs");
  }
  assert.deepEqual(
    [...importSpecifiers("js", declarations)],
    ["node:fs", "./pure", "./types", "./mixed", "./shell"],
  );
});

test("Repeated checks use current bytes even with unchanged size and mtime", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "import-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "core.ts");
  const check = (name: string) => {
    fs.writeFileSync(file, `import "${name}";`);
    fs.utimesSync(file, 1700000000, 1700000000);
    return verifyCoreImportBoundary(dir, ["core.ts"]);
  };
  assert.ok(check("ok").ok);
  assert.ok(check("ok").ok);
  const violation = check("os");
  assert.equal(violation.ok, false);
  if (!violation.ok) {
    assert.equal(violation.error, "CORE_BOUNDARY_VIOLATION:core.ts:os");
  }
  assert.ok(check("ok").ok);
});

test("Identical bytes are checked against each language's own import policy", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "import-lang-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ["core.ts", "core.go"]) {
    fs.writeFileSync(path.join(dir, name), 'import "io/fs";');
  }
  assert.ok(verifyCoreImportBoundary(dir, ["core.ts"]).ok);
  const violation = verifyCoreImportBoundary(dir, ["core.go"]);
  assert.equal(violation.ok, false);
  if (!violation.ok) {
    assert.equal(violation.error, "CORE_BOUNDARY_VIOLATION:core.go:io/fs");
  }
});

test("Tree-sitter agrees on TypeScript import declaration sources", (t) => {
  const rule = `id: imports
language: TypeScript
rule:
  kind: string
  inside:
    kind: import_statement
    field: source
severity: info`;
  const result = spawnSync(
    "ast-grep",
    ["scan", "--inline-rules", rule, "--stdin", "--json=compact"],
    {
      input: declarations,
      encoding: "utf8",
    },
  );
  if (result.error && "code" in result.error && result.error.code === "ENOENT") {
    return t.skip("TOOL_MISSING:ast-grep");
  }
  assert.equal(result.status, 0, result.stderr);
  const nodes: { text: string }[] = JSON.parse(result.stdout);
  assert.deepEqual(
    [...importSpecifiers("js", declarations)],
    nodes.map((node) => node.text.slice(1, -1)),
  );
});

test("ELK-only traceability & architecture diagrams (no legacy layout fallback) and pure self-evaluation", async () => {
  const msg = (k: keyof typeof VIEW_MESSAGES.en) => VIEW_MESSAGES.en[k];
  const overview = {
    modules: [{ name: "core.order", action: "create" }],
    frs: [{ id: "FR-001", statement: "Order transitions cleanly", status: "addressed" as const }],
    invariants: [{ name: "order_valid", derivation: "domain" }],
  };
  const architecture = {
    modules: [
      { name: "core.order", action: "create", types: ["Order"], errors: [], ports: ["db.orders"] },
    ],
    errorBuckets: { ParseError: 0, DomainError: 1, InfraError: 0, Defect: 0 },
    surfaces: [{ name: "OrderPanel", type: "gui" }],
    securityFindings: [],
  };
  const handoffUnits = [
    {
      id: "U1",
      dependsOn: [],
      requiredGates: ["GATE_BEH" as const],
      writePaths: ["src/core.order.ts"],
      frIds: ["FR-001"],
      invariantSlugs: ["order_valid"],
    },
  ];

  // Without ELK precomputed layouts, no legacy SVG is rendered
  assert.equal(renderTraceabilityDiagram({ overview, architecture, handoffUnits }, msg, "se"), "");
  const archNoElk = renderArchitectureDiagram(architecture, handoffUnits, msg, "se");
  assert.doesNotMatch(archNoElk, /<svg\b/);

  // With ELK precomputed layouts, both diagrams render using data-layout-engine="elk"
  const layouts = await precomputeSnapshotLayouts({ overview, architecture, handoffUnits });
  assert.ok(layouts[traceabilityLayoutKey()], "expected ELK layout for traceability diagram");
  assert.ok(layouts[architectureLayoutKey()], "expected ELK layout for architecture diagram");

  const traceHtml = renderTraceabilityDiagram(
    { overview, architecture, handoffUnits },
    msg,
    "se",
    true,
    layouts[traceabilityLayoutKey()],
  );
  assert.match(traceHtml, /data-layout-engine="elk"/);
  assert.match(traceHtml, /FR-001/);

  const archHtml = renderArchitectureDiagram(
    architecture,
    handoffUnits,
    msg,
    "se",
    true,
    [],
    layouts[architectureLayoutKey()],
  );
  assert.match(archHtml, /data-layout-engine="elk"/);
  assert.match(archHtml, /core\.order/);
  assert.match(archHtml, /db\.orders/);

  // Pure self-evaluation detects dead-end-state and unspecified-reception and emits concrete improvement actions
  const warnTrace = [
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → Draft -> StuckState",
    "    → Fx: Notify -> [Billing.Invoice] In: MissingHandler",
    "[Billing.Invoice] State: Open",
    "  → In: Close",
    "    → Open -> Closed",
  ].join("\n");
  const snapParsed = parseSnapshot({
    schemaVersion: 1,
    sequence: 2,
    runId: "run-eval",
    stateTag: "Pipeline",
    slotDir: ".wave/eval-demo",
    worktreeStage: "all",
    requiredGates: [],
    passedGates: [],
    bands: [],
    attempts: [],
    handoffUnits: [],
    artifacts: [],
    protocols: [{ sourcePath: "designs/02-arch.md", label: "Orders", text: warnTrace }],
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
    precomputedLayouts: layouts,
  });
  assert.ok(snapParsed.ok);
  const report = evaluateSnapshotDiagrams(snapParsed.value);
  assert.equal(report.status, "warnings");
  assert.equal(report.hasWarnings, true);
  assert.equal(report.hasErrors, false);
  assert.ok(report.diagnostics.some((d) => d.code === "dead-end-state"));
  assert.ok(report.diagnostics.some((d) => d.code === "unspecified-reception"));
  assert.ok(
    report.improvements.some((i) => i.code === "dead-end-state" && /StuckState/.test(i.action)),
  );
  assert.ok(
    report.improvements.some(
      (i) => i.code === "unspecified-reception" && /Billing\.Invoice/.test(i.action),
    ),
  );
});
