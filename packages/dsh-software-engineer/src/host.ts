import { checkWorktreeStage, cleanupTarget } from "./core.config.js";
import crypto from "node:crypto";
import path from "node:path";
import {
  assertNever,
  DEFAULT_WORKTREE_STAGE,
  NODE_ID_PATTERN,
  STRICT_KEBAB_SLOT_PATTERN,
  VALID_GATES,
  VALID_ROLES,
  type AgentLike,
  type CordisContext,
  type GateName,
  type ImplContinuation,
  type NodeId,
  type PluginEffect,
  type PluginInput,
  type PluginState,
  type RunId,
  type SessionId,
  type SlotDir,
  type WorkerRole,
  type WorktreeStage,
  type WriteScope,
} from "./core.types.js";
import {
  BAND_ORDER,
  checkWaveComplete,
  completeBandDecision,
  configureBandResult,
  dispatchBlocked,
  parseClosingResult,
  resolveImplUnitStep,
  retryRejectedResearchDecision,
  rewindPipelineDecision,
  type BandName,
  type ClosingResult,
} from "./core.pipeline.js";
import { formatRunGraphFbp } from "./core.graph.js";
import { RunJournal, type PersistedRun, type RouteBinding, type WorkerAttempt } from "./store.journal.js";
import {
  artifactCurrent,
  checkedInput,
  IDLE,
  deny,
  errorText,
  evictIdleRuns,
  implementationReady,
  inFlight,
  inspectHandoff,
  isDelegated,
  isRecord,
  phaseKey,
  roleAllowed,
  scopeState,
  textField,
  transition,
  buildRunView,
  buildUiSnapshot,
  validateRecordedArtifact,
  validateUnitScope,
  verifyReusedArtifacts,
  workerScope,
  workspaceOf,
  type ChildEnd,
  type ChildStart,
  type RunAccess,
  type RunCell,
} from "./host.runtime.js";
import { createNodeGitPort, DEFAULT_GIT_PORT, type GitPort } from "./host.git.js";
import { resetObservedTraces, verifyObservedTraces } from "./host.trace.js";

export class WorkflowHost {
  private readonly runs = new Map<string, Map<string, RunCell>>();

  constructor(
    private readonly ctx: CordisContext,
    private readonly worktreeStage: WorktreeStage = DEFAULT_WORKTREE_STAGE,
    private readonly gitPort: GitPort = DEFAULT_GIT_PORT,
    private readonly preserveDesignCache: boolean = false
  ) {}

  private gitHead(workspace: string): string | null {
    const root = this.gitPort.realpath(this.gitPort.exec(workspace, "rev-parse", "--show-toplevel").trim());
    if (root !== workspace) deny("The workflow must run at the Git worktree root.");
    const commits = this.gitPort.exec(workspace, "for-each-ref", "--format=%(refname)", "refs/heads/").trim();
    try {
      return this.gitPort.exec(workspace, "rev-parse", "--verify", "HEAD").trim();
    } catch (error) {
      const symbolic = this.gitPort.exec(workspace, "symbolic-ref", "-q", "HEAD").trim();
      if (symbolic.startsWith("refs/heads/") && !commits.split("\n").includes(symbolic)) return null;
      throw error;
    }
  }

  private assertClean(workspace: string): void {
    if (this.gitPort.exec(workspace, "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none", "-z") !== "") {
      deny("The Git worktree and index are not clean (including untracked files).");
    }
  }

  private verifyCommit(workspace: string, baseline: string | null): string {
    const head = this.gitHead(workspace);
    if (head === null || head === baseline) deny("No Git commit was made for this unit.");
    const parents = this.gitPort.exec(workspace, "show", "-s", "--format=%P", head).trim();
    if (parents !== (baseline ?? "")) deny("Expected exactly one non-merge commit on the unit baseline.");
    this.assertClean(workspace);
    return head;
  }

  private expectIgnored(workspace: string, slot: string): void {
    for (const probe of [".wave/.dsh-workflows/probe", `${slot}/.01.impl`]) {
      try { this.gitPort.exec(workspace, "check-ignore", "-q", "--", probe); }
      catch { deny("Configure Git to ignore .wave/ before starting a workflow."); }
    }
  }

  private assertOnlyPipelineOutputs(workspace: string): void {
    const allowed = ["benchmarks/", "fitness/", "provness/", "adr/"];
    const entries = this.gitPort.exec(workspace, "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none", "--no-renames", "-z")
      .split("\0").filter(Boolean);
    if (entries.some(entry => !allowed.some(prefix => entry.slice(3).startsWith(prefix)) || /[DU]/.test(entry.slice(0, 2)))) {
      deny("Only generated harness, proof, and ADR files may be dirty at the first pipeline handoff.");
    }
  }

  private assertHostStageAllows(tag: string): void {
    const denied = checkWorktreeStage(this.worktreeStage, tag);
    if (denied !== null) deny(denied.message);
  }

  access(agent: AgentLike | undefined): RunAccess | undefined {
    if (!agent) return undefined;
    let root: AgentLike;
    const manager = this.ctx.get("subagents");
    try { root = manager?.rootOf?.(agent) ?? agent; }
    catch {
      if (isDelegated(this.ctx, agent)) return undefined;
      root = agent;
    }
    if (root === agent && isDelegated(this.ctx, agent)) return undefined;
    const workspace = workspaceOf(this.ctx, root, this.gitPort);
    const cell = this.cell(root.id, workspace);
    const record = cell.record;
    const attempt = root === agent || record === undefined ? undefined
      : Object.values(record.attempts).find(item => item.sessionId === agent.id);
    return { root, workspace, cell, isRoot: root === agent, ...(attempt && { attempt }), state: record?.state ?? IDLE };
  }

  bindRoute(access: RunAccess, requested: RouteBinding): string | undefined {
    const selection: RouteBinding = {
      provider: requested.provider,
      model: requested.model,
      ...(requested.reasoningEffort !== undefined ? { reasoningEffort: requested.reasoningEffort } : {}),
    };
    const record = access.cell.record;
    if (!record || record.state.tag === "Idle") return undefined;
    if (!selection.provider || !selection.model) return "An exact provider and model are required.";
    const entry = access.isRoot ? undefined : Object.entries(record.attempts).find(([, a]) => a.sessionId === access.attempt?.sessionId && inFlight(a));
    if (!access.isRoot && !entry) return "No active worker reservation for route binding.";
    const prior = access.isRoot ? record.coordinatorRoute : entry![1].binding;
    if (prior) {
      return prior.provider === selection.provider && prior.model === selection.model && prior.reasoningEffort === selection.reasoningEffort
        ? undefined
        : "The active workflow route is pinned; provider, model and reasoning effort cannot change.";
    }
    // Only GetRun is admitted during a fault; let it reload before the first route write.
    if (access.isRoot && access.cell.fault) return undefined;
    this.publish(access.cell, access.isRoot
      ? { ...record, coordinatorRoute: selection }
      : { ...record, attempts: { ...record.attempts, [entry![0]]: { ...entry![1], binding: selection } } },
    { tag: "RouteBound", ...selection });
    return undefined;
  }

  fault(access: RunAccess): string | undefined { return access.cell.fault; }

  isAwaiting(access: RunAccess): boolean {
    return Object.values(access.cell.record?.attempts ?? {}).some(inFlight);
  }

  activeAttempt(access: RunAccess, name: unknown): WorkerAttempt | undefined {
    return Object.values(access.cell.record?.attempts ?? {}).reverse().find(attempt =>
      attempt.name === name || (attempt.sessionId !== undefined && attempt.sessionId === name));
  }

  ownsSlot(access: RunAccess | undefined, target: string): boolean {
    const slot = target.split("/").slice(0, 2).join("/");
    return access?.cell.record?.ownedSlot === slot && access.state.tag !== "Idle";
  }

  hasForeignSlot(access: RunAccess | undefined, workspace: string, target: string): boolean {
    const slot = target.split("/").slice(0, 2).join("/");
    if (!STRICT_KEBAB_SLOT_PATTERN.test(slot)) return false;
    const journal = access?.cell.journal ?? new RunJournal(workspace, "unaffiliated-tool-caller");
    return journal.slotOwnership(slot) === "foreign";
  }

  onStart(info: ChildStart): void {
    if (!info.local) return;
    const child = this.ctx.get("agents")?.get(info.id);
    if (!child) return;
    const access = this.access(child);
    if (!access || access.root.id !== info.parentSessionId || access.isRoot) return;
    const record = access.cell.record;
    if (!record || access.cell.fault) return;
    const manager = this.ctx.get("subagents");
    let name: string | undefined;
    try { name = manager?.namesOf(child).self; } catch { return; }
    const entry = Object.entries(record.attempts).find(([, a]) => a.status === "reserved" && a.name === name
      && (a.sessionId === undefined || a.sessionId === info.id));
    if (!entry) return;
    const [attemptId, attempt] = entry;
    access.cell.recovering.delete(attemptId);
    this.lifecycle(access.cell, {
      ...record,
      attempts: {
        ...record.attempts,
        [attemptId]: {
          name: attempt.name,
          nodeId: attempt.nodeId,
          role: attempt.role,
          ...(attempt.phaseKey !== undefined ? { phaseKey: attempt.phaseKey } : {}),
          ...(attempt.binding !== undefined ? { binding: attempt.binding } : {}),
          ...(attempt.systemRole !== undefined ? { systemRole: attempt.systemRole } : {}),
          ...(attempt.codeRevision !== undefined ? { codeRevision: attempt.codeRevision } : {}),
          ...(attempt.invalidated !== undefined ? { invalidated: attempt.invalidated } : {}),
          status: "running",
          sessionId: info.id as SessionId,
          activationId: info.runId,
        },
      },
    }, { tag: "WorkerStarted", attemptId, nodeId: attempt.nodeId, name: attempt.name });
  }

  onEnd(info: ChildEnd): void {
    const cells = this.runs.get(info.parentSessionId);
    for (const cell of cells?.values() ?? []) {
      const record = cell.record;
      if (!record || cell.fault) continue;
      const entry = Object.entries(record.attempts).find(([, a]) => a.status === "running" && a.sessionId === info.id
        && (a.activationId === undefined || a.activationId === info.runId));
      if (entry) {
        const closing = parseClosingResult(info.stopReason, info.lastAssistantMessage, entry[1].role);
        this.settle(cell, record, entry, info.stopReason, closing);
      }
    }
  }

  async execute(access: RunAccess, value: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    const { cell, workspace } = access;
    if (!access.isRoot) deny("Only the workflow's root coordinator can use workflow_transition.");
    if (!isRecord(value) || typeof value.tag !== "string") deny("Missing workflow transition tag.");
    const { tag } = value;
    if (tag === "GetRun") {
      if (cell.fault) {
        try {
          cell.record = cell.journal.load();
          cell.recovering.clear();
          for (const [id, attempt] of Object.entries(cell.record?.attempts ?? {})) if (inFlight(attempt)) cell.recovering.add(id);
          delete cell.fault;
        } catch (error) {
          cell.fault = `Cannot load workflow journal: ${errorText(error)}`;
          deny(cell.fault);
        }
      }
      await this.reconcile(access, signal);
      const current = cell.record;
      if (current?.state.tag === "Idle") this.release(cell, current);
      return this.view(cell);
    }
    if (cell.fault) deny(cell.fault);
    if (tag === "ReadGraph") {
      const limit = value.limit ?? 12;
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 30) deny("Graph limit must be 1–30.");
      const rec = cell.record;
      const fbpGraph = formatRunGraphFbp({ runId: rec?.state.tag === "Idle" ? null : (rec?.runId ?? null), state: rec?.state ?? IDLE, ...(rec?.pipelinePlan ? { pipelinePlan: rec.pipelinePlan } : {}), ...(rec?.handoff ? { handoffFile: rec.handoff.fileName } : {}), attempts: rec?.attempts ?? {}, ...(rec ? { currentPhase: phaseKey(rec) } : {}) });
      return { ...this.view(cell, false), fbpGraph, events: cell.journal.readEvents(limit) };
    }
    this.assertHostStageAllows(tag);
    const record = cell.record;
    const state = record?.state ?? IDLE;
    const starting = state.tag === "Idle" && (tag === "StartPipeline" || tag === "StartImplUnit" || tag === "StartMigration");
    if (starting && value.runId !== undefined) deny("A new run does not accept a stale runId.");
    const preview = state.tag === "Idle" && tag === "ReadHandoff" && value.runId === undefined;
    if (!starting && !preview && (record === undefined || state.tag === "Idle" || value.runId !== record.runId)) {
      deny("No active owned run or wrong runId; use GetRun.");
    }
    if (state.tag === "Halted" && tag !== "Reset" && tag !== "ReadHandoff") deny("Run is halted; inspect it or explicitly reset it.");
    signal.throwIfAborted();

    if (tag === "ReadHandoff") {
      const slot = preview ? textField(value.slotDir, "slotDir") : record?.ownedSlot;
      if (!slot || (value.slotDir !== undefined && value.slotDir !== slot)) deny("Invalid handoff slot.");
      if (this.hasForeignSlot(access, workspace, slot)) deny("Another coordinator owns this workflow slot.");
      const { plan, fileName, digest } = inspectHandoff(cell, slot, value.fileName);
      if (!preview && record?.handoff?.fileName === fileName && record.handoff.digest !== digest) deny("The accepted handoff changed during execution.");
      if (value.unitId !== undefined) {
        const unit = plan.units.find(u => u.id === value.unitId);
        if (!unit) deny("Unknown implementation unit in handoff.");
        return { fileName, unit };
      }
      const { sequence, summary } = plan.metadata;
      const offset = value.offset ?? 0;
      const limit = value.limit ?? 24;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0
        || typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 30) deny("Invalid handoff index page.");
      return {
        fileName,
        metadata: { sequence, summary },
        totalUnits: plan.units.length,
        units: plan.units.slice(offset, offset + limit).map(u => ({ id: u.id, ...(u.slug ? { slug: u.slug } : {}), ...(u.waveGroup !== undefined ? { waveGroup: u.waveGroup } : {}), dependsOn: u.dependsOn, requiredGates: u.requiredGates })),
      };
    }
    if (tag === "RetryRejectedResearch") {
      if (!record || state.tag !== "Pipeline") deny("Research rejection retry is available only before REFS is declared.");
      if (Object.values(record.attempts).some(inFlight)) deny("Drain the active band before retrying rejected research.");
      const nodeId = textField(value.nodeId, "nodeId", 64);
      const rejectionAttemptId = textField(value.rejectionAttemptId, "rejectionAttemptId");
      const decision = retryRejectedResearchDecision(record.pipelinePlan, state.wave, record.attempts, phaseKey(record), nodeId, rejectionAttemptId);
      if (!decision.ok) deny(decision.error.message);
      const invalidSet = new Set(decision.value.invalidatedAttemptIds);
      const attempts = Object.fromEntries(Object.entries(record.attempts).map(([id, a]) => [id, invalidSet.has(id) ? { ...a, invalidated: true } : a]));
      this.publish(cell, { ...record, attempts, pipelinePlan: decision.value.pipelinePlan }, { tag, nodeId, rejectionAttemptId });
      return this.view(cell, false);
    }
    if (tag === "ConfigureBand" || tag === "CompleteBand") {
      if (!record || state.tag !== "Pipeline") deny("Band declarations require an active pipeline.");
      if (Object.values(record.attempts).some(inFlight)) deny("Drain workers before declaring or completing a band.");
      const plan = record.pipelinePlan ?? {};
      if (tag === "ConfigureBand") {
        if (state.verificationTier === "fv_fuzz" && value.band === "FVi" && Array.isArray(value.nodes) && value.nodes.length === 0) deny("Verification tier 'fv_fuzz' requires non-empty FVi formal verification nodes.");
        const rawNodes = Array.isArray(value.nodes) ? value.nodes : [];
        const planNodes = rawNodes.map(n => isRecord(n) ? { nodeId: n.nodeId, role: n.role, dependsOn: n.dependsOn } : n);
        const configured = configureBandResult(plan, state.wave, { ...value, nodes: planNodes });
        if (!configured.ok) deny(configured.error.message);
        const toPrepare = rawNodes.filter((n): n is Record<string, unknown> => isRecord(n) && n.writeScope !== undefined);
        toPrepare.forEach(n => workerScope(n.writeScope));
        this.publish(cell, { ...record, pipelinePlan: configured.value }, { tag, band: value.band });
        if (toPrepare.length > 0) return { ...this.view(cell, false), prepared: toPrepare.map(n => this.prepare(cell, cell.record!, { tag: "PrepareWorker", nodeId: n.nodeId, role: n.role, writeScope: n.writeScope })) };
      } else {
        const band = value.band as BandName;
        const completed = completeBandDecision(plan, state.wave, band, record.attempts, phaseKey(record), record.pipelineRevision ?? 0);
        if (!completed.ok) deny(completed.error.message);
        if (band === "REVIEW") verifyReusedArtifacts(workspace, record);
        this.publish(cell, { ...record, pipelinePlan: completed.value }, { tag, band });
      }
      return this.view(cell, false);
    }
    if (state.tag === "Pipeline" && ["AdvanceWave", "EnterWaitingSignOff", "StartImplUnit"].includes(tag)) {
      const waveCheck = checkWaveComplete(record?.pipelinePlan, state.wave);
      if (!waveCheck.ok) deny(waveCheck.error.message);
    }
    if (tag === "PrepareWorker" || tag === "PrepareRepair") {
      if (!record) deny("No active run.");
      return this.prepare(cell, record, value);
    }
    if (tag === "CancelWorker" || tag === "RecordWorkerResult" || tag === "RecordGatePass" || tag === "RecordGateFail") {
      if (!record) deny("No active run.");
      return this.recordResult(cell, record, value);
    }
    if (["RegisterWorkerScope", "UnregisterWorkerScope", "RegisterGateAttempt", "RecordPipelineFail"].includes(tag)) {
      deny("This is an internal transition. Use a worker attempt or result action.");
    }
    if (["AdvanceWave", "RewindPipeline", "EnterWaitingSignOff", "StartImplUnit", "RecordCommit", "SkipCleanUnit", "CleanupCompleted"].includes(tag)
      && record && Object.values(record.attempts).some(inFlight)) {
      deny("Resolve reserved workers or wait for running workers before changing the workflow phase.");
    }

    let next: PersistedRun = record ?? { runId: crypto.randomUUID() as RunId, state: IDLE, attempts: {} };
    if (starting && record) {
      this.release(cell, record);
      next = { runId: crypto.randomUUID() as RunId, state: IDLE, attempts: {} };
    }
    let input: PluginInput;
    let event: Record<string, unknown> = { tag };
    if (tag === "StartImplUnit") {
      const slot = starting ? textField(value.slotDir, "slotDir") : next.ownedSlot;
      if (!slot || (!starting && value.slotDir !== undefined && value.slotDir !== slot)) deny("Implementation must use the owned workflow slot.");
      if (state.tag === "Pipeline" && state.wave !== 4) deny("Pipeline implementation may start only after W4.");
      const { plan, fileName, digest } = inspectHandoff(cell, slot, value.fileName);
      const previous = next.handoff;
      const nextFile = plan.metadata.sequence < 99 && this.gitPort.entryExists(path.join(workspace, slot, `.${String(plan.metadata.sequence + 1).padStart(2, "0")}.impl`));
      const step = resolveImplUnitStep({
        previousHandoff: previous,
        stateTag: state.tag,
        currentContinuation: state.tag === "Impl" ? state.continuation : undefined,
        fileName,
        digest,
        sequence: plan.metadata.sequence,
        unitIds: plan.units.map(u => u.id),
        requestedUnitId: value.unitId,
        hasNextFile: nextFile,
      });
      if (!step.ok) deny(step.error.message);
      const { unitIndex, continuation } = step.value;
      const unit = plan.units[unitIndex]!;
      const baselineHead = this.gitHead(workspace);
      if (!previous) {
        this.assertOnlyPipelineOutputs(workspace);
      } else {
        this.assertClean(workspace);
      }
      input = checkedInput({
        tag,
        slotDir: slot,
        unitId: unit.id,
        requiredGates: unit.requiredGates,
        continuation,
        verificationTier: state.tag === "Pipeline" || state.tag === "WaitingSignOff" || state.tag === "Impl"
          ? state.verificationTier
          : value.verificationTier,
        codeWritePaths: unit.roleInputs.code.writePaths,
        testWritePaths: unit.roleInputs.tests.writePaths,
      });
      next = { ...next, ownedSlot: slot as SlotDir, handoff: { fileName, digest, unitIndex, baselineHead } };
      event = { tag, fileName, unitId: unit.id, digest, requiredGates: unit.requiredGates };
    } else {
      input = checkedInput(value);
      switch (input.tag) {
        case "StartPipeline":
          this.gitHead(workspace);
          this.assertClean(workspace);
          next = { ...next, ownedSlot: input.slotDir };
          event = { tag, slotDir: input.slotDir };
          break;
        case "StartMigration": {
          const migrationBaselineHead = this.gitHead(workspace);
          this.assertClean(workspace);
          next = { ...next, ownedSlot: input.slotDir, migrationBaselineHead };
          event = { tag, slotDir: input.slotDir };
          break;
        }
        case "SkipCleanUnit": {
          if (!next.handoff || this.gitHead(workspace) !== next.handoff.baselineHead) deny("A no-op may not change HEAD.");
          if (!implementationReady(next, true)) deny("Finish current revision code, repairs and test workers before proving a clean unit.");
          if (Object.values(next.attempts).some(a => a.phaseKey === phaseKey(next) && VALID_GATES.has(a.role))) {
            deny("Decide a clean skip before starting gates; it cannot override a gate round.");
          }
          this.assertClean(workspace);
          event = { tag, unitId: input.unitId };
          break;
        }
        case "RecordCommit": {
          const baseline = state.tag === "Migration" ? next.migrationBaselineHead : next.handoff?.baselineHead;
          if (baseline === undefined) deny("No Git baseline is recorded for this commit.");
          const commitSha = this.verifyCommit(workspace, baseline);
          event = { tag, unitId: state.tag === "Impl" ? state.activeUnit : "migration", commitSha };
          break;
        }
        case "AdvanceWave": event = { tag, wave: input.wave }; break;
        case "RewindPipeline": {
          const revision = next.pipelineRevision ?? 0;
          const decision = rewindPipelineDecision(next.pipelinePlan ?? {}, input.wave, input.affectedNodeIds,
            next.attempts, revision, id => artifactCurrent(workspace, next.attempts[id]));
          if (!decision.ok) deny(decision.error.message);
          next = { ...next, pipelineRevision: revision + 1, pipelinePlan: decision.value };
          event = { ...input };
          break;
        }
        case "Reset":
        case "Halt": {
          const outcome = input.tag === "Reset" ? "workflow-reset" : "workflow-halted";
          const attempts = Object.fromEntries(Object.entries(next.attempts).map(([id, a]) => {
            if (!inFlight(a)) return [id, a];
            const { activationId: _act, ...rest } = a as WorkerAttempt & { activationId?: string };
            return [id, { ...rest, status: "cancelled" as const, outcome }];
          }));
          next = { ...next, attempts };
          event = input.tag === "Halt" ? { tag, reason: input.reason } : { tag };
          break;
        }
        case "CleanupCompleted": {
          if (!next.ownedSlot) deny("No owned slot to clean up.");
          const slotPath = path.join(workspace, next.ownedSlot);
          if (this.preserveDesignCache && state.tag === "Impl" && !this.gitPort.entryExists(slotPath)) {
            deny("Design cache preservation requires the original slot to remain.");
          }
          const target = cleanupTarget(next.ownedSlot, this.preserveDesignCache);
          if (this.gitPort.entryExists(path.join(workspace, target))) deny(`Remove only '${target}' before recording cleanup.`);
          break;
        }
      }
    }
    const stepped = transition(state, input, { worktreeStage: this.worktreeStage });
    next = { ...next, state: stepped.state };
    const claimEffects = stepped.effects.filter((fx): fx is Extract<PluginEffect, { tag: "ClaimSlot" }> => fx.tag === "ClaimSlot");
    let claimedSlot: SlotDir | undefined;
    for (const fx of claimEffects) {
      this.expectIgnored(workspace, fx.slotDir);
      if (cell.journal.claimSlot(fx.slotDir)) claimedSlot = fx.slotDir;
    }
    try { this.publish(cell, next, event); }
    catch (error) {
      if (claimedSlot) {
        try {
          const disk = cell.journal.load();
          if (!disk || disk.state.tag === "Idle") cell.journal.releaseSlot(claimedSlot);
        } catch { /* Leave ownership intact if durable publication cannot be ruled out. */ }
      }
      throw error;
    }
    this.dispatchPostEffects(cell, next, stepped.effects);
    return this.view(cell, false);
  }

  private cell(rootId: string, workspace: string): RunCell {
    const existingPaths = this.runs.get(rootId);
    if (existingPaths?.has(workspace)) return existingPaths.get(workspace)!;
    if (!existingPaths) evictIdleRuns(this.runs);
    const paths = existingPaths ?? new Map<string, RunCell>();
    this.runs.set(rootId, paths);
    const journal = new RunJournal(workspace, rootId);
    const cell: RunCell = { rootId, journal, workspace, record: undefined, recovering: new Set() };
    try {
      cell.record = journal.load();
      for (const [id, attempt] of Object.entries(cell.record?.attempts ?? {})) if (inFlight(attempt)) cell.recovering.add(id);
    } catch (error) { cell.fault = `Cannot load workflow journal: ${errorText(error)}`; }
    paths.set(workspace, cell);
    return cell;
  }

  private prepare(cell: RunCell, record: PersistedRun, value: Record<string, unknown>): Record<string, unknown> {
    let state = record.state;
    if (!scopeState(state)) deny("The run is not accepting workers.");
    if (state.tag === "Impl" && state.unitOutcome.tag !== "Active") deny("The unit is already terminal.");
    const warm = value.tag === "PrepareRepair";
    const priorId = warm ? textField(value.attemptId, "attemptId") : undefined;
    const previous = priorId ? Object.hasOwn(record.attempts, priorId) && record.attempts[priorId] : undefined;
    const role = warm ? "Ui.repair.code" : textField(value.role, "role") as WorkerRole;
    if (!VALID_ROLES.has(role) || !roleAllowed(state, role)) deny("Worker role is not admissible in the active phase.");
    const scope = workerScope(value.writeScope);
    if (warm && (state.tag !== "Impl" || !previous || previous.status !== "settled" || !previous.sessionId
      || (previous.role !== "Ui.code" && previous.role !== "Ui.repair.code")
      || previous.phaseKey !== phaseKey(record))) {
      deny("Warm repair requires a settled code worker for the current unit.");
    }
    if (warm && state.tag === "Impl" && state.lastFailedGate === "GATE_SEC") deny("Security gate failures require a fresh Ui.repair.sec worker; warm PrepareRepair is forbidden after GATE_SEC failure.");
    if (state.tag === "Migration" && scope.tag !== "ReadOnly") deny("Migration gates are read-only.");
    if (state.tag === "Impl") {
      const gatesStarted = Object.keys(state.gateAttempts).length > 0;
      if (!VALID_GATES.has(role) && gatesStarted) deny("Do not change a unit after its gate round starts. A failed gate opens a new epoch for repair.");
      if (VALID_GATES.has(role) && (!implementationReady(record, true)
        || Object.values(record.attempts).some(a => inFlight(a) && !VALID_GATES.has(a.role)))) {
        deny("Finish and record the code and test workers and drain repairs before preparing gates.");
      }
      validateUnitScope(cell, record, role, scope);
    }
    const nodeId = warm && previous ? previous.nodeId : textField(value.nodeId, "nodeId", 64);
    if (!NODE_ID_PATTERN.test(nodeId) || (state.tag === "Impl" && !nodeId.startsWith(`${state.activeUnit}.`))) {
      deny("Invalid logical node ID; implementation nodes must start with the current unit ID and a dot.");
    }
    if (state.tag === "Pipeline") {
      const band = BAND_ORDER.find(b => !record.pipelinePlan?.[b]?.completed);
      const declared = band && record.pipelinePlan?.[band];
      const node = declared?.nodes.find(n => n.nodeId === nodeId && n.role === role);
      if (!band || !declared || !node) deny("Prepare only nodes in the first incomplete declared band.");
      const latest = Object.values(record.attempts).findLast(a => a.nodeId === nodeId);
      if (declared.reusedNodeIds?.includes(nodeId) || dispatchBlocked(band, node, latest, phaseKey(record))) {
        deny("This node already settled. Record any pending result or use the explicit retry/rewind protocol.");
      }
    }
    if (state.tag === "Impl" && !VALID_GATES.has(role)) {
      const activeNonGates = Object.values(record.attempts).filter(
        a => a.phaseKey === phaseKey(record) && inFlight(a) && !VALID_GATES.has(a.role)
      );
      const parallelCodeAndTests =
        (role === "Ui.code" && activeNonGates.every(a => a.role === "Ui.tests")) ||
        (role === "Ui.tests" && activeNonGates.every(a => a.role === "Ui.code"));
      if (activeNonGates.length > 0 && !parallelCodeAndTests) {
        deny("Only Ui.code and Ui.tests may run in parallel; serialize repairs and same-role revisions.");
      }
    }
    if (Object.values(record.attempts).some(a => a.nodeId === nodeId && inFlight(a))) deny("A worker is already outstanding for that node.");
    const attemptId = crypto.randomUUID();
    const name = warm && previous ? previous.name : `w-${nodeId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 12)}-${attemptId.replace(/-/g, "").slice(0, 16)}`;
    state = transition(state, { tag: "RegisterWorkerScope", sessionId: name as SessionId, role, writeScope: scope }, { worktreeStage: this.worktreeStage }).state;
    if (VALID_GATES.has(role)) {
      if (state.tag !== "Impl" && state.tag !== "Migration") deny("Gates are not allowed in this phase.");
      state = transition(state, checkedInput({ tag: "RegisterGateAttempt", gate: role, attemptId, unitId: value.unitId, epoch: value.epoch }), { worktreeStage: this.worktreeStage }).state;
    }
    const codeRevision = (record.codeRevision ?? 0) + (state.tag === "Impl" && (role === "Ui.code" || role.startsWith("Ui.repair.")) ? 1 : 0);
    const attempt: WorkerAttempt = {
      role,
      name,
      nodeId: nodeId as NodeId,
      phaseKey: phaseKey(record),
      status: "reserved",
      codeRevision,
      systemRole: warm && previous ? previous.systemRole ?? previous.role : role,
      ...(warm && previous && previous.sessionId ? { sessionId: previous.sessionId, ...(previous.binding ? { binding: previous.binding } : {}) } : {}),
    };
    let attempts = { ...record.attempts, [attemptId]: attempt };
    if (role === "GATE_BEH" && state.tag === "Impl") resetObservedTraces(cell.workspace);
    if (warm && priorId) {
      const old = attempts[priorId]!;
      if (old.status === "settled") {
        const { sessionId: _id, ...historic } = old;
        attempts = { ...attempts, [priorId]: historic };
      }
    }
    this.publish(cell, { ...record, state, attempts, codeRevision }, {
      tag: String(value.tag), attemptId, nodeId, name, role,
      ...(priorId ? { resumedFrom: priorId } : {}),
      ...(VALID_GATES.has(role) ? { unitId: value.unitId, epoch: value.epoch } : {}),
    });
    return { attemptId, nodeId, name, role };
  }

  private recordResult(cell: RunCell, record: PersistedRun, value: Record<string, unknown>): Record<string, unknown> {
    const attemptId = textField(value.attemptId, "attemptId");
    const attempt = Object.hasOwn(record.attempts, attemptId) && record.attempts[attemptId];
    if (!attempt || attempt.phaseKey !== phaseKey(record)) deny("Worker attempt is not part of the active phase.");
    let state = record.state;
    const event: Record<string, unknown> = { tag: value.tag, attemptId, nodeId: attempt.nodeId, role: attempt.role };
    let updated: WorkerAttempt;
    let codeRevision = record.codeRevision;
    if (value.tag === "CancelWorker") {
      if (attempt.status !== "reserved") deny("Only a reservation that has not started can be cancelled.");
      const reason = textField(value.reason, "reason");
      if (scopeState(state)) state = transition(state, { tag: "UnregisterWorkerScope", sessionId: attempt.name as SessionId }, { worktreeStage: this.worktreeStage }).state;
      if (state.tag === "Impl" && (attempt.role === "Ui.code" || attempt.role.startsWith("Ui.repair."))
        && attempt.codeRevision === codeRevision && (codeRevision ?? 0) > 0) {
        codeRevision = codeRevision! - 1;
      }
      if ((state.tag === "Impl" || state.tag === "Migration") && VALID_GATES.has(attempt.role)
        && state.gateAttempts[attempt.role as GateName] === attemptId) {
        const gateAttempts = { ...state.gateAttempts };
        delete gateAttempts[attempt.role as GateName];
        state = { ...state, gateAttempts };
      }
      updated = { ...attempt, status: "cancelled", outcome: "admission-cancelled" };
      event.reason = reason;
    } else {
      if (attempt.status !== "settled" || attempt.result !== undefined) deny("Worker result is not ready or was already recorded.");
      if (value.tag === "RecordWorkerResult") {
        if (VALID_GATES.has(attempt.role)) deny("Gate results require the gate identity and epoch.");
        const status = value.status;
        if (status !== "done" && status !== "evolved" && status !== "failed") deny("Invalid worker status.");
        if (status !== "failed" && attempt.outcome !== "completed") deny("An abnormal worker stop cannot be recorded as successful.");
        if (status !== "failed" && attempt.structuredStatus !== status) deny("Worker success requires the child's matching structured execution status.");
        const artifactDigest = status !== "failed" && validateRecordedArtifact(cell.workspace, attempt.role, attempt.outputFile, attempt.contentVerdict);
        let failSig: string | undefined;
        if (status === "failed") {
          const reason = textField(value.reason, "reason");
          const prefix = `${attempt.role}:`;
          failSig = reason.startsWith(prefix) ? reason : `${prefix}${reason}`;
          if (state.tag === "Pipeline") state = transition(state, { tag: "RecordPipelineFail", errorSig: failSig }, { worktreeStage: this.worktreeStage }).state;
          event.reason = reason;
        }
        updated = { ...attempt, result: status, ...(failSig ? { errorSig: failSig } : {}), ...(artifactDigest ? { artifactDigest } : {}) };
        event.status = status;
      } else {
        const input = checkedInput(value);
        if (input.tag !== "RecordGatePass" && input.tag !== "RecordGateFail") deny("Invalid result tag.");
        if (attempt.role !== input.gate) deny("Gate result does not match the registered worker role.");
        if (input.tag === "RecordGatePass" && attempt.verdict !== "PASS") deny("The child's verified closing verdict was not PASS.");
        if (input.tag === "RecordGatePass" && input.gate === "GATE_BEH" && state.tag === "Impl" && record.handoff && record.ownedSlot) {
          const activeUnit = state.activeUnit;
          const verdict = verifyObservedTraces(cell.workspace, inspectHandoff(cell, record.ownedSlot, record.handoff.fileName).plan.units.find(u => u.id === activeUnit)?.protocolTraces);
          if (!verdict.ok) deny(`Host trace check failed; record RecordGateFail with errorSig '${verdict.error}'. Route: code wrong -> Ui.repair.code (trace unchanged); design wrong -> RewindPipeline(wave 2).`);
        }
        state = transition(state, input, { worktreeStage: this.worktreeStage }).state;
        updated = { ...attempt, result: input.tag === "RecordGatePass" ? "done" : "failed", ...(input.tag === "RecordGateFail" ? { errorSig: input.errorSig } : {}) };
        Object.assign(event, { unitId: input.unitId, gate: input.gate, epoch: input.epoch, ...(input.tag === "RecordGateFail" ? { reason: input.errorSig } : {}) });
      }
    }
    this.publish(cell, { ...record, state, ...(codeRevision !== undefined ? { codeRevision } : {}), attempts: { ...record.attempts, [attemptId]: updated } }, event);
    return this.view(cell, false);
  }

  private settle(cell: RunCell, record: PersistedRun, [attemptId, attempt]: [string, WorkerAttempt], outcome: string, closing: ClosingResult): void {
    let state = record.state;
    if (scopeState(state)) state = transition(state, { tag: "UnregisterWorkerScope", sessionId: attempt.name as SessionId }).state;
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
    };
    this.lifecycle(cell, { ...record, state, attempts: { ...record.attempts, [attemptId]: next } }, {
      tag: "WorkerSettled",
      attemptId,
      nodeId: attempt.nodeId,
      name: attempt.name,
      outcome,
      ...(next.verdict ? { verdict: next.verdict } : {}),
    });
  }

  private awaitWithSignal(job: Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      job.then(
        () => { signal.removeEventListener("abort", onAbort); resolve(); },
        (err) => { signal.removeEventListener("abort", onAbort); reject(err); }
      );
    });
  }

  private async reconcile(access: RunAccess, signal: AbortSignal): Promise<void> {
    const { cell } = access;
    if (cell.reconciling) {
      await this.awaitWithSignal(cell.reconciling, signal);
      return;
    }
    const before = cell.record;
    const manager = this.ctx.get("subagents");
    const hasRunning = Object.values(before?.attempts ?? {}).some(a => a.status === "running");
    if (!before || !manager?.listDescendants || (cell.recovering.size === 0 && !hasRunning)) return;
    // Decouple shared reconcile job from Caller A's signal and bound liveness with a timeout.
    const job = (async () => {
      const descendants = await manager.listDescendants!(access.root.id, AbortSignal.timeout(10_000));
      if (cell.record?.runId !== before.runId || descendants.some(row => row.kind !== "child")) return;
      for (const attemptId of Object.keys(before.attempts)) {
        const current = cell.record;
        const attempt = current?.attempts[attemptId];
        if (!current || !attempt || !inFlight(attempt)) continue;
        const child = descendants.find(row => row.kind === "child" && row.parentId === access.root.id
          && (attempt.sessionId ? row.id === attempt.sessionId : row.name === attempt.name));
        if (cell.recovering.has(attemptId) && child?.activity === "running" && attempt.status === "reserved") {
          this.publish(cell, { ...current, attempts: { ...current.attempts, [attemptId]: { ...attempt, status: "running", sessionId: child.id as SessionId } } },
            { tag: "WorkerRecovered", attemptId, nodeId: attempt.nodeId, name: attempt.name });
        } else if (attempt.status === "running" && child?.activity !== "running") {
          this.settle(cell, current, [attemptId, attempt], "no-verified-settlement", { verdict: "FAIL" });
        }
      }
    })();
    cell.reconciling = job;
    job.finally(() => { if (cell.reconciling === job) delete cell.reconciling; }).catch(() => {});
    await this.awaitWithSignal(job, signal);
  }

  private publish(cell: RunCell, record: PersistedRun, event: object): void {
    try { cell.journal.append(record, event); }
    catch (error) {
      cell.fault = `Workflow journal write failed; reload before retrying: ${errorText(error)}`;
      throw error;
    }
    cell.record = record;
    if (record.state.tag === "Idle") delete cell.readPlan;
    if (this.ctx.emit) {
      try {
        this.ctx.emit("workflow/snapshot-updated", {
          sessionId: cell.rootId,
          snapshot: buildUiSnapshot(cell, this.worktreeStage, cell.journal.headSequence()),
        });
      } catch {
        // Read-only UI observers must never interfere with host transitions.
      }
    }
  }

  private lifecycle(cell: RunCell, record: PersistedRun, event: object): void {
    try { this.publish(cell, record, event); }
    catch (error) { cell.fault = `Cannot record worker lifecycle: ${errorText(error)}`; }
  }

  private dispatchPostEffects(cell: RunCell, record: PersistedRun, effects: readonly PluginEffect[]): void {
    for (const effect of effects) {
      switch (effect.tag) {
        case "ClaimSlot":
          break; // Claimed prior to durable journal publish.
        case "ReleaseSlot":
          this.release(cell, record);
          break;
        case "CancelActiveWorkers":
        case "InvalidateGateWorkers":
          break; // Worker drain is enforced before phase/epoch transitions; effects remain explicit for audit/outbox parity.
        default:
          assertNever(effect);
      }
    }
  }

  private release(cell: RunCell, record: PersistedRun): void {
    if (record.ownedSlot && cell.journal.isCurrent()) cell.journal.releaseSlot(record.ownedSlot, { ignoreForeign: true });
  }

  private view(cell: RunCell, includeAttempts = true): Record<string, unknown> {
    return buildRunView(cell, this.worktreeStage, includeAttempts);
  }
}
