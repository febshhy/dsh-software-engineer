import { createHash } from "node:crypto";
import { isPipelinePlan, type PipelinePlan } from "./core.pipeline.js";
import {
  isNodeId,
  type NodeId,
  normalizeSlotDir,
  type PluginState,
  type RunId,
  type SessionId,
  type SlotDir,
  VALID_GATES,
  VALID_ROLES,
  type WorkerRole,
} from "./core.types.js";

export interface RouteBinding {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

const isRoute = (v: unknown): v is RouteBinding =>
  isObject(v)
  && isNonemptyString(v.provider)
  && isNonemptyString(v.model)
  && (v.reasoningEffort === undefined || isNonemptyString(v.reasoningEffort));

export interface WorkerAttemptBase {
  readonly name: string;
  readonly nodeId: NodeId;
  readonly role: WorkerRole;
  readonly phaseKey?: string;
  readonly binding?: RouteBinding;
  readonly systemRole?: WorkerRole;
  readonly codeRevision?: number;
  readonly invalidated?: boolean;
}

export interface ReservedWorkerAttempt extends WorkerAttemptBase {
  readonly status: "reserved";
  readonly sessionId?: SessionId;
}

export interface RunningWorkerAttempt extends WorkerAttemptBase {
  readonly status: "running";
  readonly sessionId: SessionId;
  readonly activationId?: string;
}

export interface SettledWorkerAttempt extends WorkerAttemptBase {
  readonly status: "settled";
  readonly sessionId?: SessionId;
  readonly outcome: string;
  readonly verdict?: "PASS" | "FAIL";
  readonly result?: "done" | "evolved" | "failed";
  readonly structuredStatus?: "done" | "evolved" | "failed";
  readonly contentVerdict?: string;
  readonly outputFile?: string;
  readonly summary?: string;
  readonly artifactDigest?: string;
  readonly errorSig?: string;
}

export interface CancelledWorkerAttempt extends WorkerAttemptBase {
  readonly status: "cancelled";
  readonly sessionId?: SessionId;
  readonly outcome?: string;
}

export type WorkerAttempt =
  ReservedWorkerAttempt | RunningWorkerAttempt | SettledWorkerAttempt | CancelledWorkerAttempt;

export interface PersistedRun {
  readonly runId: RunId;
  readonly state: PluginState;
  readonly attempts: Readonly<Record<string, WorkerAttempt>>;
  readonly handoff?: {
    fileName: string;
    digest: string;
    unitIndex: number;
    baselineHead: string | null;
  };
  readonly migrationBaselineHead?: string | null;
  readonly ownedSlot?: SlotDir;
  readonly pipelineRevision?: number;
  readonly pipelinePlan?: PipelinePlan;
  readonly codeRevision?: number;
  readonly coordinatorRoute?: RouteBinding;
}

export interface RunJournalEvent {
  readonly sequence: number;
  readonly runId: string;
  readonly event: object;
}

export interface Frame {
  scope: string;
  sequence: number;
  record: PersistedRun;
  event: object;
}

const ATTEMPT_STATUSES = new Set(["reserved", "running", "settled", "cancelled"]);
const ROLES: ReadonlySet<unknown> = VALID_ROLES;
const GATES: ReadonlySet<unknown> = VALID_GATES;

export function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(isString);
}

function isGateArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => GATES.has(item));
}

function isWorkerScopes(value: unknown): boolean {
  return (
    isObject(value)
    && Object.values(value).every((scope) => {
      if (!isObject(scope) || !ROLES.has(scope.role) || !isObject(scope.writeScope)) {
        return false;
      }
      return (
        scope.writeScope.tag === "ReadOnly"
        || (scope.writeScope.tag === "Prefixes" && isStringArray(scope.writeScope.prefixes))
      );
    })
  );
}

function isState(value: unknown): value is PluginState {
  if (!isObject(value)) {
    return false;
  }
  if (value.tag === "Idle") {
    return true;
  }
  if (!isString(value.slotDir) || normalizeSlotDir(value.slotDir) !== value.slotDir) {
    return false;
  }
  const hasTier =
    value.verificationTier === "pbt_fuzz"
    || value.verificationTier === "targeted_fv"
    || value.verificationTier === "fv_fuzz";
  const hasFailureCounts =
    isObject(value.failureCounts)
    && Object.values(value.failureCounts).every(isNonnegativeInteger)
    && (value.lastErrorSig === null || isString(value.lastErrorSig))
    && (value.consecutiveFailureCount === undefined
      || isNonnegativeInteger(value.consecutiveFailureCount));
  const hasGateEpoch = isNonnegativeInteger(value.gateEpoch) && value.gateEpoch > 0;
  const attempts = value.gateAttempts;
  const hasGateState =
    isObject(attempts)
    && Object.entries(attempts).every(
      ([gate, attempt]) => GATES.has(gate) && isNonemptyString(attempt),
    )
    && Array.isArray(value.passedGates)
    && value.passedGates.every((gate) => GATES.has(gate) && Object.hasOwn(attempts, gate));
  switch (value.tag) {
    case "Pipeline":
      return (
        hasTier
        && isNonnegativeInteger(value.wave)
        && value.wave <= 4
        && isWorkerScopes(value.workerScopes)
        && hasFailureCounts
        && (value.lastRewind === undefined
          || (isObject(value.lastRewind)
            && (value.lastRewind.wave === 0 || value.lastRewind.wave === 2)
            && isString(value.lastRewind.reason)))
      );
    case "WaitingSignOff":
      return hasTier && (value.afterWave === 3 || value.afterWave === 4);
    case "Impl":
      return (
        hasTier
        && isNonemptyString(value.activeUnit)
        && isWorkerScopes(value.workerScopes)
        && isGateArray(value.requiredGates)
        && hasGateEpoch
        && hasGateState
        && isObject(value.unitOutcome)
        && (value.unitOutcome.tag === "Active"
          || value.unitOutcome.tag === "Committed"
          || value.unitOutcome.tag === "Skipped")
        && (value.continuation === "NextUnit"
          || value.continuation === "NextImplFile"
          || value.continuation === "Final")
        && (value.lastFailedGate === undefined || GATES.has(value.lastFailedGate))
        && (value.codeWritePaths === undefined || isStringArray(value.codeWritePaths))
        && (value.testWritePaths === undefined || isStringArray(value.testWritePaths))
        && hasFailureCounts
      );
    case "Migration":
      return (
        isStringArray(value.allowedTargets)
        && isStringArray(value.targetsToDelete)
        && (value.commitStatus === "Pending" || value.commitStatus === "Committed")
        && hasGateEpoch
        && hasGateState
        && isWorkerScopes(value.workerScopes)
      );
    case "Halted":
      return isString(value.reason);
    default:
      return false;
  }
}

function isAttempt(value: unknown): value is WorkerAttempt {
  if (
    !isObject(value)
    || !isString(value.name)
    || !isNodeId(value.nodeId)
    || !ROLES.has(value.role)
  ) {
    return false;
  }
  if (!isString(value.status) || !ATTEMPT_STATUSES.has(value.status)) {
    return false;
  }
  const baseValid =
    (value.phaseKey === undefined || isNonemptyString(value.phaseKey))
    && (value.binding === undefined || isRoute(value.binding))
    && (value.systemRole === undefined || ROLES.has(value.systemRole))
    && (value.codeRevision === undefined || isNonnegativeInteger(value.codeRevision))
    && (value.invalidated === undefined || typeof value.invalidated === "boolean");
  if (!baseValid) {
    return false;
  }
  switch (value.status) {
    case "reserved":
      return (
        (value.sessionId === undefined || isString(value.sessionId))
        && value.outcome === undefined
        && value.activationId === undefined
        && value.verdict === undefined
        && value.result === undefined
        && value.structuredStatus === undefined
        && value.contentVerdict === undefined
      );
    case "running":
      return (
        isNonemptyString(value.sessionId)
        && (value.activationId === undefined || isString(value.activationId))
        && value.outcome === undefined
        && value.verdict === undefined
        && value.result === undefined
        && value.structuredStatus === undefined
        && value.contentVerdict === undefined
      );
    case "settled":
      return (
        (value.sessionId === undefined || isString(value.sessionId))
        && isString(value.outcome)
        && value.activationId === undefined
        && (value.verdict === undefined || value.verdict === "PASS" || value.verdict === "FAIL")
        && (value.result === undefined
          || value.result === "done"
          || value.result === "evolved"
          || value.result === "failed")
        && (value.structuredStatus === undefined
          || ["done", "evolved", "failed"].includes(String(value.structuredStatus)))
        && (value.contentVerdict === undefined || isString(value.contentVerdict))
        && (value.outputFile === undefined || isString(value.outputFile))
        && (value.summary === undefined || isString(value.summary))
        && (value.artifactDigest === undefined
          || (isString(value.artifactDigest) && /^[a-f0-9]{64}$/.test(value.artifactDigest)))
        && (value.errorSig === undefined || isString(value.errorSig))
      );
    case "cancelled":
      return (
        (value.sessionId === undefined || isString(value.sessionId))
        && (value.outcome === undefined || isString(value.outcome))
        && value.activationId === undefined
        && value.verdict === undefined
        && value.result === undefined
        && value.structuredStatus === undefined
        && value.contentVerdict === undefined
      );
    default:
      return false;
  }
}

export function isNonemptyString(value: unknown): value is string {
  return isString(value) && value.length > 0;
}

function isBaseline(value: unknown): boolean {
  return value === null || isNonemptyString(value);
}

function isHandoff(value: unknown): boolean {
  return (
    isObject(value)
    && isNonemptyString(value.fileName)
    && isNonemptyString(value.digest)
    && isNonnegativeInteger(value.unitIndex)
    && isBaseline(value.baselineHead)
  );
}

export function isFrame(value: unknown, scope: string, sequence: number): value is Frame {
  if (!isObject(value) || value.scope !== scope || value.sequence !== sequence) {
    return false;
  }
  if (!isObject(value.record) || typeof value.event !== "object" || value.event === null) {
    return false;
  }
  const { runId, state, attempts, handoff, migrationBaselineHead, ownedSlot, pipelineRevision } =
    value.record;
  return (
    isNonemptyString(runId)
    && isState(state)
    && isObject(attempts)
    && Object.values(attempts).every(isAttempt)
    && (handoff === undefined || isHandoff(handoff))
    && (migrationBaselineHead === undefined || isBaseline(migrationBaselineHead))
    && (ownedSlot === undefined
      || (isString(ownedSlot) && normalizeSlotDir(ownedSlot) === ownedSlot))
    && (pipelineRevision === undefined || isNonnegativeInteger(pipelineRevision))
    && (value.record.pipelinePlan === undefined || isPipelinePlan(value.record.pipelinePlan))
    && (value.record.codeRevision === undefined || isNonnegativeInteger(value.record.codeRevision))
    && (value.record.coordinatorRoute === undefined || isRoute(value.record.coordinatorRoute))
  );
}
