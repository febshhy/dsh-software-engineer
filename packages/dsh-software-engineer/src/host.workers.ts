import type { ClosingResult } from "./core.pipeline.js";
import {
  type ParseError,
  parseNodeId,
  parseSessionId,
  parseWorkerRole,
  type Result,
  VALID_GATES,
  type WorkerRole,
  WorkflowParseError,
  type WorktreeStage,
} from "./core.types.js";
import { applyCancelWorkerPolicy, evaluateWorkerPreparation } from "./core.workers.js";
import { DEFAULT_ID_PORT, type IdPort } from "./host.git.js";
import {
  checkedInput,
  deny,
  implementationReady,
  inFlight,
  inspectHandoff,
  phaseKey,
  type RunAccess,
  type RunCell,
  scopeState,
  textField,
  transition,
  validateRecordedArtifact,
  validateUnitScope,
  workerScope,
} from "./host.runtime.js";
import { resetObservedTraces, verifyGateBehHostChecks } from "./host.trace.js";
import type { CordisContext } from "./host.types.js";
import type { PersistedRun, WorkerAttempt } from "./store.journal.js";

function must<T>(res: Result<T, ParseError>): T {
  if (!res.ok) {
    throw new WorkflowParseError(res.error);
  }
  return res.value;
}

export interface HostWorkerDeps {
  readonly ctx: CordisContext;
  readonly worktreeStage: WorktreeStage;
  readonly idPort?: IdPort;
  readonly publish: (cell: RunCell, record: PersistedRun, event: object) => void;
  readonly lifecycle: (cell: RunCell, record: PersistedRun, event: object) => void;
  readonly view: (cell: RunCell, includeAttempts?: boolean) => Record<string, unknown>;
}

export interface HostWorkerOps {
  readonly prepare: (
    cell: RunCell,
    record: PersistedRun,
    value: Record<string, unknown>,
  ) => Record<string, unknown>;
  readonly recordResult: (
    cell: RunCell,
    record: PersistedRun,
    value: Record<string, unknown>,
  ) => Record<string, unknown>;
  readonly settle: (
    cell: RunCell,
    record: PersistedRun,
    entry: [string, WorkerAttempt],
    outcome: string,
    closing: ClosingResult,
  ) => void;
  readonly reconcile: (access: RunAccess, signal: AbortSignal) => Promise<void>;
}

export function createHostWorkerOps(deps: HostWorkerDeps): HostWorkerOps {
  const { ctx, worktreeStage, publish, lifecycle, view } = deps;
  const idPort = deps.idPort ?? DEFAULT_ID_PORT;

  function prepare(
    cell: RunCell,
    record: PersistedRun,
    value: Record<string, unknown>,
  ): Record<string, unknown> {
    let state = record.state;
    const warm = value.tag === "PrepareRepair";
    const priorId = warm ? textField(value.attemptId, "attemptId") : undefined;
    const previous =
      priorId && Object.hasOwn(record.attempts, priorId) ? record.attempts[priorId] : undefined;
    const role: WorkerRole = warm
      ? "Ui.repair.code"
      : must(parseWorkerRole(textField(value.role, "role")));
    const scope = workerScope(value.writeScope);
    const nodeId = warm && previous ? previous.nodeId : textField(value.nodeId, "nodeId", 64);
    const prep = evaluateWorkerPreparation({
      state,
      activePhaseKey: phaseKey(record),
      ...(record.pipelinePlan ? { pipelinePlan: record.pipelinePlan } : {}),
      attempts: record.attempts,
      codeRevision: record.codeRevision ?? 0,
      warm,
      ...(previous ? { previous } : {}),
      role,
      scope,
      nodeId,
      implementationReady: state.tag === "Impl" && implementationReady(record, true),
    });
    if (!prep.ok) {
      deny(prep.error);
    }
    if (state.tag === "Impl") {
      validateUnitScope(cell, record, role, scope);
    }
    const attemptId = idPort.nextId();
    const name =
      warm && previous
        ? previous.name
        : `w-${nodeId
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .slice(0, 12)}-${attemptId.replace(/-/g, "").slice(0, 16)}`;
    state = transition(
      state,
      {
        tag: "RegisterWorkerScope",
        sessionId: must(parseSessionId(name)),
        role,
        writeScope: scope,
      },
      { worktreeStage: worktreeStage },
    ).state;
    if (VALID_GATES.has(role)) {
      if (state.tag !== "Impl" && state.tag !== "Migration") {
        deny("Gates are not allowed in this phase.");
      }
      state = transition(
        state,
        checkedInput({
          tag: "RegisterGateAttempt",
          gate: role,
          attemptId,
          unitId: value.unitId,
          epoch: value.epoch,
        }),
        { worktreeStage: worktreeStage },
      ).state;
    }
    const codeRevision = prep.value.nextCodeRevision;
    const parsedNodeId = parseNodeId(nodeId);
    const attempt: WorkerAttempt = {
      role,
      name,
      nodeId: parsedNodeId.ok ? parsedNodeId.value : deny(parsedNodeId.error.message),
      phaseKey: phaseKey(record),
      status: "reserved",
      codeRevision,
      systemRole: warm && previous ? (previous.systemRole ?? previous.role) : role,
      ...(warm && previous && previous.sessionId
        ? {
            sessionId: previous.sessionId,
            ...(previous.binding ? { binding: previous.binding } : {}),
          }
        : {}),
    };
    let attempts = { ...record.attempts, [attemptId]: attempt };
    if (role === "GATE_BEH" && state.tag === "Impl") {
      resetObservedTraces(cell.workspace);
    }
    if (warm && priorId) {
      const old = attempts[priorId]!;
      if (old.status === "settled") {
        const { sessionId: _id, ...historic } = old;
        attempts = { ...attempts, [priorId]: historic };
      }
    }
    publish(
      cell,
      { ...record, state, attempts, codeRevision },
      {
        tag: String(value.tag),
        attemptId,
        nodeId,
        name,
        role,
        ...(priorId ? { resumedFrom: priorId } : {}),
        ...(VALID_GATES.has(role) ? { unitId: value.unitId, epoch: value.epoch } : {}),
      },
    );
    return { attemptId, nodeId, name, role };
  }

  function recordResult(
    cell: RunCell,
    record: PersistedRun,
    value: Record<string, unknown>,
  ): Record<string, unknown> {
    const attemptId = textField(value.attemptId, "attemptId");
    const attempt = Object.hasOwn(record.attempts, attemptId) && record.attempts[attemptId];
    if (!attempt || attempt.phaseKey !== phaseKey(record)) {
      deny("Worker attempt is not part of the active phase.");
    }
    let state = record.state;
    const event: Record<string, unknown> = {
      tag: value.tag,
      attemptId,
      nodeId: attempt.nodeId,
      role: attempt.role,
    };
    let updated: WorkerAttempt;
    let codeRevision = record.codeRevision;
    if (value.tag === "CancelWorker") {
      if (attempt.status !== "reserved") {
        deny("Only a reservation that has not started can be cancelled.");
      }
      const reason = textField(value.reason, "reason");
      if (scopeState(state)) {
        state = transition(
          state,
          { tag: "UnregisterWorkerScope", sessionId: must(parseSessionId(attempt.name)) },
          { worktreeStage: worktreeStage },
        ).state;
      }
      const cancelled = applyCancelWorkerPolicy(state, attemptId, attempt, codeRevision);
      state = cancelled.state;
      codeRevision = cancelled.codeRevision;
      updated = { ...attempt, status: "cancelled", outcome: "admission-cancelled" };
      event.reason = reason;
    } else {
      if (attempt.status !== "settled" || attempt.result !== undefined) {
        deny("Worker result is not ready or was already recorded.");
      }
      if (value.tag === "RecordWorkerResult") {
        if (VALID_GATES.has(attempt.role)) {
          deny("Gate results require the gate identity and epoch.");
        }
        const status = value.status;
        if (status !== "done" && status !== "evolved" && status !== "failed") {
          deny("Invalid worker status.");
        }
        if (status !== "failed" && attempt.outcome !== "completed") {
          deny("An abnormal worker stop cannot be recorded as successful.");
        }
        if (status !== "failed" && attempt.structuredStatus !== status) {
          deny("Worker success requires the child's matching structured execution status.");
        }
        const artifactDigest =
          status !== "failed"
          && validateRecordedArtifact(
            cell.workspace,
            attempt.role,
            attempt.outputFile,
            attempt.contentVerdict,
          );
        let failSig: string | undefined;
        if (status === "failed") {
          const reason = textField(value.reason, "reason");
          const prefix = `${attempt.role}:`;
          failSig = reason.startsWith(prefix) ? reason : `${prefix}${reason}`;
          if (state.tag === "Pipeline") {
            state = transition(
              state,
              { tag: "RecordPipelineFail", errorSig: failSig },
              { worktreeStage: worktreeStage },
            ).state;
          }
          event.reason = reason;
        }
        updated = {
          ...attempt,
          result: status,
          ...(failSig ? { errorSig: failSig } : {}),
          ...(artifactDigest ? { artifactDigest } : {}),
        };
        event.status = status;
      } else {
        const input = checkedInput(value);
        if (input.tag !== "RecordGatePass" && input.tag !== "RecordGateFail") {
          deny("Invalid result tag.");
        }
        if (attempt.role !== input.gate) {
          deny("Gate result does not match the registered worker role.");
        }
        if (input.tag === "RecordGatePass" && attempt.verdict !== "PASS") {
          deny("The child's verified closing verdict was not PASS.");
        }
        const needsBehHostCheck =
          input.tag === "RecordGatePass"
          && input.gate === "GATE_BEH"
          && Boolean(record.handoff)
          && Boolean(record.ownedSlot);
        if (state.tag === "Impl" && needsBehHostCheck) {
          const activeUnit = state.activeUnit;
          const check = verifyGateBehHostChecks(
            cell.workspace,
            inspectHandoff(cell, record.ownedSlot!, record.handoff!.fileName).plan.units.find(
              (u) => u.id === activeUnit,
            ),
          );
          if (!check.ok) {
            deny(check.error);
          }
        }
        state = transition(state, input, { worktreeStage: worktreeStage }).state;
        updated = {
          ...attempt,
          result: input.tag === "RecordGatePass" ? "done" : "failed",
          ...(input.tag === "RecordGateFail" ? { errorSig: input.errorSig } : {}),
        };
        Object.assign(event, {
          unitId: input.unitId,
          gate: input.gate,
          epoch: input.epoch,
          ...(input.tag === "RecordGateFail" ? { reason: input.errorSig } : {}),
        });
      }
    }
    publish(
      cell,
      {
        ...record,
        state,
        ...(codeRevision !== undefined ? { codeRevision } : {}),
        attempts: { ...record.attempts, [attemptId]: updated },
      },
      event,
    );
    return view(cell, false);
  }

  function settle(
    cell: RunCell,
    record: PersistedRun,
    [attemptId, attempt]: [string, WorkerAttempt],
    outcome: string,
    closing: ClosingResult,
  ): void {
    let state = record.state;
    if (scopeState(state)) {
      state = transition(state, {
        tag: "UnregisterWorkerScope",
        sessionId: must(parseSessionId(attempt.name)),
      }).state;
    }
    cell.recovering.delete(attemptId);
    const next: WorkerAttempt = {
      name: attempt.name,
      nodeId: attempt.nodeId,
      role: attempt.role,
      ...(attempt.phaseKey !== undefined ? { phaseKey: attempt.phaseKey } : {}),
      ...(attempt.binding !== undefined ? { binding: attempt.binding } : {}),
      ...(attempt.systemRole !== undefined ? { systemRole: attempt.systemRole } : {}),
      ...(attempt.codeRevision !== undefined ? { codeRevision: attempt.codeRevision } : {}),
      ...(attempt.invalidated !== undefined ? { invalidated: attempt.invalidated } : {}),
      ...(attempt.sessionId !== undefined ? { sessionId: attempt.sessionId } : {}),
      status: "settled",
      outcome,
      verdict: closing.verdict,
      ...(closing.status ? { structuredStatus: closing.status } : {}),
      ...(closing.contentVerdict ? { contentVerdict: closing.contentVerdict } : {}),
      ...(closing.outputFile ? { outputFile: closing.outputFile } : {}),
      ...(closing.summary ? { summary: closing.summary } : {}),
    };
    lifecycle(
      cell,
      { ...record, state, attempts: { ...record.attempts, [attemptId]: next } },
      {
        tag: "WorkerSettled",
        attemptId,
        nodeId: attempt.nodeId,
        name: attempt.name,
        outcome,
        ...(next.verdict ? { verdict: next.verdict } : {}),
      },
    );
  }

  function awaitWithSignal(job: Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? new Error("Aborted"));
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      job.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  async function reconcile(access: RunAccess, signal: AbortSignal): Promise<void> {
    const { cell } = access;
    if (cell.reconciling) {
      await awaitWithSignal(cell.reconciling, signal);
      return;
    }
    const before = cell.record;
    const manager = ctx.get("subagents");
    const hasRunning = Object.values(before?.attempts ?? {}).some((a) => a.status === "running");
    if (!before || !manager?.listDescendants || (cell.recovering.size === 0 && !hasRunning)) {
      return;
    }
    // Decouple shared reconcile job from Caller A's signal and bound liveness with a timeout.
    const job = (async function reconcileRunningAttempts() {
      const descendants = await manager.listDescendants!(
        access.root.id,
        AbortSignal.timeout(10_000),
      );
      if (cell.record?.runId !== before.runId || descendants.some((row) => row.kind !== "child")) {
        return;
      }
      for (const attemptId of Object.keys(before.attempts)) {
        const current = cell.record;
        const attempt = current?.attempts[attemptId];
        if (!current || !attempt || !inFlight(attempt)) {
          continue;
        }
        const child = descendants.find(
          (row) =>
            row.kind === "child"
            && row.parentId === access.root.id
            && (attempt.sessionId ? row.id === attempt.sessionId : row.name === attempt.name),
        );
        if (
          cell.recovering.has(attemptId)
          && child?.activity === "running"
          && attempt.status === "reserved"
        ) {
          publish(
            cell,
            {
              ...current,
              attempts: {
                ...current.attempts,
                [attemptId]: {
                  ...attempt,
                  status: "running",
                  sessionId: must(parseSessionId(child.id)),
                },
              },
            },
            { tag: "WorkerRecovered", attemptId, nodeId: attempt.nodeId, name: attempt.name },
          );
        } else if (attempt.status === "running" && child?.activity !== "running") {
          settle(cell, current, [attemptId, attempt], "no-verified-settlement", {
            verdict: "FAIL",
          });
        }
      }
    })();
    cell.reconciling = job;
    job
      .finally(() => {
        if (cell.reconciling === job) {
          delete cell.reconciling;
        }
      })
      .catch(() => {
        /* callers await job directly */
      });
    await awaitWithSignal(job, signal);
  }

  return { prepare, recordResult, settle, reconcile };
}
