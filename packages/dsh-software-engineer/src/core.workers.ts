import {
  type AttemptEvidence,
  BAND_ORDER,
  dispatchBlocked,
  type PipelinePlan,
} from "./core.pipeline.js";
import {
  err,
  NODE_ID_PATTERN,
  ok,
  type PluginState,
  parseGateName,
  type Result,
  VALID_GATES,
  VALID_ROLES,
  type WorkerRole,
  type WriteScope,
} from "./core.types.js";

export interface WorkerAttemptSummary extends AttemptEvidence {
  readonly sessionId?: string;
  readonly codeRevision?: number;
}

export function isAttemptInFlight(attempt: { readonly status: string }): boolean {
  return attempt.status === "reserved" || attempt.status === "running";
}

export function isWorkerRoleAllowed(state: PluginState, role: WorkerRole): boolean {
  if (state.tag === "Pipeline") {
    return role.startsWith(`W${state.wave}.`);
  }
  if (state.tag === "Impl") {
    return role.startsWith("Ui.") || VALID_GATES.has(role);
  }
  return state.tag === "Migration" && VALID_GATES.has(role);
}

export interface EvaluateWorkerPreparationInput {
  readonly state: PluginState;
  readonly activePhaseKey: string;
  readonly pipelinePlan?: PipelinePlan;
  readonly attempts: Readonly<Record<string, WorkerAttemptSummary>>;
  readonly codeRevision: number;
  readonly warm: boolean;
  readonly previous?: WorkerAttemptSummary;
  readonly role: WorkerRole;
  readonly scope: WriteScope;
  readonly nodeId: string;
  readonly implementationReady: boolean;
}

export interface WorkerPreparationPlan {
  readonly nextCodeRevision: number;
}

export function evaluateWorkerPreparation(
  input: EvaluateWorkerPreparationInput,
): Result<WorkerPreparationPlan, string> {
  const { state, activePhaseKey, pipelinePlan, attempts, warm, previous, role, scope, nodeId } =
    input;
  if (state.tag !== "Pipeline" && state.tag !== "Impl" && state.tag !== "Migration") {
    return err("The run is not accepting workers.");
  }
  if (state.tag === "Impl" && state.unitOutcome.tag !== "Active") {
    return err("The unit is already terminal.");
  }
  if (!VALID_ROLES.has(role) || !isWorkerRoleAllowed(state, role)) {
    return err("Worker role is not admissible in the active phase.");
  }
  if (warm) {
    const canWarmRepair =
      state.tag === "Impl"
      && Boolean(previous)
      && previous!.status === "settled"
      && Boolean(previous!.sessionId)
      && (previous!.role === "Ui.code" || previous!.role === "Ui.repair.code")
      && previous!.phaseKey === activePhaseKey;
    if (!canWarmRepair) {
      return err("Warm repair requires a settled code worker for the current unit.");
    }
  }
  if (warm && state.tag === "Impl" && state.lastFailedGate === "GATE_SEC") {
    return err(
      "Security gate failures require a fresh Ui.repair.sec worker; warm PrepareRepair is forbidden after GATE_SEC failure.",
    );
  }
  if (state.tag === "Migration" && scope.tag !== "ReadOnly") {
    return err("Migration gates are read-only.");
  }
  const allAttempts = Object.values(attempts);
  if (state.tag === "Impl") {
    const gatesStarted = Object.keys(state.gateAttempts).length > 0;
    if (!VALID_GATES.has(role) && gatesStarted) {
      return err(
        "Do not change a unit after its gate round starts. A failed gate opens a new epoch for repair.",
      );
    }
    if (
      VALID_GATES.has(role)
      && (!input.implementationReady
        || allAttempts.some((a) => isAttemptInFlight(a) && !VALID_GATES.has(a.role)))
    ) {
      return err(
        "Finish and record the code and test workers and drain repairs before preparing gates.",
      );
    }
  }
  if (
    !NODE_ID_PATTERN.test(nodeId)
    || (state.tag === "Impl" && !nodeId.startsWith(`${state.activeUnit}.`))
  ) {
    return err(
      "Invalid logical node ID; implementation nodes must start with the current unit ID and a dot.",
    );
  }
  if (state.tag === "Pipeline") {
    const band = BAND_ORDER.find((b) => !pipelinePlan?.[b]?.completed);
    const declared = band && pipelinePlan?.[band];
    const node = declared?.nodes.find((n) => n.nodeId === nodeId && n.role === role);
    if (!band || !declared || !node) {
      return err("Prepare only nodes in the first incomplete declared band.");
    }
    const latest = allAttempts.findLast((a) => a.nodeId === nodeId);
    if (
      declared.reusedNodeIds?.includes(nodeId)
      || dispatchBlocked(band, node, latest, activePhaseKey)
    ) {
      return err(
        "This node already settled. Record any pending result or use the explicit retry/rewind protocol.",
      );
    }
  }
  if (state.tag === "Impl" && !VALID_GATES.has(role)) {
    const activeNonGates = allAttempts.filter(
      (a) => a.phaseKey === activePhaseKey && isAttemptInFlight(a) && !VALID_GATES.has(a.role),
    );
    const parallelCodeAndTests =
      (role === "Ui.code" && activeNonGates.every((a) => a.role === "Ui.tests"))
      || (role === "Ui.tests" && activeNonGates.every((a) => a.role === "Ui.code"));
    if (activeNonGates.length > 0 && !parallelCodeAndTests) {
      return err(
        "Only Ui.code and Ui.tests may run in parallel; serialize repairs and same-role revisions.",
      );
    }
  }
  if (allAttempts.some((a) => a.nodeId === nodeId && isAttemptInFlight(a))) {
    return err("A worker is already outstanding for that node.");
  }
  const nextCodeRevision =
    input.codeRevision
    + (state.tag === "Impl" && (role === "Ui.code" || role.startsWith("Ui.repair.")) ? 1 : 0);
  return ok({ nextCodeRevision });
}

export interface CancelWorkerOutcome {
  readonly state: PluginState;
  readonly codeRevision: number | undefined;
}

export function applyCancelWorkerPolicy(
  state: PluginState,
  attemptId: string,
  attempt: { readonly role: WorkerRole; readonly codeRevision?: number },
  codeRevision: number | undefined,
): CancelWorkerOutcome {
  let nextState = state;
  let nextRevision = codeRevision;
  const isCodeOrRepairRole = attempt.role === "Ui.code" || attempt.role.startsWith("Ui.repair.");
  if (
    nextState.tag === "Impl"
    && isCodeOrRepairRole
    && attempt.codeRevision === nextRevision
    && (nextRevision ?? 0) > 0
  ) {
    nextRevision = (nextRevision ?? 1) - 1;
  }
  if (
    (nextState.tag === "Impl" || nextState.tag === "Migration")
    && VALID_GATES.has(attempt.role)
  ) {
    const gate = parseGateName(attempt.role);
    if (gate.ok && nextState.gateAttempts[gate.value] === attemptId) {
      const gateAttempts = { ...nextState.gateAttempts };
      delete gateAttempts[gate.value];
      nextState = { ...nextState, gateAttempts };
    }
  }
  return { state: nextState, codeRevision: nextRevision };
}

export function evaluateSkipCleanUnitPreconditions(
  implementationReady: boolean,
  attempts: Readonly<Record<string, { readonly phaseKey?: string; readonly role: string }>>,
  activePhaseKey: string,
): Result<void, string> {
  if (!implementationReady) {
    return err(
      "Finish current revision code, repairs and test workers before proving a clean unit.",
    );
  }
  if (
    Object.values(attempts).some((a) => a.phaseKey === activePhaseKey && VALID_GATES.has(a.role))
  ) {
    return err("Decide a clean skip before starting gates; it cannot override a gate round.");
  }
  return ok(undefined);
}
