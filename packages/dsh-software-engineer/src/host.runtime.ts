import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { authorizeUnitWriteScope } from "./core.config.js";
import { formatRunGraphFbp, summarizeFailures } from "./core.graph.js";
import { BAND_ORDER, BAND_WAVE, validateRoleArtifact } from "./core.pipeline.js";
import { parsePluginInput, stepPlugin } from "./core.state.js";
import {
  type ContentBlock,
  HANDOFF_FILE_PATTERN,
  infraError,
  isExpectedWorkflowError,
  isRecord,
  MIGRATION_GATES,
  MIGRATION_UNIT_ID,
  type PluginInput,
  type PluginState,
  parseError,
  STRICT_KEBAB_SLOT_PATTERN,
  type StepContext,
  type StepOutcome,
  type WorkerRole,
  WorkflowDomainError,
  WorkflowInfraError,
  WorkflowParseError,
  type WorktreeStage,
  type WriteScope,
} from "./core.types.js";
import { canonicalizeWorkspacePath } from "./guards.js";
import { createNodePathOracle, DEFAULT_GIT_PORT, type GitPort } from "./host.git.js";
import type { AgentLike, CordisContext } from "./host.types.js";
import { createHandoffReader } from "./store.handoff.js";
import {
  loadRunJournal,
  openRunJournal,
  readRunJournalEvents,
  type PersistedRun,
  type RunJournalAddress,
  type WorkerAttempt,
} from "./store.journal.js";

export const IDLE = { tag: "Idle" } as const;

export interface RunAccess {
  readonly root: AgentLike;
  readonly workspace: string;
  readonly isRoot: boolean;
  readonly attempt?: WorkerAttempt;
  readonly cell: RunCell;
  readonly state: PluginState;
}

export interface RunCell {
  readonly rootId: string;
  readonly journal: RunJournalAddress;
  readonly workspace: string;
  sequence: number | undefined;
  record: PersistedRun | undefined;
  recovering: Set<string>;
  reconciling?: Promise<void>;
  readPlan?: ReturnType<typeof createHandoffReader>;
  fault?: string;
}

export interface ChildStart {
  readonly runId: string;
  readonly id: string;
  readonly parentSessionId: string;
  readonly local: boolean;
}

export interface ChildEnd extends ChildStart {
  readonly stopReason: string;
  readonly lastAssistantMessage?: readonly ContentBlock[];
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function deny(message: string): never {
  throw new WorkflowDomainError(message);
}

export function textField(raw: unknown, field: string, maxBytes = 512): string {
  if (
    typeof raw !== "string"
    || !raw.trim()
    || Buffer.byteLength(raw, "utf8") > maxBytes
    || raw.includes("\0")
  ) {
    throw new WorkflowParseError(parseError(`Invalid ${field}.`, "INVALID_INPUT"));
  }
  return raw;
}

export { isRecord };

export function workspaceOf(
  ctx: CordisContext,
  agent: AgentLike,
  gitPort: GitPort = DEFAULT_GIT_PORT,
): string {
  const wd = ctx.get("workingDirectory");
  if (!wd) {
    return gitPort.realpath(process.cwd());
  }
  const dir = agent.session ? wd.get(agent.session) : wd.defaultDirectory;
  return gitPort.realpath(dir);
}

export function isDelegated(ctx: CordisContext, agent: AgentLike): boolean {
  const manager = ctx.get("subagents");
  try {
    const root = manager?.rootOf?.(agent);
    if (root !== undefined) {
      return root !== agent;
    }
    if (manager?.namesOf(agent).parent !== undefined) {
      return true;
    }
  } catch {
    // Lifecycle providers can temporarily be unavailable during assembly.
  }
  return (
    agent.session?.header?.origin === "subagent"
    || (agent.session?.header?.delegationDepth ?? 0) > 0
    || (agent.options?.subagentDepth ?? 0) > 0
  );
}

export function transition(state: PluginState, input: PluginInput, ctx?: StepContext): StepOutcome {
  const result = stepPlugin(state, input, ctx);
  if (!result.ok) {
    throw new WorkflowDomainError(result.error);
  }
  return result.value;
}

export function checkedInput(raw: unknown): PluginInput {
  const parsed = parsePluginInput(raw);
  if (!parsed.ok) {
    throw new WorkflowParseError(parsed.error);
  }
  return parsed.value;
}

export function inFlight(attempt: WorkerAttempt): boolean {
  return attempt.status === "running" || attempt.status === "reserved";
}

export function sanitizeResumedRun(record: PersistedRun): PersistedRun {
  const attempts = Object.fromEntries(
    Object.entries(record.attempts).map(([id, a]) => {
      if (!inFlight(a)) {
        return [id, a];
      }
      const { activationId: _act, ...rest } = a as WorkerAttempt & { activationId?: string };
      return [id, { ...rest, status: "cancelled" as const, outcome: "session-handoff" }];
    }),
  );
  const state =
    record.state.tag === "Pipeline"
    || record.state.tag === "Impl"
    || record.state.tag === "Migration"
      ? { ...record.state, workerScopes: {} }
      : record.state;
  const { coordinatorRoute: _priorRoute, ...withoutRoute } = record;
  return { ...withoutRoute, state, attempts };
}

function isIdleCell(c: RunCell): boolean {
  return !c.reconciling && !c.fault && (!c.record || c.record.state.tag === "Idle");
}

export function evictIdleRuns(
  runs: Map<string, Map<string, RunCell>>,
  max = 128,
  maxWorkspacesPerRoot = 16,
): void {
  for (const cells of runs.values()) {
    if (cells.size <= maxWorkspacesPerRoot) {
      continue;
    }
    for (const [workspace, cell] of cells) {
      if (!isIdleCell(cell)) {
        continue;
      }
      cells.delete(workspace);
      if (cells.size <= maxWorkspacesPerRoot) {
        break;
      }
    }
  }
  if (runs.size < max) {
    return;
  }
  for (const [id, cells] of runs) {
    if (![...cells.values()].every(isIdleCell)) {
      continue;
    }
    runs.delete(id);
    if (runs.size < max) {
      break;
    }
  }
}

export function scopeState(
  state: PluginState,
): state is Extract<PluginState, { workerScopes: object }> {
  return state.tag === "Pipeline" || state.tag === "Impl" || state.tag === "Migration";
}

export function readHandoffSlice(
  cell: RunCell,
  record: PersistedRun | undefined,
  preview: boolean,
  value: Record<string, unknown>,
): Record<string, unknown> {
  const slot = preview ? textField(value.slotDir, "slotDir") : record?.ownedSlot;
  if (!slot || (value.slotDir !== undefined && value.slotDir !== slot)) {
    deny("Invalid handoff slot.");
  }
  const { plan, fileName, digest } = inspectHandoff(cell, slot, value.fileName);
  if (!preview && record?.handoff?.fileName === fileName && record.handoff.digest !== digest) {
    deny("The accepted handoff changed during execution.");
  }
  if (value.unitId !== undefined) {
    const unit = plan.units.find((u) => u.id === value.unitId);
    if (!unit) {
      deny("Unknown implementation unit in handoff.");
    }
    return { fileName, unit };
  }
  const { sequence, summary } = plan.metadata;
  const offset = value.offset ?? 0;
  const limit = value.limit ?? 24;
  const validOffset = typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0;
  const validLimit =
    typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 1 && limit <= 30;
  if (!validOffset || !validLimit) {
    deny("Invalid handoff index page.");
  }
  return {
    fileName,
    metadata: { sequence, summary },
    totalUnits: plan.units.length,
    units: plan.units.slice(offset, offset + limit).map((u) => ({
      id: u.id,
      ...(u.slug ? { slug: u.slug } : {}),
      ...(u.waveGroup !== undefined ? { waveGroup: u.waveGroup } : {}),
      dependsOn: u.dependsOn,
      requiredGates: u.requiredGates,
    })),
  };
}

export function inspectHandoff(
  cell: RunCell,
  slot: string,
  candidate: unknown,
): {
  fileName: string;
  plan: ReturnType<ReturnType<typeof createHandoffReader>>["plan"];
  digest: string;
} {
  if (!STRICT_KEBAB_SLOT_PATTERN.test(slot)) {
    deny("Invalid workflow slot.");
  }
  if (
    typeof candidate !== "string"
    || !HANDOFF_FILE_PATTERN.test(candidate)
    || candidate === ".00.impl"
  ) {
    deny("A numbered handoff such as .01.impl is required.");
  }
  if (!cell.readPlan) {
    cell.readPlan = createHandoffReader();
  }
  const readPlan = cell.readPlan;
  return { ...readPlan(cell.workspace, slot, candidate), fileName: candidate };
}

export function workerScope(input: unknown): WriteScope {
  if (!isRecord(input)) {
    deny("Invalid writeScope.");
  }
  if (input.tag === "ReadOnly" && input.prefixes === undefined) {
    return { tag: "ReadOnly" };
  }
  if (
    input.tag !== "Prefixes"
    || !Array.isArray(input.prefixes)
    || input.prefixes.length > 32
    || input.prefixes.length === 0
  ) {
    deny("writeScope must be ReadOnly or a nonempty Prefixes list.");
  }
  const prefixes = input.prefixes.map((raw) => {
    const prefix = textField(raw, "scope prefix");
    if (
      canonicalizeWorkspacePath(prefix) !== prefix
      || prefix === ""
      || /(^|\/)(\.git|\.dsh-workflows|\.state\.graph)(\/|$)/.test(prefix)
    ) {
      deny("Write scope must use canonical repository paths outside workflow metadata.");
    }
    return prefix;
  });
  if (new Set(prefixes).size !== prefixes.length) {
    deny("Duplicate write-scope prefix.");
  }
  return { tag: "Prefixes", prefixes };
}

export function phaseKey(record: PersistedRun): string {
  const state = record.state;
  if (state.tag === "Pipeline") {
    return `pipeline:${record.pipelineRevision ?? 0}:W${state.wave}`;
  }
  if (state.tag === "Impl" && record.handoff) {
    return `impl:${record.handoff.fileName}:${record.handoff.unitIndex}`;
  }
  return state.tag;
}

export function implementationReady(record: PersistedRun, tests: boolean): boolean {
  const phase = Object.values(record.attempts).filter((a) => a.phaseKey === phaseKey(record));
  const latestCode = phase.filter((a) => a.role === "Ui.code").at(-1);
  if (!latestCode || latestCode.status !== "settled" || latestCode.result === undefined) {
    return false;
  }
  const current = phase.filter((a) => a.codeRevision === (record.codeRevision ?? 0));
  const mutation = current
    .filter((a) => a.role === "Ui.code" || a.role.startsWith("Ui.repair."))
    .at(-1);
  if (
    !mutation
    || mutation.status !== "settled"
    || mutation.verdict !== "PASS"
    || !["done", "evolved"].includes(mutation.result ?? "")
  ) {
    return false;
  }
  if (!tests) {
    return true;
  }
  const test = phase.filter((a) => a.role === "Ui.tests").at(-1);
  return (
    Boolean(test)
    && test!.status === "settled"
    && test!.verdict === "PASS"
    && ["done", "evolved"].includes(test!.result ?? "")
  );
}

const MAX_ARTIFACT_BYTES = 2_097_152;

export function validateRecordedArtifact(
  workspace: string,
  role: WorkerRole,
  outputFile: string | undefined,
  expectedVerdict: string | undefined,
): string | undefined {
  if (!outputFile) {
    return;
  }
  const rel = canonicalizeWorkspacePath(outputFile, workspace);
  if (!rel) {
    deny(`Invalid OUTPUT_FILE path '${outputFile}'.`);
  }
  const oracle = createNodePathOracle(workspace);
  if (oracle.hasSymlinkSegment(rel) || oracle.resolvePhysical(rel) === null) {
    throw new WorkflowInfraError(
      infraError(
        "SYMLINK_ESCAPE",
        `Artifact path '${outputFile}' traverses a symlink or escapes workspace.`,
      ),
    );
  }
  const full = path.join(workspace, rel);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw new WorkflowInfraError(
      infraError("IO_FAILED", `Cannot stat artifact '${outputFile}': ${errorText(error)}`, error),
    );
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    deny(`Artifact '${outputFile}' must be a regular file.`);
  }
  if (stat.size > MAX_ARTIFACT_BYTES) {
    deny(`Artifact '${outputFile}' exceeds maximum size (${MAX_ARTIFACT_BYTES} bytes).`);
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(full);
  } catch (error) {
    throw new WorkflowInfraError(
      infraError("IO_FAILED", `Cannot read artifact '${outputFile}': ${errorText(error)}`, error),
    );
  }
  const check = validateRoleArtifact(role, bytes.toString("utf8"), expectedVerdict);
  if (!check.ok) {
    deny(check.error);
  }
  return createHash("sha256").update(bytes).digest("hex");
}

export function artifactCurrent(workspace: string, attempt: WorkerAttempt | undefined): boolean {
  if (attempt?.status !== "settled" || !attempt.artifactDigest) {
    return false;
  }
  try {
    return (
      validateRecordedArtifact(workspace, attempt.role, attempt.outputFile, attempt.contentVerdict)
      === attempt.artifactDigest
    );
  } catch (error) {
    if (isExpectedWorkflowError(error)) {
      return false;
    }
    throw error;
  }
}

export function currentArtifactIds(
  workspace: string,
  attempts: Readonly<Record<string, WorkerAttempt>>,
): ReadonlySet<string> {
  return new Set(
    Object.entries(attempts)
      .filter(([, a]) => artifactCurrent(workspace, a))
      .map(([id]) => id),
  );
}

export function verifyReusedArtifacts(workspace: string, record: PersistedRun): void {
  const reused = Object.values(record.pipelinePlan ?? {}).flatMap((b) => b.reusedNodeIds ?? []);
  if (!reused.length) {
    return;
  }
  const latest = new Map<string, WorkerAttempt>(
    Object.values(record.attempts).map((a) => [a.nodeId, a] as const),
  );
  for (const id of reused) {
    if (!artifactCurrent(workspace, latest.get(id))) {
      deny(`Reused artifact for ${id} changed; rewind before REVIEW.`);
    }
  }
}

export function validateUnitScope(
  cell: RunCell,
  record: PersistedRun,
  role: WorkerRole,
  scope: WriteScope,
): WriteScope {
  if (!record.handoff || !record.ownedSlot) {
    deny("Missing validated implementation handoff.");
  }
  const { plan, digest } = inspectHandoff(cell, record.ownedSlot, record.handoff.fileName);
  if (record.handoff.digest !== digest) {
    deny("The accepted handoff changed during execution.");
  }
  const unit = plan.units[record.handoff.unitIndex]!;
  const authorized = authorizeUnitWriteScope({
    stateTag: record.state.tag,
    lastErrorSig: record.state.tag === "Impl" ? record.state.lastErrorSig : undefined,
    role,
    scope,
    codeWritePaths: unit.roleInputs.code.writePaths,
    testWritePaths: unit.roleInputs.tests.writePaths,
  });
  if (!authorized.ok) {
    throw new WorkflowDomainError(authorized.error);
  }
  return authorized.value;
}

function resumeAttempts(
  record: PersistedRun | undefined,
  workers: [string, WorkerAttempt][],
  phase: string | undefined,
) {
  const band = BAND_ORDER.find((b) => !record?.pipelinePlan?.[b]?.completed);
  const nodes = new Set(band ? record?.pipelinePlan?.[band]?.nodes.map((n) => n.nodeId) : []);
  const latest = new Map<string, string>();
  const recent = new Set<string>();
  for (const [id, attempt] of workers) {
    if (attempt.phaseKey !== phase || inFlight(attempt)) {
      continue;
    }
    if (record?.state.tag === "Pipeline" && nodes.has(attempt.nodeId)) {
      latest.set(attempt.nodeId, id);
    }
    recent.add(id);
    if (recent.size > 16) {
      recent.delete(recent.values().next().value!);
    }
  }
  for (const id of latest.values()) {
    recent.add(id);
  }
  return workers.filter(([id, attempt]) => inFlight(attempt) || recent.has(id));
}

export function buildRunView(
  cell: RunCell,
  worktreeStage: WorktreeStage,
  includeAttempts = true,
): Record<string, unknown> {
  const record = cell.record;
  const state = record?.state ?? IDLE;
  const workers = record ? Object.entries(record.attempts) : [];
  const currentPhase = record ? phaseKey(record) : undefined;
  const outstanding = workers.filter(([, a]) => inFlight(a)).length;
  const cleanupEligible =
    outstanding === 0
    && (state.tag === "Migration"
      ? state.commitStatus === "Committed"
      : state.tag === "Impl"
        && state.unitOutcome.tag !== "Active"
        && state.continuation === "Final");
  const failureSummary = summarizeFailures(state, record?.attempts ?? {}, currentPhase);
  return {
    stateTag: state.tag,
    worktreeStage,
    runId: state.tag === "Idle" ? null : record?.runId,
    outstanding,
    ...(state.tag !== "Idle"
      ? { phaseKey: currentPhase, cleanupEligible, coordinatorRoute: record?.coordinatorRoute }
      : {}),
    ...(state.tag !== "Idle" ? { slotDir: state.slotDir } : {}),
    ...(state.tag === "Pipeline" ? { wave: state.wave, bands: record?.pipelinePlan ?? {} } : {}),
    ...(state.tag === "WaitingSignOff" && state.afterWave !== undefined
      ? { afterWave: state.afterWave }
      : {}),
    ...(state.tag === "Impl"
      ? {
          unitId: state.activeUnit,
          fileName: record?.handoff?.fileName,
          unitOutcome: state.unitOutcome.tag,
          continuation: state.continuation,
          requiredGates: state.requiredGates,
        }
      : {}),
    ...(state.tag === "Impl" || state.tag === "Migration"
      ? {
          epoch: state.gateEpoch,
          passedGates: state.passedGates,
          ...(state.tag === "Migration"
            ? {
                unitId: MIGRATION_UNIT_ID,
                commitStatus: state.commitStatus,
              }
            : {}),
        }
      : {}),
    ...(state.tag === "Halted" ? { reason: state.reason } : {}),
    ...(failureSummary.consecutiveFailureCount > 0 || failureSummary.failurePayloads.length > 0
      ? { failureSummary }
      : {}),
    ...(includeAttempts
      ? {
          attempts: resumeAttempts(record, workers, currentPhase).map(([attemptId, a]) => ({
            attemptId,
            name: a.name,
            nodeId: a.nodeId,
            role: a.role,
            status: a.status,
            outcome: a.status === "settled" || a.status === "cancelled" ? a.outcome : undefined,
            verdict: a.status === "settled" ? a.verdict : undefined,
            contentVerdict: a.status === "settled" ? a.contentVerdict : undefined,
            structuredStatus: a.status === "settled" ? a.structuredStatus : undefined,
            result: a.status === "settled" ? a.result : undefined,
            binding: a.binding,
            codeRevision: a.codeRevision,
            invalidated: a.invalidated,
          })),
        }
      : {}),
  };
}

export function buildUiSnapshot(
  cell: RunCell,
  worktreeStage: WorktreeStage,
  sequence: number,
): Record<string, unknown> {
  const record = cell.record;
  const state = record?.state ?? IDLE;
  const currentPhase = record ? phaseKey(record) : undefined;
  const failureSummary = summarizeFailures(state, record?.attempts ?? {}, currentPhase);
  const bands = BAND_ORDER.flatMap((band) => {
    const entry = record?.pipelinePlan?.[band];
    if (!entry) {
      return [];
    }
    return [
      {
        band,
        wave: BAND_WAVE[band],
        completed: entry.completed,
        nodeIds: entry.nodes.map((n) => n.nodeId),
        ...(entry.skipReason !== undefined ? { skipReason: entry.skipReason } : {}),
      },
    ];
  });

  function formatWriteScope(
    ws: { tag: "ReadOnly" } | { tag: "Prefixes"; prefixes: readonly string[] } | undefined,
  ): string | undefined {
    if (!ws) {
      return undefined;
    }
    return ws.tag === "ReadOnly" ? "read-only" : ws.prefixes.join(", ");
  }

  const scopesMap = scopeState(state) ? state.workerScopes : {};
  const attempts = Object.entries(record?.attempts ?? {}).map(([attemptId, a]) => {
    const ws = inFlight(a) ? scopesMap[a.name]?.writeScope : undefined;
    const writeScope = formatWriteScope(ws);
    return {
      attemptId,
      name: a.name,
      nodeId: a.nodeId,
      role: a.role,
      status: a.status,
      ...(a.status === "settled" && a.verdict !== undefined ? { verdict: a.verdict } : {}),
      ...(a.status === "settled" && a.result !== undefined ? { result: a.result } : {}),
      ...(a.status === "settled" && a.contentVerdict !== undefined
        ? { contentVerdict: a.contentVerdict }
        : {}),
      ...(a.binding?.provider !== undefined ? { provider: a.binding.provider } : {}),
      ...(a.binding?.model !== undefined ? { model: a.binding.model } : {}),
      ...(a.binding?.reasoningEffort !== undefined ? { effort: a.binding.reasoningEffort } : {}),
      ...(a.status === "settled" && a.outputFile !== undefined ? { outputFile: a.outputFile } : {}),
      ...(a.status === "settled" && a.summary !== undefined ? { summary: a.summary } : {}),
      ...(a.invalidated !== undefined ? { invalidated: a.invalidated } : {}),
      ...(writeScope !== undefined ? { writeScope } : {}),
    };
  });
  const activeScopes = Object.entries(record?.attempts ?? {})
    .filter(([, a]) => inFlight(a))
    .map(([attemptId, a]) => {
      const scopeText = formatWriteScope(scopesMap[a.name]?.writeScope) ?? a.nodeId;
      return {
        sessionId: a.sessionId ?? attemptId,
        role: a.role,
        scope: scopeText,
      };
    });
  const lastFailedGate =
    state.tag === "Impl" && state.lastFailedGate !== undefined ? state.lastFailedGate : undefined;
  const verificationTier =
    state.tag === "Pipeline" || state.tag === "WaitingSignOff" || state.tag === "Impl"
      ? state.verificationTier
      : undefined;
  let unitFields: Record<string, unknown> = {};
  if (state.tag === "Impl") {
    unitFields = {
      unitId: state.activeUnit,
      unitOutcome: state.unitOutcome.tag,
      continuation: state.continuation,
      unitStatuses: { [state.activeUnit]: state.unitOutcome.tag },
    };
  } else if (state.tag === "Migration") {
    unitFields = { unitId: MIGRATION_UNIT_ID };
  }
  let requiredGates: readonly string[] = [];
  if (state.tag === "Impl") {
    requiredGates = state.requiredGates;
  } else if (state.tag === "Migration") {
    requiredGates = MIGRATION_GATES;
  }
  return {
    schemaVersion: 1,
    sequence,
    runId: state.tag === "Idle" ? null : (record?.runId ?? null),
    stateTag: state.tag,
    worktreeStage,
    ...(verificationTier !== undefined ? { verificationTier } : {}),
    ...(state.tag !== "Idle" ? { slotDir: state.slotDir } : {}),
    ...(state.tag === "Pipeline"
      ? { wave: state.wave, ...(state.lastRewind ? { lastRewind: state.lastRewind } : {}) }
      : {}),
    ...(state.tag === "WaitingSignOff" && state.afterWave !== undefined
      ? { afterWave: state.afterWave }
      : {}),
    ...unitFields,
    ...(record?.handoff
      ? { handoffFile: record.handoff.fileName, handoffUnitIndex: record.handoff.unitIndex }
      : {}),
    ...(state.tag === "Impl" || state.tag === "Migration" ? { epoch: state.gateEpoch } : {}),
    requiredGates,
    passedGates: state.tag === "Impl" || state.tag === "Migration" ? state.passedGates : [],
    ...(state.tag === "Halted" ? { haltReason: state.reason } : {}),
    bands,
    attempts,
    handoffUnits: [],
    artifacts: [],
    activeScopes,
    failureSummary: {
      consecutiveFailureCount: failureSummary.consecutiveFailureCount,
      lastErrorSig: failureSummary.lastErrorSig,
      ...(lastFailedGate !== undefined ? { lastFailedGate } : {}),
    },
  };
}

export function reloadFaultedCell(cell: RunCell): void {
  if (!cell.fault) {
    return;
  }
  try {
    const loaded = loadRunJournal(cell.journal);
    cell.record = loaded.record;
    cell.sequence = loaded.sequence;
    cell.recovering.clear();
    for (const [id, attempt] of Object.entries(cell.record?.attempts ?? {})) {
      if (inFlight(attempt)) {
        cell.recovering.add(id);
      }
    }
    delete cell.fault;
  } catch (error) {
    cell.fault = `Cannot load workflow journal: ${errorText(error)}`;
    throw new WorkflowInfraError(infraError("IO_FAILED", cell.fault, error));
  }
}

export function buildReadGraphView(
  cell: RunCell,
  value: Record<string, unknown>,
  snapshot: Record<string, unknown>,
): Record<string, unknown> {
  if (cell.fault) {
    deny(cell.fault);
  }
  const limit = value.limit ?? 12;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 30) {
    deny("Graph limit must be 1–30.");
  }
  const rec = cell.record;
  const fbpGraph = formatRunGraphFbp({
    runId: rec?.state.tag === "Idle" ? null : (rec?.runId ?? null),
    state: rec?.state ?? IDLE,
    ...(rec?.pipelinePlan ? { pipelinePlan: rec.pipelinePlan } : {}),
    ...(rec?.handoff ? { handoffFile: rec.handoff.fileName } : {}),
    attempts: rec?.attempts ?? {},
    ...(rec ? { currentPhase: phaseKey(rec) } : {}),
  });
  return { ...snapshot, fbpGraph, events: readRunJournalEvents(cell.journal, limit) };
}

export function getOrLoadRunCell(
  runs: Map<string, Map<string, RunCell>>,
  rootId: string,
  workspace: string,
): RunCell {
  const existingPaths = runs.get(rootId);
  if (existingPaths?.has(workspace)) {
    return existingPaths.get(workspace)!;
  }
  if (!existingPaths) {
    evictIdleRuns(runs);
  }
  const paths = existingPaths ?? new Map<string, RunCell>();
  runs.set(rootId, paths);
  const journal = openRunJournal(workspace, rootId);
  const cell: RunCell = {
    rootId,
    journal,
    workspace,
    sequence: undefined,
    record: undefined,
    recovering: new Set(),
  };
  try {
    const loaded = loadRunJournal(journal);
    cell.record = loaded.record;
    cell.sequence = loaded.sequence;
    for (const [id, attempt] of Object.entries(cell.record?.attempts ?? {})) {
      if (inFlight(attempt)) {
        cell.recovering.add(id);
      }
    }
  } catch (error) {
    cell.fault = `Cannot load workflow journal: ${errorText(error)}`;
  }
  paths.set(workspace, cell);
  return cell;
}
