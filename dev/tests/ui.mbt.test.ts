import assert from "node:assert/strict";
import test from "node:test";
import {
  createInitialUiState,
  parseSnapshot,
  stepUi,
  subscriptionsOf,
  type UiInput,
  type ViewPhase,
  type WorkflowUiSnapshot,
} from "../../packages/dsh-software-engineer-ui/src/core.js";
import { deriveViewModel } from "../../packages/dsh-software-engineer-ui/src/viewmodel.js";

function readBaseSeed(): number {
  const raw = process.env.DSH_FUZZ_SEED;
  if (raw && /^\d+$/.test(raw)) {
    return Number(raw) >>> 0 || 0x5eed_0000;
  }
  return 0x5eed_0000;
}

const BASE_SEED = readBaseSeed();

function makeRng(offset: number): () => number {
  let s = (BASE_SEED + offset) >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function shrinkSequence<T>(
  seq: readonly T[],
  fails: (cand: readonly T[]) => boolean,
): readonly T[] {
  let best = [...seq];
  let n = 2;
  while (best.length >= 2) {
    const chunkSize = Math.ceil(best.length / n);
    let reduced = false;
    for (let i = 0; i < best.length; i += chunkSize) {
      const without = [...best.slice(0, i), ...best.slice(i + chunkSize)];
      if (without.length > 0 && fails(without)) {
        best = without;
        n = Math.max(n - 1, 2);
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (n >= best.length) {
        break;
      }
      n = Math.min(best.length, n * 2);
    }
  }
  return best;
}

function assertNoPrototypePollution(): void {
  const probe = {} as Record<string, unknown>;
  assert.equal(probe.polluted, undefined);
  assert.equal(probe.isAdmin, undefined);
}

test("MBT F5: UI snapshot parser & stateful reducer differential oracle with automatic trace shrinking", () => {
  const rng = makeRng(5);
  for (let i = 0; i < 500; i++) {
    const candidate =
      i < 6
        ? [
            null,
            undefined,
            0,
            "snap",
            [],
            { __proto__: { polluted: true }, schemaVersion: 1, sequence: 1 },
          ][i]
        : {
            schemaVersion: pick(rng, [1, 2, "1", null]),
            sequence: pick(rng, [-1, 0, 1, NaN, Infinity, "2"]),
            stateTag: pick(rng, ["Idle", "Pipeline", "Impl", "Bogus", null]),
            bands: pick(rng, [[], null, "bad", [{}]]),
          };
    assert.equal(typeof parseSnapshot(candidate).ok, "boolean");
  }

  function makeSnap(
    sequence: number,
    stateTag: WorkflowUiSnapshot["stateTag"],
  ): WorkflowUiSnapshot {
    return {
      schemaVersion: 1,
      sequence,
      runId: "run-fuzz",
      stateTag,
      worktreeStage: "all",
      requiredGates: ["GATE_BEH"],
      passedGates: [],
      bands: [],
      attempts: [],
      handoffUnits: [],
      artifacts: [],
      activeScopes: [],
      failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
    };
  }

  const phases: readonly ViewPhase[] = ["context", "execute", "impl", "files"];
  const trace: UiInput[] = [];
  let expectedReqId = "req-0";

  for (let step = 0; step < 300; step++) {
    const seq = Math.floor(rng() * 50);
    const stateTag = pick(rng, [
      "Idle",
      "Pipeline",
      "WaitingSignOff",
      "Impl",
      "Migration",
      "Halted",
    ] as const);
    const nextReqId = `req-${step + 1}`;
    const cmd = pick(rng, [
      {
        tag: "SnapshotOk",
        reqId: rng() < 0.7 ? expectedReqId : "req-stale",
        snapshot: makeSnap(seq, stateTag),
      },
      { tag: "StreamPush", snapshot: makeSnap(seq, stateTag) },
      {
        tag: "PanelVisibilityChanged",
        visibility: pick(rng, ["Foreground", "Hidden-Preserved"] as const),
      },
      { tag: "SessionChanged", sessionId: pick(rng, ["sess-1", "sess-2"]), reqId: nextReqId },
      { tag: "SelectPhase", phase: pick(rng, phases) },
      { tag: "CopyCommand", noticeId: `n-${step}`, label: "IMPL", text: "IMPL" },
      { tag: "CopyNoticeExpired", noticeId: `n-${Math.max(0, step - 1)}` },
      { tag: "OpenGuide" },
      { tag: "CloseGuide" },
    ] as const);
    if (cmd.tag === "SessionChanged") {
      expectedReqId = nextReqId;
    }
    trace.push(cmd);
  }

  function checkUiTrace(seqTrace: readonly UiInput[]): string | null {
    let ui = createInitialUiState("sess-1", "req-0", { defaultPhase: "auto" }).state;
    let modelSession = "sess-1";
    let modelHighWater = -1;
    let modelVisibility: "Foreground" | "Hidden-Preserved" = "Foreground";

    for (let i = 0; i < seqTrace.length; i++) {
      const input = seqTrace[i]!;
      const before = JSON.stringify(ui);
      const next = stepUi(ui, input).state;
      if (JSON.stringify(ui) !== before) {
        return `step ${i} (${input.tag}): stepUi mutated input state`;
      }

      if (input.tag === "SessionChanged" && input.sessionId !== modelSession) {
        modelSession = input.sessionId;
        modelHighWater = -1;
      }
      if (input.tag === "PanelVisibilityChanged") {
        modelVisibility = input.visibility;
      }
      if (next.sessionId !== modelSession) {
        return `step ${i}: sessionId mismatch`;
      }
      if (next.panelVisibility !== modelVisibility) {
        return `step ${i}: panelVisibility mismatch`;
      }
      if (next.remote.tag === "Ready") {
        if (next.remote.snapshot.sequence < modelHighWater) {
          return `step ${i}: sequence regressed ${next.remote.snapshot.sequence} < ${modelHighWater}`;
        }
        modelHighWater = next.remote.snapshot.sequence;
      }
      if (next.panelVisibility === "Hidden-Preserved" && subscriptionsOf(next).length !== 0) {
        return `step ${i}: Hidden-Preserved leaked active subscriptions`;
      }
      const vm = deriveViewModel(next);
      if (typeof vm.headerBadge.label !== "string") {
        return `step ${i}: invalid view model`;
      }
      ui = next;
    }
    return null;
  }

  const failure = checkUiTrace(trace);
  if (failure !== null) {
    const minimal = shrinkSequence(trace, (cand) => checkUiTrace(cand) !== null);
    assert.fail(
      `UI stateful oracle divergence (DSH_FUZZ_SEED=${BASE_SEED}): ${failure}\nShrunk trace (${minimal.length}/${trace.length} steps): ${JSON.stringify(minimal.map((c) => c.tag))}`,
    );
  }
  assertNoPrototypePollution();
});
