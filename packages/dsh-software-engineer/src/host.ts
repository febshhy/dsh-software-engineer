import path from "node:path";
import { checkResumeStage, checkWorktreeStage, cleanupTarget } from "./core.config.js";
import { formatRunGraphFbp } from "./core.graph.js";
import { evaluateSkipCleanUnitPreconditions } from "./core.workers.js";
import {
  type BandName,
  checkWaveComplete,
  completeBandDecision,
  configureBandResult,
  parseClosingResult,
  resolveImplUnitStep,
  retryRejectedResearchDecision,
  rewindPipelineDecision,
} from "./core.pipeline.js";
import {
  assertNever,
  DEFAULT_WORKTREE_STAGE,
  infraError,
  type ParseError,
  type PluginEffect,
  type PluginInput,
  parseRunId,
  parseSessionId,
  parseSlotDir,
  type Result,
  WorkflowInfraError,
  WorkflowParseError,
  type WorktreeStage,
} from "./core.types.js";
import type { AgentLike, CordisContext } from "./host.types.js";
import { DEFAULT_GIT_PORT, DEFAULT_ID_PORT, type GitPort, type IdPort } from "./host.git.js";
import {
  buildRunView,
  buildUiSnapshot,
  type ChildEnd,
  type ChildStart,
  checkedInput,
  currentArtifactIds,
  deny,
  errorText,
  evictIdleRuns,
  IDLE,
  implementationReady,
  inFlight,
  inspectHandoff,
  isDelegated,
  isRecord,
  phaseKey,
  type RunAccess,
  type RunCell,
  readHandoffSlice,
  sanitizeResumedRun,
  textField,
  transition,
  verifyReusedArtifacts,
  workerScope,
  workspaceOf,
} from "./host.runtime.js";
import { createHostWorkerOps } from "./host.workers.js";
import {
  appendRunJournal,
  findLatestRunForSlot,
  listResumableSlots,
  loadRunJournal,
  openRunJournal,
  type PersistedRun,
  recordSlotJournalLink,
  type RouteBinding,
  readRunJournalEvents,
  type WorkerAttempt,
} from "./store.journal.js";

function must<T>(res: Result<T, ParseError>): T {
  if (!res.ok) throw new WorkflowParseError(res.error);
  return res.value;
}

export interface WorkflowHost {
  access(agent: AgentLike | undefined): RunAccess | undefined;
  bindRoute(access: RunAccess, requested: RouteBinding): string | undefined;
  fault(access: RunAccess): string | undefined;
  isAwaiting(access: RunAccess): boolean;
  activeAttempt(access: RunAccess, name: unknown): WorkerAttempt | undefined;
  ownsSlot(access: RunAccess | undefined, target: string): boolean;
  onStart(info: ChildStart): void;
  onEnd(info: ChildEnd): void;
  execute(access: RunAccess, value: unknown, signal: AbortSignal): Promise<Record<string, unknown>>;
}

export function createWorkflowHost(
  ctx: CordisContext,
  worktreeStage: WorktreeStage = DEFAULT_WORKTREE_STAGE,
  gitPort: GitPort = DEFAULT_GIT_PORT,
  preserveDesignCache = false,
  idPort: IdPort = DEFAULT_ID_PORT
): WorkflowHost {
  const runs = new Map<string, Map<string, RunCell>>();

  function gitHead(workspace: string): string | null {
    const root = gitPort.realpath(gitPort.exec(workspace, "rev-parse", "--show-toplevel").trim());
    if (root !== workspace) deny("The workflow must run at the Git worktree root.");
    const commits = gitPort.exec(workspace, "for-each-ref", "--format=%(refname)", "refs/heads/").trim();
    try {
      return gitPort.exec(workspace, "rev-parse", "--verify", "HEAD").trim();
    } catch (error) {
      const symbolic = gitPort.exec(workspace, "symbolic-ref", "-q", "HEAD").trim();
      if (symbolic.startsWith("refs/heads/") && !commits.split("\n").includes(symbolic)) return null;
      throw error;
    }
  }

  function assertClean(workspace: string): void {
    if (
      gitPort.exec(workspace, "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none", "-z") !==
      ""
    ) {
      deny("The Git worktree and index are not clean (including untracked files).");
    }
  }

  function verifyCommit(workspace: string, baseline: string | null): string {
    const head = gitHead(workspace);
    if (head === null || head === baseline) deny("No Git commit was made for this unit.");
    const parents = gitPort.exec(workspace, "show", "-s", "--format=%P", head).trim();
    if (parents !== (baseline ?? "")) deny("Expected exactly one non-merge commit on the unit baseline.");
    assertClean(workspace);
    return head;
  }

  function expectIgnored(workspace: string, slot: string): void {
    for (const probe of [".wave/.dsh-workflows/probe", `${slot}/.01.impl`]) {
      try {
        gitPort.exec(workspace, "check-ignore", "-q", "--", probe);
      } catch (error) {
        throw new WorkflowInfraError(
          infraError(
            "IO_FAILED",
            "Configure Git to ignore .wave/ before starting a workflow (e.g. add '.wave/' to .git/info/exclude or a committed .gitignore).",
            error
          )
        );
      }
    }
  }

  function assertOnlyPipelineOutputs(workspace: string): void {
    const allowed = ["benchmarks/", "fitness/", "provness/", "adr/"];
    const entries = gitPort
      .exec(
        workspace,
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
        "--ignore-submodules=none",
        "--no-renames",
        "-z"
      )
      .split("\0")
      .filter(Boolean);
    if (
      entries.some(
        (entry) => !allowed.some((prefix) => entry.slice(3).startsWith(prefix)) || /[DU]/.test(entry.slice(0, 2))
      )
    ) {
      deny("Only generated harness, proof, and ADR files may be dirty at the first pipeline handoff.");
    }
  }

  function assertHostStageAllows(tag: string): void {
    const denied = checkWorktreeStage(worktreeStage, tag);
    if (denied !== null) deny(denied.message);
  }

  function access(agent: AgentLike | undefined): RunAccess | undefined {
    if (!agent) return undefined;
    let root: AgentLike;
    const manager = ctx.get("subagents");
    try {
      root = manager?.rootOf?.(agent) ?? agent;
    } catch {
      if (isDelegated(ctx, agent)) return undefined;
      root = agent;
    }
    if (root === agent && isDelegated(ctx, agent)) return undefined;
    const workspace = workspaceOf(ctx, root, gitPort);
    const runCell = getOrLoadCell(root.id, workspace);
    const record = runCell.record;
    const attempt =
      root === agent || record === undefined
        ? undefined
        : Object.values(record.attempts).findLast((item) => item.sessionId === agent.id);
    return {
      root,
      workspace,
      cell: runCell,
      isRoot: root === agent,
      ...(attempt && { attempt }),
      state: record?.state ?? IDLE,
    };
  }

  function bindRoute(access: RunAccess, requested: RouteBinding): string | undefined {
    const selection: RouteBinding = {
      provider: requested.provider,
      model: requested.model,
      ...(requested.reasoningEffort !== undefined ? { reasoningEffort: requested.reasoningEffort } : {}),
    };
    const record = access.cell.record;
    if (!record || record.state.tag === "Idle") return undefined;
    if (!selection.provider || !selection.model) return "An exact provider and model are required.";
    const entry = access.isRoot
      ? undefined
      : Object.entries(record.attempts).find(([, a]) => a.sessionId === access.attempt?.sessionId && inFlight(a));
    if (!access.isRoot && !entry) return "No active worker reservation for route binding.";
    const prior = access.isRoot ? record.coordinatorRoute : entry![1].binding;
    if (prior) {
      return prior.provider === selection.provider &&
        prior.model === selection.model &&
        prior.reasoningEffort === selection.reasoningEffort
        ? undefined
        : "The active workflow route is pinned; provider, model and reasoning effort cannot change.";
    }
    // Only GetRun is admitted during a fault; let it reload before the first route write.
    if (access.isRoot && access.cell.fault) return undefined;
    publish(
      access.cell,
      access.isRoot
        ? { ...record, coordinatorRoute: selection }
        : { ...record, attempts: { ...record.attempts, [entry![0]]: { ...entry![1], binding: selection } } },
      { tag: "RouteBound", ...selection }
    );
    return undefined;
  }

  function fault(access: RunAccess): string | undefined {
    return access.cell.fault;
  }

  function isAwaiting(access: RunAccess): boolean {
    return Object.values(access.cell.record?.attempts ?? {}).some(inFlight);
  }

  function activeAttempt(access: RunAccess, name: unknown): WorkerAttempt | undefined {
    return Object.values(access.cell.record?.attempts ?? {})
      .reverse()
      .find((attempt) => attempt.name === name || (attempt.sessionId !== undefined && attempt.sessionId === name));
  }

  function ownsSlot(access: RunAccess | undefined, target: string): boolean {
    const slot = target.split("/").slice(0, 2).join("/");
    return access?.cell.record?.ownedSlot === slot && access.state.tag !== "Idle";
  }

  function onStart(info: ChildStart): void {
    if (!info.local) return;
    const child = ctx.get("agents")?.get(info.id);
    if (!child) return;
    const runAccess = access(child);
    if (!runAccess || runAccess.root.id !== info.parentSessionId || runAccess.isRoot) return;
    const record = runAccess.cell.record;
    if (!record || runAccess.cell.fault) return;
    const manager = ctx.get("subagents");
    let name: string | undefined;
    try {
      name = manager?.namesOf(child).self;
    } catch {
      return;
    }
    const entry = Object.entries(record.attempts).find(
      ([, a]) => a.status === "reserved" && a.name === name && (a.sessionId === undefined || a.sessionId === info.id)
    );
    if (!entry) return;
    const [attemptId, attempt] = entry;
    runAccess.cell.recovering.delete(attemptId);
    lifecycle(
      runAccess.cell,
      {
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
            sessionId: must(parseSessionId(info.id)),
            activationId: info.runId,
          },
        },
      },
      { tag: "WorkerStarted", attemptId, nodeId: attempt.nodeId, name: attempt.name }
    );
  }

  function onEnd(info: ChildEnd): void {
    const cells = runs.get(info.parentSessionId);
    for (const cell of cells?.values() ?? []) {
      const record = cell.record;
      if (!record || cell.fault) continue;
      const entry = Object.entries(record.attempts).find(
        ([, a]) =>
          a.status === "running" &&
          a.sessionId === info.id &&
          (a.activationId === undefined || a.activationId === info.runId)
      );
      if (entry) {
        const closing = parseClosingResult(info.stopReason, info.lastAssistantMessage, entry[1].role);
        settle(cell, record, entry, info.stopReason, closing);
      }
    }
  }

  const queryTraits: Readonly<
    Record<
      string,
      (access: RunAccess, value: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>
    >
  > = {
    GetRun: async (access, _value, signal) => {
      const { cell } = access;
      if (cell.fault) {
        try {
          const loaded = loadRunJournal(cell.journal);
          cell.record = loaded.record;
          cell.sequence = loaded.sequence;
          cell.recovering.clear();
          for (const [id, attempt] of Object.entries(cell.record?.attempts ?? {}))
            if (inFlight(attempt)) cell.recovering.add(id);
          delete cell.fault;
        } catch (error) {
          cell.fault = `Cannot load workflow journal: ${errorText(error)}`;
          throw new WorkflowInfraError(infraError("IO_FAILED", cell.fault, error));
        }
      }
      await reconcile(access, signal);
      const snapshot = view(cell);
      if (!cell.record || cell.record.state.tag === "Idle") {
        const resumableSlots = listResumableSlots(access.workspace).filter(
          (slot) => checkResumeStage(worktreeStage, slot.stateTag) === null
        );
        if (resumableSlots.length > 0) return { ...snapshot, resumableSlots };
      }
      return snapshot;
    },
    ReadGraph: async (access, value) => {
      const { cell } = access;
      if (cell.fault) deny(cell.fault);
      const limit = value.limit ?? 12;
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 30)
        deny("Graph limit must be 1–30.");
      const rec = cell.record;
      const fbpGraph = formatRunGraphFbp({
        runId: rec?.state.tag === "Idle" ? null : (rec?.runId ?? null),
        state: rec?.state ?? IDLE,
        ...(rec?.pipelinePlan ? { pipelinePlan: rec.pipelinePlan } : {}),
        ...(rec?.handoff ? { handoffFile: rec.handoff.fileName } : {}),
        attempts: rec?.attempts ?? {},
        ...(rec ? { currentPhase: phaseKey(rec) } : {}),
      });
      return { ...view(cell, false), fbpGraph, events: readRunJournalEvents(cell.journal, limit) };
    },
  };

  async function execute(access: RunAccess, value: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    const { cell, workspace } = access;
    if (!access.isRoot) deny("Only the workflow's root coordinator can use workflow_transition.");
    if (!isRecord(value) || typeof value.tag !== "string") deny("Missing workflow transition tag.");
    const { tag } = value;
    const queryTrait = Object.hasOwn(queryTraits, tag) ? queryTraits[tag] : undefined;
    if (queryTrait) return queryTrait(access, value, signal);
    if (cell.fault) deny(cell.fault);
    assertHostStageAllows(tag);
    const record = cell.record;
    const state = record?.state ?? IDLE;
    const starting =
      state.tag === "Idle" &&
      (tag === "StartPipeline" || tag === "StartImplUnit" || tag === "StartMigration" || tag === "ResumeRun");
    if (starting && value.runId !== undefined) deny("A new run does not accept a stale runId.");
    const preview = state.tag === "Idle" && tag === "ReadHandoff" && value.runId === undefined;
    if (!starting && !preview && (record === undefined || state.tag === "Idle" || value.runId !== record.runId)) {
      deny("No active owned run or wrong runId; use GetRun.");
    }
    if (state.tag === "Halted" && tag !== "Reset" && tag !== "ReadHandoff")
      deny("Run is halted; inspect it or explicitly reset it.");
    signal.throwIfAborted();

    const specialTagHandlers: Readonly<Record<string, () => Record<string, unknown>>> = {
      ResumeRun: function handleResumeRun() {
        if (state.tag !== "Idle") deny("ResumeRun requires an Idle session; reset or finish the active run first.");
        const parsedSlot = parseSlotDir(textField(value.slotDir, "slotDir"));
        if (!parsedSlot.ok) deny(parsedSlot.error.message);
        const slot = parsedSlot.value;
        const found = findLatestRunForSlot(workspace, slot);
        if (!found) deny(`No active resumable run found for '${slot}'.`);
        const stageDenied = checkResumeStage(worktreeStage, found.record.state.tag);
        if (stageDenied) deny(stageDenied.message);
        expectIgnored(workspace, slot);
        publish(cell, sanitizeResumedRun(found.record), {
          tag: "ResumeRun",
          slotDir: slot,
          fromScope: found.sourceScope,
        });
        return view(cell);
      },
      ReadHandoff: function handleReadHandoff() {
        return readHandoffSlice(cell, record, preview, value);
      },
      RetryRejectedResearch: function handleRetryRejectedResearch() {
        if (!record || state.tag !== "Pipeline")
          deny("Research rejection retry is available only before REFS is declared.");
        if (Object.values(record.attempts).some(inFlight))
          deny("Drain the active band before retrying rejected research.");
        const nodeId = textField(value.nodeId, "nodeId", 64);
        const rejectionAttemptId = textField(value.rejectionAttemptId, "rejectionAttemptId");
        const decision = retryRejectedResearchDecision(
          record.pipelinePlan,
          state.wave,
          record.attempts,
          phaseKey(record),
          nodeId,
          rejectionAttemptId
        );
        if (!decision.ok) deny(decision.error.message);
        const invalidSet = new Set(decision.value.invalidatedAttemptIds);
        const attempts = Object.fromEntries(
          Object.entries(record.attempts).map(([id, a]) => [id, invalidSet.has(id) ? { ...a, invalidated: true } : a])
        );
        publish(
          cell,
          { ...record, attempts, pipelinePlan: decision.value.pipelinePlan },
          { tag, nodeId, rejectionAttemptId }
        );
        return view(cell, false);
      },
      ConfigureBand: function handleConfigureBand() {
        if (!record || state.tag !== "Pipeline") deny("Band declarations require an active pipeline.");
        if (Object.values(record.attempts).some(inFlight)) deny("Drain workers before declaring or completing a band.");
        const plan = record.pipelinePlan ?? {};
        const rawNodes = Array.isArray(value.nodes) ? value.nodes : [];
        const planNodes = rawNodes.map((n) =>
          isRecord(n) ? { nodeId: n.nodeId, role: n.role, dependsOn: n.dependsOn } : n
        );
        const configured = configureBandResult(
          plan,
          state.wave,
          { ...value, nodes: planNodes },
          state.verificationTier
        );
        if (!configured.ok) deny(configured.error.message);
        const toPrepare = rawNodes.filter(
          (n): n is Record<string, unknown> => isRecord(n) && n.writeScope !== undefined
        );
        toPrepare.forEach((n) => workerScope(n.writeScope));
        publish(cell, { ...record, pipelinePlan: configured.value }, { tag, band: value.band });
        if (toPrepare.length > 0)
          return {
            ...view(cell, false),
            prepared: toPrepare.map((n) =>
              prepare(cell, cell.record!, {
                tag: "PrepareWorker",
                nodeId: n.nodeId,
                role: n.role,
                writeScope: n.writeScope,
              })
            ),
          };
        return view(cell, false);
      },
      CompleteBand: function handleCompleteBand() {
        if (!record || state.tag !== "Pipeline") deny("Band declarations require an active pipeline.");
        if (Object.values(record.attempts).some(inFlight)) deny("Drain workers before declaring or completing a band.");
        const plan = record.pipelinePlan ?? {};
        const band = value.band as BandName;
        const completed = completeBandDecision(
          plan,
          state.wave,
          band,
          record.attempts,
          phaseKey(record),
          record.pipelineRevision ?? 0
        );
        if (!completed.ok) deny(completed.error.message);
        if (band === "REVIEW") verifyReusedArtifacts(workspace, record);
        publish(cell, { ...record, pipelinePlan: completed.value }, { tag, band });
        return view(cell, false);
      },
    };
    const specialHandler = Object.hasOwn(specialTagHandlers, tag) ? specialTagHandlers[tag] : undefined;
    if (specialHandler) return specialHandler();
    if (state.tag === "Pipeline" && ["AdvanceWave", "EnterWaitingSignOff", "StartImplUnit"].includes(tag)) {
      const waveCheck = checkWaveComplete(record?.pipelinePlan, state.wave);
      if (!waveCheck.ok) deny(waveCheck.error.message);
    }
    if (tag === "PrepareWorker" || tag === "PrepareRepair") {
      if (!record) deny("No active run.");
      return prepare(cell, record, value);
    }
    if (
      tag === "CancelWorker" ||
      tag === "RecordWorkerResult" ||
      tag === "RecordGatePass" ||
      tag === "RecordGateFail"
    ) {
      if (!record) deny("No active run.");
      return recordResult(cell, record, value);
    }
    if (["RegisterWorkerScope", "UnregisterWorkerScope", "RegisterGateAttempt", "RecordPipelineFail"].includes(tag)) {
      deny("This is an internal transition. Use a worker attempt or result action.");
    }
    if (
      [
        "AdvanceWave",
        "RewindPipeline",
        "EnterWaitingSignOff",
        "StartImplUnit",
        "RecordCommit",
        "SkipCleanUnit",
        "CleanupCompleted",
      ].includes(tag) &&
      record &&
      Object.values(record.attempts).some(inFlight)
    ) {
      deny("Resolve reserved workers or wait for running workers before changing the workflow phase.");
    }

    let next: PersistedRun = record ?? { runId: must(parseRunId(idPort.nextId())), state: IDLE, attempts: {} };
    if (starting && record) {
      next = { runId: must(parseRunId(idPort.nextId())), state: IDLE, attempts: {} };
    }
    let input: PluginInput;
    let event: Record<string, unknown> = { tag };
    if (tag === "StartImplUnit") {
      const slot = starting ? textField(value.slotDir, "slotDir") : next.ownedSlot;
      if (!slot || (!starting && value.slotDir !== undefined && value.slotDir !== slot))
        deny("Implementation must use the owned workflow slot.");
      if (state.tag === "Pipeline" && state.wave !== 4) deny("Pipeline implementation may start only after W4.");
      const { plan, fileName, digest } = inspectHandoff(cell, slot, value.fileName);
      const previous = next.handoff;
      const nextFile =
        plan.metadata.sequence < 99 &&
        gitPort.entryExists(path.join(workspace, slot, `.${String(plan.metadata.sequence + 1).padStart(2, "0")}.impl`));
      const step = resolveImplUnitStep({
        previousHandoff: previous,
        stateTag: state.tag,
        currentContinuation: state.tag === "Impl" ? state.continuation : undefined,
        fileName,
        digest,
        sequence: plan.metadata.sequence,
        unitIds: plan.units.map((u) => u.id),
        requestedUnitId: value.unitId,
        hasNextFile: nextFile,
      });
      if (!step.ok) deny(step.error.message);
      const { unitIndex, continuation } = step.value;
      const unit = plan.units[unitIndex]!;
      const baselineHead = gitHead(workspace);
      if (starting) expectIgnored(workspace, slot);
      if (!previous) {
        assertOnlyPipelineOutputs(workspace);
      } else {
        assertClean(workspace);
      }
      input = checkedInput({
        tag,
        slotDir: slot,
        unitId: unit.id,
        requiredGates: unit.requiredGates,
        continuation,
        verificationTier:
          state.tag === "Pipeline" || state.tag === "WaitingSignOff" || state.tag === "Impl"
            ? state.verificationTier
            : value.verificationTier,
        codeWritePaths: unit.roleInputs.code.writePaths,
        testWritePaths: unit.roleInputs.tests.writePaths,
      });
      const parsedSlot = parseSlotDir(slot);
      next = {
        ...next,
        ownedSlot: parsedSlot.ok ? parsedSlot.value : deny(parsedSlot.error.message),
        handoff: { fileName, digest, unitIndex, baselineHead },
      };
      event = { tag, fileName, unitId: unit.id, digest, requiredGates: unit.requiredGates };
    } else {
      input = checkedInput(value);
      switch (input.tag) {
        case "StartPipeline":
          gitHead(workspace);
          expectIgnored(workspace, input.slotDir);
          assertClean(workspace);
          next = { ...next, ownedSlot: input.slotDir };
          event = { tag, slotDir: input.slotDir };
          break;
        case "StartMigration": {
          const migrationBaselineHead = gitHead(workspace);
          expectIgnored(workspace, input.slotDir);
          assertClean(workspace);
          next = { ...next, ownedSlot: input.slotDir, migrationBaselineHead };
          event = { tag, slotDir: input.slotDir };
          break;
        }
        case "SkipCleanUnit": {
          if (!next.handoff || gitHead(workspace) !== next.handoff.baselineHead) deny("A no-op may not change HEAD.");
          const cleanCheck = evaluateSkipCleanUnitPreconditions(
            implementationReady(next, true),
            next.attempts,
            phaseKey(next)
          );
          if (!cleanCheck.ok) deny(cleanCheck.error);
          assertClean(workspace);
          event = { tag, unitId: input.unitId };
          break;
        }
        case "RecordCommit": {
          const baseline = state.tag === "Migration" ? next.migrationBaselineHead : next.handoff?.baselineHead;
          if (baseline === undefined) deny("No Git baseline is recorded for this commit.");
          const commitSha = verifyCommit(workspace, baseline);
          event = { tag, unitId: state.tag === "Impl" ? state.activeUnit : "migration", commitSha };
          break;
        }
        case "AdvanceWave":
          event = { tag, wave: input.wave };
          break;
        case "RewindPipeline": {
          const revision = next.pipelineRevision ?? 0;
          const decision = rewindPipelineDecision(
            next.pipelinePlan ?? {},
            input.wave,
            input.affectedNodeIds,
            next.attempts,
            revision,
            currentArtifactIds(workspace, next.attempts)
          );
          if (!decision.ok) deny(decision.error.message);
          next = { ...next, pipelineRevision: revision + 1, pipelinePlan: decision.value };
          event = { ...input };
          break;
        }
        case "Reset":
        case "Halt": {
          const outcome = input.tag === "Reset" ? "workflow-reset" : "workflow-halted";
          const attempts = Object.fromEntries(
            Object.entries(next.attempts).map(([id, a]) => {
              if (!inFlight(a)) return [id, a];
              const { activationId: _act, ...rest } = a as WorkerAttempt & { activationId?: string };
              return [id, { ...rest, status: "cancelled" as const, outcome }];
            })
          );
          next = { ...next, attempts };
          event = input.tag === "Halt" ? { tag, reason: input.reason } : { tag };
          break;
        }
        case "CleanupCompleted": {
          if (!next.ownedSlot) deny("No owned slot to clean up.");
          const slotPath = path.join(workspace, next.ownedSlot);
          if (preserveDesignCache && state.tag === "Impl" && !gitPort.entryExists(slotPath)) {
            deny("Design cache preservation requires the original slot to remain.");
          }
          const target = cleanupTarget(next.ownedSlot, preserveDesignCache);
          if (gitPort.entryExists(path.join(workspace, target)))
            deny(`Remove only '${target}' before recording cleanup.`);
          break;
        }
      }
    }
    const stepped = transition(state, input, { worktreeStage: worktreeStage });
    next = { ...next, state: stepped.state };
    for (const fx of stepped.effects) {
      if (fx.tag === "ClaimSlot") expectIgnored(workspace, fx.slotDir);
    }
    publish(cell, next, event);
    dispatchPostEffects(cell, stepped.effects);
    return view(cell, false);
  }

  function getOrLoadCell(rootId: string, workspace: string): RunCell {
    const existingPaths = runs.get(rootId);
    if (existingPaths?.has(workspace)) return existingPaths.get(workspace)!;
    if (!existingPaths) evictIdleRuns(runs);
    const paths = existingPaths ?? new Map<string, RunCell>();
    runs.set(rootId, paths);
    const journal = openRunJournal(workspace, rootId);
    const cell: RunCell = { rootId, journal, workspace, sequence: undefined, record: undefined, recovering: new Set() };
    try {
      const loaded = loadRunJournal(journal);
      cell.record = loaded.record;
      cell.sequence = loaded.sequence;
      for (const [id, attempt] of Object.entries(cell.record?.attempts ?? {}))
        if (inFlight(attempt)) cell.recovering.add(id);
    } catch (error) {
      cell.fault = `Cannot load workflow journal: ${errorText(error)}`;
    }
    paths.set(workspace, cell);
    return cell;
  }

  const { prepare, recordResult, settle, reconcile } = createHostWorkerOps({
    ctx,
    worktreeStage,
    idPort,
    publish,
    lifecycle,
    view,
  });

  function publish(cell: RunCell, record: PersistedRun, event: object): void {
    const previousSlot = cell.record?.ownedSlot;
    for (let attempt = 0; ; attempt += 1) {
      try {
        cell.sequence = appendRunJournal(cell.journal, cell.sequence, record, event);
        break;
      } catch (error) {
        const isConcurrent = error instanceof Error && error.name === "ConcurrentAppend";
        if (isConcurrent && attempt < 2) {
          const loaded = loadRunJournal(cell.journal);
          if (loaded.record?.runId === cell.record?.runId && loaded.sequence === (cell.sequence ?? 0)) continue;
        }
        cell.fault = `Workflow journal write failed; reload before retrying: ${errorText(error)}`;
        throw error;
      }
    }
    const slotToLink = record.ownedSlot ?? previousSlot;
    if (slotToLink) {
      try {
        recordSlotJournalLink(cell.journal, slotToLink, record);
      } catch {
        // Slot pointer is a secondary index; never fail a committed journal frame.
      }
    }
    cell.record = record;
    if (record.state.tag === "Idle") delete cell.readPlan;
    if (ctx.emit) {
      try {
        ctx.emit("workflow/snapshot-updated", {
          sessionId: cell.rootId,
          snapshot: buildUiSnapshot(cell, worktreeStage, cell.sequence ?? 0),
        });
      } catch {
        // Read-only UI observers must never interfere with host transitions.
      }
    }
  }

  function lifecycle(cell: RunCell, record: PersistedRun, event: object): void {
    try {
      publish(cell, record, event);
    } catch (error) {
      cell.fault = `Cannot record worker lifecycle: ${errorText(error)}`;
    }
  }

  function dispatchPostEffects(cell: RunCell, effects: readonly PluginEffect[]): void {
    for (const effect of effects) {
      switch (effect.tag) {
        case "ClaimSlot":
          break; // Slot gitignore is verified before publish.
        case "ReleaseSlot":
          delete cell.readPlan;
          break;
        case "CancelActiveWorkers":
        case "InvalidateGateWorkers":
          break; // Worker drain and gate epoch invalidation are enforced in state/journal before publish.
        default:
          assertNever(effect);
      }
    }
  }

  function view(cell: RunCell, includeAttempts = true): Record<string, unknown> {
    return buildRunView(cell, worktreeStage, includeAttempts);
  }

  return { access, bindRoute, fault, isAwaiting, activeAttempt, ownsSlot, onStart, onEnd, execute };
}
