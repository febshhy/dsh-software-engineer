// StartImplUnit transition preparation helper extracted from host.ts for domain cohesion.

import path from "node:path";
import { cleanupTarget } from "./core.config.js";
import { resolveImplUnitStep, rewindPipelineDecision } from "./core.pipeline.js";
import { parseSlotDir, type PluginInput, type PluginState } from "./core.types.js";
import { evaluateSkipCleanUnitPreconditions } from "./core.workers.js";
import type { GitPort } from "./host.git.js";
import {
  checkedInput,
  currentArtifactIds,
  deny,
  implementationReady,
  inFlight,
  inspectHandoff,
  phaseKey,
  type RunCell,
  textField,
} from "./host.runtime.js";
import type { PersistedRun, WorkerAttempt } from "./store.journal.js";

export interface ImplUnitTransitionDeps {
  readonly cell: RunCell;
  readonly workspace: string;
  readonly state: PluginState;
  readonly next: PersistedRun;
  readonly value: Record<string, unknown>;
  readonly starting: boolean;
  readonly gitPort: GitPort;
  readonly gitHead: (ws: string) => string | null;
  readonly expectIgnored: (ws: string, slot: string) => void;
  readonly assertClean: (ws: string) => void;
  readonly assertOnlyPipelineOutputs: (ws: string) => void;
}

export function prepareImplUnitTransition(deps: ImplUnitTransitionDeps): {
  readonly input: PluginInput;
  readonly next: PersistedRun;
  readonly event: Record<string, unknown>;
} {
  const {
    cell,
    workspace,
    state,
    next,
    value,
    starting,
    gitPort,
    gitHead,
    expectIgnored,
    assertClean,
    assertOnlyPipelineOutputs,
  } = deps;
  const tag = "StartImplUnit";
  const slot = starting ? textField(value.slotDir, "slotDir") : next.ownedSlot;
  if (!slot || (!starting && value.slotDir !== undefined && value.slotDir !== slot)) {
    deny("Implementation must use the owned workflow slot.");
  }
  if (state.tag === "Pipeline" && state.wave !== 4) {
    deny("Pipeline implementation may start only after W4.");
  }
  const { plan, fileName, digest } = inspectHandoff(cell, slot, value.fileName);
  const previous = next.handoff;
  const nextFile =
    plan.metadata.sequence < 99
    && gitPort.entryExists(
      path.join(workspace, slot, `.${String(plan.metadata.sequence + 1).padStart(2, "0")}.impl`),
    );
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
  if (!step.ok) {
    deny(step.error.message);
  }
  const { unitIndex, continuation } = step.value;
  const unit = plan.units[unitIndex]!;
  const baselineHead = gitHead(workspace);
  if (starting) {
    expectIgnored(workspace, slot);
  }
  if (previous) {
    assertClean(workspace);
  } else {
    assertOnlyPipelineOutputs(workspace);
  }
  const input = checkedInput({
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
  return {
    input,
    next: {
      ...next,
      ownedSlot: parsedSlot.ok ? parsedSlot.value : deny(parsedSlot.error.message),
      handoff: { fileName, digest, unitIndex, baselineHead },
    },
    event: { tag, fileName, unitId: unit.id, digest, requiredGates: unit.requiredGates },
  };
}

export interface StandardTransitionDeps {
  readonly workspace: string;
  readonly state: PluginState;
  readonly next: PersistedRun;
  readonly value: Record<string, unknown>;
  readonly tag: string;
  readonly preserveDesignCache: boolean;
  readonly gitPort: GitPort;
  readonly gitHead: (ws: string) => string | null;
  readonly expectIgnored: (ws: string, slot: string) => void;
  readonly assertClean: (ws: string) => void;
  readonly verifyCommit: (ws: string, baseline: string | null) => string;
}

export function prepareStandardTransition(deps: StandardTransitionDeps): {
  readonly input: PluginInput;
  readonly next: PersistedRun;
  readonly event: Record<string, unknown>;
} {
  const {
    workspace,
    state,
    value,
    tag,
    preserveDesignCache,
    gitPort,
    gitHead,
    expectIgnored,
    assertClean,
    verifyCommit,
  } = deps;
  let next = deps.next;
  let event: Record<string, unknown> = { tag };
  const input = checkedInput(value);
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
      if (!next.handoff || gitHead(workspace) !== next.handoff.baselineHead) {
        deny("A no-op may not change HEAD.");
      }
      const cleanCheck = evaluateSkipCleanUnitPreconditions(
        implementationReady(next, true),
        next.attempts,
        phaseKey(next),
      );
      if (!cleanCheck.ok) {
        deny(cleanCheck.error);
      }
      assertClean(workspace);
      event = { tag, unitId: input.unitId };
      break;
    }
    case "RecordCommit": {
      const baseline =
        state.tag === "Migration" ? next.migrationBaselineHead : next.handoff?.baselineHead;
      if (baseline === undefined) {
        deny("No Git baseline is recorded for this commit.");
      }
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
        currentArtifactIds(workspace, next.attempts),
      );
      if (!decision.ok) {
        deny(decision.error.message);
      }
      next = { ...next, pipelineRevision: revision + 1, pipelinePlan: decision.value };
      event = { ...input };
      break;
    }
    case "Reset":
    case "Halt": {
      const outcome = input.tag === "Reset" ? "workflow-reset" : "workflow-halted";
      const attempts = Object.fromEntries(
        Object.entries(next.attempts).map(([id, a]) => {
          if (!inFlight(a)) {
            return [id, a];
          }
          const { activationId: _act, ...rest } = a as WorkerAttempt & {
            activationId?: string;
          };
          return [id, { ...rest, status: "cancelled" as const, outcome }];
        }),
      );
      next = { ...next, attempts };
      event = input.tag === "Halt" ? { tag, reason: input.reason } : { tag };
      break;
    }
    case "CleanupCompleted": {
      if (!next.ownedSlot) {
        deny("No owned slot to clean up.");
      }
      const slotPath = path.join(workspace, next.ownedSlot);
      if (preserveDesignCache && state.tag === "Impl" && !gitPort.entryExists(slotPath)) {
        deny("Design cache preservation requires the original slot to remain.");
      }
      const target = cleanupTarget(next.ownedSlot, preserveDesignCache);
      if (gitPort.entryExists(path.join(workspace, target))) {
        deny(`Remove only '${target}' before recording cleanup.`);
      }
      break;
    }
  }
  return { input, next, event };
}
