import { idleSnapshot, registerUiRemote, type UiRemoteContext } from "./remote.js";
import {
  parseSnapshot,
  type UiHandoffSummary,
  type UiHandoffUnit,
  type WorkflowUiSnapshot,
} from "./core.js";
import { parseGateObserveMetrics, type PrecomputedGraphLayout } from "./extract.js";
import { precomputeProtocolLayouts } from "./indexer.elk.js";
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
  const elkCache = new Map<string, Readonly<Record<string, PrecomputedGraphLayout>>>();
  const elkPending = new Set<string>();
  const lastGoodHandoff = new Map<string, { units: readonly UiHandoffUnit[]; summary?: UiHandoffSummary }>();

  const warmElkLayouts = (cacheKey: string, protocols: readonly { readonly sourcePath: string; readonly label: string; readonly text: string }[]): Readonly<Record<string, PrecomputedGraphLayout>> | undefined => {
    const cached = elkCache.get(cacheKey);
    if (cached) return cached;
    if (protocols.length === 0 || elkPending.has(cacheKey)) return undefined;
    elkPending.add(cacheKey);
    void precomputeProtocolLayouts(protocols)
      .then((layouts) => {
        if (Object.keys(layouts).length > 0) setBounded(elkCache, cacheKey, layouts, 64);
      })
      .finally(() => { elkPending.delete(cacheKey); });
    return undefined;
  };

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
          ...fresh,
          handoffUnits: fallback.units,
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
      const liveMetrics = !snap.gateMetrics?.length && snap.attempts.length > 0 ? parseGateObserveMetrics(snap.attempts) : undefined;
      const withMetrics: WorkflowUiSnapshot = liveMetrics && liveMetrics.length > 0 ? { ...snap, gateMetrics: liveMetrics } : snap;
      if (!workspace) return withMetrics;
      const tasks = withMetrics.stateTag === "Idle" && (!withMetrics.tasks || withMetrics.tasks.length === 0)
        ? indexWorkspaceTasksReadOnly(workspace)
        : withMetrics.tasks;
      if (!withMetrics.slotDir) {
        return tasks && tasks.length > 0 ? { ...withMetrics, tasks } : withMetrics;
      }
      const needsSlotIndex =
        withMetrics.artifacts.length === 0 ||
        withMetrics.handoffUnits.length === 0 ||
        !withMetrics.handoffSummary ||
        !withMetrics.protocols ||
        !withMetrics.invariants ||
        !withMetrics.adrs ||
        !withMetrics.contextSummary ||
        !withMetrics.architecture;
      if (!needsSlotIndex) {
        return tasks && tasks.length > 0 ? { ...withMetrics, tasks } : withMetrics;
      }
      const indexed = getCachedSlotIndex(workspace, withMetrics.slotDir, withMetrics.handoffFile);
      const mergedProtocols = withMetrics.protocols && withMetrics.protocols.length > 0 ? withMetrics.protocols : indexed.protocols;
      const elkKey = `${workspace}\0${withMetrics.slotDir}\0${mergedProtocols.map((p) => `${p.sourcePath}:${p.label}:${p.text.length}`).join("|")}`;
      const precomputedLayouts = withMetrics.precomputedLayouts ?? warmElkLayouts(elkKey, mergedProtocols);
      return {
        ...withMetrics,
        artifacts: withMetrics.artifacts.length > 0 ? withMetrics.artifacts : indexed.artifacts,
        handoffUnits: withMetrics.handoffUnits.length > 0 ? withMetrics.handoffUnits : indexed.handoffUnits,
        ...(withMetrics.handoffSummary ? {} : indexed.handoffSummary ? { handoffSummary: indexed.handoffSummary } : {}),
        ...(mergedProtocols.length > 0 ? { protocols: mergedProtocols } : {}),
        ...(withMetrics.invariants && withMetrics.invariants.length > 0 ? {} : indexed.invariants.length > 0 ? { invariants: indexed.invariants } : {}),
        ...(withMetrics.adrs && withMetrics.adrs.length > 0 ? {} : indexed.adrs.length > 0 ? { adrs: indexed.adrs } : {}),
        ...(withMetrics.contextSummary ? {} : indexed.contextSummary ? { contextSummary: indexed.contextSummary } : {}),
        ...(withMetrics.research ? {} : indexed.research ? { research: indexed.research } : {}),
        ...(withMetrics.overview ? {} : indexed.overview ? { overview: indexed.overview } : {}),
        ...(withMetrics.architecture ? {} : indexed.architecture ? { architecture: indexed.architecture } : {}),
        ...(withMetrics.surfaces && withMetrics.surfaces.length > 0 ? {} : indexed.surfaces && indexed.surfaces.length > 0 ? { surfaces: indexed.surfaces } : {}),
        ...(withMetrics.review ? {} : indexed.review ? { review: indexed.review } : {}),
        ...(withMetrics.observedTraces && withMetrics.observedTraces.length > 0 ? {} : indexed.observedTraces && indexed.observedTraces.length > 0 ? { observedTraces: indexed.observedTraces } : {}),
        ...(precomputedLayouts ? { precomputedLayouts } : {}),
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
  type PhaseSelection,
  type ViewPhase,
  type WorkflowPhase,
  type UiEffect,
  type UiHandoffSummary,
  type UiInput,
  type UiState,
  type UiSubscription,
  type WorkflowUiSnapshot,
} from "./core.js";
export { deriveViewModel, type AlertBannerView, type UiViewModel } from "./viewmodel.js";
export { renderOperatorPanelHtml } from "./view.js";
