import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  infraError,
  normalizeSlotDir,
  VALID_GATES,
  VALID_ROLES,
  WorkflowInfraError,
  type InfraErrorCode,
  type NodeId,
  type PluginState,
  type RunId,
  type SessionId,
  type SlotDir,
  type WorkerRole,
} from "./core.types.js";
import { isPipelinePlan, type PipelinePlan } from "./core.pipeline.js";

// ── Persistent Run Journal ──────────────────────────────────────────────────

export interface RouteBinding { provider: string; model: string; reasoningEffort?: string }
const isRoute = (v: unknown): v is RouteBinding => isObject(v) && isNonemptyString(v.provider) && isNonemptyString(v.model)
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
  readonly artifactDigest?: string;
  readonly errorSig?: string;
}

export interface CancelledWorkerAttempt extends WorkerAttemptBase {
  readonly status: "cancelled";
  readonly sessionId?: SessionId;
  readonly outcome?: string;
}

export type WorkerAttempt =
  | ReservedWorkerAttempt
  | RunningWorkerAttempt
  | SettledWorkerAttempt
  | CancelledWorkerAttempt;

export interface PersistedRun {
  readonly runId: RunId;
  readonly state: PluginState;
  readonly attempts: Readonly<Record<string, WorkerAttempt>>;
  readonly handoff?: { fileName: string; digest: string; unitIndex: number; baselineHead: string | null };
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

interface Frame {
  scope: string;
  sequence: number;
  record: PersistedRun;
  event: object;
}

const PENDING_NAME = /^\.pending-\d+-[\da-f-]{36}$/;
const ATTEMPT_STATUSES = new Set(["reserved", "running", "settled", "cancelled"]);
const ROLES: ReadonlySet<unknown> = VALID_ROLES;
const GATES: ReadonlySet<unknown> = VALID_GATES;
const LOOKUP_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every(isString);
}

function isGateArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => GATES.has(item));
}

function isWorkerScopes(value: unknown): boolean {
  return isObject(value) && Object.values(value).every((scope) => {
    if (!isObject(scope) || !ROLES.has(scope.role) || !isObject(scope.writeScope)) return false;
    return scope.writeScope.tag === "ReadOnly" ||
      (scope.writeScope.tag === "Prefixes" && isStringArray(scope.writeScope.prefixes));
  });
}

function isState(value: unknown): value is PluginState {
  if (!isObject(value)) return false;
  if (value.tag === "Idle") return true;
  if (!isString(value.slotDir) || normalizeSlotDir(value.slotDir) !== value.slotDir) return false;
  const hasTier = value.verificationTier === "pbt_fuzz" || value.verificationTier === "targeted_fv" || value.verificationTier === "fv_fuzz";
  const hasFailureCounts = isObject(value.failureCounts) &&
    Object.values(value.failureCounts).every(isNonnegativeInteger) &&
    (value.lastErrorSig === null || isString(value.lastErrorSig)) &&
    (value.consecutiveFailureCount === undefined || isNonnegativeInteger(value.consecutiveFailureCount));
  const hasGateEpoch = isNonnegativeInteger(value.gateEpoch) && value.gateEpoch > 0;
  const attempts = value.gateAttempts;
  const hasGateState = isObject(attempts) && Object.entries(attempts)
    .every(([gate, attempt]) => GATES.has(gate) && isNonemptyString(attempt)) &&
    Array.isArray(value.passedGates) && value.passedGates.every((gate) => GATES.has(gate) && Object.hasOwn(attempts, gate));
  switch (value.tag) {
    case "Pipeline":
      return hasTier && isNonnegativeInteger(value.wave) && value.wave <= 4 &&
        isWorkerScopes(value.workerScopes) && hasFailureCounts &&
        (value.lastRewind === undefined || (isObject(value.lastRewind) &&
          (value.lastRewind.wave === 0 || value.lastRewind.wave === 2) && isString(value.lastRewind.reason)));
    case "WaitingSignOff":
      return hasTier && (value.afterWave === undefined || value.afterWave === 3 || value.afterWave === 4);
    case "Impl":
      return hasTier && isNonemptyString(value.activeUnit) && isWorkerScopes(value.workerScopes) &&
        isGateArray(value.requiredGates) && hasGateEpoch && hasGateState &&
        isObject(value.unitOutcome) &&
        (value.unitOutcome.tag === "Active" || value.unitOutcome.tag === "Committed" || value.unitOutcome.tag === "Skipped") &&
        (value.continuation === "NextUnit" || value.continuation === "NextImplFile" || value.continuation === "Final") &&
        (value.lastFailedGate === undefined || GATES.has(value.lastFailedGate)) &&
        (value.codeWritePaths === undefined || isStringArray(value.codeWritePaths)) &&
        (value.testWritePaths === undefined || isStringArray(value.testWritePaths)) && hasFailureCounts;
    case "Migration":
      return isStringArray(value.allowedTargets) && isStringArray(value.targetsToDelete) &&
        (value.commitStatus === "Pending" || value.commitStatus === "Committed") &&
        hasGateEpoch && hasGateState && isWorkerScopes(value.workerScopes);
    case "Halted":
      return isString(value.reason);
    default:
      return false;
  }
}

function isAttempt(value: unknown): value is WorkerAttempt {
  if (!isObject(value) || !isString(value.name) || !isString(value.nodeId) || !ROLES.has(value.role)) return false;
  if (!isString(value.status) || !ATTEMPT_STATUSES.has(value.status)) return false;
  const baseValid =
    (value.phaseKey === undefined || isNonemptyString(value.phaseKey)) &&
    (value.binding === undefined || isRoute(value.binding)) &&
    (value.systemRole === undefined || ROLES.has(value.systemRole)) &&
    (value.codeRevision === undefined || isNonnegativeInteger(value.codeRevision)) &&
    (value.invalidated === undefined || typeof value.invalidated === "boolean");
  if (!baseValid) return false;
  switch (value.status) {
    case "reserved":
      return (value.sessionId === undefined || isString(value.sessionId)) &&
        value.outcome === undefined && value.activationId === undefined &&
        value.verdict === undefined && value.result === undefined &&
        value.structuredStatus === undefined && value.contentVerdict === undefined;
    case "running":
      return isNonemptyString(value.sessionId) &&
        (value.activationId === undefined || isString(value.activationId)) &&
        value.outcome === undefined && value.verdict === undefined && value.result === undefined &&
        value.structuredStatus === undefined && value.contentVerdict === undefined;
    case "settled":
      return (value.sessionId === undefined || isString(value.sessionId)) &&
        isString(value.outcome) &&
        value.activationId === undefined &&
        (value.verdict === undefined || value.verdict === "PASS" || value.verdict === "FAIL") &&
        (value.result === undefined || value.result === "done" || value.result === "evolved" || value.result === "failed") &&
        (value.structuredStatus === undefined || ["done", "evolved", "failed"].includes(String(value.structuredStatus))) &&
        (value.contentVerdict === undefined || isString(value.contentVerdict)) &&
        (value.outputFile === undefined || isString(value.outputFile)) &&
        (value.artifactDigest === undefined || (isString(value.artifactDigest) && /^[a-f0-9]{64}$/.test(value.artifactDigest))) &&
        (value.errorSig === undefined || isString(value.errorSig));
    case "cancelled":
      return (value.sessionId === undefined || isString(value.sessionId)) &&
        (value.outcome === undefined || isString(value.outcome)) &&
        value.activationId === undefined && value.verdict === undefined && value.result === undefined &&
        value.structuredStatus === undefined && value.contentVerdict === undefined;
    default:
      return false;
  }
}

function isNonemptyString(value: unknown): value is string {
  return isString(value) && value.length > 0;
}

function isBaseline(value: unknown): boolean {
  return value === null || isNonemptyString(value);
}

function isHandoff(value: unknown): boolean {
  return isObject(value) && isNonemptyString(value.fileName) && isNonemptyString(value.digest) &&
    isNonnegativeInteger(value.unitIndex) && isBaseline(value.baselineHead);
}

function isFrame(value: unknown, scope: string, sequence: number): value is Frame {
  if (!isObject(value) || value.scope !== scope || value.sequence !== sequence ||
    !isObject(value.record) || typeof value.event !== "object" || value.event === null) return false;
  const { runId, state, attempts, handoff, migrationBaselineHead, ownedSlot, pipelineRevision } = value.record;
  return isNonemptyString(runId) && isState(state) && isObject(attempts) && Object.values(attempts).every(isAttempt) &&
    (handoff === undefined || isHandoff(handoff)) &&
    (migrationBaselineHead === undefined || isBaseline(migrationBaselineHead)) &&
    (ownedSlot === undefined || (isString(ownedSlot) && normalizeSlotDir(ownedSlot) === ownedSlot)) &&
    (pipelineRevision === undefined || isNonnegativeInteger(pipelineRevision)) &&
    (value.record.pipelinePlan === undefined || isPipelinePlan(value.record.pipelinePlan)) &&
    (value.record.codeRevision === undefined || isNonnegativeInteger(value.record.codeRevision)) &&
    (value.record.coordinatorRoute === undefined || isRoute(value.record.coordinatorRoute));
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function frameName(sequence: number): string {
  return `${String(sequence).padStart(16, "0")}.frame`;
}

function isTerminal(state: PluginState): boolean {
  return state.tag === "Idle" || state.tag === "Halted";
}

function verifyDirectory(directory: string): void {
  if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync.native(directory) !== directory) {
    failInfra("SYMLINK_ESCAPE", `Unsafe run journal directory: ${directory}`);
  }
}

function syncDirectory(directory: string): void {
  verifyDirectory(directory);
  const handle = fs.openSync(directory, LOOKUP_FLAGS | (fs.constants.O_DIRECTORY ?? 0));
  try {
    if (!fs.fstatSync(handle).isDirectory()) failInfra("SYMLINK_ESCAPE", `Unsafe run journal directory: ${directory}`);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

function failInfra(code: InfraErrorCode, message: string, cause?: unknown): never {
  throw new WorkflowInfraError(infraError(code, message, cause));
}

class ConcurrentAppend extends WorkflowInfraError {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(infraError("SLOT_CONFLICT", message, options?.cause));
    this.name = "ConcurrentAppend";
  }
}

/** Immutable, checksummed storage shared by run and slot-owner streams. */
class JournalStream {
  private readonly workspace: string;
  private readonly directories: readonly string[];
  private readonly directory: string;

  constructor(workspace: string, key: string) {
    this.workspace = workspace;
    const wave = path.join(workspace, ".wave");
    const journals = path.join(wave, ".dsh-workflows");
    this.directory = path.join(journals, key);
    this.directories = [workspace, wave, journals, this.directory];
  }

  publish(sequence: number, data: string): void {
    // Directory syncs make newly created ancestors durable, including those made
    // by a racing writer that has not synced them yet. Do this before publication.
    this.checkDirectories(true);
    for (const directory of this.directories) syncDirectory(directory);
    const destination = path.join(this.directory, frameName(sequence));
    const temporary = path.join(this.directory, `.pending-${process.pid}-${randomUUID()}`);
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, `v1 ${hash(data)}\n${data}`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.checkDirectories(false);
      try {
        // Atomic no-replace publication: writers competing for this sequence
        // cannot overwrite the winner, even from a different process.
        fs.linkSync(temporary, destination);
      } catch (error) {
        if (isErrno(error, "EEXIST")) throw new ConcurrentAppend("Concurrent run journal append; reload and retry", { cause: error });
        throw error;
      }
      try {
        syncDirectory(this.directory);
      } catch (error) {
        // The link may already be visible. Do not remove it: another process
        // could have used it as a predecessor. Report the ambiguous outcome.
        failInfra("IO_FAILED", "Run journal publication durability is uncertain; reload before retrying", error);
      }
    } finally {
      // Unpublished staging files are never replayed. Cleanup failures must not
      // turn a committed append into an apparent failure.
      try { fs.unlinkSync(temporary); } catch { /* best effort */ }
    }
  }

  private checkDirectories(create: boolean): boolean {
    for (const directory of this.directories) {
      if (create && directory !== this.workspace) {
        try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) {
          if (!isErrno(error, "EEXIST")) throw error;
        }
      }
      try { verifyDirectory(directory); } catch (error) {
        if (!create && directory !== this.workspace && isErrno(error, "ENOENT")) return false;
        throw error;
      }
    }
    return true;
  }

  sync(): void {
    syncDirectory(this.directory);
  }

  count(): number {
    if (!this.checkDirectories(false)) return 0;
    const entries = fs.readdirSync(this.directory, { withFileTypes: true })
      .filter(({ name }) => !PENDING_NAME.test(name))
      .sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (entry.name !== frameName(i + 1)) failInfra("JOURNAL_CORRUPT", "Run journal has an invalid filename or a missing frame");
      if (!entry.isFile()) failInfra("SYMLINK_ESCAPE", `Unsafe run journal frame ${i + 1}`);
    }
    return entries.length;
  }

  read(sequence: number): unknown {
    this.checkDirectories(false);
    const filename = path.join(this.directory, frameName(sequence));
    const expected = fs.lstatSync(filename);
    if (!expected.isFile()) failInfra("SYMLINK_ESCAPE", `Unsafe run journal frame ${sequence}`);
    const fd = fs.openSync(filename, LOOKUP_FLAGS);
    let contents: string;
    try {
      const actual = fs.fstatSync(fd);
      if (!actual.isFile() || expected.dev !== actual.dev || expected.ino !== actual.ino) {
        failInfra("SYMLINK_ESCAPE", `Unsafe run journal frame ${sequence}`);
      }
      contents = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(fd));
    } finally {
      fs.closeSync(fd);
    }
    const endOfHeader = contents.indexOf("\n");
    const data = contents.slice(endOfHeader + 1);
    if (endOfHeader !== 67 || contents.slice(0, endOfHeader) !== `v1 ${hash(data)}`) {
      failInfra("JOURNAL_CORRUPT", `Corrupt run journal frame ${sequence}`);
    }
    return JSON.parse(data) as unknown;
  }
}

/** One append-only run stream per canonical workspace and root session. */
export class RunJournal {
  private readonly workspace: string;
  private readonly scope: string;
  private readonly stream: JournalStream;
  private expectedCount: number | undefined;

  constructor(workspaceDir: string, rootId: string) {
    if (!isNonemptyString(rootId)) throw new Error("A root session ID is required for the run journal");
    this.workspace = fs.realpathSync.native(workspaceDir);
    this.scope = hash(JSON.stringify([this.workspace, rootId]));
    this.stream = new JournalStream(this.workspace, this.scope);
  }

  /** Read the latest committed snapshot, including terminal states. */
  load(): PersistedRun | undefined {
    const count = this.stream.count();
    if (count === 0) {
      this.expectedCount = 0;
      return undefined;
    }
    const { record } = this.readRunFrame(count);
    // A different process can see a frame between link and directory fsync.
    // Ensure that name is durable before a recovered state can be published.
    this.stream.sync();
    this.expectedCount = count;
    return record;
  }

  /** The latest `limit` events, oldest first; snapshots are not returned. */
  readEvents(limit: number): readonly RunJournalEvent[] {
    if (!isNonnegativeInteger(limit)) throw new RangeError("Run journal event limit must be a nonnegative integer");
    if (limit === 0) return [];
    const count = this.stream.count();
    const events: RunJournalEvent[] = [];
    for (let sequence = Math.max(1, count - limit + 1); sequence <= count; sequence += 1) {
      const { record, event } = this.readRunFrame(sequence);
      events.push({ sequence, runId: record.runId, event });
    }
    if (count > 0) this.stream.sync();
    return events;
  }

  /** Throw on conflict or on failure to durably publish; callers must not publish state on error. */
  append(record: PersistedRun, event: object): void {
    const count = this.stream.count();
    if (this.expectedCount !== undefined && count !== this.expectedCount) {
      failInfra("SLOT_CONFLICT", "Run journal changed since it was loaded; reload before updating.");
    }
    const sequence = count + 1;
    const data = JSON.stringify({ scope: this.scope, sequence, record, event });
    // Validate the actual JSON representation, not the pre-serialization object.
    const snapshot: unknown = JSON.parse(data);
    if (!isFrame(snapshot, this.scope, sequence)) failInfra("JOURNAL_CORRUPT", "Invalid run journal record or event");
    if (count > 0) {
      const previous = this.readRunFrame(count).record;
      if (previous.runId !== snapshot.record.runId && !isTerminal(previous.state)) {
        failInfra("SLOT_CONFLICT", "A different run is already active for this workspace and root session");
      }
    }
    this.stream.publish(sequence, data);
    this.expectedCount = sequence;
  }

  /** Inspect ownership without creating a slot or changing a claim. */
  slotOwnership(slotDir: string): "free" | "own" | "foreign" {
    const { scope, stream } = this.slotStream(slotDir);
    const owner = this.slotOwnerAt(scope, stream, stream.count());
    return owner === null ? "free" : owner === this.scope ? "own" : "foreign";
  }

  /** Whether the loaded/published state still corresponds to the durable head. */
  isCurrent(): boolean {
    return this.expectedCount === this.stream.count();
  }

  /** Monotonic durable frame sequence for reload-safe UI snapshots. */
  headSequence(): number {
    return this.expectedCount ?? 0;
  }

  /** Claim a slot durably; false means it was already owned by this root. */
  claimSlot(slotDir: string): boolean {
    return this.updateSlot(slotDir, true);
  }

  /** Release this root's claim; recovery may ignore a slot reclaimed by another root. */
  releaseSlot(slotDir: string, options?: { readonly ignoreForeign?: boolean }): void {
    this.updateSlot(slotDir, false, options?.ignoreForeign === true);
  }

  private readRunFrame(sequence: number): Frame {
    const parsed = this.stream.read(sequence);
    if (!isFrame(parsed, this.scope, sequence)) failInfra("JOURNAL_CORRUPT", `Invalid run journal frame ${sequence}`);
    return parsed;
  }

  private slotStream(slotDir: string) {
    const normalized = normalizeSlotDir(slotDir);
    if (normalized === null) failInfra("JOURNAL_CORRUPT", "Invalid run journal slot");
    const scope = hash(JSON.stringify([this.workspace, normalized]));
    return { normalized, scope, stream: new JournalStream(this.workspace, `slot-${scope}`) };
  }

  private slotOwnerAt(scope: string, stream: JournalStream, count: number): string | null {
    if (count === 0) return null;
    const frame = stream.read(count);
    if (!isObject(frame) || frame.scope !== scope || frame.sequence !== count ||
      !(frame.owner === null || (isString(frame.owner) && /^[a-f\d]{64}$/.test(frame.owner)))) {
      failInfra("JOURNAL_CORRUPT", `Invalid slot ownership frame ${count}`);
    }
    return frame.owner;
  }

  private updateSlot(slotDir: string, claim: boolean, ignoreForeign = false): boolean {
    const { normalized, scope, stream } = this.slotStream(slotDir);
    for (let retry = 0; retry < 8; retry += 1) {
      const count = stream.count();
      if (claim) {
        try { verifyDirectory(path.resolve(this.workspace, normalized)); } catch (error) {
          // The owner can reserve a slot before it is physically created.
          if (!isErrno(error, "ENOENT")) throw error;
        }
      }
      const owner = this.slotOwnerAt(scope, stream, count);
      if (owner !== null && owner !== this.scope) {
        if (!claim && ignoreForeign) return false;
        failInfra("SLOT_CONFLICT", `Slot '${normalized}' is owned by another root session`);
      }
      if (claim ? owner !== null : owner === null) {
        if (count > 0) stream.sync();
        return false;
      }
      const sequence = count + 1;
      try {
        stream.publish(sequence, JSON.stringify({ scope, sequence, owner: claim ? this.scope : null }));
        return true;
      } catch (error) {
        if (!(error instanceof ConcurrentAppend)) throw error;
      }
    }
    failInfra("SLOT_CONFLICT", "Concurrent slot ownership updates; retry");
  }
}
