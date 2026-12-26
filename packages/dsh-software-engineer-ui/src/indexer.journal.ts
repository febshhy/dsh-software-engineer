import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { isGateName, isRecord, parseSnapshot, type WorkflowUiSnapshot } from "./core.js";
import { parseGateObserveMetrics, type UiTimelineEvent } from "./extract.js";

const MAX_JOURNAL_FRAME_BYTES = 1024 * 1024;
const MIGRATION_UNIT_ID = "MIGRATION";
const MIGRATION_GATES = ["GATE_BEH", "GATE_SEC"] as const;
const BAND_WAVE_ORDER: readonly (readonly [string, number])[] = [
  ["Ci", 0],
  ["RCi", 0],
  ["REFS", 0],
  ["RSi", 0],
  ["DESIGN_CORE", 1],
  ["FVi", 2],
  ["APP_DESIGN", 2],
  ["Si", 2],
  ["HARNESS", 2],
  ["AFVi", 3],
  ["Pi", 3],
  ["REVIEW", 3],
  ["ADR_WRITER", 4],
  ["IMPL_PROMPT", 4],
];

function asStringArray(v: unknown): readonly string[] {
  return Array.isArray(v) ? v.filter((item): item is string => typeof item === "string") : [];
}

function isSafeDir(rootReal: string, fullPath: string): boolean {
  try {
    const stat = fs.lstatSync(fullPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return false;
    }
    const real = fs.realpathSync(fullPath);
    return real === rootReal || real.startsWith(`${rootReal}${path.sep}`);
  } catch {
    return false;
  }
}

function statSafeRegularFile(
  rootReal: string,
  fullPath: string,
):
  | { readonly safe: true; readonly mtimeMs: number; readonly size: number }
  | { readonly safe: false } {
  try {
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { safe: false };
    }
    const real = fs.realpathSync(fullPath);
    if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) {
      return { safe: false };
    }
    return { safe: true, mtimeMs: Math.floor(stat.mtimeMs), size: stat.size };
  } catch {
    return { safe: false };
  }
}

export function parseVerifiedJournalFrame(raw: string): Record<string, unknown> | null {
  const nl = raw.indexOf("\n");
  if (nl <= 0) {
    return null;
  }
  const header = raw.slice(0, nl).split(" ");
  if (header.length !== 2 || header[0] !== "v1") {
    return null;
  }
  const data = raw.slice(nl + 1);
  if (createHash("sha256").update(data, "utf8").digest("hex") !== header[1]) {
    return null;
  }
  try {
    const frame = JSON.parse(data) as unknown;
    return isRecord(frame) ? frame : null;
  } catch {
    return null;
  }
}

async function isSafeDirAsync(rootReal: string, fullPath: string): Promise<boolean> {
  try {
    const stat = await fsp.lstat(fullPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return false;
    }
    const real = await fsp.realpath(fullPath);
    return real === rootReal || real.startsWith(`${rootReal}${path.sep}`);
  } catch {
    return false;
  }
}

async function statSafeRegularFileAsync(
  rootReal: string,
  fullPath: string,
): Promise<
  | { readonly safe: true; readonly mtimeMs: number; readonly size: number }
  | { readonly safe: false }
> {
  try {
    const stat = await fsp.lstat(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { safe: false };
    }
    const real = await fsp.realpath(fullPath);
    if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) {
      return { safe: false };
    }
    return { safe: true, mtimeMs: Math.floor(stat.mtimeMs), size: stat.size };
  } catch {
    return { safe: false };
  }
}

interface VerifiedJournalFrame {
  readonly frame: Record<string, unknown>;
  readonly mtimeMs: number;
}

function classifyTimelineKind(tag: string): UiTimelineEvent["kind"] {
  if (tag === "RewindToWave") {
    return "rewind";
  }
  if (tag.includes("Gate")) {
    return "gate";
  }
  if (tag.includes("SignOff")) {
    return "signoff";
  }
  if (tag.includes("Commit")) {
    return "commit";
  }
  if (tag.includes("Wave") || tag.includes("Band")) {
    return "wave";
  }
  return "attempt";
}

function projectJournalFrameToSnapshot(
  frame: Record<string, unknown>,
  priorFrames: readonly VerifiedJournalFrame[],
): WorkflowUiSnapshot | null {
  if (typeof frame.sequence !== "number" || !isRecord(frame.record)) {
    return null;
  }
  const rec = frame.record;
  const st = isRecord(rec.state) ? rec.state : null;
  if (!st || typeof st.tag !== "string") {
    return null;
  }
  const currentRunId = typeof rec.runId === "string" ? rec.runId : null;
  let lastSignOffRewindAtMs: number | undefined;
  const timeline: UiTimelineEvent[] = [];
  const rawTimeline: { readonly ev: UiTimelineEvent; readonly mtimeMs: number }[] = [];
  if (currentRunId !== null) {
    for (const prior of priorFrames) {
      if (!isRecord(prior.frame.record)) {
        continue;
      }
      if (prior.frame.record.runId !== currentRunId) {
        break;
      }
      const ev = isRecord(prior.frame.event) ? prior.frame.event : undefined;
      const evTag = typeof ev?.tag === "string" ? ev.tag : undefined;
      if (evTag === "RewindToWave" && lastSignOffRewindAtMs === undefined) {
        lastSignOffRewindAtMs = prior.mtimeMs;
      }
      if (evTag && typeof prior.frame.sequence === "number") {
        const kind = classifyTimelineKind(evTag);
        const evWave = typeof ev?.wave === "number" ? ev.wave : undefined;
        rawTimeline.push({
          mtimeMs: prior.mtimeMs,
          ev: {
            seq: prior.frame.sequence,
            label: evTag,
            kind,
            ...(evWave !== undefined ? { wave: evWave } : {}),
          },
        });
      }
    }
    rawTimeline.reverse();
    for (let i = 0; i < rawTimeline.length; i++) {
      const cur = rawTimeline[i]!;
      const prev = i > 0 ? rawTimeline[i - 1]! : undefined;
      const delta = prev ? Math.max(0, cur.mtimeMs - prev.mtimeMs) : undefined;
      timeline.push({
        ...cur.ev,
        ...(delta !== undefined && delta > 0 ? { durationMs: delta } : {}),
      });
    }
  }
  const plan = isRecord(rec.pipelinePlan) ? rec.pipelinePlan : undefined;
  const bands = BAND_WAVE_ORDER.flatMap(([band, wave]) => {
    const entry = plan && isRecord(plan[band]) ? plan[band] : null;
    if (!entry) {
      return [];
    }
    const nodes = Array.isArray(entry.nodes)
      ? entry.nodes
          .filter(isRecord)
          .map((n) => n.nodeId)
          .filter((id): id is string => typeof id === "string")
      : [];
    return [
      {
        band,
        wave,
        completed: entry.completed === true,
        nodeIds: nodes,
        ...(typeof entry.skipReason === "string" ? { skipReason: entry.skipReason } : {}),
      },
    ];
  });
  const scopesMap = isRecord(st.workerScopes) ? st.workerScopes : {};

  function formatJournalWriteScope(ws: Record<string, unknown> | undefined): string | undefined {
    if (!ws) {
      return undefined;
    }
    return ws.tag === "ReadOnly" ? "read-only" : asStringArray(ws.prefixes).join(", ");
  }

  const attemptsObj = isRecord(rec.attempts) ? rec.attempts : {};
  const attempts = Object.entries(attemptsObj).flatMap(function mapAttemptEntry([attemptId, v]) {
    if (!isRecord(v) || typeof v.nodeId !== "string" || typeof v.role !== "string") {
      return [];
    }
    const binding = isRecord(v.binding) ? v.binding : undefined;
    const settled = v.status === "settled";
    const active = v.status === "running" || v.status === "reserved";
    const wsEntry =
      active && typeof v.name === "string" && isRecord(scopesMap[v.name])
        ? (scopesMap[v.name] as Record<string, unknown>)
        : undefined;
    const ws = wsEntry && isRecord(wsEntry.writeScope) ? wsEntry.writeScope : undefined;
    const writeScope = formatJournalWriteScope(ws);
    return [
      {
        attemptId,
        name: typeof v.name === "string" ? v.name : v.nodeId,
        nodeId: v.nodeId,
        role: v.role,
        status: typeof v.status === "string" ? v.status : "settled",
        ...(settled && typeof v.verdict === "string" ? { verdict: v.verdict } : {}),
        ...(settled && typeof v.result === "string" ? { result: v.result } : {}),
        ...(settled && typeof v.contentVerdict === "string"
          ? { contentVerdict: v.contentVerdict }
          : {}),
        ...(binding && typeof binding.provider === "string" ? { provider: binding.provider } : {}),
        ...(binding && typeof binding.model === "string" ? { model: binding.model } : {}),
        ...(binding && typeof binding.reasoningEffort === "string"
          ? { effort: binding.reasoningEffort }
          : {}),
        ...(settled && typeof v.outputFile === "string" ? { outputFile: v.outputFile } : {}),
        ...(settled && typeof v.summary === "string" ? { summary: v.summary } : {}),
        ...(v.invalidated === true ? { invalidated: true } : {}),
        ...(writeScope ? { writeScope } : {}),
      },
    ];
  });
  const activeScopes = Object.entries(attemptsObj)
    .filter(([, v]) => isRecord(v) && (v.status === "running" || v.status === "reserved"))
    .map(([attemptId, v]) => {
      const a = v as Record<string, unknown>;
      const wsEntry =
        typeof a.name === "string" && isRecord(scopesMap[a.name])
          ? (scopesMap[a.name] as Record<string, unknown>)
          : undefined;
      const ws = wsEntry && isRecord(wsEntry.writeScope) ? wsEntry.writeScope : undefined;
      const fallbackScope = typeof a.nodeId === "string" ? a.nodeId : attemptId;
      const scopeText = formatJournalWriteScope(ws) ?? fallbackScope;
      return {
        sessionId: typeof a.sessionId === "string" ? a.sessionId : attemptId,
        role: typeof a.role === "string" ? a.role : "worker",
        scope: scopeText,
      };
    });
  const handoff = isRecord(rec.handoff) ? rec.handoff : undefined;
  const unitOutcome =
    st.tag === "Impl" && isRecord(st.unitOutcome) && typeof st.unitOutcome.tag === "string"
      ? st.unitOutcome.tag
      : undefined;
  const verificationTier =
    typeof st.verificationTier === "string" ? st.verificationTier : undefined;
  const lastRewind =
    st.tag === "Pipeline"
    && isRecord(st.lastRewind)
    && typeof st.lastRewind.wave === "number"
    && typeof st.lastRewind.reason === "string"
      ? { wave: st.lastRewind.wave, reason: st.lastRewind.reason }
      : undefined;
  const continuation =
    st.tag === "Impl" && typeof st.continuation === "string" ? st.continuation : undefined;
  const unitStatuses =
    st.tag === "Impl" && typeof st.activeUnit === "string" && unitOutcome
      ? { [st.activeUnit]: unitOutcome }
      : undefined;
  const gateMetrics = parseGateObserveMetrics(attempts);
  const runId = st.tag !== "Idle" && typeof rec.runId === "string" ? rec.runId : null;
  let unitFields: Record<string, unknown> = {};
  if (st.tag === "Impl" && typeof st.activeUnit === "string") {
    unitFields = {
      unitId: st.activeUnit,
      ...(unitOutcome ? { unitOutcome } : {}),
      ...(continuation ? { continuation } : {}),
      ...(unitStatuses ? { unitStatuses } : {}),
    };
  } else if (st.tag === "Migration") {
    unitFields = { unitId: MIGRATION_UNIT_ID };
  }
  let requiredGates: unknown = [];
  if (st.tag === "Impl") {
    requiredGates = st.requiredGates;
  } else if (st.tag === "Migration") {
    requiredGates = MIGRATION_GATES;
  }
  const parsed = parseSnapshot({
    schemaVersion: 1,
    sequence: frame.sequence,
    runId,
    stateTag: st.tag,
    worktreeStage: "all",
    ...(verificationTier ? { verificationTier } : {}),
    ...(typeof st.slotDir === "string" ? { slotDir: st.slotDir } : {}),
    ...(st.tag === "Pipeline" && typeof st.wave === "number"
      ? { wave: st.wave, ...(lastRewind ? { lastRewind } : {}) }
      : {}),
    ...(st.tag === "WaitingSignOff" && typeof st.afterWave === "number"
      ? { afterWave: st.afterWave }
      : {}),
    ...unitFields,
    ...(handoff && typeof handoff.fileName === "string" ? { handoffFile: handoff.fileName } : {}),
    ...(handoff && typeof handoff.unitIndex === "number"
      ? { handoffUnitIndex: handoff.unitIndex }
      : {}),
    ...(typeof st.gateEpoch === "number" ? { epoch: st.gateEpoch } : {}),
    requiredGates,
    passedGates: st.tag === "Impl" || st.tag === "Migration" ? st.passedGates : [],
    ...(st.tag === "Halted" && typeof st.reason === "string" ? { haltReason: st.reason } : {}),
    ...(lastSignOffRewindAtMs !== undefined ? { lastSignOffRewindAtMs } : {}),
    bands,
    attempts,
    handoffUnits: [],
    artifacts: [],
    activeScopes,
    failureSummary: {
      consecutiveFailureCount:
        typeof st.consecutiveFailureCount === "number" ? st.consecutiveFailureCount : 0,
      lastErrorSig: typeof st.lastErrorSig === "string" ? st.lastErrorSig : null,
      ...(st.tag === "Impl" && isGateName(st.lastFailedGate)
        ? { lastFailedGate: st.lastFailedGate }
        : {}),
    },
    ...(timeline.length > 0 ? { timeline } : {}),
    ...(gateMetrics.length > 0 ? { gateMetrics } : {}),
  });
  return parsed.ok ? parsed.value : null;
}

/** Strictly read-only cold-start hydration from RunJournal frames (SHA-256 verified). */
export function hydrateSnapshotFromJournalReadOnly(
  workspace: string,
  sessionId: string,
): WorkflowUiSnapshot | null {
  try {
    const rootReal = fs.realpathSync.native(workspace);
    const scope = createHash("sha256")
      .update(JSON.stringify([rootReal, sessionId]))
      .digest("hex");
    const journalDir = path.join(rootReal, ".wave", ".dsh-workflows", scope);
    if (!isSafeDir(rootReal, journalDir)) {
      return null;
    }

    function readVerifiedFrame(fileName: string): VerifiedJournalFrame | null {
      const full = path.join(journalDir, fileName);
      const info = statSafeRegularFile(rootReal, full);
      if (!info.safe || info.size > MAX_JOURNAL_FRAME_BYTES) {
        return null;
      }
      const frame = parseVerifiedJournalFrame(fs.readFileSync(full, "utf8"));
      return frame ? { frame, mtimeMs: info.mtimeMs } : null;
    }

    const frames = fs
      .readdirSync(journalDir)
      .filter((f) => /^\d{16}\.frame$/.test(f))
      .sort();

    function collectPriorFrames(startIdx: number, runId: string): VerifiedJournalFrame[] {
      const collected: VerifiedJournalFrame[] = [];
      const floor = Math.max(0, startIdx - 31);
      for (let j = startIdx - 1; j >= floor; j -= 1) {
        const prior = readVerifiedFrame(frames[j]!);
        if (!prior) {
          continue;
        }
        collected.push(prior);
        if (isRecord(prior.frame.record) && prior.frame.record.runId !== runId) {
          break;
        }
      }
      return collected;
    }

    for (let i = frames.length - 1; i >= 0; i -= 1) {
      const verified = readVerifiedFrame(frames[i]!);
      if (!verified) {
        continue;
      }
      const currentRunId =
        isRecord(verified.frame.record) && typeof verified.frame.record.runId === "string"
          ? verified.frame.record.runId
          : null;
      const priorFrames: VerifiedJournalFrame[] = [
        verified,
        ...(currentRunId !== null ? collectPriorFrames(i, currentRunId) : []),
      ];
      const snapshot = projectJournalFrameToSnapshot(verified.frame, priorFrames);
      if (snapshot) {
        return snapshot;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Async read-only cold-start hydration from RunJournal frames (non-blocking fs/promises). */
export async function hydrateSnapshotFromJournalReadOnlyAsync(
  workspace: string,
  sessionId: string,
): Promise<WorkflowUiSnapshot | null> {
  try {
    const rootReal = await fsp.realpath(workspace);
    const scope = createHash("sha256")
      .update(JSON.stringify([rootReal, sessionId]))
      .digest("hex");
    const journalDir = path.join(rootReal, ".wave", ".dsh-workflows", scope);
    if (!(await isSafeDirAsync(rootReal, journalDir))) {
      return null;
    }

    async function readVerifiedFrameAsync(fileName: string): Promise<VerifiedJournalFrame | null> {
      const full = path.join(journalDir, fileName);
      const info = await statSafeRegularFileAsync(rootReal, full);
      if (!info.safe || info.size > MAX_JOURNAL_FRAME_BYTES) {
        return null;
      }
      const frame = parseVerifiedJournalFrame(await fsp.readFile(full, "utf8"));
      return frame ? { frame, mtimeMs: info.mtimeMs } : null;
    }

    const names = (await fsp.readdir(journalDir)).filter((f) => /^\d{16}\.frame$/.test(f)).sort();

    async function collectPriorFramesAsync(
      startIdx: number,
      runId: string,
    ): Promise<VerifiedJournalFrame[]> {
      const collected: VerifiedJournalFrame[] = [];
      const floor = Math.max(0, startIdx - 31);
      for (let j = startIdx - 1; j >= floor; j -= 1) {
        const prior = await readVerifiedFrameAsync(names[j]!);
        if (!prior) {
          continue;
        }
        collected.push(prior);
        if (isRecord(prior.frame.record) && prior.frame.record.runId !== runId) {
          break;
        }
      }
      return collected;
    }

    for (let i = names.length - 1; i >= 0; i -= 1) {
      const verified = await readVerifiedFrameAsync(names[i]!);
      if (!verified) {
        continue;
      }
      const currentRunId =
        isRecord(verified.frame.record) && typeof verified.frame.record.runId === "string"
          ? verified.frame.record.runId
          : null;
      const priorFrames: VerifiedJournalFrame[] = [
        verified,
        ...(currentRunId !== null ? await collectPriorFramesAsync(i, currentRunId) : []),
      ];
      const snapshot = projectJournalFrameToSnapshot(verified.frame, priorFrames);
      if (snapshot) {
        return snapshot;
      }
    }
    return null;
  } catch {
    return null;
  }
}
