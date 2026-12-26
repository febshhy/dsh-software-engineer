import crypto from "node:crypto";
import {
  parseSnapshot,
  type UiHandoffSummary,
  type UiHandoffUnit,
  type UiWaveTask,
  type WorkflowUiSnapshot,
} from "./core.js";
import { type PrecomputedGraphLayout, parseGateObserveMetrics } from "./extract.js";
import {
  createElkLayoutCache,
  precomputeSnapshotLayouts,
  type SnapshotLayoutInput,
} from "./indexer.elk.js";
import {
  hydrateSnapshotFromJournalReadOnly,
  hydrateSnapshotFromJournalReadOnlyAsync,
  indexSlotArtifactsReadOnly,
  indexWorkspaceTasksReadOnly,
  type SlotIndexResult,
} from "./indexer.js";
import { type DiagramEvaluationReport, evaluateSnapshotDiagrams } from "./protocol.evaluate.js";
import { idleSnapshot, registerUiRemote, type UiRemoteContext } from "./remote.js";

export {
  hydrateSnapshotFromJournalReadOnly,
  indexSlotArtifactsReadOnly,
  indexWorkspaceTasksReadOnly,
  type SlotIndexResult,
} from "./indexer.js";
export {
  type DiagramCoverageSummary,
  type DiagramEvaluationReport,
  type DiagramHealthStatus,
  type DiagramImprovementCode,
  type DiagramImprovementSuggestion,
  evaluateSnapshotDiagrams,
} from "./protocol.evaluate.js";

export interface HostCordisContext {
  get?(key: string): unknown;
  inject?(dependencies: string[], callback: (ctx: UiRemoteContext) => void): unknown;
  on(event: string, listener: (...args: unknown[]) => unknown): () => void;
  emit?(event: string, ...args: unknown[]): void;
  effect(fn: () => (() => void) | void): () => void;
  provide?(name: string, service: unknown): void;
}

export interface WorkflowUiObserver {
  readonly readOnly: true;
  getLatestSnapshot(sessionId: string, workspace?: string): WorkflowUiSnapshot | null;
  getLatestSnapshotAsync(sessionId: string, workspace?: string): Promise<WorkflowUiSnapshot | null>;
  evaluateDiagrams(sessionId: string, workspace?: string): DiagramEvaluationReport | null;
  evaluateDiagramsAsync(
    sessionId: string,
    workspace?: string,
  ): Promise<DiagramEvaluationReport | null>;
  subscribe(sessionId: string, listener: (snapshot: WorkflowUiSnapshot) => void): () => void;
}

export const name = "dsh-software-engineer-ui";

const INDEX_CACHE_TTL_MS = 2_000;
const HYDRATION_CACHE_TTL_MS = 2_000;
const TASKS_CACHE_TTL_MS = 2_000;
const MAX_OBSERVER_CACHE_ENTRIES = 256;

function getLru<K, V>(map: Map<K, V>, key: K): V | undefined {
  const val = map.get(key);
  if (val === undefined) {
    return undefined;
  }
  map.delete(key);
  map.set(key, val);
  return val;
}

function setLru<K, V>(map: Map<K, V>, key: K, value: V, max = MAX_OBSERVER_CACHE_ENTRIES): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= max) {
    map.delete(map.keys().next().value!);
  }
  map.set(key, value);
}

export function apply(ctx: HostCordisContext): void {
  let alive = true;
  const latestBySession = new Map<string, WorkflowUiSnapshot>();
  const lastRewindAtBySession = new Map<string, number>();
  const listenersBySession = new Map<string, Set<(snapshot: WorkflowUiSnapshot) => void>>();
  const indexCache = new Map<string, { at: number; result: SlotIndexResult }>();
  const hydrationCache = new Map<string, { at: number; snapshot: WorkflowUiSnapshot | null }>();
  const workspaceTasksCache = new Map<string, { at: number; tasks: readonly UiWaveTask[] }>();
  const elkGraphCache = createElkLayoutCache();
  const elkCache = new Map<string, Readonly<Record<string, PrecomputedGraphLayout>>>();
  const elkPending = new Map<string, Promise<Readonly<Record<string, PrecomputedGraphLayout>>>>();
  const hydrationPending = new Map<string, Promise<WorkflowUiSnapshot | null>>();
  const lastGoodHandoff = new Map<
    string,
    { units: readonly UiHandoffUnit[]; summary?: UiHandoffSummary }
  >();

  function elkKeyFor(
    workspace: string,
    slotDir: string | undefined,
    input: SnapshotLayoutInput,
  ): string {
    const hash = crypto.createHash("sha256");
    hash.update(
      JSON.stringify({
        p: input.protocols ?? [],
        cd: input.contextDomainObjects ?? [],
        ov: input.overview ?? null,
        ar: input.architecture ?? null,
        iv: input.invariants ?? [],
        pg: input.passedGates ?? [],
        u: (input.handoffUnits ?? []).map((u) => [
          u.id,
          u.dependsOn,
          u.frIds ?? [],
          u.invariantSlugs ?? [],
        ]),
        t: (input.tasks ?? []).map((t) => ({
          slug: t.slug,
          protocols: t.protocols ?? [],
          domainObjects: t.domainObjects ?? [],
          overview: t.overview ?? null,
          architecture: t.architecture ?? null,
        })),
      }),
    );
    return `${workspace}\0${slotDir ?? ""}\0${hash.digest("hex")}`;
  }

  function hasLayoutWork(input: SnapshotLayoutInput): boolean {
    return Boolean(
      input.protocols?.length
        || input.contextDomainObjects?.length
        || input.architecture
        || input.overview
        || input.handoffUnits?.length
        || input.tasks?.some(
          (t) => t.protocols?.length || t.domainObjects?.length || t.architecture || t.overview,
        ),
    );
  }

  function startElkLayouts(
    cacheKey: string,
    input: SnapshotLayoutInput,
    sessionId?: string,
    workspace?: string,
  ): Promise<Readonly<Record<string, PrecomputedGraphLayout>>> | undefined {
    if (!alive || !hasLayoutWork(input)) {
      return undefined;
    }
    const inflight = elkPending.get(cacheKey);
    if (inflight) {
      return inflight;
    }
    const promise = precomputeSnapshotLayouts(input, elkGraphCache)
      .then((layouts) => {
        if (alive && Object.keys(layouts).length > 0) {
          setLru(elkCache, cacheKey, layouts, 64);
        }
        return layouts;
      })
      .finally(() => {
        elkPending.delete(cacheKey);
      });
    elkPending.set(cacheKey, promise);
    return promise;
  }

  function warmElkLayouts(
    cacheKey: string,
    input: SnapshotLayoutInput,
    sessionId?: string,
    workspace?: string,
  ): Readonly<Record<string, PrecomputedGraphLayout>> | undefined {
    const cached = getLru(elkCache, cacheKey);
    if (cached) {
      return cached;
    }
    void startElkLayouts(cacheKey, input, sessionId, workspace);
    return undefined;
  }

  function getCachedWorkspaceTasks(workspace: string): readonly UiWaveTask[] {
    const now = Date.now();
    const cached = getLru(workspaceTasksCache, workspace);
    if (cached && now - cached.at < TASKS_CACHE_TTL_MS) {
      return cached.tasks;
    }
    const tasks = indexWorkspaceTasksReadOnly(workspace);
    setLru(workspaceTasksCache, workspace, { at: now, tasks }, 64);
    return tasks;
  }

  function getCachedHydration(workspace: string, sessionId: string): WorkflowUiSnapshot | null {
    const key = `${workspace}\0${sessionId}`;
    const now = Date.now();
    const cached = getLru(hydrationCache, key);
    if (cached && now - cached.at < HYDRATION_CACHE_TTL_MS) {
      return cached.snapshot;
    }
    const snapshot = hydrateSnapshotFromJournalReadOnly(workspace, sessionId);
    setLru(hydrationCache, key, { at: now, snapshot });
    return snapshot;
  }

  function getCachedSlotIndex(
    workspace: string,
    slotDir: string,
    handoffFile?: string,
  ): SlotIndexResult {
    const key = `${workspace}\0${slotDir}\0${handoffFile ?? ""}`;
    const now = Date.now();
    const cached = getLru(indexCache, key);
    if (cached && now - cached.at < INDEX_CACHE_TTL_MS) {
      return cached.result;
    }
    const fresh = indexSlotArtifactsReadOnly(workspace, slotDir, handoffFile);
    if (fresh.handoffUnits.length > 0) {
      setLru(lastGoodHandoff, key, {
        units: fresh.handoffUnits,
        ...(fresh.handoffSummary ? { summary: fresh.handoffSummary } : {}),
      });
    }
    const fallback = fresh.handoffUnits.length === 0 ? getLru(lastGoodHandoff, key) : undefined;
    const result: SlotIndexResult = fallback
      ? {
          ...fresh,
          handoffUnits: fallback.units,
          ...(fallback.summary ? { handoffSummary: fallback.summary } : {}),
        }
      : fresh;
    setLru(indexCache, key, { at: now, result });
    return result;
  }

  function buildSnapshot(
    sessionId: string,
    workspace?: string,
  ): {
    readonly snapshot: WorkflowUiSnapshot | null;
    readonly elkKey?: string;
    readonly elkInput?: SnapshotLayoutInput;
  } {
    const base =
      getLru(latestBySession, sessionId)
      ?? (workspace ? getCachedHydration(workspace, sessionId) : null);
    if (!base) {
      if (!workspace) {
        return { snapshot: null };
      }
      const tasks = getCachedWorkspaceTasks(workspace);
      if (tasks.length === 0) {
        return { snapshot: null };
      }
      const elkInput: SnapshotLayoutInput = { tasks };
      const elkKey = elkKeyFor(workspace, undefined, elkInput);
      const precomputedLayouts = warmElkLayouts(elkKey, elkInput, sessionId, workspace);
      return {
        snapshot: {
          ...idleSnapshot(),
          tasks,
          ...(precomputedLayouts ? { precomputedLayouts } : {}),
        },
        elkKey,
        elkInput,
      };
    }
    const rewindAt = base.lastSignOffRewindAtMs ?? lastRewindAtBySession.get(sessionId);
    const snap: WorkflowUiSnapshot =
      rewindAt !== undefined && base.lastSignOffRewindAtMs === undefined
        ? { ...base, lastSignOffRewindAtMs: rewindAt }
        : base;
    const liveMetrics =
      !snap.gateMetrics?.length && snap.attempts.length > 0
        ? parseGateObserveMetrics(snap.attempts)
        : undefined;
    const withMetrics: WorkflowUiSnapshot =
      liveMetrics && liveMetrics.length > 0 ? { ...snap, gateMetrics: liveMetrics } : snap;
    if (!workspace) {
      return { snapshot: withMetrics };
    }
    const tasks =
      withMetrics.stateTag === "Idle" && (!withMetrics.tasks || withMetrics.tasks.length === 0)
        ? getCachedWorkspaceTasks(workspace)
        : withMetrics.tasks;
    if (!withMetrics.slotDir) {
      const elkInput: SnapshotLayoutInput = { ...(tasks && tasks.length > 0 ? { tasks } : {}) };
      const elkKey = elkKeyFor(workspace, undefined, elkInput);
      const precomputedLayouts =
        withMetrics.precomputedLayouts ?? warmElkLayouts(elkKey, elkInput, sessionId, workspace);
      return {
        snapshot: {
          ...withMetrics,
          ...(tasks && tasks.length > 0 ? { tasks } : {}),
          ...(precomputedLayouts ? { precomputedLayouts } : {}),
        },
        elkKey,
        elkInput,
      };
    }
    const needsSlotIndex =
      withMetrics.artifacts.length === 0
      || withMetrics.handoffUnits.length === 0
      || !withMetrics.handoffSummary
      || !withMetrics.protocols
      || !withMetrics.invariants
      || !withMetrics.adrs
      || !withMetrics.contextSummary
      || !withMetrics.architecture;
    const indexed = needsSlotIndex
      ? getCachedSlotIndex(workspace, withMetrics.slotDir, withMetrics.handoffFile)
      : undefined;
    const mergedProtocols =
      withMetrics.protocols && withMetrics.protocols.length > 0
        ? withMetrics.protocols
        : (indexed?.protocols ?? []);
    const mergedContext = withMetrics.contextSummary ?? indexed?.contextSummary;
    const mergedOverview = withMetrics.overview ?? indexed?.overview;
    const mergedArch = withMetrics.architecture ?? indexed?.architecture;
    const mergedInvariants = withMetrics.invariants?.length
      ? withMetrics.invariants
      : (indexed?.invariants ?? []);
    const mergedUnits =
      withMetrics.handoffUnits.length > 0
        ? withMetrics.handoffUnits
        : (indexed?.handoffUnits ?? []);
    const elkInput: SnapshotLayoutInput = {
      ...(mergedProtocols.length > 0 ? { protocols: mergedProtocols } : {}),
      ...(mergedContext?.domainObjects?.length
        ? { contextDomainObjects: mergedContext.domainObjects }
        : {}),
      ...(mergedContext ? { contextSummary: mergedContext } : {}),
      ...(mergedOverview ? { overview: mergedOverview } : {}),
      ...(mergedArch ? { architecture: mergedArch } : {}),
      ...(mergedInvariants.length > 0 ? { invariants: mergedInvariants } : {}),
      ...(mergedUnits.length > 0 ? { handoffUnits: mergedUnits } : {}),
      ...(withMetrics.passedGates.length > 0 ? { passedGates: withMetrics.passedGates } : {}),
      ...(tasks && tasks.length > 0 ? { tasks } : {}),
    };
    const elkKey = elkKeyFor(workspace, withMetrics.slotDir, elkInput);
    const precomputedLayouts =
      withMetrics.precomputedLayouts ?? warmElkLayouts(elkKey, elkInput, sessionId, workspace);
    if (!indexed) {
      return {
        snapshot: {
          ...withMetrics,
          ...(precomputedLayouts ? { precomputedLayouts } : {}),
          ...(tasks && tasks.length > 0 ? { tasks } : {}),
        },
        elkKey,
        elkInput,
      };
    }
    return {
      snapshot: {
        ...withMetrics,
        artifacts: withMetrics.artifacts.length > 0 ? withMetrics.artifacts : indexed.artifacts,
        handoffUnits:
          withMetrics.handoffUnits.length > 0 ? withMetrics.handoffUnits : indexed.handoffUnits,
        ...(!withMetrics.handoffSummary && indexed.handoffSummary
          ? { handoffSummary: indexed.handoffSummary }
          : {}),
        ...(mergedProtocols.length > 0 ? { protocols: mergedProtocols } : {}),
        ...(!withMetrics.invariants?.length && indexed.invariants.length > 0
          ? { invariants: indexed.invariants }
          : {}),
        ...(!withMetrics.adrs?.length && indexed.adrs.length > 0 ? { adrs: indexed.adrs } : {}),
        ...(!withMetrics.contextSummary && indexed.contextSummary
          ? { contextSummary: indexed.contextSummary }
          : {}),
        ...(!withMetrics.research && indexed.research ? { research: indexed.research } : {}),
        ...(!withMetrics.overview && indexed.overview ? { overview: indexed.overview } : {}),
        ...(!withMetrics.architecture && indexed.architecture
          ? { architecture: indexed.architecture }
          : {}),
        ...(!withMetrics.surfaces?.length && indexed.surfaces && indexed.surfaces.length > 0
          ? { surfaces: indexed.surfaces }
          : {}),
        ...(!withMetrics.review && indexed.review ? { review: indexed.review } : {}),
        ...(!withMetrics.observedTraces?.length
        && indexed.observedTraces
        && indexed.observedTraces.length > 0
          ? { observedTraces: indexed.observedTraces }
          : {}),
        ...(precomputedLayouts ? { precomputedLayouts } : {}),
        ...(tasks && tasks.length > 0 ? { tasks } : {}),
      },
      elkKey,
      elkInput,
    };
  }

  function emitUiDiagnostics(
    sessionId: string,
    workspace: string | undefined,
    snapshot: WorkflowUiSnapshot,
  ): DiagramEvaluationReport {
    const report = evaluateSnapshotDiagrams(snapshot);
    if (ctx.emit) {
      try {
        ctx.emit("workflow/ui-diagnostics", {
          sessionId,
          ...(workspace ? { workspace } : {}),
          report,
        });
      } catch {
        // Diagnostics notifications must never disrupt UI observation.
      }
    }
    return report;
  }

  const observer: WorkflowUiObserver = {
    readOnly: true,
    getLatestSnapshot(sessionId: string, workspace?: string): WorkflowUiSnapshot | null {
      return buildSnapshot(sessionId, workspace).snapshot;
    },
    async getLatestSnapshotAsync(
      sessionId: string,
      workspace?: string,
    ): Promise<WorkflowUiSnapshot | null> {
      if (workspace && !latestBySession.has(sessionId)) {
        const hKey = `${workspace}\0${sessionId}`;
        const cached = getLru(hydrationCache, hKey);
        if (!cached || Date.now() - cached.at >= HYDRATION_CACHE_TTL_MS) {
          let inflight = hydrationPending.get(hKey);
          if (!inflight) {
            inflight = hydrateSnapshotFromJournalReadOnlyAsync(workspace, sessionId)
              .then((snapshot) => {
                if (alive) {
                  setLru(hydrationCache, hKey, { at: Date.now(), snapshot });
                }
                return snapshot;
              })
              .finally(() => {
                hydrationPending.delete(hKey);
              });
            hydrationPending.set(hKey, inflight);
          }
          await inflight;
        }
      }
      const built = buildSnapshot(sessionId, workspace);
      if (
        !built.snapshot
        || built.snapshot.precomputedLayouts
        || !built.elkKey
        || !built.elkInput
      ) {
        return built.snapshot;
      }
      const pending = startElkLayouts(built.elkKey, built.elkInput, sessionId, workspace);
      if (!pending) {
        return built.snapshot;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let layouts: Readonly<Record<string, PrecomputedGraphLayout>> | undefined;
      try {
        layouts = await Promise.race([
          pending,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), 5_000);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
      if (!layouts || Object.keys(layouts).length === 0) {
        return built.snapshot;
      }
      return { ...built.snapshot, precomputedLayouts: layouts };
    },
    evaluateDiagrams(sessionId: string, workspace?: string): DiagramEvaluationReport | null {
      if (workspace) {
        workspaceTasksCache.delete(workspace);
        for (const key of indexCache.keys()) {
          if (key.startsWith(`${workspace}\0`)) {
            indexCache.delete(key);
          }
        }
      }
      const snap = buildSnapshot(sessionId, workspace).snapshot;
      if (!snap) {
        return null;
      }
      return emitUiDiagnostics(sessionId, workspace, snap);
    },
    async evaluateDiagramsAsync(
      sessionId: string,
      workspace?: string,
    ): Promise<DiagramEvaluationReport | null> {
      if (workspace) {
        workspaceTasksCache.delete(workspace);
        for (const key of indexCache.keys()) {
          if (key.startsWith(`${workspace}\0`)) {
            indexCache.delete(key);
          }
        }
      }
      const snap = await observer.getLatestSnapshotAsync(sessionId, workspace);
      if (!snap) {
        return null;
      }
      return emitUiDiagnostics(sessionId, workspace, snap);
    },
    subscribe(sessionId: string, listener: (snapshot: WorkflowUiSnapshot) => void): () => void {
      const bucket = listenersBySession.get(sessionId) ?? new Set();
      bucket.add(listener);
      listenersBySession.set(sessionId, bucket);
      return () => {
        bucket.delete(listener);
        if (bucket.size === 0) {
          listenersBySession.delete(sessionId);
        }
      };
    },
  };

  ctx.provide?.("workflowUiObserver", observer);
  // Keep observing headlessly; attach the route whenever Connection is ready.
  registerUiRemote(ctx, observer);

  ctx.effect(function registerSnapshotObserver() {
    const off = ctx.on(
      "workflow/snapshot-updated",
      function handleSnapshotUpdated(payload: unknown) {
        if (payload === null || typeof payload !== "object") {
          return;
        }
        const record = payload as { sessionId?: unknown; workspace?: unknown; snapshot?: unknown };
        if (typeof record.sessionId !== "string" || !record.sessionId) {
          return;
        }
        const workspace =
          typeof record.workspace === "string" && record.workspace ? record.workspace : undefined;
        const parsed = parseSnapshot(record.snapshot);
        if (!parsed.ok) {
          return;
        }
        const prev = latestBySession.get(record.sessionId);
        if (prev && prev.runId === parsed.value.runId && parsed.value.sequence <= prev.sequence) {
          return;
        }
        const sessionSuffix = `\0${record.sessionId}`;
        for (const key of hydrationCache.keys()) {
          if (key.endsWith(sessionSuffix)) {
            hydrationCache.delete(key);
          }
        }
        const runReset =
          parsed.value.stateTag === "Idle" || (prev && prev.runId !== parsed.value.runId);
        if (runReset) {
          lastRewindAtBySession.delete(record.sessionId);
          workspaceTasksCache.clear();
        } else if (prev?.stateTag === "WaitingSignOff" && parsed.value.stateTag === "Pipeline") {
          setLru(lastRewindAtBySession, record.sessionId, Date.now());
        }
        const slotDir = parsed.value.slotDir ?? prev?.slotDir;
        if (
          slotDir
          && (runReset
            || prev?.stateTag !== parsed.value.stateTag
            || prev?.handoffFile !== parsed.value.handoffFile)
        ) {
          const needle = `\0${slotDir}\0`;
          for (const key of indexCache.keys()) {
            if (key.includes(needle)) {
              indexCache.delete(key);
            }
          }
          for (const key of elkCache.keys()) {
            if (key.includes(needle)) {
              elkCache.delete(key);
            }
          }
          if (runReset) {
            for (const key of lastGoodHandoff.keys()) {
              if (key.includes(needle)) {
                lastGoodHandoff.delete(key);
              }
            }
          }
        }
        const rewindAt =
          parsed.value.lastSignOffRewindAtMs ?? lastRewindAtBySession.get(record.sessionId);
        const nextSnap: WorkflowUiSnapshot =
          rewindAt !== undefined && parsed.value.lastSignOffRewindAtMs === undefined
            ? { ...parsed.value, lastSignOffRewindAtMs: rewindAt }
            : parsed.value;
        setLru(latestBySession, record.sessionId, nextSnap);
        for (const fn of listenersBySession.get(record.sessionId) ?? []) {
          fn(nextSnap);
        }
        const enriched = workspace
          ? (buildSnapshot(record.sessionId, workspace).snapshot ?? nextSnap)
          : nextSnap;
        emitUiDiagnostics(record.sessionId, workspace, enriched);
      },
    );
    const offEvalReq = ctx.on(
      "workflow/evaluate-request",
      function handleEvaluateRequest(payload: unknown) {
        if (payload === null || typeof payload !== "object") {
          return;
        }
        const rec = payload as { sessionId?: unknown; workspace?: unknown };
        if (typeof rec.sessionId !== "string" || !rec.sessionId) {
          return;
        }
        const workspace =
          typeof rec.workspace === "string" && rec.workspace ? rec.workspace : undefined;
        if (workspace) {
          workspaceTasksCache.delete(workspace);
          for (const key of indexCache.keys()) {
            if (key.startsWith(`${workspace}\0`)) {
              indexCache.delete(key);
            }
          }
        }
        observer.evaluateDiagrams(rec.sessionId, workspace);
      },
    );
    return () => {
      alive = false;
      off();
      offEvalReq();
      latestBySession.clear();
      lastRewindAtBySession.clear();
      listenersBySession.clear();
      indexCache.clear();
      hydrationCache.clear();
      workspaceTasksCache.clear();
      elkCache.clear();
      elkPending.clear();
      hydrationPending.clear();
      lastGoodHandoff.clear();
      elkGraphCache.clear();
    };
  });
}

export { createUiShell } from "./client.js";
export {
  createInitialUiState,
  mapActionToInput,
  mapKeyToInput,
  type PhaseSelection,
  parseSnapshot,
  stepUi,
  subscriptionsOf,
  type UiEffect,
  type UiHandoffSummary,
  type UiInput,
  type UiState,
  type UiSubscription,
  type ViewPhase,
  type WorkflowPhase,
  type WorkflowUiSnapshot,
} from "./core.js";
export { renderOperatorPanelHtml } from "./view.js";
export { type AlertBannerView, deriveViewModel, type UiViewModel } from "./viewmodel.js";
