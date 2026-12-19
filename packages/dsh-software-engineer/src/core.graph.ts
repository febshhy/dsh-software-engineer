import type { PipelinePlan } from "./core.pipeline.js";
import type { PluginState, WorkerRole } from "./core.types.js";

// ── Pure FBP Graph Projection & Failure-Payload Summary ─────────────────────

export const FORCED_EVOLVED_THRESHOLD = 3;
const MAX_FAILURE_PAYLOADS = 10;

export interface AttemptGraphEntry {
  readonly nodeId: string;
  readonly role: WorkerRole;
  readonly phaseKey?: string;
  readonly status: "reserved" | "running" | "settled" | "cancelled";
  readonly outcome?: string;
  readonly verdict?: "PASS" | "FAIL";
  readonly result?: "done" | "evolved" | "failed";
  readonly contentVerdict?: string;
  readonly errorSig?: string;
  readonly invalidated?: boolean;
}

export interface FailurePayloadEntry {
  readonly attemptId: string;
  readonly nodeId: string;
  readonly role: WorkerRole;
  readonly errorSig: string;
  readonly phaseKey?: string;
}

export interface FailureSummary {
  readonly consecutiveFailureCount: number;
  readonly lastErrorSig: string | null;
  readonly forcedEvolvedEligible: boolean;
  readonly failurePayloads: readonly FailurePayloadEntry[];
}

export function summarizeFailures(
  state: PluginState,
  attempts: Readonly<Record<string, AttemptGraphEntry>>,
  currentPhase?: string
): FailureSummary {
  const consecutiveFailureCount =
    state.tag === "Pipeline" || state.tag === "Impl" ? (state.consecutiveFailureCount ?? 0) : 0;
  const lastErrorSig = state.tag === "Pipeline" || state.tag === "Impl" ? state.lastErrorSig : null;

  const failurePayloads: FailurePayloadEntry[] = [];
  for (const [attemptId, attempt] of Object.entries(attempts)) {
    if (currentPhase !== undefined && attempt.phaseKey !== currentPhase) continue;
    if (attempt.status === "settled" && attempt.result === "failed" && attempt.errorSig) {
      failurePayloads.push({
        attemptId,
        nodeId: attempt.nodeId,
        role: attempt.role,
        errorSig: attempt.errorSig,
        ...(attempt.phaseKey !== undefined ? { phaseKey: attempt.phaseKey } : {}),
      });
    }
  }

  return {
    consecutiveFailureCount,
    lastErrorSig,
    forcedEvolvedEligible: consecutiveFailureCount >= FORCED_EVOLVED_THRESHOLD,
    failurePayloads: failurePayloads.slice(-MAX_FAILURE_PAYLOADS),
  };
}

export interface FbpGraphInput {
  readonly runId: string | null;
  readonly state: PluginState;
  readonly pipelinePlan?: PipelinePlan;
  readonly handoffFile?: string;
  readonly attempts: Readonly<Record<string, AttemptGraphEntry>>;
  readonly currentPhase?: string;
}

/** Pure deterministic FBP .state.graph-style text projection of host-owned state. */
export function formatRunGraphFbp(input: FbpGraphInput): string {
  const { runId, state, pipelinePlan, handoffFile, attempts, currentPhase } = input;
  const lines: string[] = [
    `RUN: ${runId ?? "none"} | STATE: ${state.tag}${"slotDir" in state ? ` | SLOT: ${state.slotDir}` : ""}`,
  ];

  const stateLineTraits: {
    readonly [K in PluginState["tag"]]: (state: Extract<PluginState, { tag: K }>) => readonly string[];
  } = {
    Idle: () => [],
    WaitingSignOff: () => [],
    Pipeline: (s) => {
      const out = [`WAVE: W${s.wave} | TIER: ${s.verificationTier}`];
      if (s.lastRewind) out.push(`REWIND: -> W${s.lastRewind.wave} (${s.lastRewind.reason})`);
      const bandEntries = Object.entries(pipelinePlan ?? {});
      if (bandEntries.length > 0) {
        const summary = bandEntries
          .map(([band, entry]) => {
            const mark = entry?.completed ? "done" : "open";
            const count = entry?.nodes.length ?? 0;
            return `${band}(${mark}:${count}${entry?.skipReason ? ":skipped" : ""})`;
          })
          .join(" -> ");
        out.push(`BANDS: ${summary}`);
      }
      return out;
    },
    Impl: (s) => [
      `UNIT: ${s.activeUnit} | HANDOFF: ${handoffFile ?? "none"} | OUTCOME: ${s.unitOutcome.tag} | NEXT: ${s.continuation}`,
      `GATES[epoch=${s.gateEpoch}]: passed=[${s.passedGates.join(",")}] required=[${s.requiredGates.join(",")}]`,
    ],
    Migration: (s) => [
      `MIGRATION: commit=${s.commitStatus} | GATES[epoch=${s.gateEpoch}]: passed=[${s.passedGates.join(",")}]`,
    ],
    Halted: (s) => [`HALT_REASON: ${s.reason}`],
  };

  lines.push(...(stateLineTraits[state.tag] as (s: PluginState) => readonly string[])(state));

  const phaseAttempts = Object.values(attempts)
    .filter((a) => currentPhase === undefined || a.phaseKey === currentPhase)
    .slice(-24);
  if (phaseAttempts.length > 0) {
    lines.push("NODES:");
    for (const a of phaseAttempts) {
      const verdict = a.contentVerdict ?? a.verdict ?? "-";
      const res = a.result ?? a.status;
      const inv = a.invalidated ? " [invalidated]" : "";
      const errPart = a.errorSig ? ` err="${a.errorSig}"` : "";
      lines.push(`  ${a.nodeId}(${a.role}) -> ${res} [${verdict}]${inv}${errPart}`);
    }
  }

  const failures = summarizeFailures(state, attempts, currentPhase);
  if (failures.consecutiveFailureCount > 0 || failures.failurePayloads.length > 0) {
    lines.push(
      `FAILURES: streak=${failures.consecutiveFailureCount} forcedEvolved=${failures.forcedEvolvedEligible} lastSig=${failures.lastErrorSig ?? "none"}`
    );
  }

  return lines.join("\n");
}
