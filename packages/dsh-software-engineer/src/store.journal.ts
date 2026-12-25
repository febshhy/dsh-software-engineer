import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  infraError,
  isNodeId,
  normalizeSlotDir,
  parseError,
  VALID_GATES,
  VALID_ROLES,
  WorkflowInfraError,
  WorkflowParseError,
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

export interface RouteBinding {
  provider: string;
  model: string;
  reasoningEffort?: string;
}
const isRoute = (v: unknown): v is RouteBinding =>
  isObject(v) &&
  isNonemptyString(v.provider) &&
  isNonemptyString(v.model) &&
  (v.reasoningEffort === undefined || isNonemptyString(v.reasoningEffort));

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
  return (
    isObject(value) &&
    Object.values(value).every((scope) => {
      if (!isObject(scope) || !ROLES.has(scope.role) || !isObject(scope.writeScope)) return false;
      return (
        scope.writeScope.tag === "ReadOnly" ||
        (scope.writeScope.tag === "Prefixes" && isStringArray(scope.writeScope.prefixes))
      );
    })
  );
}

function isState(value: unknown): value is PluginState {
  if (!isObject(value)) return false;
  if (value.tag === "Idle") return true;
  if (!isString(value.slotDir) || normalizeSlotDir(value.slotDir) !== value.slotDir) return false;
  const hasTier =
    value.verificationTier === "pbt_fuzz" ||
    value.verificationTier === "targeted_fv" ||
    value.verificationTier === "fv_fuzz";
  const hasFailureCounts =
    isObject(value.failureCounts) &&
    Object.values(value.failureCounts).every(isNonnegativeInteger) &&
    (value.lastErrorSig === null || isString(value.lastErrorSig)) &&
    (value.consecutiveFailureCount === undefined || isNonnegativeInteger(value.consecutiveFailureCount));
  const hasGateEpoch = isNonnegativeInteger(value.gateEpoch) && value.gateEpoch > 0;
  const attempts = value.gateAttempts;
  const hasGateState =
    isObject(attempts) &&
    Object.entries(attempts).every(([gate, attempt]) => GATES.has(gate) && isNonemptyString(attempt)) &&
    Array.isArray(value.passedGates) &&
    value.passedGates.every((gate) => GATES.has(gate) && Object.hasOwn(attempts, gate));
  switch (value.tag) {
    case "Pipeline":
      return (
        hasTier &&
        isNonnegativeInteger(value.wave) &&
        value.wave <= 4 &&
        isWorkerScopes(value.workerScopes) &&
        hasFailureCounts &&
        (value.lastRewind === undefined ||
          (isObject(value.lastRewind) &&
            (value.lastRewind.wave === 0 || value.lastRewind.wave === 2) &&
            isString(value.lastRewind.reason)))
      );
    case "WaitingSignOff":
      return hasTier && (value.afterWave === 3 || value.afterWave === 4);
    case "Impl":
      return (
        hasTier &&
        isNonemptyString(value.activeUnit) &&
        isWorkerScopes(value.workerScopes) &&
        isGateArray(value.requiredGates) &&
        hasGateEpoch &&
        hasGateState &&
        isObject(value.unitOutcome) &&
        (value.unitOutcome.tag === "Active" ||
          value.unitOutcome.tag === "Committed" ||
          value.unitOutcome.tag === "Skipped") &&
        (value.continuation === "NextUnit" ||
          value.continuation === "NextImplFile" ||
          value.continuation === "Final") &&
        (value.lastFailedGate === undefined || GATES.has(value.lastFailedGate)) &&
        (value.codeWritePaths === undefined || isStringArray(value.codeWritePaths)) &&
        (value.testWritePaths === undefined || isStringArray(value.testWritePaths)) &&
        hasFailureCounts
      );
    case "Migration":
      return (
        isStringArray(value.allowedTargets) &&
        isStringArray(value.targetsToDelete) &&
        (value.commitStatus === "Pending" || value.commitStatus === "Committed") &&
        hasGateEpoch &&
        hasGateState &&
        isWorkerScopes(value.workerScopes)
      );
    case "Halted":
      return isString(value.reason);
    default:
      return false;
  }
}

function isAttempt(value: unknown): value is WorkerAttempt {
  if (!isObject(value) || !isString(value.name) || !isNodeId(value.nodeId) || !ROLES.has(value.role)) return false;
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
      return (
        (value.sessionId === undefined || isString(value.sessionId)) &&
        value.outcome === undefined &&
        value.activationId === undefined &&
        value.verdict === undefined &&
        value.result === undefined &&
        value.structuredStatus === undefined &&
        value.contentVerdict === undefined
      );
    case "running":
      return (
        isNonemptyString(value.sessionId) &&
        (value.activationId === undefined || isString(value.activationId)) &&
        value.outcome === undefined &&
        value.verdict === undefined &&
        value.result === undefined &&
        value.structuredStatus === undefined &&
        value.contentVerdict === undefined
      );
    case "settled":
      return (
        (value.sessionId === undefined || isString(value.sessionId)) &&
        isString(value.outcome) &&
        value.activationId === undefined &&
        (value.verdict === undefined || value.verdict === "PASS" || value.verdict === "FAIL") &&
        (value.result === undefined ||
          value.result === "done" ||
          value.result === "evolved" ||
          value.result === "failed") &&
        (value.structuredStatus === undefined ||
          ["done", "evolved", "failed"].includes(String(value.structuredStatus))) &&
        (value.contentVerdict === undefined || isString(value.contentVerdict)) &&
        (value.outputFile === undefined || isString(value.outputFile)) &&
        (value.summary === undefined || isString(value.summary)) &&
        (value.artifactDigest === undefined ||
          (isString(value.artifactDigest) && /^[a-f0-9]{64}$/.test(value.artifactDigest))) &&
        (value.errorSig === undefined || isString(value.errorSig))
      );
    case "cancelled":
      return (
        (value.sessionId === undefined || isString(value.sessionId)) &&
        (value.outcome === undefined || isString(value.outcome)) &&
        value.activationId === undefined &&
        value.verdict === undefined &&
        value.result === undefined &&
        value.structuredStatus === undefined &&
        value.contentVerdict === undefined
      );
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
  return (
    isObject(value) &&
    isNonemptyString(value.fileName) &&
    isNonemptyString(value.digest) &&
    isNonnegativeInteger(value.unitIndex) &&
    isBaseline(value.baselineHead)
  );
}

function isFrame(value: unknown, scope: string, sequence: number): value is Frame {
  if (
    !isObject(value) ||
    value.scope !== scope ||
    value.sequence !== sequence ||
    !isObject(value.record) ||
    typeof value.event !== "object" ||
    value.event === null
  )
    return false;
  const { runId, state, attempts, handoff, migrationBaselineHead, ownedSlot, pipelineRevision } = value.record;
  return (
    isNonemptyString(runId) &&
    isState(state) &&
    isObject(attempts) &&
    Object.values(attempts).every(isAttempt) &&
    (handoff === undefined || isHandoff(handoff)) &&
    (migrationBaselineHead === undefined || isBaseline(migrationBaselineHead)) &&
    (ownedSlot === undefined || (isString(ownedSlot) && normalizeSlotDir(ownedSlot) === ownedSlot)) &&
    (pipelineRevision === undefined || isNonnegativeInteger(pipelineRevision)) &&
    (value.record.pipelinePlan === undefined || isPipelinePlan(value.record.pipelinePlan)) &&
    (value.record.codeRevision === undefined || isNonnegativeInteger(value.record.codeRevision)) &&
    (value.record.coordinatorRoute === undefined || isRoute(value.record.coordinatorRoute))
  );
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

/** Immutable address of an append-only, checksummed run journal stream. */
export interface RunJournalAddress {
  readonly workspace: string;
  readonly scope: string;
  readonly directory: string;
  readonly directories: readonly string[];
}

export interface LoadedRunJournal {
  readonly record: PersistedRun | undefined;
  readonly sequence: number;
}

function checkStreamDirectories(addr: RunJournalAddress, create: boolean): readonly string[] | null {
  const createdParents: string[] = [];
  for (let i = 0; i < addr.directories.length; i += 1) {
    const directory = addr.directories[i]!;
    if (create && directory !== addr.workspace) {
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
        const parent = addr.directories[i - 1];
        if (parent) createdParents.push(parent);
      } catch (error) {
        if (!isErrno(error, "EEXIST")) throw error;
      }
    }
    try {
      verifyDirectory(directory);
    } catch (error) {
      if (!create && directory !== addr.workspace && isErrno(error, "ENOENT")) return null;
      throw error;
    }
  }
  return createdParents;
}

function countStreamFrames(addr: RunJournalAddress): number {
  if (checkStreamDirectories(addr, false) === null) return 0;
  const entries = fs
    .readdirSync(addr.directory, { withFileTypes: true })
    .filter(({ name }) => !PENDING_NAME.test(name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name === b.name ? 0 : 1));
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.name !== frameName(i + 1))
      failInfra("JOURNAL_CORRUPT", "Run journal has an invalid filename or a missing frame");
    if (!entry.isFile()) failInfra("SYMLINK_ESCAPE", `Unsafe run journal frame ${i + 1}`);
  }
  return entries.length;
}

function readStreamFrame(addr: RunJournalAddress, sequence: number): unknown {
  checkStreamDirectories(addr, false);
  const filename = path.join(addr.directory, frameName(sequence));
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
  try {
    return JSON.parse(data) as unknown;
  } catch {
    failInfra("JOURNAL_CORRUPT", `Corrupt run journal frame ${sequence}`);
  }
}

function publishStreamFrame(addr: RunJournalAddress, sequence: number, data: string): void {
  const createdParents = checkStreamDirectories(addr, true) ?? [];
  for (const parent of createdParents) syncDirectory(parent);
  const destination = path.join(addr.directory, frameName(sequence));
  const temporary = path.join(addr.directory, `.pending-${process.pid}-${randomUUID()}`);
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, `v1 ${hash(data)}\n${data}`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    checkStreamDirectories(addr, false);
    try {
      fs.linkSync(temporary, destination);
    } catch (error) {
      if (isErrno(error, "EEXIST"))
        throw new ConcurrentAppend("Concurrent run journal append; reload and retry", { cause: error });
      throw error;
    }
    try {
      syncDirectory(addr.directory);
    } catch (error) {
      failInfra("IO_FAILED", "Run journal publication durability is uncertain; reload before retrying", error);
    }
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      /* best effort */
    }
  }
}

function readValidatedFrame(addr: RunJournalAddress, sequence: number): Frame {
  const parsed = readStreamFrame(addr, sequence);
  if (!isFrame(parsed, addr.scope, sequence)) failInfra("JOURNAL_CORRUPT", `Invalid run journal frame ${sequence}`);
  return parsed;
}

const SCOPE_HEX = /^[0-9a-f]{64}$/;
const SLOT_POINTER_NAME = /^slot-[0-9a-f]{64}\.json$/;

function openScopedRunJournal(workspace: string, scope: string): RunJournalAddress {
  const wave = path.join(workspace, ".wave");
  const journals = path.join(wave, ".dsh-workflows");
  const directory = path.join(journals, scope);
  return { workspace, scope, directory, directories: [workspace, wave, journals, directory] };
}

/** Resolve the canonical, immutable address for a workspace + root session journal. */
export function openRunJournal(workspaceDir: string, rootId: string): RunJournalAddress {
  if (!isNonemptyString(rootId))
    throw new WorkflowParseError(parseError("A root session ID is required for the run journal"));
  const workspace = fs.realpathSync.native(workspaceDir);
  const scope = hash(JSON.stringify([workspace, rootId]));
  return openScopedRunJournal(workspace, scope);
}

export interface ResumableSlotSummary {
  readonly slotDir: SlotDir;
  readonly runId: RunId;
  readonly stateTag: PluginState["tag"];
  readonly wave?: number;
  readonly afterWave?: number;
  readonly unitId?: string;
}

interface SlotPointer {
  readonly slotDir: SlotDir;
  readonly scope: string;
  readonly runId: string;
  readonly active: boolean;
}

function slotPointerPath(workspace: string, slotDir: SlotDir): string {
  const slotHash = hash(JSON.stringify([workspace, slotDir]));
  return path.join(workspace, ".wave", ".dsh-workflows", `slot-${slotHash}.json`);
}

function readSlotPointer(filePath: string): SlotPointer | undefined {
  let expected: fs.Stats;
  try {
    expected = fs.lstatSync(filePath);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    return undefined;
  }
  if (!expected.isFile()) return undefined;
  let fd: number;
  try {
    fd = fs.openSync(filePath, LOOKUP_FLAGS);
  } catch {
    return undefined;
  }
  let raw: string;
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || expected.dev !== actual.dev || expected.ino !== actual.ino) return undefined;
    raw = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(fd));
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
  try {
    const endOfHeader = raw.indexOf("\n");
    if (endOfHeader !== 67) return undefined;
    const body = raw.slice(endOfHeader + 1);
    if (raw.slice(0, endOfHeader) !== `v1 ${hash(body)}`) return undefined;
    const parsed: unknown = JSON.parse(body);
    if (!isObject(parsed)) return undefined;
    const slotDir = isString(parsed.slotDir) ? normalizeSlotDir(parsed.slotDir) : undefined;
    if (!slotDir || !isString(parsed.scope) || !SCOPE_HEX.test(parsed.scope) || !isNonemptyString(parsed.runId)) {
      return undefined;
    }
    if (typeof parsed.active !== "boolean") return undefined;
    return { slotDir, scope: parsed.scope, runId: parsed.runId, active: parsed.active };
  } catch {
    return undefined;
  }
}

/** Atomically update the workspace-wide slot pointer so any fresh session can resume this slot. */
export function recordSlotJournalLink(addr: RunJournalAddress, slotDir: SlotDir, record: PersistedRun): void {
  const journalsDir = path.join(addr.workspace, ".wave", ".dsh-workflows");
  for (const directory of addr.directories.slice(0, 3)) {
    if (directory !== addr.workspace) {
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (!isErrno(error, "EEXIST")) throw error;
      }
    }
    verifyDirectory(directory);
  }
  const destination = slotPointerPath(addr.workspace, slotDir);
  if (record.state.tag === "Idle") {
    const existing = readSlotPointer(destination);
    if (existing && existing.scope !== addr.scope && existing.active) return;
  }
  const temporary = path.join(journalsDir, `.pending-${process.pid}-${randomUUID()}`);
  const body = JSON.stringify({
    slotDir,
    scope: addr.scope,
    runId: record.runId,
    active: record.state.tag !== "Idle",
  });
  const payload = `v1 ${hash(body)}\n${body}`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, payload);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, destination);
    syncDirectory(journalsDir);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      /* best effort */
    }
  }
}

/** Locate the most recent non-Idle persisted run for a given workspace slot across all sessions. */
export function findLatestRunForSlot(
  workspaceDir: string,
  slotDir: SlotDir
): { readonly record: PersistedRun; readonly sourceScope: string } | undefined {
  const workspace = fs.realpathSync.native(workspaceDir);
  const pointer = readSlotPointer(slotPointerPath(workspace, slotDir));
  if (pointer && pointer.slotDir === slotDir) {
    if (!pointer.active) return undefined;
    try {
      const loaded = loadRunJournal(openScopedRunJournal(workspace, pointer.scope));
      if (loaded.record && loaded.record.state.tag !== "Idle" && loaded.record.ownedSlot === slotDir) {
        return { record: loaded.record, sourceScope: pointer.scope };
      }
    } catch {
      // Fall through to journal scan if the pointed journal is unavailable.
    }
  }
  const journalsDir = path.join(workspace, ".wave", ".dsh-workflows");
  let entries: fs.Dirent[];
  try {
    verifyDirectory(journalsDir);
    entries = fs.readdirSync(journalsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  let best: { record: PersistedRun; sourceScope: string; sequence: number } | undefined;
  for (const entry of entries) {
    if (!entry.isDirectory() || !SCOPE_HEX.test(entry.name)) continue;
    try {
      const candidateAddr = openScopedRunJournal(workspace, entry.name);
      const loaded = loadRunJournal(candidateAddr);
      if (!loaded.record || loaded.record.state.tag === "Idle" || loaded.record.ownedSlot !== slotDir) continue;
      const newer =
        !best ||
        loaded.record.runId > best.record.runId ||
        (loaded.record.runId === best.record.runId &&
          (loaded.sequence > best.sequence || (loaded.sequence === best.sequence && entry.name > best.sourceScope)));
      if (newer) {
        best = { record: loaded.record, sourceScope: entry.name, sequence: loaded.sequence };
      }
    } catch {
      // Ignore corrupt or unrelated journals when scanning for resumable slots.
    }
  }
  return best ? { record: best.record, sourceScope: best.sourceScope } : undefined;
}

/** List all active resumable slots in the workspace for Idle discovery. */
export function listResumableSlots(workspaceDir: string): readonly ResumableSlotSummary[] {
  const workspace = fs.realpathSync.native(workspaceDir);
  const journalsDir = path.join(workspace, ".wave", ".dsh-workflows");
  let entries: fs.Dirent[];
  try {
    verifyDirectory(journalsDir);
    entries = fs.readdirSync(journalsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: ResumableSlotSummary[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !SLOT_POINTER_NAME.test(entry.name)) continue;
    const pointer = readSlotPointer(path.join(journalsDir, entry.name));
    if (!pointer || !pointer.active) continue;
    try {
      const loaded = loadRunJournal(openScopedRunJournal(workspace, pointer.scope));
      const record = loaded.record;
      if (!record || record.state.tag === "Idle" || record.ownedSlot !== pointer.slotDir) continue;
      const state = record.state;
      results.push({
        slotDir: pointer.slotDir,
        runId: record.runId,
        stateTag: state.tag,
        ...(state.tag === "Pipeline" ? { wave: state.wave } : {}),
        ...(state.tag === "WaitingSignOff" && state.afterWave !== undefined ? { afterWave: state.afterWave } : {}),
        ...(state.tag === "Impl" ? { unitId: state.activeUnit } : {}),
      });
    } catch {
      // Skip unreadable entries.
    }
  }
  return results.sort((a, b) => (a.slotDir < b.slotDir ? -1 : a.slotDir > b.slotDir ? 1 : 0));
}

/** Atomic load: returns the latest committed snapshot and its durable sequence token. */
export function loadRunJournal(addr: RunJournalAddress): LoadedRunJournal {
  const count = countStreamFrames(addr);
  if (count === 0) return { record: undefined, sequence: 0 };
  const { record } = readValidatedFrame(addr, count);
  return { record, sequence: count };
}

/** Direct read projection: latest `limit` events, oldest first; no aggregate mutation. */
export function readRunJournalEvents(addr: RunJournalAddress, limit: number): readonly RunJournalEvent[] {
  if (!isNonnegativeInteger(limit))
    throw new WorkflowParseError(parseError("Run journal event limit must be a nonnegative integer"));
  if (limit === 0) return [];
  const count = countStreamFrames(addr);
  const events: RunJournalEvent[] = [];
  for (let sequence = Math.max(1, count - limit + 1); sequence <= count; sequence += 1) {
    const { record, event } = readValidatedFrame(addr, sequence);
    events.push({ sequence, runId: record.runId, event });
  }
  return events;
}

/** Versioned commit: appends the next frame iff durable head matches `expectedSequence`. */
export function appendRunJournal(
  addr: RunJournalAddress,
  expectedSequence: number | undefined,
  record: PersistedRun,
  event: object
): number {
  const count = countStreamFrames(addr);
  if (expectedSequence !== undefined && count !== expectedSequence) {
    failInfra("SLOT_CONFLICT", "Run journal changed since it was loaded; reload before updating.");
  }
  const sequence = count + 1;
  const frame: unknown = { scope: addr.scope, sequence, record, event };
  if (!isFrame(frame, addr.scope, sequence)) failInfra("JOURNAL_CORRUPT", "Invalid run journal record or event");
  if (count > 0) {
    const previous = readValidatedFrame(addr, count).record;
    if (previous.runId !== frame.record.runId && !isTerminal(previous.state)) {
      failInfra("SLOT_CONFLICT", "A different run is already active for this workspace and root session");
    }
  }
  const data = JSON.stringify(frame);
  publishStreamFrame(addr, sequence, data);
  return sequence;
}
