import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  lintTraceSemantics,
  parseTrace,
  type Trace,
} from "../../packages/dsh-software-engineer/src/core.trace.js";
import { NOOP_PATH_ORACLE } from "../../packages/dsh-software-engineer/src/guards.js";
import { evaluateExecCommand } from "../../packages/dsh-software-engineer/src/guards.shell.js";
import { createUuidV7Generator } from "../../packages/dsh-software-engineer/src/host.git.js";
import {
  createInitialUiState,
  mapActionToInput,
  mapKeyToInput,
  parseSnapshot,
  stepUi,
  subscriptionsOf,
  type WorkflowUiSnapshot,
} from "../../packages/dsh-software-engineer-ui/src/core.js";
import {
  renderPipelineGraph,
  renderUnitDependencyGraph,
} from "../../packages/dsh-software-engineer-ui/src/graph.js";
import { precomputeSnapshotLayouts } from "../../packages/dsh-software-engineer-ui/src/indexer.elk.js";
import {
  createSpatialGridIndex,
  placeEdgeLabel,
} from "../../packages/dsh-software-engineer-ui/src/layout.js";
import { parseMessageProtocol } from "../../packages/dsh-software-engineer-ui/src/protocol.js";
import { lintParsedProtocol } from "../../packages/dsh-software-engineer-ui/src/protocol.lint.js";
import { deriveViewModel } from "../../packages/dsh-software-engineer-ui/src/viewmodel.js";

function parsed(text: string, mode: "tests" | "any" = "any"): Trace {
  const result = parseTrace(text, mode);
  assert.ok(result.ok, result.ok ? "" : `line ${result.error.line}: ${result.error.reason}`);
  return result.value;
}

test("Unit UI-1: UI core parser, true reducer immutability, monotonic sequence, visibility subscriptions, and action mapping", () => {
  function snap(sequence: number, stateTag: WorkflowUiSnapshot["stateTag"]): WorkflowUiSnapshot {
    return {
      schemaVersion: 1,
      sequence,
      runId: "run-1",
      stateTag,
      worktreeStage: "all",
      requiredGates: ["GATE_BEH"],
      passedGates: [],
      bands: [],
      attempts: [],
      handoffUnits: [],
      artifacts: [],
      activeScopes: [],
      failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
    };
  }

  assert.equal(parseSnapshot(snap(1, "Impl")).ok, true);
  assert.equal(parseSnapshot({ ...snap(1, "Impl"), schemaVersion: 99 }).ok, false);
  assert.equal(parseSnapshot({ schemaVersion: 1, sequence: -1 }).ok, false);
  assert.equal(parseSnapshot(null).ok, false);

  // True immutability of original state object + monotonic sequence enforcement
  const initial = createInitialUiState("sess-1", "req-1", { defaultPhase: "auto" }).state;
  const initialCopy = JSON.stringify(initial);
  const loaded = stepUi(initial, {
    tag: "SnapshotOk",
    reqId: "req-1",
    snapshot: snap(5, "Impl"),
  }).state;
  assert.equal(JSON.stringify(initial), initialCopy, "stepUi must not mutate the input state");
  assert.equal(loaded.remote.tag, "Ready");
  assert.equal(loaded.remote.snapshot.sequence, 5);

  const stale = stepUi(loaded, { tag: "StreamPush", snapshot: snap(3, "Idle") }).state;
  assert.equal(stale.remote.tag, "Ready");
  assert.equal(
    stale.remote.snapshot.sequence,
    5,
    "stale sequence must not overwrite newer snapshot",
  );

  // Visibility pauses subscriptions when Hidden-Preserved
  assert.ok(subscriptionsOf(stale).length > 0);
  const hidden = stepUi(stale, {
    tag: "PanelVisibilityChanged",
    visibility: "Hidden-Preserved",
  }).state;
  assert.equal(subscriptionsOf(hidden).length, 0);

  // SessionChanged resets remote state and emits FetchSnapshot
  const switched = stepUi(stale, { tag: "SessionChanged", sessionId: "sess-2", reqId: "req-2" });
  assert.equal(switched.state.sessionId, "sess-2");
  assert.equal(switched.state.remote.tag, "Loading");
  assert.ok(switched.effects.some((e) => e.tag === "FetchSnapshot" && e.sessionId === "sess-2"));

  // CopyCommand / CopyNoticeExpired + keyboard/action mapping + view model
  const pending = stepUi(stale, {
    tag: "CopyCommand",
    noticeId: "n1",
    label: "IMPL",
    text: "IMPL slot .01.impl",
  });
  assert.equal(deriveViewModel(pending.state).copyAnnouncement, null);
  assert.deepEqual(pending.effects, [
    { tag: "CopyToClipboard", text: "IMPL slot .01.impl", noticeId: "n1" },
  ]);
  const copied = stepUi(pending.state, { tag: "CopySucceeded", noticeId: "n1" });
  assert.equal(copied.state.copyNotice.tag, "Copied");
  const expired = stepUi(copied.state, { tag: "CopyNoticeExpired", noticeId: "n1" }).state;
  assert.equal(expired.copyNotice.tag, "None");

  assert.deepEqual(mapKeyToInput(stale, "?"), { tag: "OpenGuide" });
  assert.deepEqual(
    mapActionToInput("select-phase", { phase: "files" }, { reqId: "r", noticeId: "n" }),
    {
      tag: "SelectPhase",
      phase: "files",
    },
  );
  const vm = deriveViewModel(stale);
  assert.equal(vm.headerBadge.tone, "active");
  assert.ok(vm.headerBadge.label.length > 0);
});

test("Unit UI-2: UI attempt epoch parsing, CloseGuide focus effect, running glyph, notice lifecycle, and graph invariants", async () => {
  // 6. UI core: attempt epoch parsing, CloseGuide Focus effect, and running glyph ("◐" vs "●")
  const snapWithAttempt: WorkflowUiSnapshot = {
    schemaVersion: 1,
    sequence: 1,
    runId: "run-ui",
    stateTag: "Impl",
    epoch: 3,
    worktreeStage: "all",
    requiredGates: ["GATE_BEH"],
    passedGates: [],
    bands: [],
    attempts: [
      { attemptId: "a1", name: "w-code", nodeId: "U1", role: "Ui.code", status: "running" },
      { attemptId: "a2", name: "w-old", nodeId: "U1", role: "Ui.code", status: "settled" },
    ],
    handoffUnits: [],
    artifacts: [],
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
  };
  const parsedSnap = parseSnapshot(snapWithAttempt);
  assert.equal(parsedSnap.ok, true);
  if (parsedSnap.ok) {
    assert.equal(parsedSnap.value.epoch, 3);
  }
  const uiInit = createInitialUiState("sess-c12", "req-1", { defaultPhase: "auto" }).state;
  const uiRunning = stepUi(uiInit, {
    tag: "SnapshotOk",
    reqId: "req-1",
    snapshot: snapWithAttempt,
  }).state;
  assert.equal(deriveViewModel(uiRunning).headerBadge.glyph, "◐");

  assert.match(deriveViewModel(uiRunning).headerBadge.label, /E3/);
  const uiPipeRunning = stepUi(uiRunning, {
    tag: "StreamPush",
    snapshot: { ...snapWithAttempt, stateTag: "Pipeline", wave: 1, sequence: 2 },
  }).state;
  assert.equal(deriveViewModel(uiPipeRunning).headerBadge.glyph, "◐");
  const uiSettled = stepUi(uiPipeRunning, {
    tag: "StreamPush",
    snapshot: {
      ...snapWithAttempt,
      stateTag: "Pipeline",
      wave: 1,
      sequence: 3,
      attempts: [
        { attemptId: "a2", name: "w-old", nodeId: "U1", role: "Ui.code", status: "settled" },
      ],
    },
  }).state;
  assert.equal(deriveViewModel(uiSettled).headerBadge.glyph, "●");

  const opened = stepUi(uiSettled, { tag: "OpenGuide" }).state;
  const closed = stepUi(opened, { tag: "CloseGuide" });
  assert.equal(closed.state.guideModal, "Closed");
  assert.ok(closed.effects.some((e) => e.tag === "Focus" && e.target === "guide-trigger"));

  // 4. Unified UI notice lifecycle (CopyFailed / OpenResourceFailed -> CopyNoticeExpired)
  const ui0 = createInitialUiState("sess-c13", "req-1").state;
  const copying = stepUi(ui0, {
    tag: "CopyCommand",
    noticeId: "n-fail-1",
    label: "GO",
    text: "GO",
  });
  const copyFail = stepUi(copying.state, { tag: "CopyFailed", noticeId: "n-fail-1" });
  assert.equal(copyFail.state.copyNotice.tag, "CopyFailed");
  assert.equal(
    copyFail.effects.some((e) => e.tag === "ScheduleCopyNoticeExpiry" && e.noticeId === "n-fail-1"),
    true,
  );
  assert.match(deriveViewModel(copyFail.state).copyAnnouncement ?? "", /Copy failed/i);
  const openFail = stepUi(copyFail.state, { tag: "OpenResourceFailed", noticeId: "n-open-2" });
  assert.equal(openFail.state.copyNotice.tag, "OpenFailed");
  assert.match(deriveViewModel(openFail.state).copyAnnouncement ?? "", /Could not open/i);
  // Stale expiry ignored; matching expiry clears
  assert.equal(
    stepUi(openFail.state, { tag: "CopyNoticeExpired", noticeId: "n-fail-1" }).state.copyNotice.tag,
    "OpenFailed",
  );
  assert.equal(
    stepUi(openFail.state, { tag: "CopyNoticeExpired", noticeId: "n-open-2" }).state.copyNotice.tag,
    "None",
  );

  // 5. UI graph rendering invariants (kills ui/graph.js layout, status, edge, and selection mutants)
  const msg = (k: string) => k;
  const snapGraph: WorkflowUiSnapshot = {
    schemaVersion: 1,
    sequence: 4,
    runId: "run-g1",
    stateTag: "Impl",
    wave: 2,
    unitId: "U2",
    epoch: 1,
    worktreeStage: "all",
    requiredGates: ["GATE_BEH", "GATE_SEC"],
    passedGates: ["GATE_BEH"],
    bands: [
      { band: "Ci", wave: 0, completed: true, nodeIds: ["C1", "C2"] },
      { band: "APP_DESIGN", wave: 2, completed: false, nodeIds: ["AD1"] },
      { band: "FVi", wave: 2, completed: false, nodeIds: [], skipReason: "pbt_fuzz" },
    ],
    attempts: [
      {
        attemptId: "a1",
        name: "w-c1",
        nodeId: "C1",
        role: "W0.Ci",
        status: "settled",
        verdict: "PASS",
      },
      { attemptId: "a2", name: "w-ad1", nodeId: "AD1", role: "W2.APP_DESIGN", status: "running" },
    ],
    handoffUnits: [
      {
        id: "U1",
        waveGroup: 0,
        dependsOn: [],
        requiredGates: ["GATE_BEH"],
        writePaths: ["src/core.ids.ts"],
      },
      {
        id: "U2",
        waveGroup: 1,
        dependsOn: ["U1"],
        requiredGates: ["GATE_BEH", "GATE_SEC"],
        writePaths: ["src/core.state.ts"],
      },
      {
        id: "U3",
        waveGroup: 2,
        dependsOn: ["U1", "U2"],
        requiredGates: ["GATE_BEH"],
        writePaths: ["src/host.ts"],
      },
    ],
    artifacts: [],
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
  };
  const pipeHtml = renderPipelineGraph(
    snapGraph,
    { tag: "Band", band: "Ci" },
    msg,
    "se",
    (a) => `<li>${a.nodeId}</li>`,
  );
  assert.match(pipeHtml, /graphNode-done/);
  assert.match(pipeHtml, /graphNode-running/);
  assert.match(pipeHtml, /graphNode-skipped/);
  assert.match(pipeHtml, /graphNodeSelected/);
  assert.match(pipeHtml, /inspectorCard/);
  assert.match(pipeHtml, /waveBridge/);
  assert.equal(
    renderPipelineGraph({ ...snapGraph, bands: [] }, { tag: "None" }, msg, "se", () => ""),
    "",
  );
  // Without ELK precomputedLayouts, unit DAG returns empty HTML (no legacy layout fallback) while preserving downstreamIds
  const dagNoElk = renderUnitDependencyGraph(snapGraph, "U1", msg, "se");
  assert.deepEqual([...dagNoElk.downstreamIds].sort(), ["U2", "U3"]);
  assert.equal(dagNoElk.html, "");

  const elkLayouts = await precomputeSnapshotLayouts({ handoffUnits: snapGraph.handoffUnits });
  const dag = renderUnitDependencyGraph(
    { ...snapGraph, precomputedLayouts: elkLayouts },
    "U1",
    msg,
    "se",
  );
  assert.deepEqual([...dag.downstreamIds].sort(), ["U2", "U3"]);
  assert.match(dag.html, /class="dagEdges" data-layout-engine="elk"/);
  assert.match(dag.html, /<path /);
  assert.match(dag.html, /U2/);
  assert.match(dag.html, /dagEdgeActive/);
  assert.match(dag.html, /dagEdgeDim/);
  const emptyDag = renderUnitDependencyGraph(
    { ...snapGraph, handoffUnits: [] },
    undefined,
    msg,
    "se",
  );
  assert.equal(emptyDag.html, "");
  assert.deepEqual(emptyDag.downstreamIds, []);
});

test("CS fundamentals & UI design math: ReDoS-free guards, EFSM lint, Tarjan SCC, UUIDv7, spatial grid, CSS laws", () => {
  // 1. ReDoS-free shell guards finish in linear time on adversarial backtracking inputs
  const redosStart = performance.now();
  const res1 = evaluateExecCommand(
    { tag: "Idle" },
    {
      operation: "exec",
      command: `cat .wave${"/a".repeat(32)}/x`,
      targetPath: ".",
      isExistingFile: false,
      sessionId: "root",
      isCoordinator: true,
    },
    NOOP_PATH_ORACLE,
  );
  const res2 = evaluateExecCommand(
    { tag: "Idle" },
    {
      operation: "exec",
      command: `sleep 1${"; echo   ".repeat(32)}!`,
      targetPath: ".",
      isExistingFile: false,
      sessionId: "root",
      isCoordinator: true,
    },
    NOOP_PATH_ORACLE,
  );
  assert.ok(
    performance.now() - redosStart < 100,
    "shell guard must remain linear time on adversarial inputs",
  );
  assert.equal(res1.kind, "allow");
  assert.equal(res2.kind, "deny");

  // 2. EFSM reachability & determinism in core.trace.ts
  const badTrace = parsed(`[Orders.Order] State: Draft
  → In: Submit -> Draft -> Paid
  → In: Submit -> Draft -> Cancelled
  → In: Ghost -> Orphan -> Done`);
  const traceErrs = lintTraceSemantics([badTrace]);
  assert.ok(traceErrs.some((e) => e.code === "nondeterministic-transition"));
  assert.ok(traceErrs.some((e) => e.code === "unreachable-state" && e.message.includes("Orphan")));

  // 3. Tarjan SCC livelock trap detection in protocol.lint.ts
  const trapProto = parseMessageProtocol(`[Jobs.Runner] State: Idle | Running | Retrying | Done
  → In: Start -> Idle -> Running
  → In: Fail -> Running -> Retrying
  → In: Retry -> Retrying -> Running
  → In: Finish -> Idle -> Done`);
  const trapDiags = lintParsedProtocol(trapProto);
  assert.ok(trapDiags.some((d) => d.code === "livelock-trap"));

  // 4. Monotonic RFC 9562 UUIDv7 generator
  const nextId = createUuidV7Generator();
  const ids = Array.from({ length: 1000 }, () => nextId());
  for (let i = 0; i < ids.length; i += 1) {
    assert.match(ids[i]!, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    if (i > 0) {
      assert.ok(ids[i]! > ids[i - 1]!, "UUIDv7 must be strictly monotonically increasing");
    }
  }

  // 5. Spatial grid index places non-overlapping edge labels
  const nodeBoxes = [
    { x: 0, y: 0, w: 120, h: 40 },
    { x: 200, y: 0, w: 120, h: 40 },
  ];
  const grid = createSpatialGridIndex();
  for (const b of nodeBoxes) {
    grid.insert(b, 6, 20);
  }
  const placed: { x: number; y: number; w: number; h: number }[] = [];
  const p1 = placeEdgeLabel([{ x: 160, y: 20 }], 60, 20, nodeBoxes, placed, grid);
  const p2 = placeEdgeLabel([{ x: 160, y: 20 }], 60, 20, nodeBoxes, placed, grid);
  assert.notEqual(p1.y, p2.y, "second label at same candidate must shift away from first");

  // 6. CSS Design Math invariants in view.module.css
  const css = fs.readFileSync(
    path.join(process.cwd(), "packages/dsh-software-engineer-ui/src/view.module.css"),
    "utf8",
  );
  assert.ok(css.includes("color-scheme: light dark;"));
  assert.ok(css.includes("@media (min-resolution: 2dppx)"));
  assert.ok(!css.includes("transition: width"));
  assert.ok(!css.includes("70vh"));
  assert.ok(
    css.lastIndexOf("@media (prefers-reduced-motion: reduce)") > css.lastIndexOf("transition:"),
  );
});

test("Unit UI-3: UI reducer edge laws and viewmodel derivation (phaseRail, banners, badges, layout, peeking, freshness)", () => {
  function mkSnap(overrides: Partial<WorkflowUiSnapshot> = {}): WorkflowUiSnapshot {
    return {
      schemaVersion: 1,
      sequence: 1,
      runId: "run-vm",
      stateTag: "Pipeline",
      slotDir: ".wave/vm-slot",
      wave: 2,
      worktreeStage: "all",
      requiredGates: ["GATE_BEH"],
      passedGates: [],
      bands: [{ band: "Ci", wave: 0, completed: true, nodeIds: ["C1"] }],
      attempts: [],
      handoffUnits: [
        { id: "U1", dependsOn: [], requiredGates: ["GATE_BEH"], writePaths: ["src/a.ts"] },
      ],
      artifacts: [],
      activeScopes: [],
      failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
      ...overrides,
    };
  }

  // Hidden-Preserved initial state starts with Idle stream, Foreground starts Subscribing
  const hiddenInit = createInitialUiState("s1", "r1", {
    panelVisibility: "Hidden-Preserved",
  }).state;
  assert.equal(hiddenInit.stream.tag, "Idle");
  const fgInit = createInitialUiState("s1", "r1", { panelVisibility: "Foreground" }).state;
  assert.equal(fgInit.stream.tag, "Subscribing");

  // Stale reqId on SnapshotOk is ignored
  const ignored = stepUi(fgInit, {
    tag: "SnapshotOk",
    reqId: "wrong-req",
    snapshot: mkSnap(),
  }).state;
  assert.equal(ignored.remote.tag, "Loading");

  // SnapshotOk transitions to Ready; duplicate StreamPush sequence is no-op; higher sequence updates
  const ready = stepUi(fgInit, {
    tag: "SnapshotOk",
    reqId: "r1",
    snapshot: mkSnap({ sequence: 2 }),
  }).state;
  assert.equal(ready.remote.tag, "Ready");
  const dup = stepUi(ready, { tag: "StreamPush", snapshot: mkSnap({ sequence: 2 }) }).state;
  assert.equal(dup, ready);

  // Selection retention across snapshot updates (retains present Band/Unit, clears missing)
  const selBand = stepUi(ready, {
    tag: "SelectTarget",
    selection: { tag: "Band", band: "Ci" },
  }).state;
  const keptBand = stepUi(selBand, { tag: "StreamPush", snapshot: mkSnap({ sequence: 3 }) }).state;
  assert.deepEqual(keptBand.selection, { tag: "Band", band: "Ci" });
  const clearedBand = stepUi(keptBand, {
    tag: "StreamPush",
    snapshot: mkSnap({ sequence: 4, bands: [] }),
  }).state;
  assert.deepEqual(clearedBand.selection, { tag: "None" });

  // mapActionToInput rejects empty copy-command text and empty open-resource path
  assert.equal(
    mapActionToInput("copy-command", { label: "X", text: "" }, { reqId: "r", noticeId: "n" }),
    null,
  );
  assert.equal(
    mapActionToInput("open-resource", { path: "" }, { reqId: "r", noticeId: "n" }),
    null,
  );

  // ViewModel: responsive layout threshold (540px split vs 539px single)
  assert.equal(deriveViewModel({ ...ready, paneWidth: 540 }).layout, "split-column");
  assert.equal(deriveViewModel({ ...ready, paneWidth: 539 }).layout, "single-column");

  // ViewModel: Guide overlay Foreground vs Unmounted
  assert.equal(deriveViewModel(ready).guideModalPresence, "Unmounted");
  assert.equal(deriveViewModel({ ...ready, guideModal: "Open" }).guideModalPresence, "Foreground");

  // ViewModel: isPeeking when viewing non-auto, non-files phase distinct from livePhase
  const peeking = stepUi(ready, { tag: "SelectPhase", phase: "impl" }).state;
  assert.equal(deriveViewModel(peeking).isPeeking, true);
  const filesTab = stepUi(ready, { tag: "SelectPhase", phase: "files" }).state;
  assert.equal(deriveViewModel(filesTab).isPeeking, false);

  // ViewModel: Pipeline headerBadge tone (warning when consecutiveFailureCount > 0, active otherwise) + running count
  const pipeVm = deriveViewModel(
    stepUi(fgInit, {
      tag: "SnapshotOk",
      reqId: "r1",
      snapshot: mkSnap({
        wave: 2,
        attempts: [
          { attemptId: "a1", name: "w-1", nodeId: "N1", role: "W2.Si", status: "running" },
        ],
        failureSummary: { consecutiveFailureCount: 2, lastErrorSig: "ERR" },
      }),
    }).state,
  );
  assert.equal(pipeVm.headerBadge.tone, "warning");
  assert.match(pipeVm.headerBadge.label, /W2.*1 running/);

  // ViewModel: WaitingSignOff banner matches afterWave review artifact
  const signOffState = stepUi(fgInit, {
    tag: "SnapshotOk",
    reqId: "r1",
    snapshot: mkSnap({
      stateTag: "WaitingSignOff",
      afterWave: 3,
      artifacts: [
        {
          path: ".wave/vm-slot/reviews/w3-review.md",
          label: "W3 Review",
          kind: "review",
          wave: 3,
          exists: true,
        },
      ],
    }),
  }).state;
  const signOffVm = deriveViewModel(signOffState);
  assert.equal(signOffVm.alertBanner?.actionArtifactPath, ".wave/vm-slot/reviews/w3-review.md");

  // ViewModel: Impl failure banner includes IMPL command chip + failed phase status + epoch badge
  const implFailState = stepUi(fgInit, {
    tag: "SnapshotOk",
    reqId: "r1",
    snapshot: mkSnap({
      stateTag: "Impl",
      unitId: "U1",
      handoffFile: ".01.impl",
      epoch: 2,
      failureSummary: {
        consecutiveFailureCount: 1,
        lastErrorSig: "FAIL",
        lastFailedGate: "GATE_BEH",
      },
    }),
  }).state;
  const implFailVm = deriveViewModel(implFailState);
  assert.match(implFailVm.headerBadge.label, /E2/);
  assert.equal(implFailVm.phases.find((p) => p.id === "impl")?.hasFailure, true);
  assert.ok(
    implFailVm.alertBanner?.suggestedCommands?.some((c) => c.command === "IMPL vm-slot .01.impl"),
  );

  // ViewModel: Freshness banner on Ready+Stale and Empty+Reconnecting (and null when Ready+Fresh or Empty+Live)
  assert.equal(deriveViewModel(ready).freshnessBanner, null);
  const staleVm = deriveViewModel({
    ...ready,
    remote: ready.remote.tag === "Ready" ? { ...ready.remote, freshness: "Stale" } : ready.remote,
  });
  assert.ok(staleVm.freshnessBanner !== null);
  const emptyReconnVm = deriveViewModel({
    ...ready,
    remote: { tag: "Empty" },
    stream: { tag: "Reconnecting", attempt: 1 },
  });
  assert.ok(emptyReconnVm.freshnessBanner !== null);
  const emptyLiveVm = deriveViewModel({
    ...ready,
    remote: { tag: "Empty" },
    stream: { tag: "Live", runId: null, lastSeq: 0 },
  });
  assert.equal(emptyLiveVm.freshnessBanner, null);

  // ViewModel: phaseRail statuses (context=done, execute=active, impl=pending when livePhase="execute")
  const execPhases = deriveViewModel(ready).phases;
  assert.deepEqual(
    execPhases.map((p) => [p.id, p.status]),
    [
      ["context", "done"],
      ["execute", "active"],
      ["impl", "pending"],
    ],
  );
  // ViewModel: Pipeline headerBadge tone is "active" when consecutiveFailureCount === 0, and Impl without epoch omits E
  assert.equal(deriveViewModel(ready).headerBadge.tone, "active");
  assert.equal(deriveViewModel(ready).alertBanner, null);
  const implNoEpochVm = deriveViewModel(
    stepUi(fgInit, {
      tag: "SnapshotOk",
      reqId: "r1",
      snapshot: mkSnap({ stateTag: "Impl", unitId: "U1" }),
    }).state,
  );
  assert.doesNotMatch(implNoEpochVm.headerBadge.label, /E\d/);
  // ViewModel: Migration failure sets hasFailure on impl phase
  const migFailVm = deriveViewModel(
    stepUi(fgInit, {
      tag: "SnapshotOk",
      reqId: "r1",
      snapshot: mkSnap({
        stateTag: "Migration",
        failureSummary: {
          consecutiveFailureCount: 0,
          lastErrorSig: null,
          lastFailedGate: "GATE_SEC",
        },
      }),
    }).state,
  );
  assert.equal(migFailVm.phases.find((p) => p.id === "impl")?.hasFailure, true);
  assert.ok(migFailVm.alertBanner !== null);

  // Core reducer: Unit selection equality, Halted livePhase (with vs without unitId), and empty Idle snapshot -> Empty remote
  const selUnit = stepUi(ready, {
    tag: "SelectTarget",
    selection: { tag: "Unit", unitId: "U1" },
  }).state;
  const selUnitSame = stepUi(selUnit, {
    tag: "SelectTarget",
    selection: { tag: "Unit", unitId: "U1" },
  }).state;
  assert.equal(selUnitSame, selUnit);
  const haltedImpl = stepUi(fgInit, {
    tag: "SnapshotOk",
    reqId: "r1",
    snapshot: mkSnap({ stateTag: "Halted", unitId: "U1" }),
  }).state;
  assert.equal(deriveViewModel(haltedImpl).livePhase, "impl");
  const haltedPipe = stepUi(fgInit, {
    tag: "SnapshotOk",
    reqId: "r1",
    snapshot: mkSnap({ stateTag: "Halted" }),
  }).state;
  assert.equal(deriveViewModel(haltedPipe).livePhase, "execute");
  const idleEmpty = stepUi(fgInit, {
    tag: "SnapshotOk",
    reqId: "r1",
    snapshot: {
      schemaVersion: 1,
      sequence: 1,
      runId: null,
      stateTag: "Idle",
      worktreeStage: "all",
      requiredGates: [],
      passedGates: [],
      bands: [],
      attempts: [],
      handoffUnits: [],
      artifacts: [],
      activeScopes: [],
      failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
    },
  }).state;
  assert.equal(idleEmpty.remote.tag, "Empty");
});
