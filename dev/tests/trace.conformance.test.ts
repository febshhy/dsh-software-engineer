import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { diffTrace, parseTrace, renderTrace, type Trace } from "../../packages/dsh-software-engineer/src/core.trace.js";
import { resetObservedTraces, verifyObservedTraces } from "../../packages/dsh-software-engineer/src/host.trace.js";
import { parseHandoffBytes } from "../../packages/dsh-software-engineer/src/store.handoff.js";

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
[Orders.Order] Query: GetById -> readRepo.db -> OrderView`;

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

test("Conformance TRACE-3: inline chain equals the indented form", () => {
  const inline = parsed("[Inventory.Stock] In: Reserve -> Available -> Reserved");
  const indented = parsed("[Inventory.Stock] In: Reserve\n  → Available -> Reserved");
  assert.ok(diffTrace(inline, indented).ok);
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
    ["[A.B] In: X\n\t→ Ready -> Done", 2],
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
  const deep = Array.from({ length: 40 }, (_, i) => (i === 0 ? "[A.B] In: X" : `${" ".repeat(i * 2)}→ S${i} -> S${i + 1}`)).join("\n");
  assert.equal(parseTrace(deep).ok, false);
});

function makeV3Plan(protocolTraces: unknown): Uint8Array {
  return Buffer.from(JSON.stringify({
    version: 3,
    metadata: {
      sequence: 1,
      summary: "Trace handoff test",
      frCoverage: ["FR-1 -> U1"],
      verifiedInvariants: ["inv-1"],
      deferredFrs: [],
    },
    units: [{
      id: "U1",
      slug: "unit-one",
      dependsOn: [],
      requiredGates: ["GATE_BEH"],
      frIds: ["FR-1"],
      invariantSlugs: ["inv-1"],
      domainShapes: ["ShapeA"],
      errorTypes: ["ErrA"],
      portDeps: ["portA"],
      ...(protocolTraces !== undefined ? { protocolTraces } : {}),
      roleInputs: {
        code: { writePaths: ["src/a.ts"], requirements: ["req"] },
        tests: { writePaths: ["tests/a.conformance.test.ts"], cases: ["case"] },
        gates: { GATE_BEH: ["gate"], GATE_PERF: [], GATE_RUN: [], GATE_SEC: [], GATE_DOCS: [] },
      },
    }],
  }), "utf8");
}

test("Conformance TRACE-8: handoff v3 decodes protocolTraces (Traces | None) and rejects invalid", () => {
  const validTraces = parseHandoffBytes(makeV3Plan({
    tag: "Traces",
    flows: [{ id: "checkout-ok", trace: CHECKOUT_TESTS }],
  }), 1);
  assert.equal(validTraces.ok, true);

  const validNone = parseHandoffBytes(makeV3Plan({ tag: "None", reason: "pure math helper" }), 1);
  assert.equal(validNone.ok, true);

  assert.equal(parseHandoffBytes(makeV3Plan(undefined), 1).ok, false);
  assert.equal(parseHandoffBytes(makeV3Plan({
    tag: "Traces",
    flows: [{ id: "bad-live", trace: "[A.B] In: X -> paymentPort.live" }],
  }), 1).ok, false);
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

    fs.writeFileSync(path.join(dir, "checkout-ok.trace"), CHECKOUT_TESTS.replace("Draft -> AwaitingPayment", "Draft -> Paid"), "utf8");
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
