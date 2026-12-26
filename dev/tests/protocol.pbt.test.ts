import assert from "node:assert/strict";
import test from "node:test";
import {
  diffTrace,
  parseTrace,
  renderTrace,
  type Trace,
  type TraceFlag,
  type TraceNode,
  type TraceStep,
} from "../../packages/dsh-software-engineer/src/core.trace.js";

test("PBT P-10: generated valid Trace trees round-trip through renderTrace/parseTrace/diffTrace", () => {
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

  function genFlags(): TraceFlag[] {
    const out: TraceFlag[] = [];
    for (const f of FLAGS) {
      if (next() % 5 === 0) {
        out.push(f);
      }
    }
    return out.sort();
  }

  function genStep(isRoot: boolean): TraceStep {
    const addr = `${pick(SUBSYSTEMS)}.${pick(NODES)}`;
    if (isRoot) {
      const k = next() % 3;
      if (k === 0) {
        return { kind: "State", node: addr, state: pick(STATES) };
      }
      if (k === 1) {
        return { kind: "In", node: addr, input: `Cmd${next() % 50}` };
      }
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
        return {
          kind: "Fx",
          key: next() % 2 === 0 ? `k${next() % 9}` : null,
          intent: `Do${next() % 50}`,
        };
      case 6:
        return { kind: "Port", port: `port${next() % 5}.fake` };
      case 7:
        return { kind: "View", text: `Foreground(Panel${next() % 5})` };
      default:
        return { kind: "Sub", text: `Sub${next() % 5}` };
    }
  }

  function genNode(depth: number): TraceNode {
    const childCount = depth >= 4 ? 0 : next() % 3;
    const children: TraceNode[] = [];
    for (let i = 0; i < childCount; i++) {
      children.push(genNode(depth + 1));
    }
    return { step: genStep(depth === 0), flags: genFlags(), children };
  }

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
