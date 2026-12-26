import assert from "node:assert/strict";
import test from "node:test";
import {
  lexProtocolSourceLine,
  normalizeProtocolInputName,
  parseProtocolAst,
  parseProtocolLine,
} from "../../packages/dsh-software-engineer/src/core.protocol.js";
import {
  diffTrace,
  lintTraceSemantics,
  parseTrace,
  renderTrace,
} from "../../packages/dsh-software-engineer/src/core.trace.js";
import { parseContextDocument } from "../../packages/dsh-software-engineer-ui/src/extract.js";
import { precomputeSnapshotLayouts } from "../../packages/dsh-software-engineer-ui/src/indexer.elk.js";
import { extractProtocolBlocksFromMarkdown } from "../../packages/dsh-software-engineer-ui/src/indexer.markdown.js";
import {
  cfsmLayoutKey,
  classifyStateRole,
  formatTransitionLabels,
  machineLayoutKey,
  protocolBlockKey,
} from "../../packages/dsh-software-engineer-ui/src/layout.js";
import { VIEW_MESSAGES } from "../../packages/dsh-software-engineer-ui/src/messages.js";
import {
  computeProtocolCoverage,
  lintParsedProtocol,
  mergeParsedProtocols,
  parseMessageProtocol,
  renderProtocolVisualizer,
  renderSequenceDiagramSvg,
  renderStateDiagramSvg,
} from "../../packages/dsh-software-engineer-ui/src/protocol.js";

function testMsg(
  key: keyof typeof VIEW_MESSAGES.en,
  values?: Readonly<Record<string, string | number>>,
): string {
  let out: string = VIEW_MESSAGES.en[key];
  for (const [k, v] of Object.entries(values ?? {})) {
    out = out.replaceAll(`{${k}}`, String(v));
  }
  return out;
}

test("Conformance P-1: apostrophes, Err(Type)/nested Fx keys, offside stack recovery, and lexer parity", () => {
  // 1. Intra-word apostrophes never trigger unterminated quote errors; real single-quoted strings still protect inner arrows
  const apostropheStrict = parseTrace(
    "[Orders.Order] In: Submit (user's click) -> Err: user's card can't charge (S unchanged, Fx = [])",
  );
  assert.equal(apostropheStrict.ok, true);
  if (apostropheStrict.ok) {
    assert.deepEqual(apostropheStrict.value.roots[0]?.children[0]?.step, {
      kind: "Err",
      reason: "user's card can't charge",
    });
  }
  const singleQuoted = parseProtocolLine(
    "[Orders.Order] In: Parse('a -> b') -> Draft -> Done",
    "strict",
  );
  assert.equal(singleQuoted.ok, true);
  if (singleQuoted.ok) {
    assert.equal(singleQuoted.segments.length, 3);
    assert.equal(singleQuoted.segments[0]?.body, "Parse('a -> b')");
  }

  // 2. Err(Type) and nested-paren Fx(key(id)) parse as Err and Fx (never Plain)
  const typedErr = parseProtocolLine(
    "[Orders.Order] In: Submit -> Err(DomainError): EmptyOrder",
    "strict",
  );
  assert.equal(typedErr.ok, true);
  if (typedErr.ok) {
    assert.equal(typedErr.segments[1]?.kind, "Err");
    assert.equal(typedErr.segments[1]?.key, "DomainError");
    assert.equal(typedErr.segments[1]?.body, "EmptyOrder");
  }
  const nestedFx = parseProtocolLine(
    "[Orders.Order] In: Pay -> Fx(charge(orderId)): POST /pay",
    "strict",
  );
  assert.equal(nestedFx.ok, true);
  if (nestedFx.ok) {
    assert.equal(nestedFx.segments[1]?.kind, "Fx");
    assert.equal(nestedFx.segments[1]?.key, "charge(orderId)");
    assert.equal(nestedFx.segments[1]?.body, "POST /pay");
  }

  // 3. Non-destructive offside-rule recovery: invalid indent line must not corrupt stack for subsequent deeper lines
  const recovered = parseProtocolAst(
    [
      "[Orders.Order] State: Draft",
      "  → In: Submit",
      "    → Draft -> AwaitingPayment",
      "   → Fx: BadIndent",
      "    → Fx: ChargeCard -> paymentPort.live",
    ].join("\n"),
    "preview",
  );
  assert.equal(recovered.diagnostics?.length, 1);
  assert.equal(recovered.diagnostics?.[0]?.line, 4);
  const inNode = recovered.roots[0]?.children[0];
  assert.equal(inNode?.kind, "In");
  assert.equal(inNode?.children.length, 2, "valid sibling at indent 4 stays under In: Submit");
  assert.equal(inNode?.children[1]?.kind, "Fx");
  assert.equal(inNode?.children[1]?.body, "ChargeCard");

  // 4. Lexer causal arrow parity: `→Foo` without space is not lexed as a causal arrow token
  const badCausal = lexProtocolSourceLine("  →In: Foo", 1);
  assert.equal(
    badCausal.some((t) => t.kind === "causal"),
    false,
  );
  const goodCausal = lexProtocolSourceLine("  → In: Foo", 1);
  assert.equal(
    goodCausal.some((t) => t.kind === "causal"),
    true,
  );
});

test("Conformance P-2: chained transitions and sibling Err/Fx parity across core.trace and protocol.fsm", () => {
  // 1. Chained transitions A -> B -> C produce two transitions in both strict trace and preview FSM
  const chained = "[Orders.Order] In: FastTrack -> Draft -> AwaitingPayment -> Paid";
  const strictRes = parseTrace(chained, "any");
  assert.equal(strictRes.ok, true);
  if (strictRes.ok) {
    const first = strictRes.value.roots[0]?.children[0];
    const second = first?.children[0];
    assert.deepEqual(first?.step, { kind: "Transition", from: "Draft", to: "AwaitingPayment" });
    assert.deepEqual(second?.step, { kind: "Transition", from: "AwaitingPayment", to: "Paid" });
    const reparsed = parseTrace(renderTrace(strictRes.value), "any");
    assert.equal(reparsed.ok, true);
    if (reparsed.ok) {
      assert.equal(diffTrace(strictRes.value, reparsed.value).ok, true);
    }
  }
  const previewFsm = parseMessageProtocol(chained);
  assert.deepEqual(
    previewFsm.machines[0]?.transitions.map((t) => `${t.from}->${t.to}`),
    ["Draft->AwaitingPayment", "AwaitingPayment->Paid"],
  );

  // 2. Sibling Err + Fx under the same In: violates error atomicity in BOTH host and UI linters
  const siblingErrFx = [
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → Err: EmptyOrder",
    "    → Fx: AuditLog -> auditPort.live",
  ].join("\n");
  const strictErr = parseTrace(siblingErrFx, "any");
  assert.equal(strictErr.ok, true);
  if (strictErr.ok) {
    const hostDiags = lintTraceSemantics([strictErr.value]);
    assert.ok(hostDiags.some((d) => d.code === "error-atomicity-violation"));
  }
  const uiDiags = lintParsedProtocol(parseMessageProtocol(siblingErrFx));
  assert.ok(uiDiags.some((d) => d.code === "error-atomicity-violation"));
});

test("Conformance C-1: zero phantom states in Fx/Query, clean triggers, multi-target fan-out, union Fx, and merge ID remapping", () => {
  // 1. Plain chains under Fx: and Query: never fabricate phantom states
  const nonPortFxAndQuery = [
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → Draft -> Paid",
    "    → Fx: SendReceipt -> emailGateway -> done",
    "  → Query: GetById -> readPort.db -> OrderView -> Summary",
  ].join("\n");
  const parsedNoPhantom = parseMessageProtocol(nonPortFxAndQuery);
  assert.deepEqual(parsedNoPhantom.machines[0]?.states, ["Draft", "Paid"]);
  assert.equal(parsedNoPhantom.machines[0]?.transitions.length, 1);

  // 2. Clean trigger without raw flags (no double-tagging in formatTransitionLabels)
  const factTrace = [
    "[Orders.Order] State: AwaitingPayment",
    "  → In: PaymentSucceeded (Fact)",
    "    → AwaitingPayment -> Paid",
  ].join("\n");
  const factParsed = parseMessageProtocol(factTrace);
  const tr = factParsed.machines[0]?.transitions[0]!;
  assert.equal(tr.trigger, "PaymentSucceeded");
  assert.equal(tr.triggerKind, "fact");
  const labels = formatTransitionLabels(tr);
  assert.equal(labels.line1, "[FACT] PaymentSucceeded");

  // 3. Multi-target Fx fan-out preserves every target node
  const fanout = [
    "[Orders.Order] State: AwaitingPayment",
    "  → In: PaymentSucceeded (Fact)",
    "    → AwaitingPayment -> Paid",
    "    → Fx: PublishPaid",
    "      → eventBus.live",
    "        → [Billing.Invoice] In: OrderPaid (Fact)",
    "        → [Shipping.Shipment] In: OrderPaid (Fact)",
    "[Billing.Invoice] State: Open",
    "  → In: OrderPaid (Fact)",
    "    → Open -> Settled",
    "[Shipping.Shipment] State: Pending",
    "  → In: OrderPaid (Fact)",
    "    → Pending -> Dispatched",
  ].join("\n");
  const fanoutParsed = parseMessageProtocol(fanout);
  const toNodes = fanoutParsed.effects.map((e) => e.toNode).sort();
  assert.deepEqual(toNodes, ["Billing.Invoice", "Shipping.Shipment"]);
  assert.equal(
    lintParsedProtocol(fanoutParsed).filter((d) => d.code === "unspecified-reception").length,
    0,
  );

  // 4. Union source transition attaches Fx to every transition in the union
  const unionFx = [
    "[Orders.Order] State: Draft | Pending | Cancelled",
    "  → In: Cancel",
    "    → Draft | Pending -> Cancelled",
    "    → Fx: NotifyCancel -> emailPort.live",
  ].join("\n");
  const unionParsed = parseMessageProtocol(unionFx);
  const cancelTxs = unionParsed.machines[0]?.transitions ?? [];
  assert.equal(cancelTxs.length, 2);
  for (const tx of cancelTxs) {
    assert.equal(tx.effectIds?.length, 1);
    assert.match(tx.output ?? "", /NotifyCancel/);
  }

  // 5. mergeParsedProtocols remaps effectIds and fromTransitionId consistently
  const blockA = parseMessageProtocol(
    "[Orders.Order] State: Draft\n  → In: Submit\n    → Draft -> AwaitingPayment\n    → Fx: Charge -> payPort.live",
  );
  const blockB = parseMessageProtocol(
    "[Orders.Order] State: AwaitingPayment\n  → In: PayOk (Fact)\n    → AwaitingPayment -> Paid\n    → Fx: Receipt -> emailPort.live",
  );
  const merged = mergeParsedProtocols([blockA, blockB]);
  const fxIds = new Set(merged.effects.map((e) => e.id));
  const txIds = new Set(merged.machines.flatMap((m) => m.transitions.map((t) => t.id)));
  for (const m of merged.machines) {
    for (const t of m.transitions) {
      for (const fid of t.effectIds ?? []) {
        assert.ok(fxIds.has(fid), `transition ${t.id} references valid merged effect ${fid}`);
      }
    }
  }
  for (const fx of merged.effects) {
    if (fx.fromTransitionId !== undefined) {
      assert.ok(
        txIds.has(fx.fromTransitionId),
        `effect ${fx.id} references valid merged transition ${fx.fromTransitionId}`,
      );
    }
  }
});

test("Conformance C-2: markdown duplicate heading dedup and .context non-protocol fence filtering", () => {
  const md = [
    "## Checkout Flow",
    "```text",
    "[Orders.Order] State: Draft",
    "  → In: Submit -> Draft -> Paid",
    "```",
    "```text",
    "[Orders.Order] State: Draft",
    "  → In: Cancel -> Draft -> Cancelled",
    "```",
  ].join("\n");
  const blocks = extractProtocolBlocksFromMarkdown("design.md", "Design", md);
  assert.equal(blocks.length, 2);
  assert.notEqual(blocks[0]?.label, blocks[1]?.label);
  assert.notEqual(
    protocolBlockKey(blocks[0]!.sourcePath, blocks[0]!.label),
    protocolBlockKey(blocks[1]!.sourcePath, blocks[1]!.label),
  );

  const ctx = [
    "## Problem, Goals & Constraints",
    "Order lifecycle.",
    "",
    "## Domains",
    "### Domain: Orders",
    "#### Object: Order",
    "```json",
    '{"state": "Draft"}',
    "```",
    "```text",
    "[Orders.Order] State: Draft",
    "  → In: Pay -> Draft -> Paid",
    "```",
  ].join("\n");
  const summary = parseContextDocument(ctx);
  assert.equal(summary.domainObjects[0]?.protocols.length, 1);
  assert.match(summary.domainObjects[0]?.protocols[0] ?? "", /^\[Orders\.Order\]/);
});

test("Conformance L-1: EFSM determinism, state role stems, livelock with terminal self-loop, stateless handlers, and coverage", () => {
  // 1. Parameterized inputs Click(Submit) vs Click(Cancel) are deterministic in BOTH linters
  const paramDet = [
    "[Web.Checkout] State: Ready",
    "  → In: Click(Submit)",
    "    → Ready -> Submitting",
    "  → In: Click(Cancel)",
    "    → Ready -> Cancelled",
  ].join("\n");
  assert.equal(
    lintParsedProtocol(parseMessageProtocol(paramDet)).filter(
      (d) => d.code === "non-deterministic-transition",
    ).length,
    0,
  );
  const strictDet = parseTrace(paramDet, "any");
  assert.equal(strictDet.ok, true);
  if (strictDet.ok) {
    assert.equal(
      lintTraceSemantics([strictDet.value]).filter((d) => d.code === "nondeterministic-transition")
        .length,
      0,
    );
  }

  // 2. State role classification respects word boundaries (Unpaid/Undone/Disclosed are NOT terminal)
  assert.equal(
    classifyStateRole("Unpaid", { isStart: false, hasEdges: true, outNonSelf: 0 }),
    "dead-end",
  );
  assert.equal(
    classifyStateRole("Undone", { isStart: false, hasEdges: true, outNonSelf: 0 }),
    "dead-end",
  );
  assert.equal(
    classifyStateRole("Disclosed", { isStart: false, hasEdges: true, outNonSelf: 0 }),
    "dead-end",
  );
  assert.equal(
    classifyStateRole("OrderPaid", { isStart: false, hasEdges: true, outNonSelf: 0 }),
    "terminal",
  );

  // 3. Tarjan SCC livelock-trap still fires when terminal state has an idempotent self-loop
  const livelockWithDup = [
    "[Orders.Order] State: Draft",
    "  → In: Pay -> Draft -> Paid",
    "  → In: Pay (duplicate) -> Paid -> Paid (Fx = [])",
    "  → In: Loop -> Draft -> SpinA",
    "  → In: Tick -> SpinA -> SpinB",
    "  → In: Tock -> SpinB -> SpinA",
  ].join("\n");
  const livelockDiags = lintParsedProtocol(parseMessageProtocol(livelockWithDup));
  assert.ok(livelockDiags.some((d) => d.code === "livelock-trap"));

  // 4. Stateless In: handler (View/Fx only) satisfies Brand-Zafiropulo reception check
  const statelessRecv = [
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → Draft -> Paid",
    "    → Fx: Notify -> [Web.Toast] In: ShowPaid(order(1)) (fact)",
    "[Web.Toast] State: Ready",
    "  → In: ShowPaid(id)",
    "    → View: Overlay(PaidBanner)",
  ].join("\n");
  assert.equal(normalizeProtocolInputName("ShowPaid(order(1)) (fact)"), "ShowPaid");
  assert.equal(
    lintParsedProtocol(parseMessageProtocol(statelessRecv)).filter(
      (d) => d.code === "unspecified-reception",
    ).length,
    0,
  );

  // 5. Behavioral coverage matches transitions across differing flag annotations
  const expected = parseMessageProtocol(
    "[Orders.Order] State: AwaitingPayment\n  → In: PaymentSucceeded (Fact)\n    → AwaitingPayment -> Paid",
  );
  const observed = parseMessageProtocol(
    "[Orders.Order] State: AwaitingPayment\n  → In: PaymentSucceeded (Fact, Fx = [])\n    → AwaitingPayment -> Paid",
  );
  const cov = computeProtocolCoverage(expected, observed);
  assert.equal(cov.matchedTransitions, 1);
  assert.equal(cov.totalTransitions, 1);
});

test("Conformance R-1: cross-machine diag isolation, scoped layout keys, port non-clustering, terminal error rings, and sequence clipping", async () => {
  // 1. Cross-machine diagnostic isolation: dead-end Idle in Orders.Order must NOT contaminate Idle in Inventory.Stock
  const twoMachines = [
    "[Orders.Order] State: Draft",
    "  → In: Park -> Draft -> Idle",
    "[Inventory.Stock] State: Idle",
    "  → In: Reserve -> Idle -> Done",
  ].join("\n");
  const parsed = parseMessageProtocol(twoMachines);
  const diags = lintParsedProtocol(parsed);
  assert.ok(
    diags.some(
      (d) => d.code === "dead-end-state" && d.node === "Orders.Order" && d.state === "Idle",
    ),
  );
  const block = { sourcePath: "design.md", label: "TwoMachines", text: twoMachines };
  const layouts = await precomputeSnapshotLayouts({ protocols: [block] });
  const key = protocolBlockKey(block.sourcePath, block.label);
  const orderMachine = parsed.machines.find((m) => m.name === "Orders.Order")!;
  const stockMachine = parsed.machines.find((m) => m.name === "Inventory.Stock")!;
  const orderSvg = renderStateDiagramSvg(
    orderMachine,
    "Orders.Order",
    undefined,
    layouts[machineLayoutKey(key, orderMachine.name)],
    diags,
  );
  const stockSvg = renderStateDiagramSvg(
    stockMachine,
    "Inventory.Stock",
    undefined,
    layouts[machineLayoutKey(key, stockMachine.name)],
    diags,
  );
  assert.match(orderSvg, /protocolNodeWarn/);
  assert.doesNotMatch(stockSvg, /protocolNodeWarn/);

  // 2. Scoped layout keys isolate tasks with identical relative sourcePath and heading
  const taskLayouts = await precomputeSnapshotLayouts({
    tasks: [
      {
        slug: "alpha",
        slotDir: ".wave/alpha",
        stage: "Designing",
        artifactCount: 1,
        handoffFiles: [],
        protocols: [
          {
            sourcePath: "design.md",
            label: "Flow",
            text: "[Orders.Order] State: A\n  → In: Go -> A -> Done",
          },
        ],
      },
      {
        slug: "beta",
        slotDir: ".wave/beta",
        stage: "Designing",
        artifactCount: 1,
        handoffFiles: [],
        protocols: [
          {
            sourcePath: "design.md",
            label: "Flow",
            text: "[Orders.Order] State: X\n  → In: Go -> X -> Y\n  → In: End -> Y -> Done",
          },
        ],
      },
    ],
  });
  const sharedKey = protocolBlockKey("design.md", "Flow");
  assert.equal(
    taskLayouts[machineLayoutKey(sharedKey, "Orders.Order", "task:alpha")]?.nodes.length,
    2,
  );
  assert.equal(
    taskLayouts[machineLayoutKey(sharedKey, "Orders.Order", "task:beta")]?.nodes.length,
    3,
  );
  assert.notEqual(cfsmLayoutKey(sharedKey, "task:alpha"), cfsmLayoutKey(sharedKey, "task:beta"));

  // 3. Leaf ports sharing a prefix (.live / .fake) are never clustered as a fake domain
  const dualPorts = [
    "[Orders.Order] State: Draft",
    "  → In: ProdPay -> Draft -> Paid",
    "    → Fx: ChargeProd -> paymentPort.live",
    "  → In: TestPay -> Draft -> Paid",
    "    → Fx: ChargeTest -> paymentPort.fake",
  ].join("\n");
  const dualBlock = { sourcePath: "dual.md", label: "Dual", text: dualPorts };
  const dualLayouts = await precomputeSnapshotLayouts({ protocols: [dualBlock] });
  const dualCfsm = dualLayouts[cfsmLayoutKey(protocolBlockKey("dual.md", "Dual"))];
  assert.ok(dualCfsm);
  assert.equal(
    (dualCfsm.clusters ?? []).some((c) => c.name === "paymentPort"),
    false,
  );

  // 4. Terminal error state gets both error class and terminal double-ring, and no double HTML escaping
  const termErrTrace = "[Orders.Order] State: Draft\n  → In: Fail -> Draft -> Failed";
  const termBlock = { sourcePath: "err.md", label: "Err", text: termErrTrace };
  const termLayouts = await precomputeSnapshotLayouts({ protocols: [termBlock] });
  const html = renderProtocolVisualizer([termBlock], testMsg, "test", undefined, termLayouts);
  assert.match(html, /protocolStateError/);
  assert.match(html, /protocolStateFinal/);
  assert.doesNotMatch(html, /&amp;quot;/);

  // 5. Sequence diagram self-message on rightmost participant expands SVG width so pill never clips
  const seqEffects = [
    {
      id: 1,
      fromNode: "Web.Checkout",
      intent: "Submit",
      toNode: "Orders.Order",
      toInput: "Submit",
    },
    {
      id: 2,
      fromNode: "Orders.Order",
      intent: "RetryVeryLongSelfMessageIntentName",
      toNode: "Orders.Order",
      toInput: "Retry",
    },
  ];
  const seqHtml = renderSequenceDiagramSvg("seq-test", seqEffects, "Sequence");
  const widthMatch = /width="(\d+)"/.exec(seqHtml);
  assert.ok(widthMatch);
  const svgWidth = Number(widthMatch[1]);
  assert.ok(
    svgWidth > 24 * 2 + 2 * 168,
    `expected expanded SVG width for rightmost self-message, got ${svgWidth}`,
  );
});
