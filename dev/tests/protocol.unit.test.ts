import assert from "node:assert/strict";
import test from "node:test";
import { validateRoleArtifact } from "../../packages/dsh-software-engineer/src/core.pipeline.js";
import {
  lexProtocolSourceLine,
  parseProtocolAst,
  parseProtocolLine,
} from "../../packages/dsh-software-engineer/src/core.protocol.js";
import {
  diffTrace,
  parseTrace,
  renderTrace,
  type Trace,
} from "../../packages/dsh-software-engineer/src/core.trace.js";
import { validateContextTemplate } from "../../packages/dsh-software-engineer/src/guards.routes.js";
import { parseContextDocument } from "../../packages/dsh-software-engineer-ui/src/extract.js";
import { parseMessageProtocol } from "../../packages/dsh-software-engineer-ui/src/protocol.js";
import { makeHandoffBytes } from "./dsl.workflow.js";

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

test("Unit P-1: skill Tests, Production and DomainError examples parse", () => {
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

test("Unit P-2: render is canonical and round-trips", () => {
  for (const text of [CHECKOUT_TESTS, CHECKOUT_PRODUCTION, ERRORS]) {
    const once = renderTrace(parsed(text));
    assert.equal(renderTrace(parsed(once)), once);
  }
});

test("Unit P-3: inline chain and tab indentation equal the space-indented form", () => {
  const inline = parsed("[Inventory.Stock] In: Reserve -> Available -> Reserved");
  const indented = parsed("[Inventory.Stock] In: Reserve\n  → Available -> Reserved");
  const tabbed = parsed("[Inventory.Stock] In: Reserve\n\t→ Available -> Reserved");
  assert.ok(diffTrace(inline, indented).ok);
  assert.ok(diffTrace(indented, tabbed).ok);

  const checkoutTabbed = CHECKOUT_TESTS.replace(/^( +)/gm, (m) => "\t".repeat(m.length / 2));
  assert.ok(diffTrace(parsed(CHECKOUT_TESTS, "tests"), parsed(checkoutTabbed, "tests")).ok);
});

test("Unit P-4: diff reports the first divergent step with its path", () => {
  const expected = parsed(CHECKOUT_TESTS, "tests");
  const wrongTransition = parsed(
    CHECKOUT_TESTS.replace("Draft -> AwaitingPayment", "Draft -> Paid"),
    "tests",
  );
  const result = diffTrace(expected, wrongTransition);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.path, "0/1/0/0");
    assert.equal(result.error.expected, "Draft -> AwaitingPayment");
    assert.equal(result.error.observed, "Draft -> Paid");
  }
  const missingFx = parsed(
    CHECKOUT_TESTS.replace("            → Fx: SendReceipt -> emailPort.fake\n", ""),
    "tests",
  );
  assert.equal(diffTrace(expected, missingFx).ok, false);
  const extra = parsed(
    `${CHECKOUT_TESTS}\n[Orders.Order] In: Cancel -> Paid -> Cancelled`,
    "tests",
  );
  const extraResult = diffTrace(expected, extra);
  assert.equal(extraResult.ok, false);
  if (!extraResult.ok) {
    assert.equal(extraResult.error.expected, null);
  }
  assert.ok(diffTrace(expected, parsed(CHECKOUT_TESTS, "tests")).ok);
});

test("Unit P-5: descriptive annotations are ignored, semantic ones are not", () => {
  assert.ok(
    diffTrace(parsed("[A.B] In: X -> p.fake (retry, timeout)"), parsed("[A.B] In: X -> p.fake")).ok,
  );
  assert.equal(
    diffTrace(parsed("[A.B] In: X (Fact) -> S -> T"), parsed("[A.B] In: X -> S -> T")).ok,
    false,
  );
  assert.ok(
    diffTrace(
      parsed("[A.B] In: Click(Submit) -> S -> T"),
      parsed("[A.B] In: Click(Submit) -> S -> T"),
    ).ok,
  );
});

test("Unit P-6: malformed traces are rejected with a line number", () => {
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
    if (!result.ok) {
      assert.equal(result.error.line, line, text);
    }
  }
  const live = parseTrace("[A.B] In: X -> paymentPort.live", "tests");
  assert.equal(live.ok, false);
  assert.ok(parseTrace("[A.B] In: X -> paymentPort.live", "any").ok);
});

test("Unit P-7: size and depth bounds", () => {
  assert.equal(parseTrace(`[A.B] In: ${"x".repeat(17 * 1024)}`).ok, false);
  assert.equal(parseTrace(Array.from({ length: 300 }, () => "[A.B] In: X").join("\n")).ok, false);
  const deep = Array.from({ length: 40 }, (_, i) =>
    i === 0 ? "[A.B] In: X" : `${" ".repeat(i * 2)}→ S${i} -> S${i + 1}`,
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

function _makePlan(protocolTraces: unknown): Uint8Array {
  return makeHandoffBytes({ summary: "Trace handoff test", protocolTraces });
}

test("Unit P-12: shared protocol lexer, quote-aware line parser, and span-annotated AST", () => {
  const toks = lexProtocolSourceLine('  → In: Parse("a -> b") -> Ready -> Done', 4);
  assert.equal(toks[0]?.kind, "indent");
  assert.equal(toks[1]?.kind, "causal");
  const segs = toks.filter((t) => t.kind === "segment");
  assert.deepEqual(
    segs.map((s) => s.value),
    ['In: Parse("a -> b")', "Ready", "Done"],
  );
  assert.equal(segs[0]?.span.line, 4);

  const strictLine = parseProtocolLine(
    '[Orders.Core] In: Parse("a -> b") -> Ready -> Done',
    "strict",
    1,
  );
  assert.equal(strictLine.ok, true);
  if (strictLine.ok) {
    assert.equal(strictLine.segments.length, 3);
    assert.equal(strictLine.segments[0]?.body, 'Parse("a -> b")');
  }
  const unterminated = parseProtocolLine(
    '[Orders.Core] In: Parse("unterminated) -> Done',
    "strict",
    1,
  );
  assert.equal(unterminated.ok, false);

  const ast = parseProtocolAst(
    "[Orders.Order] In: Submit (Fact)\n  → Draft -> Paid\n  → Fx(charge): ChargeCard",
    "preview",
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
    "strict",
  );
  assert.equal(strictAst.diagnostics, undefined);
  assert.equal(strictAst.roots.length, 1);
  assert.equal(strictAst.roots[0]?.children[0]?.kind, "In");
  assert.equal(strictAst.roots[0]?.children[0]?.children.length, 2);

  const tabAst = parseProtocolAst(
    "[Orders.Order] In: Submit\n\t→ Draft -> Paid\n\t→ Fx: Notify",
    "strict",
  );
  assert.equal(tabAst.diagnostics, undefined);
  assert.equal(tabAst.roots[0]?.children.length, 2);

  const mixedIndentAst = parseProtocolAst(
    "[Orders.Order] In: Submit\n\t→ Draft -> Paid\n  → Fx: Notify",
    "preview",
  );
  assert.ok(
    mixedIndentAst.diagnostics?.some((d) => d.reason.includes("do not mix tabs and spaces")),
  );

  const badDedentAst = parseProtocolAst(
    "[Web.Checkout] State: Ready\n  → In: Submit\n    → Ready -> Submitting\n   → Fx: Misaligned",
    "preview",
  );
  assert.ok(
    badDedentAst.diagnostics?.some((d) => d.reason.includes("inconsistent indentation level")),
  );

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

test("Unit P-13: host mechanically enforces message-protocol on .context and .md design deliverables", () => {
  function makeUnifiedContext(protocolBlock: string): string {
    return [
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
  }

  const validUnified = [
    "[Orders.Order] State: Draft",
    "\t→ In: Submit",
    "\t\t→ Draft -> AwaitingPayment",
    "\t\t→ Fx: ChargeCard -> paymentPort.live",
    "\t\t→ Fx: ReserveStock -> [Inventory.Stock] In: Reserve -> Available -> Reserved",
  ].join("\n");
  assert.equal(validateContextTemplate(makeUnifiedContext(validUnified)), null);

  const badMixedContext = validateContextTemplate(
    makeUnifiedContext("[Orders.Order] In: Submit\n\t→ Draft -> Paid\n  → Fx: Mixed"),
  );
  assert.match(badMixedContext ?? "", /Orders\.Order\.protocol.*do not mix tabs and spaces/);

  const badArrowContext = validateContextTemplate(
    makeUnifiedContext("[Orders.Order] In: Submit\n  Draft -> Paid"),
  );
  assert.match(
    badArrowContext ?? "",
    /Orders\.Order\.protocol.*indented lines must start with '→ '/,
  );

  const badPlaceholderState = validateContextTemplate(
    makeUnifiedContext("[Orders.Order] State: Before\n  → In: Submit -> Before -> After"),
  );
  assert.match(badPlaceholderState ?? "", /never generic 'Before' or 'After'/);

  const badDomainName = validateContextTemplate(
    makeUnifiedContext(validUnified).replace("### Domain: Orders", "### Domain: Order Management"),
  );
  assert.match(badDomainName ?? "", /use a PascalCase identifier/);

  const badRootMismatch = validateContextTemplate(
    makeUnifiedContext(
      "[Inventory.Stock] State: Available\n  → In: Reserve -> Available -> Reserved",
    ),
  );
  assert.match(
    badRootMismatch ?? "",
    /root address '\[Inventory\.Stock\]' must match '\[Orders\.Order\]'/,
  );

  const badProseFence = validateContextTemplate(
    makeUnifiedContext("Just some freeform prose without protocol"),
  );
  assert.match(
    badProseFence ?? "",
    /Orders\.Order\.protocol.*root line must start with a \[Subsystem\.Node\] address/,
  );

  assert.equal(validateContextTemplate(makeUnifiedContext("none")), null);

  // .md design artifacts: valid spaces and tabs pass; bad indentation and mermaid fail
  const validDesign = `# Overview\n## Invariants\n- inv1\n\`\`\`text\n${CHECKOUT_PRODUCTION}\n\`\`\`\n`;
  assert.equal(validateRoleArtifact("W1.DESIGN_CORE", validDesign).ok, true);

  const validTabDesign = `# App\n## §Domain Model\n## §Message Protocol\n\`\`\`text\n${CHECKOUT_TESTS.replace(/^( +)/gm, (m) => "\t".repeat(m.length / 2))}\n\`\`\`\n## §Error Topology\n`;
  assert.equal(validateRoleArtifact("W2.APP_DESIGN", validTabDesign).ok, true);

  const badIndentDesign = `# App\n## §Domain Model\n## §Message Protocol\n\`\`\`text\n[Orders.Order] State: Draft\n  → In: Submit\n    → Draft -> Paid\n   → Fx: Misaligned\n\`\`\`\n## §Error Topology\n`;
  const badIndentRes = validateRoleArtifact("W2.APP_DESIGN", badIndentDesign);
  assert.equal(badIndentRes.ok, false);
  if (!badIndentRes.ok) {
    assert.match(badIndentRes.error, /inconsistent indentation level/);
  }

  const mermaidDesign =
    "# Surface\n## Job\n## Surfaces\n## Flow Graph\n```mermaid\ngraph TD\n  A --> B\n```\n";
  const mermaidRes = validateRoleArtifact("W2.Si", mermaidDesign);
  assert.equal(mermaidRes.ok, false);
  if (!mermaidRes.ok) {
    assert.match(mermaidRes.error, /forbidden 'mermaid' fence/);
  }

  // Missing required structural markers fail for W2.APP_DESIGN and W2.Si
  const stubApp = validateRoleArtifact("W2.APP_DESIGN", "# App\nStub only.\n");
  assert.equal(stubApp.ok, false);
  if (!stubApp.ok) {
    assert.match(stubApp.error, /missing required section heading '## §Domain Model'/);
  }

  const stubSurface = validateRoleArtifact("W2.Si", "# Surface\nStub only.\n");
  assert.equal(stubSurface.ok, false);
  if (!stubSurface.ok) {
    assert.match(stubSurface.error, /missing required section heading '## Job'/);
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

  const proto = parseMessageProtocol(summary.domainObjects[0]!.protocols[0]!);
  assert.equal(proto.machines.length, 1);
  const m = proto.machines[0]!;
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
    1,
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
    1,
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
    "strict",
  );
  assert.equal(bomAst.diagnostics, undefined);
  assert.equal(bomAst.roots.length, 1);
  assert.equal(bomAst.roots[0]?.node, "Orders.Order");

  // 4. Parameterized union states split only at depth 0
  const paramParsed = parseMessageProtocol(
    "[Orders.Order] State: Active(a | b) | Idle\n  → In: Reset\n    → Active(a | b) -> Idle",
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
