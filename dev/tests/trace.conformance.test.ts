import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  diffTrace,
  lintTraceSemantics,
  parseTrace,
  renderTrace,
  validateMarkdownProtocolBlocks,
  type Trace,
  type TraceFlag,
  type TraceNode,
  type TraceStep,
} from "../../packages/dsh-software-engineer/src/core.trace.js";
import { createUuidV7Generator } from "../../packages/dsh-software-engineer/src/host.git.js";
import { NOOP_PATH_ORACLE } from "../../packages/dsh-software-engineer/src/guards.js";
import { evaluateExecCommand } from "../../packages/dsh-software-engineer/src/guards.shell.js";
import { createSpatialGridIndex, placeEdgeLabel } from "../../packages/dsh-software-engineer-ui/src/layout.js";
import { lintParsedProtocol } from "../../packages/dsh-software-engineer-ui/src/protocol.lint.js";
import { parseResultBlock } from "../../packages/dsh-software-engineer/src/core.documents.js";
import { extractSpecifiers, importLanguage } from "../../packages/dsh-software-engineer/src/core.imports.js";
import {
  lexProtocolSourceLine,
  parseProtocolAst,
  parseProtocolLine,
} from "../../packages/dsh-software-engineer/src/core.protocol.js";
import {
  resetObservedTraces,
  verifyCoreImportBoundary,
  verifyObservedTraces,
} from "../../packages/dsh-software-engineer/src/host.trace.js";
import { parseHandoffBytes } from "../../packages/dsh-software-engineer/src/store.handoff.js";
import { validateContextTemplate } from "../../packages/dsh-software-engineer/src/guards.routes.js";
import { validateRoleArtifact } from "../../packages/dsh-software-engineer/src/core.pipeline.js";
import { createUiController } from "../../packages/dsh-software-engineer-ui/src/client.js";
import { parseSnapshot, type WorkflowUiSnapshot } from "../../packages/dsh-software-engineer-ui/src/core.js";
import { parseContextDocument, parseGateObserveMetrics } from "../../packages/dsh-software-engineer-ui/src/extract.js";
import {
  indexSlotArtifactsReadOnly,
  indexWorkspaceTasksReadOnly,
  parseVerifiedJournalFrame,
} from "../../packages/dsh-software-engineer-ui/src/indexer.js";
import { precomputeSnapshotLayouts } from "../../packages/dsh-software-engineer-ui/src/indexer.elk.js";
import { parseMessageProtocol } from "../../packages/dsh-software-engineer-ui/src/protocol.js";
import {
  calcAnchoredScroll,
  calcFitZoom,
  calcMinimapLayout,
  clampDiagramZoom,
  nextPathFilter,
  parsePathFilter,
  stepCyclicIndex,
} from "../../packages/dsh-software-engineer-ui/src/browser.diagrams.nav.js";
import { makeHandoffBytes } from "./workflow.fixtures.js";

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

const CHECKOUT_PRODUCTION = `[Web.Checkout] State: Ready(tab = Payment)
  → View: Foreground(PaymentForm: enabled) | Hidden(ShippingForm)
  → Sub: BeforeUnload (while dirty)
  → In: Click(Submit)
    → Ready -> Submitting
    → View: Foreground(PaymentForm: disabled)
    → Fx(charge): POST /orders/:id/submit
      → paymentPort.live (retry, timeout)`;

const ERRORS = `[Orders.Order] In: Submit -> Err: EmptyOrder (S unchanged, Fx = [])
[Orders.Order] In: PaymentSucceeded (duplicate) -> Paid -> Paid (Fx = [])
[Orders.Order] Query: GetById -> readPort.db -> OrderView`;

function parsed(text: string, mode: "tests" | "any" = "any"): Trace {
  const result = parseTrace(text, mode);
  assert.ok(result.ok, result.ok ? "" : `line ${result.error.line}: ${result.error.reason}`);
  return result.value;
}

test("Conformance TRACE-1: skill Tests, Production and DomainError examples parse", () => {
  assert.equal(parsed(CHECKOUT_TESTS, "tests").roots.length, 1);
  assert.equal(parsed(CHECKOUT_PRODUCTION).roots[0]!.step.kind, "State");
  const errors = parsed(ERRORS, "tests");
  assert.equal(errors.roots.length, 3);
  const submit = errors.roots[0]!;
  assert.deepEqual(submit.children[0]!.step, { kind: "Err", reason: "EmptyOrder" });
  assert.deepEqual(submit.children[0]!.flags, ["noFx", "unchanged"]);
  const duplicate = errors.roots[1]!;
  assert.deepEqual(duplicate.flags, ["duplicate"]);
  assert.deepEqual(duplicate.children[0]!.step, { kind: "Transition", from: "Paid", to: "Paid" });
  assert.deepEqual(duplicate.children[0]!.flags, ["noFx"]);
});

test("Conformance TRACE-2: render is canonical and round-trips", () => {
  for (const text of [CHECKOUT_TESTS, CHECKOUT_PRODUCTION, ERRORS]) {
    const once = renderTrace(parsed(text));
    assert.equal(renderTrace(parsed(once)), once);
  }
});

test("Conformance TRACE-3: inline chain and tab indentation equal the space-indented form", () => {
  const inline = parsed("[Inventory.Stock] In: Reserve -> Available -> Reserved");
  const indented = parsed("[Inventory.Stock] In: Reserve\n  → Available -> Reserved");
  const tabbed = parsed("[Inventory.Stock] In: Reserve\n\t→ Available -> Reserved");
  assert.ok(diffTrace(inline, indented).ok);
  assert.ok(diffTrace(indented, tabbed).ok);

  const checkoutTabbed = CHECKOUT_TESTS.replace(/^( +)/gm, (m) => "\t".repeat(m.length / 2));
  assert.ok(diffTrace(parsed(CHECKOUT_TESTS, "tests"), parsed(checkoutTabbed, "tests")).ok);
});

test("Conformance TRACE-4: diff reports the first divergent step with its path", () => {
  const expected = parsed(CHECKOUT_TESTS, "tests");
  const wrongTransition = parsed(CHECKOUT_TESTS.replace("Draft -> AwaitingPayment", "Draft -> Paid"), "tests");
  const result = diffTrace(expected, wrongTransition);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.path, "0/1/0/0");
    assert.equal(result.error.expected, "Draft -> AwaitingPayment");
    assert.equal(result.error.observed, "Draft -> Paid");
  }
  const missingFx = parsed(CHECKOUT_TESTS.replace("            → Fx: SendReceipt -> emailPort.fake\n", ""), "tests");
  assert.equal(diffTrace(expected, missingFx).ok, false);
  const extra = parsed(`${CHECKOUT_TESTS}\n[Orders.Order] In: Cancel -> Paid -> Cancelled`, "tests");
  const extraResult = diffTrace(expected, extra);
  assert.equal(extraResult.ok, false);
  if (!extraResult.ok) assert.equal(extraResult.error.expected, null);
  assert.ok(diffTrace(expected, parsed(CHECKOUT_TESTS, "tests")).ok);
});

test("Conformance TRACE-5: descriptive annotations are ignored, semantic ones are not", () => {
  assert.ok(diffTrace(parsed("[A.B] In: X -> p.fake (retry, timeout)"), parsed("[A.B] In: X -> p.fake")).ok);
  assert.equal(diffTrace(parsed("[A.B] In: X (Fact) -> S -> T"), parsed("[A.B] In: X -> S -> T")).ok, false);
  assert.ok(diffTrace(parsed("[A.B] In: Click(Submit) -> S -> T"), parsed("[A.B] In: Click(Submit) -> S -> T")).ok);
});

test("Conformance TRACE-6: malformed traces are rejected with a line number", () => {
  const cases: [string, number][] = [
    ["", 0],
    ["→ Ready -> Done", 1],
    ["[A.B] In: X\nReady -> Done", 2],
    ["[A.B] In: X\n \t→ Ready -> Done", 2],
    ["[A.B] In: X\n\t→ Ready -> Pending\n  → Fx: Send", 3],
    ["[A.B] State: Ready\n  → In: X\n    → Ready -> Done\n   → Fx: Misaligned", 4],
    ["Ready -> Done", 1],
    ["[A.B] View: Foreground", 1],
    ["[A.B] In: X\n  → [C.D] View: x", 2],
    ["[A.B] In: X\n  → Fx(): Y", 2],
    ["[A.B] In: X ->  -> Y", 1],
  ];
  for (const [text, line] of cases) {
    const result = parseTrace(text);
    assert.equal(result.ok, false, text);
    if (!result.ok) assert.equal(result.error.line, line, text);
  }
  const live = parseTrace("[A.B] In: X -> paymentPort.live", "tests");
  assert.equal(live.ok, false);
  assert.ok(parseTrace("[A.B] In: X -> paymentPort.live", "any").ok);
});

test("Conformance TRACE-7: size and depth bounds", () => {
  assert.equal(parseTrace(`[A.B] In: ${"x".repeat(17 * 1024)}`).ok, false);
  assert.equal(parseTrace(Array.from({ length: 300 }, () => "[A.B] In: X").join("\n")).ok, false);
  const deep = Array.from({ length: 40 }, (_, i) =>
    i === 0 ? "[A.B] In: X" : `${" ".repeat(i * 2)}→ S${i} -> S${i + 1}`
  ).join("\n");
  assert.equal(parseTrace(deep).ok, false);
  const atLimit = "[A.B] In: X" + " -> Fx: Y".repeat(30) + " -> S -> T";
  assert.ok(parseTrace(atLimit).ok, "one transition is one AST node");
  for (const [suffix, line] of [
    [" -> Fx: Z", 1],
    ["\n  → Fx: Z", 2],
  ] as const) {
    const overflow = parseTrace(atLimit + suffix);
    assert.ok(!overflow.ok);
    assert.equal(overflow.error.line, line);
    assert.match(overflow.error.reason, /depth 32/);
  }
  assert.ok(parseTrace(`${atLimit}\n[A.B] In: Next`).ok, "new roots reset depth");
});

test("Trace syntax keeps nested arrows in their payload and checks the next port", () => {
  const input = "Move([A -> B], Route(C → D))";
  const inline = `[A.B] In: ${input} (Fact) -> Fx: Check (A -> B) -> p.fake`;
  const trace = parsed(inline, "tests");
  const root = trace.roots[0]!;
  assert.deepEqual(root.step, { kind: "In", node: "A.B", input });
  assert.deepEqual(root.flags, ["fact"]);
  assert.deepEqual(root.children[0]!.step, { kind: "Fx", key: null, intent: "Check (A -> B)" });
  assert.deepEqual(root.children[0]!.children[0]!.step, { kind: "Port", port: "p.fake" });
  assert.deepEqual(parsed(renderTrace(trace)), trace);
  assert.equal(parseTrace(inline.replace("p.fake", "p.live"), "tests").ok, false);
  for (const invalid of ["Move([A -> B)]", "Move(A -> B", "X->p.live", "X → p.live", "X ->"]) {
    assert.equal(parseTrace(`[A.B] In: ${invalid}`, "tests").ok, false, invalid);
  }
});

function makePlan(protocolTraces: unknown): Uint8Array {
  return makeHandoffBytes({ summary: "Trace handoff test", protocolTraces });
}

test("Conformance TRACE-8: handoff decodes protocolTraces (Traces | None) and rejects invalid", () => {
  const validTraces = parseHandoffBytes(
    makePlan({
      tag: "Traces",
      flows: [{ id: "checkout-ok", trace: CHECKOUT_TESTS }],
    }),
    1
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
      1
    ).ok,
    false
  );

  const missingConformanceObj = JSON.parse(
    Buffer.from(
      makePlan({
        tag: "Traces",
        flows: [{ id: "checkout-ok", trace: CHECKOUT_TESTS }],
      })
    ).toString("utf8")
  ) as { units: Array<{ roleInputs: { tests: { writePaths: string[] } } }> };
  missingConformanceObj.units[0]!.roleInputs.tests.writePaths = ["tests/checkout.smoke.test.ts"];
  const rejected = parseHandoffBytes(Buffer.from(JSON.stringify(missingConformanceObj), "utf8"), 1);
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.match(rejected.error.message, /must include a \*\.conformance\.test\.<ext> path/);
});

test("Conformance TRACE-9: host verifyObservedTraces and resetObservedTraces are deterministic", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-trace-"));
  try {
    const traces = {
      tag: "Traces" as const,
      flows: [{ id: "checkout-ok", trace: CHECKOUT_TESTS }],
    };

    const missing = verifyObservedTraces(ws, traces);
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.error, /^TRACE_UNCOVERED:checkout-ok/);

    const dir = path.join(ws, ".dsh-traces");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "checkout-ok.trace"), CHECKOUT_TESTS, "utf8");
    const matched = verifyObservedTraces(ws, traces);
    assert.equal(matched.ok, true);

    fs.writeFileSync(
      path.join(dir, "checkout-ok.trace"),
      CHECKOUT_TESTS.replace("Draft -> AwaitingPayment", "Draft -> Paid"),
      "utf8"
    );
    const mismatched = verifyObservedTraces(ws, traces);
    assert.equal(mismatched.ok, false);
    if (!mismatched.ok) assert.match(mismatched.error, /^TRACE_MISMATCH:checkout-ok@0\/1\/0\/0/);

    resetObservedTraces(ws);
    assert.equal(fs.existsSync(dir), false);
    assert.equal(verifyObservedTraces(ws, { tag: "None", reason: "no flows" }).ok, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("Conformance TRACE-10 (Property): generated valid Trace trees round-trip through renderTrace/parseTrace/diffTrace", () => {
  let seed = 0x5eed1234;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const pick = <T>(items: readonly T[]): T => items[next() % items.length]!;
  const SUBSYSTEMS = ["Web", "Orders", "Inventory", "Billing", "Auth"] as const;
  const NODES = ["Checkout", "Order", "Stock", "Ledger", "Session"] as const;
  const STATES = ["Draft", "Ready", "Submitting", "Paid", "Done", "Failed"] as const;
  const FLAGS: readonly TraceFlag[] = ["fact", "duplicate", "unchanged", "noFx"];

  const genFlags = (): TraceFlag[] => {
    const out: TraceFlag[] = [];
    for (const f of FLAGS) if (next() % 5 === 0) out.push(f);
    return out.sort();
  };

  const genStep = (isRoot: boolean): TraceStep => {
    const addr = `${pick(SUBSYSTEMS)}.${pick(NODES)}`;
    if (isRoot) {
      const k = next() % 3;
      if (k === 0) return { kind: "State", node: addr, state: pick(STATES) };
      if (k === 1) return { kind: "In", node: addr, input: `Cmd${next() % 50}` };
      return { kind: "Query", node: addr, query: `Get${next() % 50}` };
    }
    switch (next() % 9) {
      case 0:
        return { kind: "State", node: addr, state: pick(STATES) };
      case 1:
        return { kind: "In", node: next() % 2 === 0 ? addr : null, input: `Evt${next() % 50}` };
      case 2:
        return { kind: "Query", node: next() % 2 === 0 ? addr : null, query: `Q${next() % 50}` };
      case 3:
        return { kind: "Transition", from: pick(STATES), to: pick(STATES) };
      case 4:
        return { kind: "Err", reason: `Err${next() % 20}` };
      case 5:
        return { kind: "Fx", key: next() % 2 === 0 ? `k${next() % 9}` : null, intent: `Do${next() % 50}` };
      case 6:
        return { kind: "Port", port: `port${next() % 5}.fake` };
      case 7:
        return { kind: "View", text: `Foreground(Panel${next() % 5})` };
      default:
        return { kind: "Sub", text: `Sub${next() % 5}` };
    }
  };

  const genNode = (depth: number): TraceNode => {
    const childCount = depth >= 4 ? 0 : next() % 3;
    const children: TraceNode[] = [];
    for (let i = 0; i < childCount; i++) children.push(genNode(depth + 1));
    return { step: genStep(depth === 0), flags: genFlags(), children };
  };

  for (let trial = 0; trial < 200; trial++) {
    const rootCount = 1 + (next() % 3);
    const trace: Trace = { roots: Array.from({ length: rootCount }, () => genNode(0)) };
    const rendered = renderTrace(trace);
    const reparsed = parseTrace(rendered, "any");
    assert.equal(reparsed.ok, true, `trial ${trial} failed to parse:\n${rendered}`);
    if (reparsed.ok) {
      assert.equal(renderTrace(reparsed.value), rendered, `trial ${trial} render mismatch`);
      assert.equal(diffTrace(trace, reparsed.value).ok, true, `trial ${trial} diff mismatch`);
    }
  }
});

test("Conformance TRACE-11: host verifyCoreImportBoundary enforces pure Core across toolchains", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-boundary-"));
  try {
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src/core.order.ts"), `export const x = 1;\n`, "utf8");
    fs.writeFileSync(
      path.join(ws, "src/shell.order.ts"),
      `import fs from "node:fs";\nexport const read = fs.readFileSync;\n`,
      "utf8"
    );
    assert.equal(verifyCoreImportBoundary(ws, ["src/core.order.ts", "src/shell.order.ts"]).ok, true);

    fs.writeFileSync(path.join(ws, "src/core.order.ts"), `import fs from "node:fs";\nexport const f = fs;\n`, "utf8");
    const tsBad = verifyCoreImportBoundary(ws, ["src/core.order.ts"]);
    assert.equal(tsBad.ok, false);
    if (!tsBad.ok) assert.match(tsBad.error, /^CORE_BOUNDARY_VIOLATION:src\/core\.order\.ts:node:fs$/);

    fs.writeFileSync(
      path.join(ws, "src/core.order.ts"),
      `import { run } from "./shell.order.js";\nexport const r = run;\n`,
      "utf8"
    );
    const layerBad = verifyCoreImportBoundary(ws, ["src/core.order.ts"]);
    assert.equal(layerBad.ok, false);
    if (!layerBad.ok)
      assert.match(layerBad.error, /^CORE_BOUNDARY_VIOLATION:src\/core\.order\.ts:\.\/shell\.order\.js$/);

    fs.writeFileSync(path.join(ws, "src/core_order.rs"), `use std::fs::read_to_string;\n`, "utf8");
    assert.equal(verifyCoreImportBoundary(ws, ["src/core_order.rs"]).ok, false);

    fs.writeFileSync(path.join(ws, "src/core_order.py"), `import subprocess\n`, "utf8");
    assert.equal(verifyCoreImportBoundary(ws, ["src/core_order.py"]).ok, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("Conformance TRACE-12: shared protocol lexer, quote-aware line parser, and span-annotated AST", () => {
  const toks = lexProtocolSourceLine('  → In: Parse("a -> b") -> Ready -> Done', 4);
  assert.equal(toks[0]?.kind, "indent");
  assert.equal(toks[1]?.kind, "causal");
  const segs = toks.filter((t) => t.kind === "segment");
  assert.deepEqual(
    segs.map((s) => s.value),
    ['In: Parse("a -> b")', "Ready", "Done"]
  );
  assert.equal(segs[0]?.span.line, 4);

  const strictLine = parseProtocolLine('[Orders.Core] In: Parse("a -> b") -> Ready -> Done', "strict", 1);
  assert.equal(strictLine.ok, true);
  if (strictLine.ok) {
    assert.equal(strictLine.segments.length, 3);
    assert.equal(strictLine.segments[0]?.body, 'Parse("a -> b")');
  }
  const unterminated = parseProtocolLine('[Orders.Core] In: Parse("unterminated) -> Done', "strict", 1);
  assert.equal(unterminated.ok, false);

  const ast = parseProtocolAst(
    "[Orders.Order] In: Submit (Fact)\n  → Draft -> Paid\n  → Fx(charge): ChargeCard",
    "preview"
  );
  assert.equal(ast.roots.length, 1);
  const root = ast.roots[0]!;
  assert.equal(root.node, "Orders.Order");
  assert.deepEqual(root.flags, ["fact"]);
  assert.equal(root.span.line, 1);
  assert.equal(root.children.length, 2);
  assert.equal(root.children[0]?.body, "Draft");
  assert.equal(root.children[0]?.children[0]?.body, "Paid");
  assert.equal(root.children[1]?.kind, "Fx");
  assert.equal(root.children[1]?.key, "charge");

  // Indentation-sensitive offside-rule checks work in both strict and preview AST modes
  const strictAst = parseProtocolAst(
    "[Web.Checkout] State: Ready\n  → In: Click(Submit)\n    → Ready -> Submitting\n    → Fx(charge): ChargeCard",
    "strict"
  );
  assert.equal(strictAst.diagnostics, undefined);
  assert.equal(strictAst.roots.length, 1);
  assert.equal(strictAst.roots[0]?.children[0]?.kind, "In");
  assert.equal(strictAst.roots[0]?.children[0]?.children.length, 2);

  const tabAst = parseProtocolAst("[Orders.Order] In: Submit\n\t→ Draft -> Paid\n\t→ Fx: Notify", "strict");
  assert.equal(tabAst.diagnostics, undefined);
  assert.equal(tabAst.roots[0]?.children.length, 2);

  const mixedIndentAst = parseProtocolAst("[Orders.Order] In: Submit\n\t→ Draft -> Paid\n  → Fx: Notify", "preview");
  assert.ok(mixedIndentAst.diagnostics?.some((d) => d.reason.includes("do not mix tabs and spaces")));

  const badDedentAst = parseProtocolAst(
    "[Web.Checkout] State: Ready\n  → In: Submit\n    → Ready -> Submitting\n   → Fx: Misaligned",
    "preview"
  );
  assert.ok(badDedentAst.diagnostics?.some((d) => d.reason.includes("inconsistent indentation level")));

  const missingArrowAst = parseProtocolAst("[Orders.Order] In: Submit\n  Draft -> Paid", "preview");
  assert.ok(missingArrowAst.diagnostics?.some((d) => d.reason.includes("→ ")));
  assert.equal(missingArrowAst.roots[0]?.children.length, 0);

  const rootArrowAst = parseProtocolAst("→ [Orders.Order] In: Submit -> Draft -> Paid", "preview");
  assert.ok(rootArrowAst.diagnostics?.some((d) => d.reason.includes("indented under a parent")));
  assert.equal(rootArrowAst.roots.length, 0);

  const orphanIndentAst = parseProtocolAst("  → Draft -> Paid", "preview");
  assert.ok(orphanIndentAst.diagnostics?.some((d) => d.reason.includes("no parent")));
  assert.equal(orphanIndentAst.roots.length, 0);
});

test("Conformance TRACE-13: host mechanically enforces message-protocol on .context and .md design deliverables", () => {
  const makeUnifiedContext = (protocolBlock: string) =>
    [
      "# Context: checkout",
      "",
      "## Problem, Goals & Constraints",
      "Checkout flow with atomic payment and stock reservation.",
      "",
      "## Domains",
      "",
      "### Domain: Orders",
      "#### Object: Order",
      "```text",
      protocolBlock,
      "```",
    ].join("\n");

  const validUnified = [
    "[Orders.Order] State: Draft",
    "\t→ In: Submit",
    "\t\t→ Draft -> AwaitingPayment",
    "\t\t→ Fx: ChargeCard -> paymentPort.live",
    "\t\t→ Fx: ReserveStock -> [Inventory.Stock] In: Reserve -> Available -> Reserved",
  ].join("\n");
  assert.equal(validateContextTemplate(makeUnifiedContext(validUnified)), null);

  const badMixedContext = validateContextTemplate(
    makeUnifiedContext("[Orders.Order] In: Submit\n\t→ Draft -> Paid\n  → Fx: Mixed")
  );
  assert.match(badMixedContext ?? "", /Orders\.Order\.protocol.*do not mix tabs and spaces/);

  const badArrowContext = validateContextTemplate(makeUnifiedContext("[Orders.Order] In: Submit\n  Draft -> Paid"));
  assert.match(badArrowContext ?? "", /Orders\.Order\.protocol.*indented lines must start with '→ '/);

  const badPlaceholderState = validateContextTemplate(
    makeUnifiedContext("[Orders.Order] State: Before\n  → In: Submit -> Before -> After")
  );
  assert.match(badPlaceholderState ?? "", /never generic 'Before' or 'After'/);

  const badDomainName = validateContextTemplate(
    makeUnifiedContext(validUnified).replace("### Domain: Orders", "### Domain: Order Management")
  );
  assert.match(badDomainName ?? "", /use a PascalCase identifier/);

  const badRootMismatch = validateContextTemplate(
    makeUnifiedContext("[Inventory.Stock] State: Available\n  → In: Reserve -> Available -> Reserved")
  );
  assert.match(badRootMismatch ?? "", /root address '\[Inventory\.Stock\]' must match '\[Orders\.Order\]'/);

  const badProseFence = validateContextTemplate(makeUnifiedContext("Just some freeform prose without protocol"));
  assert.match(badProseFence ?? "", /Orders\.Order\.protocol.*root line must start with a \[Subsystem\.Node\] address/);

  assert.equal(validateContextTemplate(makeUnifiedContext("none")), null);

  // .md design artifacts: valid spaces and tabs pass; bad indentation and mermaid fail
  const validDesign = `# Overview\n## Invariants\n- inv1\n\`\`\`text\n${CHECKOUT_PRODUCTION}\n\`\`\`\n`;
  assert.equal(validateRoleArtifact("W1.DESIGN_CORE", validDesign).ok, true);

  const validTabDesign = `# App\n## §Domain Model\n## §Message Protocol\n\`\`\`text\n${CHECKOUT_TESTS.replace(/^( +)/gm, (m) => "\t".repeat(m.length / 2))}\n\`\`\`\n## §Error Topology\n`;
  assert.equal(validateRoleArtifact("W2.APP_DESIGN", validTabDesign).ok, true);

  const badIndentDesign = `# App\n## §Domain Model\n## §Message Protocol\n\`\`\`text\n[Orders.Order] State: Draft\n  → In: Submit\n    → Draft -> Paid\n   → Fx: Misaligned\n\`\`\`\n## §Error Topology\n`;
  const badIndentRes = validateRoleArtifact("W2.APP_DESIGN", badIndentDesign);
  assert.equal(badIndentRes.ok, false);
  if (!badIndentRes.ok) assert.match(badIndentRes.error, /inconsistent indentation level/);

  const mermaidDesign = "# Surface\n## Job\n## Surfaces\n## Flow Graph\n```mermaid\ngraph TD\n  A --> B\n```\n";
  const mermaidRes = validateRoleArtifact("W2.Si", mermaidDesign);
  assert.equal(mermaidRes.ok, false);
  if (!mermaidRes.ok) assert.match(mermaidRes.error, /forbidden 'mermaid' fence/);

  // Missing required structural markers fail for W2.APP_DESIGN and W2.Si
  const stubApp = validateRoleArtifact("W2.APP_DESIGN", "# App\nStub only.\n");
  assert.equal(stubApp.ok, false);
  if (!stubApp.ok) assert.match(stubApp.error, /missing required section heading '## §Domain Model'/);

  const stubSurface = validateRoleArtifact("W2.Si", "# Surface\nStub only.\n");
  assert.equal(stubSurface.ok, false);
  if (!stubSurface.ok) assert.match(stubSurface.error, /missing required section heading '## Job'/);
});

test("Conformance TRACE-14: valid world-model .context renders accurate UI counts, subheadings, ELK FSMs, and CFSM In: labels", async () => {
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
  const precomputedLayouts = await precomputeSnapshotLayouts({ contextDomainObjects: summary.domainObjects });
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
  const c = createUiController("session-world", {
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
    fs.mkdirSync(path.join(tmp, "provness", "checkout-world", "order-idempotency", "v2"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "provness", "checkout-world", "order-idempotency", "v10"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "provness", "checkout-world", "order-idempotency", "v2", "result.md"),
      "# order-idempotency\n## Verdict: COUNTEREXAMPLE\n## Invariant\nDuplicate facts are no-ops\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, "provness", "checkout-world", "order-idempotency", "v10", "result.md"),
      "# order-idempotency\n## Verdict: PROVED\n## Invariant\nDuplicate facts are no-ops\n## Output\npbt_fuzz: 1000 cases, 0 failed, 0 counterexamples\n",
      "utf8"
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
        `    → Fx: Emit${t} -> [Domain${nextIdx}.Obj${nextIdx}] In: Step1`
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
      ""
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
        `- Constraint ${idx + 1}: deterministic idempotent world transitions and strict auditability across all domains.`
    ),
    "",
    "## Domains",
    "",
    ...objectBlocks,
  ].join("\n");

  assert.ok(Buffer.byteLength(largeContext, "utf8") > 16_384, "fixture must exceed legacy 16KB cap");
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

    const c = createUiController("session-large-ctx", {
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
      `    → Fx: Emit${i} -> [Sink.Core] In: Accept${i}`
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

  const archMd = ["# App Architecture", "", "## Message Protocol", "", "```text", bigProtocol, "```"].join("\n");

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
    fs.writeFileSync(path.join(tmp, slotDir, ".01.impl"), JSON.stringify({ schemaVersion: 1, units }), "utf8");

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

    const c = createUiController("session-big-diagrams", {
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

test("union state declarations, union source transitions, self-loop S shorthand, and BOM/formatted .context headings", () => {
  const ctxWithBomAndUnions = [
    "\uFEFF## Problem, Goals & Constraints",
    "BOM-prefixed context with union state syntax.",
    "",
    "## Domains",
    "",
    "### Domain: `Orders`",
    "#### Object: **Outcome**",
    "```text",
    "[Orders.Outcome] State: Pending | Succeeded | Degraded",
    "  → In: RecordDegraded",
    "    → Pending | Succeeded -> Degraded",
    "    → Degraded -> S (Fx = [])",
    "  → In: RecordSuccess",
    "    → Pending -> Succeeded",
    "    → Succeeded | Degraded -> S (Fx = [])",
    "```",
  ].join("\n");

  const summary = parseContextDocument(ctxWithBomAndUnions);
  assert.ok(summary.problem?.includes("BOM-prefixed"));
  assert.equal(summary.domainObjects.length, 1);
  assert.equal(summary.domainObjects[0]?.domain, "Orders");
  assert.equal(summary.domainObjects[0]?.object, "Outcome");

  const parsed = parseMessageProtocol(summary.domainObjects[0]!.protocols[0]!);
  assert.equal(parsed.machines.length, 1);
  const m = parsed.machines[0]!;
  assert.equal(m.initialState, "Pending");
  assert.deepEqual(m.states, ["Pending", "Succeeded", "Degraded"]);
  assert.ok(m.transitions.some((t) => t.from === "Pending" && t.to === "Degraded"));
  assert.ok(m.transitions.some((t) => t.from === "Succeeded" && t.to === "Degraded"));
  assert.ok(m.transitions.some((t) => t.from === "Degraded" && t.to === "Degraded"));
  assert.ok(m.transitions.some((t) => t.from === "Succeeded" && t.to === "Succeeded"));
});

test("hardened protocol lexer/parser/AST: brace delimiters, nested/quoted annotations, union params, BOM, CommonMark fences, and O(n) blank stripping", () => {
  // 1. Brace delimiters protect inner arrows; strict mode catches unmatched/missing braces
  const braceLine = parseProtocolLine(
    '[Orders.Core] In: Patch({next: a -> b, tag: "x -> y"}) -> Ready -> Done',
    "strict",
    1
  );
  assert.equal(braceLine.ok, true);
  if (braceLine.ok) {
    assert.equal(braceLine.segments.length, 3);
    assert.equal(braceLine.segments[0]?.body, 'Patch({next: a -> b, tag: "x -> y"})');
  }
  const badBrace = parseProtocolLine("[Orders.Core] In: Patch({a: 1) -> Done", "strict", 1);
  assert.equal(badBrace.ok, false);

  // 2. Nested parens and quoted commas inside trailing annotations + normalized Fx=[]
  const annLine = parseProtocolLine(
    '[Orders.Core] In: Submit(id) (Fact, retry(3), note: "a, b", Fx=[]) -> Ready -> Done',
    "strict",
    1
  );
  assert.equal(annLine.ok, true);
  if (annLine.ok) {
    assert.deepEqual(annLine.segments[0]?.flags, ["fact", "noFx"]);
    assert.deepEqual(annLine.segments[0]?.annotations, ["retry(3)", 'note: "a, b"']);
    assert.equal(annLine.segments[0]?.body, "Submit(id)");
  }

  // 3. BOM on line 1 of AST does not break root address
  const bomAst = parseProtocolAst(
    "\uFEFF[Orders.Order] State: Draft | Paid\n  → In: Pay\n    → Draft -> Paid",
    "strict"
  );
  assert.equal(bomAst.diagnostics, undefined);
  assert.equal(bomAst.roots.length, 1);
  assert.equal(bomAst.roots[0]?.node, "Orders.Order");

  // 4. Parameterized union states split only at depth 0
  const paramParsed = parseMessageProtocol(
    "[Orders.Order] State: Active(a | b) | Idle\n  → In: Reset\n    → Active(a | b) -> Idle"
  );
  assert.deepEqual(paramParsed.machines[0]?.states, ["Active", "Idle"]);

  // 5. CommonMark 4-backtick outer fence + tilde fence + "and" heading variant
  const md = [
    "## Problem, Goals and Constraints",
    "````markdown",
    "Example snippet:",
    "```text",
    "## Domains",
    "```",
    "````",
    "Actual problem statement.",
    "",
    "## Domains",
    "### Domain: Billing",
    "#### Object: Invoice",
    "~~~text",
    "[Billing.Invoice] State: Open | Paid",
    "  → In: Settle",
    "    → Open -> Paid",
    "~~~",
  ].join("\n");
  const summary = parseContextDocument(md);
  assert.ok(summary.problem?.includes("Actual problem statement."));
  assert.equal(summary.domainObjects.length, 1);
  assert.equal(summary.domainObjects[0]?.domain, "Billing");
  assert.equal(summary.domainObjects[0]?.object, "Invoice");
  assert.match(summary.domainObjects[0]?.protocols[0] ?? "", /^\[Billing\.Invoice\]/);
});

test("whole-codebase parser hardening: CRLF/BOM result blocks, info-string mermaid fences, Rust/Python import lexing, and nested OBSERVE JSON", () => {
  // 1. CRLF + BOM in worker ---RESULT--- block
  const crlfResult = parseResultBlock("\uFEFF---RESULT---\r\nSTATUS: done\r\nSUMMARY: ok\r\n---END---\r\n");
  assert.ok(crlfResult);
  assert.equal(crlfResult.status, "done");
  assert.equal(crlfResult.fields.SUMMARY, "ok");

  // 2. Markdown protocol validator blocks mermaid with info-string attrs and accepts indented text fences with attrs
  const mermaidBypass = validateMarkdownProtocolBlocks(
    "W2.APP_DESIGN",
    '```mermaid title="flow"\ngraph LR\n  A-->B\n```'
  );
  assert.equal(mermaidBypass.ok, false);
  const validAttrFence = validateMarkdownProtocolBlocks(
    "W2.APP_DESIGN",
    '  ```text title="Order Flow"\n  [Orders.Order] State: Draft\n    → In: Pay\n      → Draft -> Paid\n  ```'
  );
  assert.equal(validAttrFence.ok, true);

  // 3. Nested JSON inside GATE_DOCS OBSERVE summary still extracts outer metrics
  const gateMetrics = parseGateObserveMetrics([
    {
      role: "GATE_DOCS",
      verdict: "PASS",
      summary: 'OBSERVE={"FILE_SIZES":{"README.md":1200},"LEAKAGE_HITS":0,"DOCS_DIFF_STAT":"1 file"}',
    },
  ]);
  assert.equal(gateMetrics.length, 1);
  assert.equal(gateMetrics[0]?.metrics.LEAKAGE_HITS, 0);

  // 4. Rust nested block comments, Rust raw strings, and Python escaped triple-quotes do not produce false imports
  assert.equal(importLanguage("core.rs"), "rs");
  assert.equal(importLanguage("core.py"), "py");
  const rsCode = '/* outer /* inner */ use std::fs; */\nlet s = r#"use std::net::TcpStream;"#;\nuse crate::model;\n';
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
  const fencedVerdictDoc = ["\uFEFF# Review", "```markdown", "## Verdict: PASS", "```", "## Verdict: FAIL"].join("\n");
  assert.equal(validateRoleArtifact("W3.REVIEW", fencedVerdictDoc, "PASS").ok, false);
  assert.equal(validateRoleArtifact("W3.REVIEW", fencedVerdictDoc, "FAIL").ok, true);

  // 6. Verified journal frame fails closed (returns null, never throws) on valid-SHA256 non-JSON payload
  const corruptData = "not-json{";
  const sha = createHash("sha256").update(corruptData, "utf8").digest("hex");
  assert.equal(parseVerifiedJournalFrame(`v1 ${sha}\n${corruptData}`), null);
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

  const protocols = [{ sourcePath: "designs/02-app-architecture.md", label: "Order Flow", text: trace }];
  const layouts = await precomputeSnapshotLayouts({ protocols });
  const orderLayoutKey = Object.keys(layouts).find((k) => k.endsWith(":Orders.Order"));
  assert.ok(orderLayoutKey, "expected ELK layout for Orders.Order state machine");
  const orderLayout = layouts[orderLayoutKey]!;
  const draftNode = orderLayout.nodes.find((n) => n.label === "Draft");
  const paidNode = orderLayout.nodes.find((n) => n.label === "Paid");
  assert.ok(draftNode && paidNode, "expected Draft and Paid nodes");
  assert.ok(draftNode.x < paidNode.x, `expected Draft (x=${draftNode.x}) to precede terminal Paid (x=${paidNode.x})`);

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
  const c = createUiController("session-elk-ergo", {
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

  const protocols = [{ sourcePath: "designs/02-app-architecture.md", label: "Ingestion", text: trace }];
  const layouts = await precomputeSnapshotLayouts({ protocols });
  assert.ok(
    Object.keys(layouts).some((k) => k.startsWith("domdeps:")),
    "expected ELK layout for Cross-Domain Dependency Map"
  );
  assert.ok(
    Object.keys(layouts).some((k) => k.startsWith("perdom:")),
    "expected ELK layout for Per-Domain Focused View"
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
  const c = createUiController("session-domain-views", {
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

  const protocols = [{ sourcePath: ".wave/demo/.01.impl", label: "Order Flow · order-flow", text: expectedTrace }];
  const layouts = await precomputeSnapshotLayouts({ protocols });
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
    handoffUnits: [
      {
        id: "U1",
        slug: "orders-core",
        dependsOn: [],
        requiredGates: ["GATE_BEH"],
        writePaths: ["src/orders.ts"],
        frIds: ["FR-001"],
      },
    ],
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
    overview: {
      frs: [{ id: "FR-001", statement: "Orders core submission", status: "addressed" }],
      invariants: [],
      modules: [{ name: "orders", action: "create" }],
    },
    architecture: {
      modules: [{ name: "orders", action: "create", types: ["Order"], ports: ["payPort"] }],
      surfaces: [],
      errorBuckets: { ParseError: 0, DomainError: 1, InfraError: 0, Defect: 0 },
      securityFindings: [],
    },
    protocols,
    observedTraces: [{ flowId: "order-flow", trace: observedTrace, sourcePath: ".dsh-traces/order-flow.trace" }],
    lastRewind: { wave: 2, reason: "Fix missing payment failure transition" },
    lastSignOffRewindAtMs: 100,
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
    precomputedLayouts: layouts,
  });
  assert.ok(parsed.ok);

  const c = createUiController("session-ui-ergo", {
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
  assert.ok(dupErr && /idempotency-violation/.test(dupErr), `expected idempotency-violation, got ${dupErr}`);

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
    artifacts: [{ kind: "review", label: "REVIEW.md", path: ".wave/proc-demo/REVIEW.md", exists: true, wave: 3 }],
    timeline: [
      { seq: 1, label: "StartPipeline", kind: "wave", wave: 0 },
      { seq: 2, label: "CompleteBand", kind: "wave", wave: 3, durationMs: 1500 },
    ],
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
  });
  assert.ok(signOffSnap.ok);
  const c = createUiController("session-proc", {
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
      `UI parseProtocolAst reported diagnostics on valid sample:\n${sample}`
    );
    assert.ok(uiParsed.roots.length > 0, `UI parseProtocolAst produced no roots on valid sample:\n${sample}`);
  }
  const invalidCorpus = [
    "[Orders.Order] State: Draft\n  → In: Submit\n\t→ Draft -> Paid",
    "[Orders.Order] State: Draft\n    In: MissingArrow",
  ];
  for (const sample of invalidCorpus) {
    const hostParsed = parseTrace(sample, "any");
    const uiParsed = parseProtocolAst(sample);
    assert.equal(hostParsed.ok, false, `host parseTrace accepted invalid sample:\n${sample}`);
    assert.ok((uiParsed.diagnostics?.length ?? 0) > 0, `UI parseProtocolAst accepted invalid sample:\n${sample}`);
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
  assert.ok(unspecErr && /unspecified-reception/.test(unspecErr), `expected unspecified-reception, got ${unspecErr}`);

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
  const ordersPerDomKeys = Object.keys(multiLayouts).filter((k) => k.startsWith("perdom:") && k.endsWith(":Orders"));
  assert.equal(ordersPerDomKeys.length, 2, "expected distinct perDomainLayoutKey entries per protocol block");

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
    handoffUnits: [{ id: "U1", dependsOn: [], requiredGates: ["GATE_BEH"], writePaths: ["src/a.ts"] }],
    artifacts: [],
    protocols: multiProtocols,
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
    precomputedLayouts: multiLayouts,
  });
  assert.ok(implNextSnap.ok);
  const c1 = createUiController("session-next-impl", {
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
  assert.deepEqual(calcAnchoredScroll({ x: 100, y: 50 }, { x: 50, y: 25 }, 1, 2), { scrollLeft: 150, scrollTop: 75 });
  assert.equal(stepCyclicIndex(Number.NaN, 1, 3), 0);
  assert.equal(stepCyclicIndex(0, -1, 3), 2);
  assert.equal(stepCyclicIndex(2, 1, 3), 0);
  assert.equal(stepCyclicIndex(0, 1, 0), -1);
  assert.equal(calcMinimapLayout({ width: 400, height: 300, left: 0, top: 0 }, { width: 400, height: 300 }), null);
  const mm = calcMinimapLayout({ width: 1480, height: 740, left: 296, top: 148 }, { width: 740, height: 370 });
  assert.ok(mm && mm.mapW === 148 && mm.vpLeft === 30 && mm.vpW === 74);
});

test("CS fundamentals & UI design math: ReDoS-free guards, EFSM lint, Tarjan SCC, UUIDv7, spatial grid, CSS laws", () => {
  // 1. ReDoS-free shell guards finish in linear time on adversarial backtracking inputs
  const redosStart = performance.now();
  const res1 = evaluateExecCommand(
    { tag: "Idle" },
    {
      operation: "exec",
      command: `cat .wave${"/a".repeat(32)}/x`,
      targetPath: ".",
      isExistingFile: false,
      sessionId: "root",
      isCoordinator: true,
    },
    NOOP_PATH_ORACLE
  );
  const res2 = evaluateExecCommand(
    { tag: "Idle" },
    {
      operation: "exec",
      command: `sleep 1${"; echo   ".repeat(32)}!`,
      targetPath: ".",
      isExistingFile: false,
      sessionId: "root",
      isCoordinator: true,
    },
    NOOP_PATH_ORACLE
  );
  assert.ok(performance.now() - redosStart < 100, "shell guard must remain linear time on adversarial inputs");
  assert.equal(res1.kind, "allow");
  assert.equal(res2.kind, "deny");

  // 2. EFSM reachability & determinism in core.trace.ts
  const badTrace = parsed(`[Orders.Order] State: Draft
  → In: Submit -> Draft -> Paid
  → In: Submit -> Draft -> Cancelled
  → In: Ghost -> Orphan -> Done`);
  const traceErrs = lintTraceSemantics([badTrace]);
  assert.ok(traceErrs.some((e) => e.code === "nondeterministic-transition"));
  assert.ok(traceErrs.some((e) => e.code === "unreachable-state" && e.message.includes("Orphan")));

  // 3. Tarjan SCC livelock trap detection in protocol.lint.ts
  const trapProto = parseMessageProtocol(`[Jobs.Runner] State: Idle | Running | Retrying | Done
  → In: Start -> Idle -> Running
  → In: Fail -> Running -> Retrying
  → In: Retry -> Retrying -> Running
  → In: Finish -> Idle -> Done`);
  const trapDiags = lintParsedProtocol(trapProto);
  assert.ok(trapDiags.some((d) => d.code === "livelock-trap"));

  // 4. Monotonic RFC 9562 UUIDv7 generator
  const nextId = createUuidV7Generator();
  const ids = Array.from({ length: 1000 }, () => nextId());
  for (let i = 0; i < ids.length; i += 1) {
    assert.match(ids[i]!, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    if (i > 0) assert.ok(ids[i]! > ids[i - 1]!, "UUIDv7 must be strictly monotonically increasing");
  }

  // 5. Spatial grid index places non-overlapping edge labels
  const nodeBoxes = [
    { x: 0, y: 0, w: 120, h: 40 },
    { x: 200, y: 0, w: 120, h: 40 },
  ];
  const grid = createSpatialGridIndex();
  for (const b of nodeBoxes) grid.insert(b, 6, 20);
  const placed: { x: number; y: number; w: number; h: number }[] = [];
  const p1 = placeEdgeLabel([{ x: 160, y: 20 }], 60, 20, nodeBoxes, placed, grid);
  const p2 = placeEdgeLabel([{ x: 160, y: 20 }], 60, 20, nodeBoxes, placed, grid);
  assert.notEqual(p1.y, p2.y, "second label at same candidate must shift away from first");

  // 6. CSS Design Math invariants in view.module.css
  const css = fs.readFileSync(
    path.join(process.cwd(), "packages/dsh-software-engineer-ui/src/view.module.css"),
    "utf8"
  );
  assert.ok(css.includes("color-scheme: light dark;"));
  assert.ok(css.includes("@media (min-resolution: 2dppx)"));
  assert.ok(!css.includes("transition: width"));
  assert.ok(!css.includes("70vh"));
  assert.ok(css.lastIndexOf("@media (prefers-reduced-motion: reduce)") > css.lastIndexOf("transition:"));
});
