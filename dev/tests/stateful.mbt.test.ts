import assert from "node:assert/strict";
import test from "node:test";
import {
  parsePluginInput,
  stepPlugin,
} from "../../packages/dsh-software-engineer/src/core.state.js";
import type {
  GateName,
  PluginInput,
  PluginState,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import { evaluateStop } from "../../packages/dsh-software-engineer/src/guards.js";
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
  if (raw && /^\d+$/.test(raw)) return Number(raw) >>> 0 || 0x5eed_0000;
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

/**
 * Delta-debugging (ddmin) counterexample shrinker: reduces a failing command trace
 * to a minimal failing subsequence for instant root-cause triage.
 */
function shrinkSequence<T>(
  seq: readonly T[],
  fails: (candidate: readonly T[]) => boolean,
): readonly T[] {
  let best = [...seq];
  let chunkSize = Math.max(1, Math.floor(best.length / 2));
  while (chunkSize >= 1 && best.length > 1) {
    let shrunk = false;
    for (let i = 0; i < best.length; i += chunkSize) {
      const candidate = [...best.slice(0, i), ...best.slice(i + chunkSize)];
      if (candidate.length > 0 && fails(candidate)) {
        best = candidate;
        shrunk = true;
        break;
      }
    }
    if (!shrunk) {
      if (chunkSize === 1) break;
      chunkSize = Math.floor(chunkSize / 2);
    }
  }
  return best;
}

function assertNoPrototypePollution(): void {
  const proto = Object.prototype as Record<string, unknown>;
  assert.equal(proto.polluted, undefined, "Object.prototype was polluted");
  assert.equal(proto.isAdmin, undefined, "Object.prototype was polluted");
}

// Executable Reference Model for stepPlugin (F4 Differential Oracle)

type RefPluginModel =
  | { tag: "Idle" }
  | { tag: "Halted"; slotDir: string }
  | { tag: "Pipeline"; slotDir: string; wave: number; lastRewindWave: number | null }
  | { tag: "WaitingSignOff"; slotDir: string; afterWave: 3 | 4 }
  | {
      tag: "Impl";
      slotDir: string;
      unitId: string;
      epoch: number;
      requiredGates: readonly GateName[];
      passedGates: readonly GateName[];
      attempts: Readonly<Record<string, { gate: GateName; epoch: number }>>;
      outcome: "Active" | "Committed" | "Skipped";
      continuation: "NextUnit" | "NextImplFile" | "Final";
    }
  | {
      tag: "Migration";
      slotDir: string;
      epoch: number;
      passedGates: readonly GateName[];
      attempts: Readonly<Record<string, { gate: GateName; epoch: number }>>;
      commitStatus: "Pending" | "Committed";
    };

function stepRefPlugin(
  m: RefPluginModel,
  input: PluginInput,
): { ok: true; state: RefPluginModel } | { ok: false } {
  if (input.tag === "Reset") return { ok: true, state: { tag: "Idle" } };
  if (input.tag === "Halt") {
    return {
      ok: true,
      state: { tag: "Halted", slotDir: m.tag === "Idle" ? ".wave/halted" : m.slotDir },
    };
  }

  switch (m.tag) {
    case "Idle":
    case "Halted":
      if (input.tag === "StartPipeline") {
        return {
          ok: true,
          state: { tag: "Pipeline", slotDir: input.slotDir, wave: 0, lastRewindWave: null },
        };
      }
      if (input.tag === "StartImplUnit") {
        return {
          ok: true,
          state: {
            tag: "Impl",
            slotDir: input.slotDir,
            unitId: input.unitId,
            epoch: 1,
            requiredGates: input.requiredGates,
            passedGates: [],
            attempts: {},
            outcome: "Active",
            continuation: input.continuation,
          },
        };
      }
      if (input.tag === "StartMigration" && m.tag === "Idle") {
        return {
          ok: true,
          state: {
            tag: "Migration",
            slotDir: input.slotDir,
            epoch: 1,
            passedGates: [],
            attempts: {},
            commitStatus: "Pending",
          },
        };
      }
      return { ok: false };

    case "Pipeline":
      if (input.tag === "AdvanceWave" && input.wave === m.wave + 1 && input.wave <= 4) {
        return { ok: true, state: { ...m, wave: input.wave, lastRewindWave: null } };
      }
      if (
        input.tag === "RewindPipeline"
        && m.wave === 3
        && (input.wave === 0 || input.wave === 2)
      ) {
        return { ok: true, state: { ...m, wave: input.wave, lastRewindWave: input.wave } };
      }
      if (input.tag === "EnterWaitingSignOff" && (m.wave === 3 || m.wave === 4)) {
        return {
          ok: true,
          state: { tag: "WaitingSignOff", slotDir: m.slotDir, afterWave: m.wave },
        };
      }
      if (input.tag === "StartImplUnit" && m.wave === 4 && input.slotDir === m.slotDir) {
        return {
          ok: true,
          state: {
            tag: "Impl",
            slotDir: input.slotDir,
            unitId: input.unitId,
            epoch: 1,
            requiredGates: input.requiredGates,
            passedGates: [],
            attempts: {},
            outcome: "Active",
            continuation: input.continuation,
          },
        };
      }
      return { ok: false };

    case "WaitingSignOff":
      if (input.tag === "AdvanceWave" && m.afterWave === 3 && input.wave === 4) {
        return {
          ok: true,
          state: { tag: "Pipeline", slotDir: m.slotDir, wave: 4, lastRewindWave: null },
        };
      }
      if (input.tag === "RewindPipeline" && m.afterWave === 3) {
        return {
          ok: true,
          state: {
            tag: "Pipeline",
            slotDir: m.slotDir,
            wave: input.wave,
            lastRewindWave: input.wave,
          },
        };
      }
      if (input.tag === "StartImplUnit" && m.afterWave === 4 && input.slotDir === m.slotDir) {
        return {
          ok: true,
          state: {
            tag: "Impl",
            slotDir: input.slotDir,
            unitId: input.unitId,
            epoch: 1,
            requiredGates: input.requiredGates,
            passedGates: [],
            attempts: {},
            outcome: "Active",
            continuation: input.continuation,
          },
        };
      }
      return { ok: false };

    case "Impl": {
      const impl = m;
      const terminal = impl.outcome !== "Active";

      function canRegisterImplGate(
        unitId: string,
        epoch: number,
        gate: GateName,
        attemptId: string,
      ): boolean {
        if (terminal || unitId !== impl.unitId || epoch !== impl.epoch) return false;
        if (!impl.requiredGates.includes(gate) || impl.passedGates.includes(gate)) return false;
        const gateTaken = Object.values(impl.attempts).some((a) => a.gate === gate);
        return !gateTaken && !Object.hasOwn(impl.attempts, attemptId);
      }

      function hasValidImplAttempt(
        unitId: string,
        epoch: number,
        gate: GateName,
        attemptId: string,
      ): boolean {
        if (terminal || unitId !== impl.unitId || epoch !== impl.epoch) return false;
        if (impl.passedGates.includes(gate)) return false;
        const att = impl.attempts[attemptId];
        return Boolean(att) && att!.gate === gate && att!.epoch === epoch;
      }

      switch (input.tag) {
        case "RegisterGateAttempt": {
          if (!canRegisterImplGate(input.unitId, input.epoch, input.gate, input.attemptId)) {
            return { ok: false };
          }
          return {
            ok: true,
            state: {
              ...m,
              attempts: {
                ...m.attempts,
                [input.attemptId]: { gate: input.gate, epoch: input.epoch },
              },
            },
          };
        }
        case "RecordGatePass": {
          if (!hasValidImplAttempt(input.unitId, input.epoch, input.gate, input.attemptId)) {
            return { ok: false };
          }
          return { ok: true, state: { ...m, passedGates: [...m.passedGates, input.gate] } };
        }
        case "RecordGateFail": {
          if (!hasValidImplAttempt(input.unitId, input.epoch, input.gate, input.attemptId)) {
            return { ok: false };
          }
          return { ok: true, state: { ...m, epoch: m.epoch + 1, passedGates: [], attempts: {} } };
        }
        case "SkipCleanUnit": {
          if (terminal || input.unitId !== m.unitId) return { ok: false };
          return { ok: true, state: { ...m, outcome: "Skipped", passedGates: [], attempts: {} } };
        }
        case "RecordCommit": {
          if (terminal || !m.requiredGates.every((g) => m.passedGates.includes(g))) {
            return { ok: false };
          }
          return { ok: true, state: { ...m, outcome: "Committed" } };
        }
        case "StartImplUnit": {
          const sameNextUnit = m.continuation === "NextUnit" && input.unitId === m.unitId;
          if (
            !terminal
            || m.continuation === "Final"
            || input.slotDir !== m.slotDir
            || sameNextUnit
          ) {
            return { ok: false };
          }
          return {
            ok: true,
            state: {
              tag: "Impl",
              slotDir: input.slotDir,
              unitId: input.unitId,
              epoch: m.epoch + 1,
              requiredGates: input.requiredGates,
              passedGates: [],
              attempts: {},
              outcome: "Active",
              continuation: input.continuation,
            },
          };
        }
        case "CleanupCompleted": {
          if (!terminal || m.continuation !== "Final") return { ok: false };
          return { ok: true, state: { tag: "Idle" } };
        }
        default:
          return { ok: false };
      }
    }

    case "Migration": {
      const mig = m;
      const migGates: readonly GateName[] = ["GATE_BEH", "GATE_SEC"];
      const terminal = mig.commitStatus === "Committed";

      function canRegisterMigGate(
        unitId: string,
        epoch: number,
        gate: GateName,
        attemptId: string,
      ): boolean {
        if (terminal || unitId !== "migration" || epoch !== mig.epoch) return false;
        if (!migGates.includes(gate) || mig.passedGates.includes(gate)) return false;
        const gateTaken = Object.values(mig.attempts).some((a) => a.gate === gate);
        return !gateTaken && !Object.hasOwn(mig.attempts, attemptId);
      }

      function hasValidMigAttempt(
        unitId: string,
        epoch: number,
        gate: GateName,
        attemptId: string,
      ): boolean {
        if (terminal || unitId !== "migration" || epoch !== mig.epoch) return false;
        if (mig.passedGates.includes(gate)) return false;
        const att = mig.attempts[attemptId];
        return Boolean(att) && att!.gate === gate && att!.epoch === epoch;
      }

      switch (input.tag) {
        case "RegisterGateAttempt": {
          if (!canRegisterMigGate(input.unitId, input.epoch, input.gate, input.attemptId)) {
            return { ok: false };
          }
          return {
            ok: true,
            state: {
              ...m,
              attempts: {
                ...m.attempts,
                [input.attemptId]: { gate: input.gate, epoch: input.epoch },
              },
            },
          };
        }
        case "RecordGatePass": {
          if (!hasValidMigAttempt(input.unitId, input.epoch, input.gate, input.attemptId)) {
            return { ok: false };
          }
          return { ok: true, state: { ...m, passedGates: [...m.passedGates, input.gate] } };
        }
        case "RecordGateFail": {
          if (!hasValidMigAttempt(input.unitId, input.epoch, input.gate, input.attemptId)) {
            return { ok: false };
          }
          return { ok: true, state: { ...m, epoch: m.epoch + 1, passedGates: [], attempts: {} } };
        }
        case "RecordCommit": {
          if (terminal || !migGates.every((g) => m.passedGates.includes(g))) return { ok: false };
          return { ok: true, state: { ...m, commitStatus: "Committed" } };
        }
        case "CleanupCompleted": {
          if (!terminal) return { ok: false };
          return { ok: true, state: { tag: "Idle" } };
        }
        default:
          return { ok: false };
      }
    }
  }
}

function projectPluginState(s: PluginState): Record<string, unknown> {
  switch (s.tag) {
    case "Idle":
      return { tag: "Idle" };
    case "Halted":
      return { tag: "Halted", slotDir: s.slotDir };
    case "Pipeline":
      return {
        tag: "Pipeline",
        slotDir: s.slotDir,
        wave: s.wave,
        lastRewindWave: s.lastRewind?.wave ?? null,
      };
    case "WaitingSignOff":
      return { tag: "WaitingSignOff", slotDir: s.slotDir, afterWave: s.afterWave };
    case "Impl":
      return {
        tag: "Impl",
        slotDir: s.slotDir,
        unitId: s.activeUnit,
        epoch: s.gateEpoch,
        passedGates: [...s.passedGates].sort(),
        outcome: s.unitOutcome.tag,
      };
    case "Migration":
      return {
        tag: "Migration",
        slotDir: s.slotDir,
        epoch: s.gateEpoch,
        passedGates: [...s.passedGates].sort(),
        commitStatus: s.commitStatus,
      };
  }
}

function projectRefModel(m: RefPluginModel): Record<string, unknown> {
  switch (m.tag) {
    case "Idle":
      return { tag: "Idle" };
    case "Halted":
      return { tag: "Halted", slotDir: m.slotDir };
    case "Pipeline":
      return {
        tag: "Pipeline",
        slotDir: m.slotDir,
        wave: m.wave,
        lastRewindWave: m.lastRewindWave,
      };
    case "WaitingSignOff":
      return { tag: "WaitingSignOff", slotDir: m.slotDir, afterWave: m.afterWave };
    case "Impl":
      return {
        tag: "Impl",
        slotDir: m.slotDir,
        unitId: m.unitId,
        epoch: m.epoch,
        passedGates: [...m.passedGates].sort(),
        outcome: m.outcome,
      };
    case "Migration":
      return {
        tag: "Migration",
        slotDir: m.slotDir,
        epoch: m.epoch,
        passedGates: [...m.passedGates].sort(),
        commitStatus: m.commitStatus,
      };
  }
}

function refStopAllows(m: RefPluginModel, slotExists: boolean): boolean {
  if (
    m.tag === "Idle"
    || m.tag === "Pipeline"
    || m.tag === "WaitingSignOff"
    || m.tag === "Halted"
  ) {
    return true;
  }
  if (m.tag === "Impl") {
    const complete =
      m.outcome === "Skipped"
      || (m.outcome === "Committed" && m.requiredGates.every((g) => m.passedGates.includes(g)));
    if (!complete) return false;
    return m.continuation !== "Final" || !slotExists;
  }
  return (
    m.commitStatus === "Committed"
    && m.passedGates.includes("GATE_BEH")
    && m.passedGates.includes("GATE_SEC")
  );
}

function checkPluginTrace(trace: readonly PluginInput[]): string | null {
  let real: PluginState = { tag: "Idle" };
  let model: RefPluginModel = { tag: "Idle" };
  for (let i = 0; i < trace.length; i++) {
    const cmd = trace[i]!;
    const before = JSON.stringify(real);
    const rRes = stepPlugin(real, cmd);
    if (JSON.stringify(real) !== before) return `step ${i} (${cmd.tag}): mutated input state`;
    const mRes = stepRefPlugin(model, cmd);
    if (rRes.ok !== mRes.ok) {
      return `step ${i} (${cmd.tag}): ok mismatch real=${rRes.ok} model=${mRes.ok} in ${model.tag}`;
    }
    if (rRes.ok && mRes.ok) {
      real = rRes.value.state;
      model = mRes.state;
      const rProj = JSON.stringify(projectPluginState(real));
      const mProj = JSON.stringify(projectRefModel(model));
      if (rProj !== mProj) {
        return `step ${i} (${cmd.tag}): state mismatch real=${rProj} model=${mProj}`;
      }
      for (const exists of [true, false]) {
        const stopOk = evaluateStop(real, exists).kind === "allow";
        if (stopOk !== refStopAllows(model, exists)) {
          return `step ${i} (${cmd.tag}): evaluateStop(slotExists=${exists}) mismatch real=${stopOk} model=${refStopAllows(model, exists)}`;
        }
      }
    }
  }
  return null;
}

test("MBT F4: Stateful model-based PBT (stepPlugin + evaluateStop vs reference oracle with delta-debugging shrinker)", () => {
  // Verify shrinker itself reduces a synthetic failing trace to minimal length
  const shrunkSelfCheck = shrinkSequence(
    [1, 2, 3, 4, 5, 6, 7, 8],
    (c) => c.includes(3) && c.includes(7),
  );
  assert.deepEqual(
    shrunkSelfCheck,
    [3, 7],
    "delta-debugging shrinker must isolate minimal failing subsequence",
  );

  const rng = makeRng(4);
  for (const raw of [
    null,
    undefined,
    42,
    "StartPipeline",
    [],
    {},
    { tag: "UnknownAction" },
    { tag: "StartPipeline", slotDir: "../escape", verificationTier: "pbt_fuzz" },
    {
      tag: "StartImplUnit",
      slotDir: ".wave/a",
      unitId: "U1",
      requiredGates: ["GATE_FAKE"],
      continuation: "Final",
      verificationTier: "pbt_fuzz",
    },
    { __proto__: { polluted: true }, tag: "Reset" },
  ]) {
    assert.equal(typeof parsePluginInput(raw).ok, "boolean");
  }

  // Generate 500-step stateful trace with context-aware epochs + adversarial stale/invalid transitions
  const trace: PluginInput[] = [];
  let model: RefPluginModel = { tag: "Idle" };
  let attemptSeq = 1;

  for (let step = 0; step < 500; step++) {
    const curEpoch = model.tag === "Impl" || model.tag === "Migration" ? model.epoch : 1;
    const curUnit = model.tag === "Migration" ? "migration" : "U1";
    const existingAtt =
      model.tag === "Impl" || model.tag === "Migration"
        ? Object.entries(model.attempts)[0]
        : undefined;
    const gate: GateName = pick(rng, ["GATE_BEH", "GATE_SEC"] as const);
    const epochChoice = rng() < 0.8 ? curEpoch : Math.max(1, curEpoch - 1);

    const nextAttemptId = `att-${attemptSeq}`;
    attemptSeq += 1;
    const candidates: readonly Record<string, unknown>[] = [
      { tag: "StartPipeline", slotDir: ".wave/rw", verificationTier: "pbt_fuzz" },
      {
        tag: "AdvanceWave",
        wave: model.tag === "Pipeline" ? Math.min(4, model.wave + 1) : pick(rng, [1, 2, 3, 4]),
      },
      { tag: "RewindPipeline", wave: pick(rng, [0, 2]), reason: "model rewind" },
      { tag: "EnterWaitingSignOff" },
      {
        tag: "StartImplUnit",
        slotDir: ".wave/rw",
        unitId: "U1",
        requiredGates: ["GATE_BEH", "GATE_SEC"],
        continuation: pick(rng, ["Final", "NextUnit"]),
        verificationTier: "pbt_fuzz",
      },
      {
        tag: "RegisterGateAttempt",
        unitId: curUnit,
        gate,
        epoch: epochChoice,
        attemptId: nextAttemptId,
      },
      {
        tag: "RecordGatePass",
        unitId: curUnit,
        gate: existingAtt ? existingAtt[1].gate : gate,
        epoch: epochChoice,
        attemptId: existingAtt ? existingAtt[0] : "att-missing",
      },
      {
        tag: "RecordGateFail",
        unitId: curUnit,
        gate: existingAtt ? existingAtt[1].gate : gate,
        epoch: epochChoice,
        attemptId: existingAtt ? existingAtt[0] : "att-missing",
        errorSig: "ERR-1",
      },
      { tag: "SkipCleanUnit", unitId: curUnit },
      {
        tag: "StartMigration",
        slotDir: ".wave/rw",
        allowedTargets: ["src/a.ts"],
        targetsToDelete: ["src/b.ts"],
      },
      { tag: "RecordCommit" },
      { tag: "CleanupCompleted" },
      { tag: "Halt", reason: "fuzz halt" },
      { tag: "Reset" },
    ];
    const parsed = parsePluginInput(pick(rng, candidates));
    if (!parsed.ok) continue;
    trace.push(parsed.value);
    const mRes = stepRefPlugin(model, parsed.value);
    if (mRes.ok) model = mRes.state;
  }

  const failure = checkPluginTrace(trace);
  if (failure !== null) {
    const minimal = shrinkSequence(trace, (cand) => checkPluginTrace(cand) !== null);
    assert.fail(
      `Stateful oracle divergence (DSH_FUZZ_SEED=${BASE_SEED}): ${failure}\nShrunk trace (${minimal.length}/${trace.length} steps): ${JSON.stringify(minimal.map((c) => c.tag))}`,
    );
  }
  assertNoPrototypePollution();
});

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
    if (cmd.tag === "SessionChanged") expectedReqId = nextReqId;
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
      if (next.sessionId !== modelSession) return `step ${i}: sessionId mismatch`;
      if (next.panelVisibility !== modelVisibility) return `step ${i}: panelVisibility mismatch`;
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
      if (typeof vm.headerBadge.label !== "string") return `step ${i}: invalid view model`;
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
