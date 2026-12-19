import { idleSnapshot, registerUiRemote, type UiRemoteContext } from "./remote.js";
import {
  parseSnapshot,
  type UiHandoffSummary,
  type UiHandoffUnit,
  type WorkflowUiSnapshot,
} from "./core.js";
import {
  hydrateSnapshotFromJournalReadOnly,
  indexSlotArtifactsReadOnly,
  indexWorkspaceTasksReadOnly,
  type SlotIndexResult,
} from "./indexer.js";

export {
  hydrateSnapshotFromJournalReadOnly,
  indexSlotArtifactsReadOnly,
  indexWorkspaceTasksReadOnly,
  type SlotIndexResult,
} from "./indexer.js";

// ── Thin Read-Only Cordis Host Observer (Zero Writes, Zero Tool/Guard Hooks) ─

export interface HostCordisContext {
  get?(key: string): unknown;
  inject?(dependencies: string[], callback: (ctx: UiRemoteContext) => void): unknown;
  on(event: string, listener: (...args: unknown[]) => unknown): () => void;
  effect(fn: () => (() => void) | void): () => void;
  provide?(name: string, service: unknown): void;
}

export interface WorkflowUiObserverService {
  readonly readOnly: true;
  getLatestSnapshot(sessionId: string, workspace?: string): WorkflowUiSnapshot | null;
  subscribe(sessionId: string, listener: (snapshot: WorkflowUiSnapshot) => void): () => void;
}

export const name = "dsh-software-engineer-ui";


const INDEX_CACHE_TTL_MS = 2_000;

const MAX_OBSERVER_CACHE_ENTRIES = 256;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max = MAX_OBSERVER_CACHE_ENTRIES): void {
  if (!map.has(key) && map.size >= max) map.delete(map.keys().next().value!);
  map.set(key, value);
}

export function apply(ctx: HostCordisContext): void {
  const latestBySession = new Map<string, WorkflowUiSnapshot>();
  const lastRewindAtBySession = new Map<string, number>();
  const listenersBySession = new Map<string, Set<(snapshot: WorkflowUiSnapshot) => void>>();
  const indexCache = new Map<string, { at: number; result: SlotIndexResult }>();
  const lastGoodHandoff = new Map<string, { units: readonly UiHandoffUnit[]; summary?: UiHandoffSummary }>();

  const getCachedSlotIndex = (workspace: string, slotDir: string, handoffFile?: string): SlotIndexResult => {
    const key = `${workspace}\0${slotDir}\0${handoffFile ?? ""}`;
    const now = Date.now();
    const cached = indexCache.get(key);
    if (cached && now - cached.at < INDEX_CACHE_TTL_MS) return cached.result;
    const fresh = indexSlotArtifactsReadOnly(workspace, slotDir, handoffFile);
    if (fresh.handoffUnits.length > 0) {
      setBounded(lastGoodHandoff, key, { units: fresh.handoffUnits, ...(fresh.handoffSummary ? { summary: fresh.handoffSummary } : {}) });
    }
    const fallback = fresh.handoffUnits.length === 0 ? lastGoodHandoff.get(key) : undefined;
    const result: SlotIndexResult = fallback
      ? {
          artifacts: fresh.artifacts,
          handoffUnits: fallback.units,
          protocols: fresh.protocols,
          invariants: fresh.invariants,
          adrs: fresh.adrs,
          ...(fallback.summary ? { handoffSummary: fallback.summary } : {}),
        }
      : fresh;
    setBounded(indexCache, key, { at: now, result });
    return result;
  };

  const service: WorkflowUiObserverService = {
    readOnly: true,
    getLatestSnapshot(sessionId: string, workspace?: string): WorkflowUiSnapshot | null {
      const base = latestBySession.get(sessionId) ?? (workspace ? hydrateSnapshotFromJournalReadOnly(workspace, sessionId) : null);
      if (!base) {
        if (!workspace) return null;
        const tasks = indexWorkspaceTasksReadOnly(workspace);
        return tasks.length > 0 ? { ...idleSnapshot(), tasks } : null;
      }
      const rewindAt = base.lastSignOffRewindAtMs ?? lastRewindAtBySession.get(sessionId);
      const snap: WorkflowUiSnapshot = rewindAt !== undefined && base.lastSignOffRewindAtMs === undefined
        ? { ...base, lastSignOffRewindAtMs: rewindAt }
        : base;
      if (!workspace) return snap;
      const tasks = snap.stateTag === "Idle" && (!snap.tasks || snap.tasks.length === 0)
        ? indexWorkspaceTasksReadOnly(workspace)
        : snap.tasks;
      if (!snap.slotDir) {
        return tasks && tasks.length > 0 ? { ...snap, tasks } : snap;
      }
      const needsSlotIndex =
        snap.artifacts.length === 0 ||
        snap.handoffUnits.length === 0 ||
        !snap.handoffSummary ||
        !snap.protocols ||
        !snap.invariants ||
        !snap.adrs ||
        !snap.contextSummary ||
        !snap.architecture;
      if (!needsSlotIndex) {
        return tasks && tasks.length > 0 ? { ...snap, tasks } : snap;
      }
      const indexed = getCachedSlotIndex(workspace, snap.slotDir, snap.handoffFile);
      return {
        ...snap,
        artifacts: snap.artifacts.length > 0 ? snap.artifacts : indexed.artifacts,
        handoffUnits: snap.handoffUnits.length > 0 ? snap.handoffUnits : indexed.handoffUnits,
        ...(snap.handoffSummary ? {} : indexed.handoffSummary ? { handoffSummary: indexed.handoffSummary } : {}),
        ...(snap.protocols && snap.protocols.length > 0 ? {} : indexed.protocols.length > 0 ? { protocols: indexed.protocols } : {}),
        ...(snap.invariants && snap.invariants.length > 0 ? {} : indexed.invariants.length > 0 ? { invariants: indexed.invariants } : {}),
        ...(snap.adrs && snap.adrs.length > 0 ? {} : indexed.adrs.length > 0 ? { adrs: indexed.adrs } : {}),
        ...(snap.contextSummary ? {} : indexed.contextSummary ? { contextSummary: indexed.contextSummary } : {}),
        ...(snap.research ? {} : indexed.research ? { research: indexed.research } : {}),
        ...(snap.overview ? {} : indexed.overview ? { overview: indexed.overview } : {}),
        ...(snap.architecture ? {} : indexed.architecture ? { architecture: indexed.architecture } : {}),
        ...(snap.surfaces && snap.surfaces.length > 0 ? {} : indexed.surfaces && indexed.surfaces.length > 0 ? { surfaces: indexed.surfaces } : {}),
        ...(snap.review ? {} : indexed.review ? { review: indexed.review } : {}),
        ...(snap.observedTraces && snap.observedTraces.length > 0 ? {} : indexed.observedTraces && indexed.observedTraces.length > 0 ? { observedTraces: indexed.observedTraces } : {}),
        ...(tasks && tasks.length > 0 ? { tasks } : {}),
      };
    },
    subscribe(sessionId: string, listener: (snapshot: WorkflowUiSnapshot) => void): () => void {
      const bucket = listenersBySession.get(sessionId) ?? new Set();
      bucket.add(listener);
      listenersBySession.set(sessionId, bucket);
      return () => {
        bucket.delete(listener);
        if (bucket.size === 0) listenersBySession.delete(sessionId);
      };
    },
  };

  ctx.provide?.("workflowUiObserver", service);
  // Keep observing headlessly; attach the route whenever Connection is ready.
  registerUiRemote(ctx, service);

  ctx.effect(() => {
    const off = ctx.on("workflow/snapshot-updated", (payload: unknown) => {
      if (payload === null || typeof payload !== "object") return;
      const record = payload as { sessionId?: unknown; snapshot?: unknown };
      if (typeof record.sessionId !== "string" || !record.sessionId) return;
      const parsed = parseSnapshot(record.snapshot);
      if (!parsed.ok) return;
      const prev = latestBySession.get(record.sessionId);
      if (prev && prev.runId === parsed.value.runId && parsed.value.sequence <= prev.sequence) return;
      if (parsed.value.stateTag === "Idle" || (prev && prev.runId !== parsed.value.runId)) {
        lastRewindAtBySession.delete(record.sessionId);
      } else if (prev?.stateTag === "WaitingSignOff" && parsed.value.stateTag === "Pipeline") {
        setBounded(lastRewindAtBySession, record.sessionId, Date.now());
      }
      if (parsed.value.slotDir && (prev?.stateTag !== parsed.value.stateTag || prev?.handoffFile !== parsed.value.handoffFile)) {
        const needle = `\0${parsed.value.slotDir}\0`;
        for (const key of indexCache.keys()) if (key.includes(needle)) indexCache.delete(key);
      }
      const rewindAt = parsed.value.lastSignOffRewindAtMs ?? lastRewindAtBySession.get(record.sessionId);
      const nextSnap: WorkflowUiSnapshot = rewindAt !== undefined && parsed.value.lastSignOffRewindAtMs === undefined
        ? { ...parsed.value, lastSignOffRewindAtMs: rewindAt }
        : parsed.value;
      setBounded(latestBySession, record.sessionId, nextSnap);
      for (const fn of listenersBySession.get(record.sessionId) ?? []) fn(nextSnap);
    });
    return () => {
      off();
      latestBySession.clear();
      lastRewindAtBySession.clear();
      listenersBySession.clear();
      indexCache.clear();
      lastGoodHandoff.clear();
    };
  });
}

export { createUiController } from "./client.js";
export {
  createInitialUiState,
  mapActionToInput,
  mapKeyToInput,
  parseSnapshot,
  stepUi,
  subscriptionsOf,
  type ActiveTab,
  type UiEffect,
  type UiHandoffSummary,
  type UiInput,
  type UiState,
  type UiSubscription,
  type WorkflowUiSnapshot,
} from "./core.js";
export { deriveViewModel, type AlertBannerView, type UiViewModel } from "./viewmodel.js";
export { renderOperatorPanelHtml } from "./view.js";
