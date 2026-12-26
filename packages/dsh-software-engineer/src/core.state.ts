import {
  ALL_WORKER_ROLES,
  assertNever,
  err,
  type GateName,
  MIGRATION_GATES,
  MIGRATION_UNIT_ID,
  normalizeSlotDir,
  ok,
  type PluginEffect,
  type PluginInput,
  type PluginState,
  type PositiveEpoch,
  type Result,
  type SessionId,
  type SlotDir,
  type StateError,
  type StepContext,
  type StepOutcome,
  type WorkerRole,
  type WorkerScopeEntry,
  type WriteScope,
} from "./core.types.js";

export { ALL_WORKER_ROLES, normalizeSlotDir };

import { checkWorktreeStage } from "./core.config.js";

export { parsePluginInput } from "./core.parse.js";

type FailureStreak =
  | { readonly tag: "None" }
  | {
      readonly tag: "Active";
      readonly errorSig: string;
      readonly count: number;
      readonly gate?: GateName;
    };

function outcome(
  state: PluginState,
  effects: readonly PluginEffect[] = [],
): Result<StepOutcome, never> {
  return ok({ state, effects });
}

function prefixesOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function findScopeConflict(
  existing: Readonly<Record<string, { readonly writeScope: WriteScope }>>,
  sessionId: SessionId,
  incoming: WriteScope,
): { conflictSessionId: SessionId; prefix: string } | null {
  if (incoming.tag === "ReadOnly") {
    return null;
  }
  for (const [otherId, entry] of Object.entries(existing)) {
    if (otherId === sessionId) {
      continue;
    }
    if (entry.writeScope.tag === "ReadOnly") {
      continue;
    }
    for (const pA of incoming.prefixes) {
      for (const pB of entry.writeScope.prefixes) {
        if (prefixesOverlap(pA, pB)) {
          return { conflictSessionId: otherId as SessionId, prefix: pA };
        }
      }
    }
  }
  return null;
}

function registerScope(
  scopes: Readonly<Record<string, WorkerScopeEntry>>,
  sessionId: SessionId,
  role: WorkerRole,
  writeScope: WriteScope,
): Result<Readonly<Record<string, WorkerScopeEntry>>, StateError> {
  const conflict = findScopeConflict(scopes, sessionId, writeScope);
  if (conflict !== null) {
    return err({
      tag: "OverlappingWriteScope",
      sessionId,
      conflictSessionId: conflict.conflictSessionId,
      prefix: conflict.prefix,
    });
  }
  return ok({
    ...scopes,
    [sessionId]: { role, writeScope },
  });
}

function unregisterScope(
  scopes: Readonly<Record<string, WorkerScopeEntry>>,
  sessionId: SessionId,
): { readonly scopes: Readonly<Record<string, WorkerScopeEntry>>; readonly changed: boolean } {
  if (!Object.hasOwn(scopes, sessionId)) {
    return { scopes, changed: false };
  }
  const { [sessionId]: _removed, ...nextScopes } = scopes;
  return { scopes: nextScopes, changed: true };
}

function incrementFailure(
  counts: Readonly<Record<string, number>>,
  sig: string,
): Readonly<Record<string, number>> {
  const previous = Object.hasOwn(counts, sig) ? (counts[sig] ?? 0) : 0;
  return { ...counts, [sig]: previous + 1 };
}

function readFailureStreak(
  lastErrorSig: string | null,
  consecutiveFailureCount: number | undefined,
  lastFailedGate?: GateName,
): FailureStreak {
  if (lastErrorSig === null) {
    return { tag: "None" };
  }
  return {
    tag: "Active",
    errorSig: lastErrorSig,
    count: consecutiveFailureCount ?? 0,
    ...(lastFailedGate !== undefined ? { gate: lastFailedGate } : {}),
  };
}

function nextFailureStreak(
  prev: FailureStreak,
  errorSig: string,
  gate?: GateName,
): Extract<FailureStreak, { tag: "Active" }> {
  const same =
    prev.tag === "Active"
    && prev.errorSig === errorSig
    && (gate === undefined ? prev.gate === undefined : prev.gate === gate);
  return {
    tag: "Active",
    errorSig,
    count: same ? prev.count + 1 : 1,
    ...(gate !== undefined ? { gate } : {}),
  };
}

type ImplState = Extract<PluginState, { tag: "Impl" }>;
type MigrationState = Extract<PluginState, { tag: "Migration" }>;

type GateInput = Extract<
  PluginInput,
  { tag: "RegisterGateAttempt" | "RecordGatePass" | "RecordGateFail" }
>;

function isUnitTerminal(state: ImplState): boolean {
  return state.unitOutcome.tag !== "Active";
}

function invalidTransition(
  state: PluginState,
  input: PluginInput,
  detail?: string,
): Result<never, StateError> {
  return err({
    tag: "InvalidTransition",
    state: state.tag,
    input: input.tag,
    ...(detail ? { detail } : {}),
  });
}

function activeSessionIds(state: PluginState): readonly SessionId[] {
  if (state.tag !== "Pipeline" && state.tag !== "Impl" && state.tag !== "Migration") {
    return [];
  }
  return Object.keys(state.workerScopes) as SessionId[];
}

function hasActiveScopes(state: {
  readonly workerScopes: Readonly<Record<string, WorkerScopeEntry>>;
}): boolean {
  return Object.keys(state.workerScopes).length > 0;
}

function openImplUnit(
  input: Extract<PluginInput, { tag: "StartImplUnit" }>,
  gateEpoch: PositiveEpoch = 1 as PositiveEpoch,
): ImplState {
  return {
    tag: "Impl",
    slotDir: input.slotDir,
    activeUnit: input.unitId,
    verificationTier: input.verificationTier,
    workerScopes: {},
    requiredGates: input.requiredGates,
    passedGates: [],
    gateEpoch,
    gateAttempts: {},
    unitOutcome: { tag: "Active" },
    continuation: input.continuation,
    failureCounts: {},
    lastErrorSig: null,
    ...(input.codeWritePaths ? { codeWritePaths: input.codeWritePaths } : {}),
    ...(input.testWritePaths ? { testWritePaths: input.testWritePaths } : {}),
  };
}

function applyGateInput(
  state: ImplState | MigrationState,
  input: GateInput,
): Result<StepOutcome, StateError> {
  const isImpl = state.tag === "Impl";
  const unitId = isImpl ? state.activeUnit : MIGRATION_UNIT_ID;
  const required = isImpl ? state.requiredGates : MIGRATION_GATES;
  if (isImpl ? isUnitTerminal(state) : state.commitStatus === "Committed") {
    return invalidTransition(
      state,
      input,
      `Cannot change gate state after '${unitId}' is terminal.`,
    );
  }
  if (input.unitId !== unitId) {
    return invalidTransition(
      state,
      input,
      `Gate unit mismatch: expected '${unitId}', got '${input.unitId}'.`,
    );
  }
  if (!required.includes(input.gate)) {
    return invalidTransition(state, input, `Gate '${input.gate}' is not required for '${unitId}'.`);
  }
  if (input.epoch !== state.gateEpoch) {
    return invalidTransition(
      state,
      input,
      `Stale gate epoch: expected ${state.gateEpoch}, got ${input.epoch}.`,
    );
  }
  if (state.passedGates.includes(input.gate)) {
    return invalidTransition(
      state,
      input,
      `Gate '${input.gate}' already passed in epoch ${state.gateEpoch}.`,
    );
  }
  const registeredAttempt = state.gateAttempts[input.gate];
  if (input.tag === "RegisterGateAttempt") {
    if (typeof input.attemptId !== "string" || input.attemptId.trim() === "") {
      return invalidTransition(state, input, "Gate attemptId must be non-empty.");
    }
    if (
      registeredAttempt !== undefined
      || Object.values(state.gateAttempts).includes(input.attemptId)
    ) {
      return invalidTransition(
        state,
        input,
        `Duplicate gate registration in epoch ${state.gateEpoch}.`,
      );
    }
    return outcome({
      ...state,
      gateAttempts: { ...state.gateAttempts, [input.gate]: input.attemptId },
    });
  }
  if (registeredAttempt === undefined || input.attemptId !== registeredAttempt) {
    return invalidTransition(
      state,
      input,
      `No matching registered attempt for gate '${input.gate}'.`,
    );
  }
  if (input.tag === "RecordGatePass") {
    return outcome({ ...state, passedGates: [...state.passedGates, input.gate].sort() });
  }
  if (state.gateEpoch >= Number.MAX_SAFE_INTEGER) {
    return invalidTransition(
      state,
      input,
      "Cannot rotate gate epoch beyond the safe-integer range.",
    );
  }
  const nextEpoch = (state.gateEpoch + 1) as PositiveEpoch;
  const reset = { passedGates: [], gateEpoch: nextEpoch, gateAttempts: {} };
  const effects: readonly PluginEffect[] = [
    { tag: "InvalidateGateWorkers", slotDir: state.slotDir, gateEpoch: nextEpoch },
  ];
  if (!isImpl) {
    return outcome({ ...state, ...reset }, effects);
  }
  const prevStreak = readFailureStreak(
    state.lastErrorSig,
    state.consecutiveFailureCount,
    state.lastFailedGate,
  );
  const nextStreak = nextFailureStreak(prevStreak, input.errorSig, input.gate);
  return outcome(
    {
      ...state,
      ...reset,
      failureCounts: incrementFailure(state.failureCounts, input.errorSig),
      lastErrorSig: nextStreak.errorSig,
      lastFailedGate: input.gate,
      consecutiveFailureCount: nextStreak.count,
    },
    effects,
  );
}

export function stepPlugin(
  state: PluginState,
  input: PluginInput,
  ctx?: StepContext,
): Result<StepOutcome, StateError> {
  const stageError = checkWorktreeStage(ctx?.worktreeStage, input.tag);
  if (stageError !== null) {
    return err(stageError);
  }

  if (input.tag === "Reset") {
    if (state.tag === "Idle") {
      return outcome(state, []);
    }
    const active = activeSessionIds(state);
    const effects: PluginEffect[] = [];
    if (active.length > 0) {
      effects.push({ tag: "CancelActiveWorkers", sessionIds: active, reason: "Workflow reset." });
    }
    effects.push({ tag: "ReleaseSlot", slotDir: state.slotDir });
    return outcome({ tag: "Idle" }, effects);
  }
  if (input.tag === "Halt") {
    const slotDir = state.tag === "Idle" ? (".wave/halted" as SlotDir) : state.slotDir;
    const active = activeSessionIds(state);
    const effects: PluginEffect[] =
      active.length > 0
        ? [{ tag: "CancelActiveWorkers", sessionIds: active, reason: input.reason }]
        : [];
    return outcome({ tag: "Halted", slotDir, reason: input.reason }, effects);
  }

  switch (state.tag) {
    case "Idle":
    case "Halted":
      switch (input.tag) {
        case "StartPipeline":
          return outcome(
            {
              tag: "Pipeline",
              slotDir: input.slotDir,
              wave: 0,
              verificationTier: input.verificationTier,
              workerScopes: {},
              failureCounts: {},
              lastErrorSig: null,
            },
            [{ tag: "ClaimSlot", slotDir: input.slotDir }],
          );
        case "StartImplUnit":
          return outcome(openImplUnit(input), [{ tag: "ClaimSlot", slotDir: input.slotDir }]);
        case "StartMigration":
          if (state.tag !== "Idle") {
            return invalidTransition(state, input);
          }
          return outcome(
            {
              tag: "Migration",
              slotDir: input.slotDir,
              allowedTargets: input.allowedTargets,
              targetsToDelete: input.targetsToDelete,
              workerScopes: {},
              passedGates: [],
              gateEpoch: 1 as PositiveEpoch,
              gateAttempts: {},
              commitStatus: "Pending",
            },
            [{ tag: "ClaimSlot", slotDir: input.slotDir }],
          );
        case "AdvanceWave":
        case "RewindPipeline":
        case "RecordPipelineFail":
        case "EnterWaitingSignOff":
        case "RegisterWorkerScope":
        case "UnregisterWorkerScope":
        case "RegisterGateAttempt":
        case "RecordGatePass":
        case "RecordGateFail":
        case "RecordCommit":
        case "SkipCleanUnit":
        case "CleanupCompleted":
          return invalidTransition(state, input);
        default:
          return assertNever(input);
      }

    case "Pipeline":
      switch (input.tag) {
        case "RegisterWorkerScope": {
          const nextScopes = registerScope(
            state.workerScopes,
            input.sessionId,
            input.role,
            input.writeScope,
          );
          return nextScopes.ok ? outcome({ ...state, workerScopes: nextScopes.value }) : nextScopes;
        }
        case "UnregisterWorkerScope": {
          const { scopes, changed } = unregisterScope(state.workerScopes, input.sessionId);
          return outcome(changed ? { ...state, workerScopes: scopes } : state, []);
        }
        case "AdvanceWave":
          if (input.wave !== state.wave + 1 || input.wave > 4 || hasActiveScopes(state)) {
            return invalidTransition(
              state,
              input,
              `Advance exactly one pipeline wave with drained scopes (current W${state.wave}, got W${input.wave}).`,
            );
          }
          {
            const { lastRewind: _cleared, ...rest } = state;
            return outcome({ ...rest, wave: input.wave, workerScopes: {} });
          }
        case "RewindPipeline":
          if (state.wave !== 3 || (input.wave !== 0 && input.wave !== 2)) {
            return invalidTransition(state, input, "Only W3 may rewind, and only to W0 or W2.");
          }
          if (hasActiveScopes(state)) {
            return invalidTransition(
              state,
              input,
              "Drain all active scopes before rewinding the pipeline.",
            );
          }
          return outcome({
            ...state,
            wave: input.wave,
            lastRewind: { wave: input.wave, reason: input.reason },
          });
        case "RecordPipelineFail": {
          const prevStreak = readFailureStreak(state.lastErrorSig, state.consecutiveFailureCount);
          const nextStreak = nextFailureStreak(prevStreak, input.errorSig);
          return outcome({
            ...state,
            failureCounts: incrementFailure(state.failureCounts, input.errorSig),
            lastErrorSig: nextStreak.errorSig,
            consecutiveFailureCount: nextStreak.count,
          });
        }
        case "EnterWaitingSignOff":
          if ((state.wave !== 3 && state.wave !== 4) || hasActiveScopes(state)) {
            return invalidTransition(
              state,
              input,
              "Finish W3 (pre-ADR) or W4 and drain all active scopes before entering sign-off.",
            );
          }
          return state.wave === 4 && ctx?.worktreeStage === "trigger"
            ? outcome({ tag: "Idle" }, [{ tag: "ReleaseSlot", slotDir: state.slotDir }])
            : outcome({
                tag: "WaitingSignOff",
                slotDir: state.slotDir,
                verificationTier: state.verificationTier,
                afterWave: state.wave,
              });
        case "StartImplUnit":
          if (state.wave !== 4) {
            return invalidTransition(state, input, "Finish W4 before starting implementation.");
          }
          if (input.slotDir !== state.slotDir) {
            return invalidTransition(
              state,
              input,
              `Cannot start an implementation unit in a different slot than '${state.slotDir}'.`,
            );
          }
          if (hasActiveScopes(state)) {
            return invalidTransition(
              state,
              input,
              "Drain all active scopes before starting implementation.",
            );
          }
          return outcome(openImplUnit(input));
        case "StartPipeline":
        case "RegisterGateAttempt":
        case "RecordGatePass":
        case "RecordGateFail":
        case "RecordCommit":
        case "SkipCleanUnit":
        case "CleanupCompleted":
        case "StartMigration":
          return invalidTransition(state, input);
        default:
          return assertNever(input);
      }

    case "WaitingSignOff":
      switch (input.tag) {
        case "AdvanceWave":
          if (state.afterWave !== 3 || input.wave !== 4) {
            return invalidTransition(
              state,
              input,
              "AdvanceWave(4) from WaitingSignOff is allowed only after W3 pre-ADR sign-off.",
            );
          }
          return outcome({
            tag: "Pipeline",
            slotDir: state.slotDir,
            wave: 4,
            verificationTier: state.verificationTier,
            workerScopes: {},
            failureCounts: {},
            lastErrorSig: null,
          });
        case "RewindPipeline":
          if (state.afterWave !== 3) {
            return invalidTransition(
              state,
              input,
              "RewindPipeline from WaitingSignOff is allowed only from W3 pre-ADR sign-off.",
            );
          }
          return outcome({
            tag: "Pipeline",
            slotDir: state.slotDir,
            wave: input.wave,
            lastRewind: { wave: input.wave, reason: input.reason },
            verificationTier: state.verificationTier,
            workerScopes: {},
            failureCounts: {},
            lastErrorSig: null,
          });
        case "StartImplUnit":
          if (state.afterWave === 3) {
            return invalidTransition(
              state,
              input,
              "Approve W3 sign-off via AdvanceWave(4) and finish W4 (ADR_WRITER + IMPL_PROMPT) before starting implementation.",
            );
          }
          if (input.slotDir !== state.slotDir) {
            return invalidTransition(
              state,
              input,
              `Cannot start an implementation unit in a different slot than '${state.slotDir}'.`,
            );
          }
          return outcome(openImplUnit(input));
        case "StartPipeline":
        case "RecordPipelineFail":
        case "EnterWaitingSignOff":
        case "RegisterWorkerScope":
        case "UnregisterWorkerScope":
        case "RegisterGateAttempt":
        case "RecordGatePass":
        case "RecordGateFail":
        case "RecordCommit":
        case "SkipCleanUnit":
        case "CleanupCompleted":
        case "StartMigration":
          return invalidTransition(state, input);
        default:
          return assertNever(input);
      }

    case "Impl":
      switch (input.tag) {
        case "RegisterWorkerScope": {
          if (isUnitTerminal(state)) {
            return invalidTransition(
              state,
              input,
              "Cannot register a worker scope after the unit is terminal.",
            );
          }
          const nextScopes = registerScope(
            state.workerScopes,
            input.sessionId,
            input.role,
            input.writeScope,
          );
          return nextScopes.ok ? outcome({ ...state, workerScopes: nextScopes.value }) : nextScopes;
        }
        case "UnregisterWorkerScope": {
          const { scopes, changed } = unregisterScope(state.workerScopes, input.sessionId);
          return outcome(changed ? { ...state, workerScopes: scopes } : state, []);
        }
        case "RegisterGateAttempt":
        case "RecordGatePass":
        case "RecordGateFail":
          return applyGateInput(state, input);
        case "RecordCommit": {
          if (isUnitTerminal(state)) {
            return invalidTransition(
              state,
              input,
              `Unit '${state.activeUnit}' is already terminal.`,
            );
          }
          const missing = state.requiredGates.filter((g) => !state.passedGates.includes(g));
          if (missing.length > 0) {
            return invalidTransition(
              state,
              input,
              `Cannot commit ${state.activeUnit} before required gates pass: ${missing.join(", ")}.`,
            );
          }
          if (hasActiveScopes(state)) {
            return invalidTransition(
              state,
              input,
              "Drain all active scopes before recording commit.",
            );
          }
          return outcome({ ...state, unitOutcome: { tag: "Committed" } });
        }
        case "SkipCleanUnit":
          if (input.unitId !== state.activeUnit || isUnitTerminal(state)) {
            return invalidTransition(
              state,
              input,
              `Skip applies only to the active, non-terminal unit '${state.activeUnit}'.`,
            );
          }
          if (hasActiveScopes(state)) {
            return invalidTransition(
              state,
              input,
              "Drain all active scopes before skipping a clean unit.",
            );
          }
          return outcome({
            ...state,
            unitOutcome: { tag: "Skipped" },
            gateAttempts: {},
            passedGates: [],
          });
        case "StartImplUnit":
          if (!isUnitTerminal(state)) {
            return invalidTransition(
              state,
              input,
              `Cannot start '${input.unitId}' before '${state.activeUnit}' is committed or skipped.`,
            );
          }
          if (
            input.slotDir !== state.slotDir
            || (state.continuation === "NextUnit" && input.unitId === state.activeUnit)
          ) {
            return invalidTransition(
              state,
              input,
              "The next unit must stay in the same slot and use a different ID within the current artifact.",
            );
          }
          if (state.continuation === "Final") {
            return invalidTransition(state, input, "There is no next unit or implementation file.");
          }
          if (hasActiveScopes(state)) {
            return invalidTransition(
              state,
              input,
              "Drain all active scopes before starting the next unit.",
            );
          }
          if (state.gateEpoch >= Number.MAX_SAFE_INTEGER) {
            return invalidTransition(
              state,
              input,
              "Cannot rotate gate epoch beyond the safe-integer range.",
            );
          }
          {
            const nextEpoch = (state.gateEpoch + 1) as PositiveEpoch;
            return outcome(openImplUnit(input, nextEpoch), [
              { tag: "InvalidateGateWorkers", slotDir: state.slotDir, gateEpoch: nextEpoch },
            ]);
          }
        case "CleanupCompleted":
          if (!isUnitTerminal(state) || state.continuation !== "Final" || hasActiveScopes(state)) {
            return invalidTransition(
              state,
              input,
              "Cleanup requires a committed or skipped final unit, no remaining unit or implementation file, and drained scopes.",
            );
          }
          return outcome({ tag: "Idle" }, [{ tag: "ReleaseSlot", slotDir: state.slotDir }]);
        case "StartPipeline":
        case "AdvanceWave":
        case "RewindPipeline":
        case "RecordPipelineFail":
        case "EnterWaitingSignOff":
        case "StartMigration":
          return invalidTransition(state, input);
        default:
          return assertNever(input);
      }

    case "Migration":
      switch (input.tag) {
        case "RegisterWorkerScope": {
          if (state.commitStatus === "Committed") {
            return invalidTransition(
              state,
              input,
              "Cannot register a worker scope after the unit is terminal.",
            );
          }
          const nextScopes = registerScope(
            state.workerScopes,
            input.sessionId,
            input.role,
            input.writeScope,
          );
          return nextScopes.ok ? outcome({ ...state, workerScopes: nextScopes.value }) : nextScopes;
        }
        case "UnregisterWorkerScope": {
          const { scopes, changed } = unregisterScope(state.workerScopes, input.sessionId);
          return outcome(changed ? { ...state, workerScopes: scopes } : state, []);
        }
        case "RegisterGateAttempt":
        case "RecordGatePass":
        case "RecordGateFail":
          return applyGateInput(state, input);
        case "RecordCommit": {
          if (state.commitStatus === "Committed" || hasActiveScopes(state)) {
            return invalidTransition(
              state,
              input,
              "Migration cannot record a duplicate commit or commit with active scopes.",
            );
          }
          const missing = MIGRATION_GATES.filter((g) => !state.passedGates.includes(g));
          return missing.length > 0
            ? invalidTransition(
                state,
                input,
                `Cannot commit migration before gates pass: ${missing.join(", ")}.`,
              )
            : outcome({ ...state, commitStatus: "Committed" });
        }
        case "CleanupCompleted":
          if (state.commitStatus !== "Committed" || hasActiveScopes(state)) {
            return invalidTransition(
              state,
              input,
              "Migration cleanup requires a commit and drained scopes.",
            );
          }
          return outcome({ tag: "Idle" }, [{ tag: "ReleaseSlot", slotDir: state.slotDir }]);
        case "StartPipeline":
        case "AdvanceWave":
        case "RewindPipeline":
        case "RecordPipelineFail":
        case "EnterWaitingSignOff":
        case "StartImplUnit":
        case "SkipCleanUnit":
        case "StartMigration":
          return invalidTransition(state, input);
        default:
          return assertNever(input);
      }

    default:
      return assertNever(state);
  }
}
