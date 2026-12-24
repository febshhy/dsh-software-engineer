import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createUiController } from "../src/client.js";
import type { ClientRpcLike } from "../src/client.js";
import { renderOperatorPanelHtml } from "../src/view.js";
import { VIEW_MESSAGES } from "../src/messages.js";
import { createInitialUiState, stepUi } from "../src/core.js";
import type { UiArtifactLink, UiStateTag, WorkflowUiSnapshot } from "../src/core.js";
import type { UiViewModel } from "../src/viewmodel.js";
import {
  hydrateSnapshotFromJournalReadOnly,
  indexSlotArtifactsReadOnly,
  indexWorkspaceTasksReadOnly,
} from "../src/index.js";
import type { WorkflowUiObserverService } from "../src/index.js";
import { normalizeDomainBehaviourTrace, normalizeDomainSideEffectTrace } from "../src/context.js";
import { renderContextMachines } from "../src/context.render.js";
import {
  computeProtocolCoverage,
  lintParsedProtocol,
  mergeParsedProtocols,
  parseMessageProtocol,
  renderProtocolVisualizer,
} from "../src/protocol.js";
import { parseProtocolLine } from "../src/protocol.syntax.js";
import { parseContextDocument, parseGateObserveMetrics } from "../src/extract.js";
import { extractProtocolBlocksFromMarkdown, lexMarkedSections } from "../src/indexer.markdown.js";
import { computeElkGraphLayout, precomputeSnapshotLayouts } from "../src/indexer.elk.js";
import { machineLayoutKey, protocolBlockKey } from "../src/layout.js";
import { apply as applyUiPlugin } from "../src/index.js";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import {
  BASE_SNAPSHOT as snapshot,
  createDeferred as createDeferredVoid,
  type Deferred as DeferredVoid,
} from "./controller.harness.js";

test("missing transport reports actionable failure instead of loading forever", () => {
  const c = createUiController("session-1", {});
  assert.equal(c.getState().remote.tag, "Failed");
  assert.match(c.renderHtml(), /Enable the Software Engineer UI host plugin/);
  c.dispose();
});

test("late snapshot and actions cannot recreate disposed subscriptions", async () => {
  let resolve: ((value: unknown) => void) | undefined;
  let subscribed = 0;
  let unsubscribed = 0;
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: () =>
        new Promise<unknown>((done) => {
          resolve = done;
        }),
      subscribe: () => {
        subscribed++;
        return () => {
          unsubscribed++;
        };
      },
    },
  });
  c.dispose();
  assert.ok(resolve);
  resolve(snapshot);
  await Promise.resolve();
  await Promise.resolve();
  c.dispatch({ tag: "SessionChanged", sessionId: "other", reqId: "late" });
  assert.equal(subscribed, 1);
  assert.equal(unsubscribed, 1);
  assert.equal(c.getState().sessionId, "session-1");
  c.dispose();
  assert.equal(unsubscribed, 1);
});

test("artifact navigation is session-scoped and component encoded", () => {
  const opened: string[] = [];
  const c = createUiController("session 1", {
    sidebarRight: {
      openResource: (x: string) => {
        opened.push(x);
      },
    },
  });
  c.handleAction("open-artifact", { path: "adr/my notes#1.md" });
  c.handleAction("open-artifact", { path: "/tmp/output.md" });
  c.handleAction("open-artifact", { path: "../private" });
  assert.deepEqual(opened, [
    "dsh-resource://file/session/session%201/adr/my%20notes%231.md",
    "dsh-resource://file/session/session%201/tmp/output.md",
  ]);
  c.dispose();
});

test("only the latest confirmed clipboard write announces success", async () => {
  const writes: DeferredVoid[] = [];
  const c = createUiController("s", {
    copyText: () => {
      const write = createDeferredVoid();
      writes.push(write);
      return write.promise;
    },
  });
  c.handleAction("open-guide");
  const copy = (label: string) => c.handleAction("copy-command", { label, text: label });
  copy("GO");
  copy("REVISE");
  assert.equal(c.getViewModel().copyAnnouncement, null);
  const w1 = writes[1];
  assert.ok(w1);
  w1.resolve();
  await Promise.resolve();
  assert.match(c.getViewModel().copyAnnouncement ?? "", /Copied REVISE/);
  const w0 = writes[0];
  assert.ok(w0);
  w0.reject(new Error("late failure"));
  await Promise.resolve();
  assert.match(c.getViewModel().copyAnnouncement ?? "", /Copied REVISE/);
  copy("GO");
  const w2 = writes[2];
  assert.ok(w2);
  w2.reject(new Error("blocked"));
  await Promise.resolve();
  assert.match(c.getViewModel().copyAnnouncement ?? "", /Copy failed/);
  c.dispose();
});

test("sign-off prioritizes existing wave evidence and omits the restart prompt", () => {
  const c = createUiController("s", {});
  const artifacts: UiArtifactLink[] = [
    { kind: "review" as const, exists: false, path: "missing.md", wave: 3 },
    { kind: "review" as const, exists: true, path: "older.md", wave: 2 },
    { kind: "review" as const, exists: true, path: "current.md", wave: 3 },
  ].map((a) => ({ ...a, label: a.path }));
  c.dispatch({ tag: "StreamPush", snapshot: { ...snapshot, stateTag: "WaitingSignOff", afterWave: 3, artifacts } });
  const html = c.renderHtml();
  assert.match(html, /data-action="open-artifact"[^>]*data-path="current\.md"/);
  assert.doesNotMatch(html, /data-path="(?:missing|older)\.md"|\b(?:GO|REVISE|RESET)\b/);
  c.dispatch({
    tag: "StreamPush",
    snapshot: { ...snapshot, sequence: 2, stateTag: "WaitingSignOff", afterWave: 4, artifacts },
  });
  assert.match(c.renderHtml(), /No evidence available for this wave/);
  assert.doesNotMatch(c.renderHtml(), /Inspect Evidence/);
  c.dispose();
});

test("only Workflow and Files participate in tab navigation", () => {
  const copied: string[] = [];
  const c = createUiController("session-1", {
    copyText: (text: string) => {
      copied.push(text);
    },
  });
  const phases = [...c.renderHtml().matchAll(/role="tab"[^>]*data-phase="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(phases, ["context", "execute", "impl", "files"]);
  assert.equal(c.getViewModel().viewPhase, "context");
  assert.equal(c.handleAction("select-phase", { phase: "invalid" }), false);
  const navCases: ReadonlyArray<readonly [string, string]> = [
    ["ArrowRight", "execute"],
    ["ArrowRight", "impl"],
    ["ArrowRight", "files"],
    ["ArrowRight", "context"],
    ["ArrowLeft", "files"],
    ["Home", "context"],
    ["End", "files"],
  ];
  for (const [key, expected] of navCases) {
    assert.equal(c.handleKeyDown(key), true);
    assert.equal(c.getViewModel().viewPhase, expected);
  }
  assert.deepEqual(copied, []);
  c.dispose();
});

test("both inspector views omit commands and workflow advice in every run state", () => {
  const c = createUiController("session-1", {});
  const stateTags: readonly UiStateTag[] = ["Idle", "Pipeline", "WaitingSignOff", "Impl", "Migration", "Halted"];
  for (const [sequence, stateTag] of stateTags.entries()) {
    c.dispatch({ tag: "StreamPush", snapshot: { ...snapshot, sequence, stateTag } });
    const remote = c.getViewModel().remote;
    assert.equal(remote.tag, "Ready");
    assert.equal(remote.snapshot.stateTag, stateTag);
    assert.equal("commandStrip" in c.getViewModel(), false);
    for (const phase of ["context", "execute", "impl", "files"]) {
      c.handleAction("select-phase", { phase });
      assert.doesNotMatch(
        c.renderHtml(),
        /commandStrip|lifecycleFlow|copy-command|commandPreview|\b(?:CONTEXT|EXECUTE|IMPL|RESET|GO|REVISE)\b|reset the run/
      );
    }
  }
  c.dispose();
});

test("failed connection remains visible in Files and never claims Idle", () => {
  const c = createUiController("session-1", {});
  c.handleAction("select-phase", { phase: "files" });
  assert.match(c.renderHtml(), /data-action="retry-fetch"/);
  assert.match(c.renderHtml(), /Connection Error/);
  assert.doesNotMatch(c.renderHtml(), /No workflow artifacts|stage:all|>Idle</);
  c.dispose();
});

test("Files provides a search field and exposes artifacts across all phases", async () => {
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => ({
        ...snapshot,
        slotDir: ".wave/example",
        artifacts: [
          { kind: "context", label: "Context notes", path: ".wave/example/.context", exists: true, wave: 0 },
          {
            kind: "proof",
            label: "Proof INV-1/v1",
            path: "provness/example/INV-1/v1/result.md",
            exists: true,
            wave: 2,
          },
          { kind: "handoff", label: "Handoff 03", path: ".wave/example/.03.impl", exists: true, wave: 4 },
        ],
      }),
      subscribe: () => () => {},
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.doesNotMatch(c.renderHtml(), /data-file-filter/);
  c.handleAction("select-phase", { phase: "files" });
  const html = c.renderHtml();
  assert.match(html, /<input\b(?=[^>]*type="search")(?=[^>]*data-file-filter)[^>]*>/);
  assert.match(html, /data-path="\.wave\/example\/\.context"/);
  assert.match(html, /data-path="provness\/example\/INV-1\/v1\/result\.md"/);
  assert.match(html, /data-path="\.wave\/example\/\.03\.impl"/);
  c.dispose();
});

test("successful unchanged polling clears stale connection feedback", async () => {
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => snapshot,
      subscribe: () => () => {},
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  c.dispatch({ tag: "StreamDropped" });
  const staleRemote = c.getViewModel().remote;
  assert.equal(staleRemote.tag, "Ready");
  assert.equal(staleRemote.freshness, "Stale");
  c.dispatch({ tag: "StreamPush", snapshot });
  const liveRemote = c.getViewModel().remote;
  assert.equal(liveRemote.tag, "Ready");
  assert.equal(liveRemote.freshness, "Live");
  assert.equal(c.getViewModel().freshnessBanner, null);
  c.dispose();
});

test("selected unit shows its scope without claiming another units gate results", async () => {
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => ({
        ...snapshot,
        stateTag: "Impl",
        unitId: "U1",
        requiredGates: ["GATE_BEH"],
        passedGates: ["GATE_BEH"],
        handoffUnits: [
          { id: "U1", dependsOn: [], requiredGates: ["GATE_BEH"], writePaths: ["src/first.ts"] },
          { id: "U2", dependsOn: ["U1"], requiredGates: ["GATE_SEC"], writePaths: ["src/second.ts"] },
        ],
      }),
      subscribe: () => () => {},
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  c.handleAction("select-unit", { unit: "U2" });
  assert.match(c.renderHtml(), /src\/second.ts/);
  assert.match(c.renderHtml(), /Live gate results belong to U1/);
  assert.doesNotMatch(c.renderHtml(), /data-status="PASS"/);
  const remote = c.getState().remote;
  assert.equal(remote.tag, "Ready");
  const current = remote.snapshot;
  c.dispatch({ tag: "StreamPush", snapshot: { ...current, sequence: 2 } });
  assert.match(c.renderHtml(), /Live gate results belong to U1/);
  c.dispatch({
    tag: "StreamPush",
    snapshot: { ...current, sequence: 3, handoffUnits: current.handoffUnits.slice(0, 1) },
  });
  assert.match(c.renderHtml(), /data-status="PASS"/);
  c.handleAction("select-unit", { unit: "U1" });
  c.dispatch({ tag: "StreamPush", snapshot: { ...current, runId: "run-2" } });
  assert.deepEqual(c.getState().selection, { tag: "None" });
  assert.match(c.renderHtml(), /data-status="PASS"/);
  c.dispose();
});

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};
const idleSnapshot: WorkflowUiSnapshot = { ...snapshot, sequence: 0, runId: null, stateTag: "Idle" };

interface ControlledRequest {
  sessionId: string;
  signal: AbortSignal | undefined;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

interface ControlledSubscription {
  sessionId: string;
  push: (raw: unknown) => void;
  drop: () => void;
  disposals: number;
}

interface ControlledRpc extends ClientRpcLike {
  requests: ControlledRequest[];
  subscriptions: ControlledSubscription[];
}

function controlledRpc(): ControlledRpc {
  const requests: ControlledRequest[] = [];
  const subscriptions: ControlledSubscription[] = [];
  return {
    requests,
    subscriptions,
    fetchSnapshot(sessionId: string, signal?: AbortSignal) {
      return new Promise<unknown>((resolve, reject) => requests.push({ sessionId, signal, resolve, reject }));
    },
    subscribe(sessionId: string, push: (raw: unknown) => void, drop: () => void) {
      const sub: ControlledSubscription = { sessionId, push, drop, disposals: 0 };
      subscriptions.push(sub);
      return () => {
        sub.disposals++;
      };
    },
  };
}

test("superseded fetches abort and cannot overwrite or stale the latest result", async () => {
  for (const settleOld of ["resolve", "reject"] as const) {
    const rpc = controlledRpc();
    const c = createUiController("session-1", { rpc });
    c.dispatch({ tag: "RetryFetch", reqId: "latest" });
    const req0 = rpc.requests[0];
    const req1 = rpc.requests[1];
    assert.ok(req0 && req1);
    assert.equal(req0.signal?.aborted, true);
    req1.resolve({ ...snapshot, sequence: 8 });
    await flush();
    const latest = c.getState();
    if (settleOld === "resolve") req0.resolve(snapshot);
    else req0.reject(new Error("obsolete failure"));
    await flush();
    assert.equal(c.getState(), latest);
    const remote = c.getViewModel().remote;
    assert.equal(remote.tag, "Ready");
    assert.equal(remote.freshness, "Live");
    c.dispose();
  }
});

test("a stream snapshot wins over a pending fetch, including its late failure", async () => {
  const rpc = controlledRpc();
  const c = createUiController("session-1", { rpc });
  const sub0 = rpc.subscriptions[0];
  const req0 = rpc.requests[0];
  assert.ok(sub0 && req0);
  sub0.push({ ...snapshot, sequence: 5 });
  const live = c.getState();
  assert.equal(req0.signal?.aborted, true);
  req0.reject(new Error("late failure"));
  await flush();
  assert.equal(c.getState(), live);
  c.dispose();
});

test("session changes and disposal cancel pending requests", async () => {
  const rpc = controlledRpc();
  const c = createUiController("session-1", { rpc });
  c.dispatch({ tag: "SessionChanged", sessionId: "session-2", reqId: "session-2" });
  const req0 = rpc.requests[0];
  const req1 = rpc.requests[1];
  assert.ok(req0 && req1);
  assert.equal(req0.signal?.aborted, true);
  assert.equal(req1.sessionId, "session-2");
  c.dispose();
  assert.equal(req1.signal?.aborted, true);
  req0.resolve(snapshot);
  req1.reject(new Error("aborted"));
  await flush();
  assert.equal(c.getState().sessionId, "session-2");
});

test("callbacks from removed subscriptions stay invalid even after resubscribing to the same key", () => {
  const rpc = controlledRpc();
  const c = createUiController("session-1", { rpc });
  const old = rpc.subscriptions[0];
  assert.ok(old);
  c.dispatch({ tag: "PanelVisibilityChanged", visibility: "Hidden-Preserved" });
  c.dispatch({ tag: "PanelVisibilityChanged", visibility: "Foreground" });
  const current = c.getState();
  old.push({ ...snapshot, sequence: 100 });
  old.drop();
  assert.equal(c.getState(), current);
  assert.equal(old.disposals, 1);
  const sub1 = rpc.subscriptions[1];
  assert.ok(sub1);
  sub1.push(idleSnapshot);
  assert.equal(c.getState().remote.tag, "Empty");
  c.dispose();
  const disposed = c.getState();
  sub1.drop();
  assert.equal(c.getState(), disposed);
});

test("synchronous first subscription value settles via FIFO queue without redundant fetch or leak", () => {
  let fetches = 0;
  let disposals = 0;
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => {
        fetches++;
        return snapshot;
      },
      subscribe(_session: string, push: (raw: unknown) => void) {
        push(snapshot);
        return () => {
          disposals++;
        };
      },
    },
  });
  assert.equal(fetches, 0);
  assert.equal(c.getState().remote.tag, "Ready");
  assert.equal(disposals, 0);
  c.dispose();
  assert.equal(disposals, 1);
});

test("re-entrant synchronous dispatch coalesces into a single settled notification", () => {
  let notifications = 0;
  let lastTag = "";
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => snapshot,
      subscribe(session: string, push: (raw: unknown) => void) {
        if (session === "session-2") push({ ...snapshot, runId: "run-2", sequence: 3 });
        return () => {};
      },
    },
  });
  c.subscribe((vm: UiViewModel) => {
    notifications++;
    lastTag = vm.remote.tag;
  });
  c.dispatch({ tag: "SessionChanged", sessionId: "session-2", reqId: "req-2" });
  assert.equal(notifications, 1);
  assert.equal(lastTag, "Ready");
  const remote = c.getState().remote;
  assert.equal(remote.tag, "Ready");
  assert.equal(remote.snapshot.runId, "run-2");
  c.dispose();
});

test("synchronously throwing fetch transport becomes an actionable failure", () => {
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: () => {
        throw new Error("transport closed");
      },
      subscribe: () => () => {},
    },
  });
  const remote = c.getState().remote;
  assert.equal(remote.tag, "Failed");
  assert.equal(remote.reason, "transport closed");
  c.dispose();
});

test("identical idle polls preserve state/view references and notify no listeners", async () => {
  for (const first of [idleSnapshot, { ...idleSnapshot, runId: "idle-run", slotDir: ".wave/idle" }]) {
    const rpc = controlledRpc();
    const c = createUiController("session-1", { rpc });
    const req0 = rpc.requests[0];
    assert.ok(req0);
    req0.resolve(first);
    await flush();
    let renders = 0;
    c.subscribe(() => renders++);
    const state = c.getState();
    const view = c.getViewModel();
    const html = c.renderHtml();
    const lastSub = rpc.subscriptions.at(-1);
    assert.ok(lastSub);
    for (let i = 0; i < 3; i++) lastSub.push(structuredClone(first));
    assert.equal(c.getState(), state);
    assert.equal(c.getViewModel(), view);
    assert.equal(c.renderHtml(), html);
    assert.equal(renders, 0);
    c.dispose();
  }
});

test("idle snapshot classification is shared by fetch and stream without discarding useful data", async () => {
  const extras: ReadonlyArray<Partial<WorkflowUiSnapshot>> = [
    {},
    { runId: "idle-run" },
    { slotDir: ".wave/example" },
    { worktreeStage: "context" },
    { artifacts: [{ kind: "context", label: "Notes", path: ".wave/example/.context", exists: true }] },
    { handoffUnits: [{ id: "U1", dependsOn: [], requiredGates: [], writePaths: [] }] },
  ];
  for (const extra of extras) {
    const value: WorkflowUiSnapshot = { ...idleSnapshot, ...extra };
    const rpc = controlledRpc();
    const c = createUiController("session-1", { rpc });
    const req0 = rpc.requests[0];
    assert.ok(req0);
    req0.resolve(value);
    await flush();
    const expected = Object.keys(extra).length ? "Ready" : "Empty";
    assert.equal(c.getState().remote.tag, expected);
    const lastSub = rpc.subscriptions.at(-1);
    assert.ok(lastSub);
    lastSub.push({ ...value, sequence: 1 });
    const remote = c.getState().remote;
    assert.equal(remote.tag, expected);
    if (expected === "Ready") {
      assert.equal(remote.tag, "Ready");
      assert.deepEqual(remote.snapshot, value.sequence === 1 ? value : { ...value, sequence: 1 });
    }
    c.dispose();
  }
});

test("equal-sequence indexing updates render but older same-run snapshots do not", async () => {
  const rpc = controlledRpc();
  const c = createUiController("session-1", { rpc });
  const req0 = rpc.requests[0];
  assert.ok(req0);
  req0.resolve(snapshot);
  await flush();
  let renders = 0;
  c.subscribe(() => renders++);
  const indexed: WorkflowUiSnapshot = {
    ...snapshot,
    artifacts: [{ kind: "proof", label: "Proof", path: "proof.md", exists: true, wave: 2 }],
    handoffUnits: [{ id: "U1", dependsOn: [], requiredGates: [], writePaths: ["src/a.ts"] }],
  };
  const lastSub = rpc.subscriptions.at(-1);
  assert.ok(lastSub);
  lastSub.push(indexed);
  assert.equal(renders, 1);
  const remote = c.getState().remote;
  assert.equal(remote.tag, "Ready");
  assert.deepEqual(remote.snapshot.artifacts, indexed.artifacts);
  assert.deepEqual(remote.snapshot.handoffUnits, indexed.handoffUnits);
  const updated = c.getState();
  lastSub.push(structuredClone(indexed));
  lastSub.push({ ...snapshot, sequence: 0 });
  assert.equal(c.getState(), updated);
  assert.equal(renders, 1);
  c.dispose();
});

test("sequence watermarks reset across runs and returning to no active run", async () => {
  const rpc = controlledRpc();
  const c = createUiController("session-1", { rpc });
  const req0 = rpc.requests[0];
  assert.ok(req0);
  req0.resolve({ ...snapshot, sequence: 50 });
  await flush();
  const lastSub = rpc.subscriptions.at(-1);
  assert.ok(lastSub);
  lastSub.push({ ...snapshot, runId: "run-2", sequence: 1 });
  const r2 = c.getState().remote;
  assert.equal(r2.tag, "Ready");
  assert.equal(r2.snapshot.runId, "run-2");
  assert.equal(r2.snapshot.sequence, 1);
  lastSub.push(idleSnapshot);
  assert.equal(c.getState().remote.tag, "Empty");
  lastSub.push({ ...snapshot, runId: "run-3", sequence: 0 });
  const r3 = c.getState().remote;
  assert.equal(r3.tag, "Ready");
  assert.equal(r3.snapshot.runId, "run-3");
  c.dispose();
});

test("pure reducer ignores completed/superseded fetch results and resets selection on session change", () => {
  const initial = createInitialUiState("session-1", "request-1").state;
  const ready = stepUi(initial, { tag: "SnapshotOk", reqId: "request-1", snapshot }).state;
  const selected = stepUi(ready, { tag: "SelectTarget", selection: { tag: "Band", band: "DESIGN_CORE" } }).state;
  assert.equal(stepUi(ready, { tag: "SnapshotOk", reqId: "request-1", snapshot: idleSnapshot }).state, ready);
  assert.equal(stepUi(ready, { tag: "SnapshotErr", reqId: "obsolete", reason: "late" }).state, ready);
  const next = stepUi(selected, { tag: "SessionChanged", sessionId: "session-2", reqId: "request-2" }).state;
  assert.deepEqual(next.selection, { tag: "None" });
  assert.equal(stepUi(next, { tag: "SnapshotOk", reqId: "request-1", snapshot }).state, next);
  assert.equal(stepUi(next, { tag: "SnapshotErr", reqId: "request-1", reason: "old session" }).state, next);
});

test("stale evidence warning and refresh remain visible in every operator view", async () => {
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => snapshot,
      subscribe: () => () => {},
    },
  });
  await flush();
  c.dispatch({ tag: "StreamDropped" });
  for (const tab of ["Status", "Artifacts"]) {
    c.handleAction("select-phase", { phase: tab === "Artifacts" ? "files" : "execute" });
    assert.match(c.renderHtml(), /Showing the last received state/);
    assert.equal((c.renderHtml().match(/data-action="retry-fetch"/g) ?? []).length, 1);
  }
  c.dispose();
});

test("Prompt guide opens with ? and confines copyable literal examples to its native dialog", () => {
  const copied: string[] = [];
  const c = createUiController("session-1", {
    copyText: (text: string) => {
      copied.push(text);
    },
  });
  assert.match(c.renderHtml(), /<button[^>]*data-action="open-guide"[^>]*>[^<]*Prompt guide/);
  assert.equal(c.handleKeyDown("?"), true);
  const html = c.renderHtml();
  const dialog = html.match(/<dialog\b[^>]*>[\s\S]*?<\/dialog>/)?.[0];
  assert.ok(dialog);
  assert.doesNotMatch(html.replace(dialog, ""), /copy-command/);
  const prompts = [...dialog.matchAll(/<button\b(?=[^>]*data-action="copy-command")[^>]*data-text="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((p): p is string => typeof p === "string");
  for (const command of ["CONTEXT", "EXECUTE", "IMPL", "REVISE"]) {
    const text = prompts.find((p) => p.startsWith(`${command} `));
    assert.ok(text, `missing ${command} example`);
    assert.doesNotMatch(text, /&lt;|&gt;/);
    if (command === "CONTEXT" || command === "EXECUTE") assert.match(text, / invoice-currencies \S+/);
    if (command === "IMPL") assert.match(text, / invoice-currencies \.\d+\.impl$/);
    c.handleAction("copy-command", { label: command, text });
    assert.equal(copied.pop(), text);
  }
  assert.ok(prompts.includes("GO"));
  assert.doesNotMatch(dialog, /\bMIGRATE\b/);
  assert.match(c.renderHtml(), /<header class="stickyHeader" inert>/);
  assert.match(c.renderHtml(), /role="tablist"[^>]* inert>/);
  assert.doesNotMatch(c.renderHtml(), /modalBackdrop/);
  c.handleKeyDown("Escape");
  assert.doesNotMatch(c.renderHtml(), /<dialog /);
  c.dispose();
});

test("localized views keep commands and untrusted evidence escaped and instance IDs separate", async () => {
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => ({ ...snapshot, slotDir: ".wave/<script>alert(1)</script>" }),
      subscribe: () => () => {},
    },
  });
  await flush();
  const zhTable: Record<string, string> = VIEW_MESSAGES.zh;
  const zh = (key: string, fallback: string): string => zhTable[key] ?? fallback;
  const first = renderOperatorPanelHtml(c.getViewModel(), zh, "pane-a");
  const second = renderOperatorPanelHtml(c.getViewModel(), zh, "pane-b");
  assert.ok(first.includes(VIEW_MESSAGES.zh.files));
  assert.match(first, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(first, /<script>/);
  assert.match(first, /id="pane-a-tab-context"/);
  assert.match(second, /aria-labelledby="pane-b-tab-context"/);
  assert.doesNotMatch(second, /pane-a/);
  c.handleAction("open-guide");
  const guideModal = renderOperatorPanelHtml(c.getViewModel(), zh, "pane-b");
  assert.match(guideModal, /data-action="close-guide"/);
  assert.match(guideModal, /class="commandPreview"/);
  assert.match(guideModal, /data-text="GO"/);
  assert.doesNotMatch(guideModal, /data-text="GO \/ REVISE"/);
  c.handleAction("close-guide");
  c.dispose();
});

test("invalid polling data marks the last snapshot stale rather than claiming connected", async () => {
  const rpc = controlledRpc();
  const c = createUiController("session-1", { rpc });
  const req0 = rpc.requests[0];
  assert.ok(req0);
  req0.resolve(snapshot);
  await flush();
  const lastSub = rpc.subscriptions.at(-1);
  assert.ok(lastSub);
  lastSub.push({ schemaVersion: 999 });
  const remote = c.getState().remote;
  assert.equal(remote.tag, "Ready");
  assert.equal(remote.freshness, "Stale");
  c.dispose();
});

test("panel colors use the currently inspected host theme tokens", async () => {
  const css = await readFile(path.join(process.cwd(), "packages/dsh-software-engineer-ui/src/view.module.css"), "utf8");
  const supported = new Set([
    "bg-base",
    "bg-layer-1",
    "bg-layer-2",
    "bg-overlay",
    "border-l1",
    "border-l2",
    "brand-primary",
    "label-primary",
    "label-secondary",
    "state-error-primary",
    "state-idle-primary",
    "state-success-primary",
    "state-warn-primary",
  ]);
  for (const [, token] of css.matchAll(/var\(--dsw-alias-([a-z0-9-]+)/g)) {
    assert.ok(token);
    assert.equal(supported.has(token), true, token);
  }
});

interface LazyModuleDef {
  id: string;
  factory: (req: (id: string) => unknown) => {
    apply: (ctx: {
      effect: (fn: () => unknown) => unknown;
      locale: { register: () => void; bind: () => () => undefined };
      slots: {
        inject: (name: string, register: () => unknown) => unknown;
        register: (options: { name: string; id: string; label: () => string }, component: unknown) => void;
      };
    }) => void;
  };
}

test("distributed browser entry registers a lazy module, not raw ESM", async () => {
  const source = await readFile(path.join(process.cwd(), "packages/dsh-software-engineer-ui/dist/client.js"), "utf8");
  let captured: LazyModuleDef | undefined;
  vm.runInNewContext(source, {
    window: {
      __ModuleLoader__: {
        load: (def: LazyModuleDef) => {
          captured = def;
        },
      },
    },
  });
  assert.ok(captured);
  assert.equal(captured.id, "dsh-software-engineer");
  assert.equal(typeof captured.factory, "function");
  assert.doesNotMatch(source, /^import /m);
  const plugin = captured.factory(() => ({}));
  const views: Array<[string, string, string]> = [];
  plugin.apply({
    effect: (fn) => fn(),
    locale: { register() {}, bind: () => () => undefined },
    slots: {
      inject: (name, register) => {
        assert.equal(name, "conversation.view");
        return register();
      },
      register: (options, component) => {
        assert.equal(typeof component, "function");
        views.push([options.name, options.id, options.label()]);
      },
    },
  });
  assert.deepEqual(views, [["conversation.view", "software-engineer-workflow", "Workflow"]]);
  assert.match(source, /AbortSignal\.timeout\(10000\)/);
  assert.doesNotMatch(source, /Mod\+Shift\+W|sidebarRightTabs|sidebar\.right\.pane\.tab|useTabInfo/);
});

test("pipeline graph renders wave topology and band inspector with clear-selection", async () => {
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => ({
        ...snapshot,
        stateTag: "Pipeline",
        wave: 1,
        bands: [
          { band: "Ci", wave: 0, completed: true, nodeIds: ["c1", "c2", "c3"] },
          { band: "DESIGN_CORE", wave: 1, completed: false, nodeIds: ["d1"] },
          { band: "FVi", wave: 2, completed: true, nodeIds: [], skipReason: "Not required for docs change" },
        ],
        attempts: [
          {
            attemptId: "a1",
            name: "d1",
            nodeId: "d1",
            role: "W1.DESIGN_CORE",
            status: "running",
            provider: "openai",
            model: "gpt-5",
          },
          {
            attemptId: "a2",
            name: "c1",
            nodeId: "c1",
            role: "W0.Ci",
            status: "settled",
            verdict: "PASS",
            contentVerdict: "CLEAN",
          },
        ],
      }),
      subscribe: () => () => {},
    },
  });
  await flush();
  const html = c.renderHtml();
  assert.match(html, /class="pipelineGraph"/);
  assert.match(html, /data-action="select-band" data-band="DESIGN_CORE"/);
  assert.match(html, /graphNode-done/);
  assert.match(html, /graphNode-running/);
  assert.match(html, /graphNode-skipped/);
  assert.match(html, /CLEAN/);

  assert.equal(c.handleAction("select-band", { band: "DESIGN_CORE" }), true);
  const inspected = c.renderHtml();
  assert.match(inspected, /class="inspectorCard"/);
  assert.match(inspected, /Band DESIGN_CORE/);
  assert.match(inspected, /W1\.DESIGN_CORE/);

  assert.equal(c.handleAction("select-band", { band: "FVi" }), true);
  assert.match(c.renderHtml(), /Not required for docs change/);

  assert.equal(c.handleAction("clear-selection"), true);
  assert.doesNotMatch(c.renderHtml(), /class="inspectorCard"/);
  c.dispose();
});

test("unit graph shows dependencies without inferring statuses for inactive units", async () => {
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => ({
        ...snapshot,
        stateTag: "Impl",
        unitId: "U2",
        handoffUnitIndex: 1,
        unitOutcome: "Active",
        handoffSummary: { frCoverage: ["FR-1", "FR-2"], verifiedInvariants: ["INV-1"], deferredFrs: [] },
        requiredGates: ["GATE_BEH", "GATE_SEC"],
        passedGates: ["GATE_BEH"],
        handoffUnits: [
          { id: "U1", waveGroup: 1, dependsOn: [], requiredGates: ["GATE_BEH"], writePaths: ["src/a.ts"] },
          {
            id: "U2",
            waveGroup: 2,
            dependsOn: ["U1"],
            requiredGates: ["GATE_BEH", "GATE_SEC"],
            writePaths: ["src/b.ts"],
          },
          { id: "U3", waveGroup: 3, dependsOn: ["U2"], requiredGates: ["GATE_SEC"], writePaths: ["src/c.ts"] },
        ],
      }),
      subscribe: () => () => {},
    },
  });
  await flush();
  const initial = c.renderHtml();
  assert.match(initial, /<svg class="dagEdges"/);
  assert.match(initial, /class="dagEdge dagEdgeActive"/);
  assert.match(initial, /Unlocks: U3/);
  assert.match(initial, /graphNode-running[^"]*"[^>]*data-unit="U2"/);
  for (const unit of ["U1", "U3"]) {
    const button = initial.match(new RegExp(`<button[^>]*data-unit="${unit}"[^>]*>`))?.[0];
    assert.ok(button);
    assert.doesNotMatch(button, /graphNode-(?:done|pending|running|failed|skipped)/);
  }
  assert.match(initial, /2 FRs covered/);
  assert.match(initial, /1 invariants verified/);

  c.handleAction("select-unit", { unit: "U3" });
  const u3Html = c.renderHtml();
  assert.match(u3Html, /Dependencies: U2/);
  assert.match(u3Html, /data-unit="U3" aria-pressed="true"/);
  c.dispose();
});

test("wave-attributed artifact indexer groups W0-W5 docs and parses handoff summary", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "se-ui-index-"));
  try {
    const slot = path.join(tmp, ".wave", "feat");
    fs.mkdirSync(path.join(slot, "researchs"), { recursive: true });
    fs.mkdirSync(path.join(slot, "scratchs"), { recursive: true });
    fs.mkdirSync(path.join(slot, "designs"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "provness", "feat", "INV-1", "v1"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "benchmarks"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "adr"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });

    fs.writeFileSync(path.join(slot, ".context"), "goal");
    fs.writeFileSync(path.join(slot, "researchs", "01-prior.md"), "research");
    fs.writeFileSync(path.join(slot, "scratchs", "c1.md"), "challenge");
    fs.writeFileSync(path.join(slot, "designs", "01-system-overview.md"), "w1");
    fs.writeFileSync(path.join(slot, "designs", "02-state.md"), "w2");
    fs.writeFileSync(path.join(tmp, "provness", "feat", "INV-1", "v1", "result.md"), "proved");
    fs.writeFileSync(path.join(tmp, "benchmarks", "core.bench.ts"), "bench");
    fs.writeFileSync(path.join(slot, "REVIEW.md"), "review");
    fs.writeFileSync(path.join(tmp, "adr", "ADR-001.md"), "adr");
    fs.writeFileSync(path.join(tmp, "tests", "EXECUTION.md"), "exec");
    fs.writeFileSync(
      path.join(slot, ".01.impl"),
      JSON.stringify({
        metadata: {
          sequence: 1,
          summary: "Core implementation",
          frCoverage: ["FR-1", "FR-2"],
          verifiedInvariants: ["INV-1"],
          deferredFrs: [],
        },
        units: [
          {
            id: "U1",
            dependsOn: [],
            requiredGates: ["GATE_BEH"],
            roleInputs: { code: { writePaths: ["src/core.ts"] } },
          },
        ],
      })
    );

    const res = indexSlotArtifactsReadOnly(tmp, ".wave/feat");
    const byWave = (w: number): string[] =>
      res.artifacts.filter((a: UiArtifactLink) => a.wave === w).map((a: UiArtifactLink) => a.path);
    assert.ok(byWave(0).includes(".wave/feat/.context"));
    assert.ok(byWave(0).includes(".wave/feat/researchs/01-prior.md"));
    assert.ok(byWave(0).includes(".wave/feat/scratchs/c1.md"));
    assert.ok(byWave(1).includes(".wave/feat/designs/01-system-overview.md"));
    assert.ok(byWave(2).includes(".wave/feat/designs/02-state.md"));
    assert.ok(byWave(2).includes("provness/feat/INV-1/v1/result.md"));
    assert.ok(byWave(2).includes("benchmarks/core.bench.ts"));
    assert.ok(byWave(3).includes(".wave/feat/REVIEW.md"));
    assert.ok(byWave(3).includes("adr/ADR-001.md"));
    assert.ok(byWave(4).includes(".wave/feat/.01.impl"));
    assert.ok(byWave(5).includes("tests/EXECUTION.md"));
    assert.deepEqual(res.handoffSummary?.frCoverage, ["FR-1", "FR-2"]);
    assert.deepEqual(res.handoffSummary?.verifiedInvariants, ["INV-1"]);

    const c = createUiController("session-1", {
      rpc: {
        fetchSnapshot: async () => ({
          ...snapshot,
          slotDir: ".wave/feat",
          artifacts: res.artifacts,
          ...(res.handoffSummary ? { handoffSummary: res.handoffSummary } : {}),
        }),
        subscribe: () => () => {},
      },
    });
    await flush();
    c.handleAction("select-phase", { phase: "files" });
    const filesHtml = c.renderHtml();
    for (const w of [0, 1, 2, 3, 4, 5]) {
      assert.match(filesHtml, new RegExp(`data-wave-group="${w}"`));
    }
    c.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cold-start RunJournal hydration reads verified frames and rejects tampered frames", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "se-ui-journal-"));
  try {
    const ws = fs.realpathSync.native(tmp);
    const sessionId = "root-cold";
    const scope = createHash("sha256")
      .update(JSON.stringify([ws, sessionId]))
      .digest("hex");
    const dir = path.join(ws, ".wave", ".dsh-workflows", scope);
    fs.mkdirSync(dir, { recursive: true });

    const payload = JSON.stringify({
      scope,
      sequence: 7,
      record: {
        runId: "run-cold-7",
        state: { tag: "Pipeline", slotDir: ".wave/cold", wave: 2, workerScopes: {} },
        pipelinePlan: { DESIGN_CORE: { completed: true, nodes: [{ nodeId: "d1" }] } },
        attempts: {},
      },
      event: { tag: "AdvanceWave" },
    });
    const digest = createHash("sha256").update(payload, "utf8").digest("hex");
    fs.writeFileSync(path.join(dir, "0000000000000007.frame"), `v1 ${digest}\n${payload}`);
    // Tampered newer frame must be ignored in favor of last valid frame
    fs.writeFileSync(path.join(dir, "0000000000000008.frame"), `v1 deadbeef\n${payload}`);

    const hydrated = hydrateSnapshotFromJournalReadOnly(ws, sessionId);
    assert.ok(hydrated);
    assert.equal(hydrated.runId, "run-cold-7");
    assert.equal(hydrated.sequence, 7);
    assert.equal(hydrated.stateTag, "Pipeline");
    assert.equal(hydrated.wave, 2);
    assert.equal(hydrated.bands.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("empty state omits lifecycle prompts and wide panes activate split-column layout", async () => {
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => idleSnapshot,
      subscribe: () => () => {},
    },
  });
  await flush();
  assert.doesNotMatch(c.renderHtml(), /lifecycleFlow|copy-command|Choose a phase/);
  assert.doesNotMatch(c.renderHtml(), /class="body bodySplit"/);
  c.dispatch({ tag: "PaneResized", width: 600 });
  assert.match(c.renderHtml(), /class="body bodySplit"/);
  c.dispose();
});

test("browser uses one visible request, slows idle polling, and refreshes once on resume", async () => {
  const rawSource = await readFile(new URL("../src/browser.js", import.meta.url), "utf8");
  const source = rawSource
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\s*/gm, "")
    .replace(/^export\s+\{\s*\};\s*$/gm, "")
    .replace(/^export /gm, "");
  const timers = new Map<() => void, number>();
  let calls = 0;
  const rpc = vm.runInNewContext(`${source}\ncreateBrowserRpc()`, {
    AbortController,
    AbortSignal,
    __DSH_MUT__: (globalThis as Record<string, unknown>).__DSH_MUT__,
    fetch: async () => ({ ok: true, json: async () => (++calls === 1 ? idleSnapshot : snapshot) }),
    setTimeout(fn: () => void, delay: number) {
      timers.set(fn, delay);
      return fn;
    },
    clearTimeout(fn: () => void) {
      timers.delete(fn);
    },
  }) as ClientRpcLike & { dispose: () => void };
  const c = createUiController("session-1", { rpc }, { initialVisibility: "Hidden-Preserved" });
  const visible = (show: boolean) =>
    c.dispatch({ tag: "PanelVisibilityChanged", visibility: show ? "Foreground" : "Hidden-Preserved" });
  const notifications: number[] = [];
  c.subscribeViewModel((...args: unknown[]) => notifications.push(args.length));
  await flush();
  assert.equal(calls, 0);
  visible(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.deepEqual([...timers.values()], [15000]);
  visible(false);
  assert.equal(timers.size, 0);
  visible(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.deepEqual([...timers.values()], [2000]);
  assert.ok(notifications.length && notifications.every((n) => n === 1));
  c.dispose();
  rpc.dispose();
  assert.equal(timers.size, 0);
});

test("distributed browser entry complies with DSH conversation view lifecycle and styling contracts", async () => {
  const source = await readFile(path.join(process.cwd(), "packages/dsh-software-engineer-ui/dist/client.js"), "utf8");
  assert.match(source, /ctx\.sidebarRight\.openResource/);
  assert.match(source, /c\.dispose\(\);\s*rpc\.dispose\(\)/);
  assert.doesNotMatch(source, /@scope|@layer se-panel|require\(['"]@deepseek-ai\/dsh-client/);
  const css = await readFile(path.join(process.cwd(), "packages/dsh-software-engineer-ui/src/view.module.css"), "utf8");
  assert.ok(source.includes(JSON.stringify(css)));
  assert.match(css, /\[data-se-workflow\]\s*\{\s*--se-space-1:/);
  assert.doesNotMatch(css, /var\(--ds(?!w-alias-)/);
  assert.match(css, /border:\s*0\.5px solid var\(--se-border-subtle\)/);
  assert.doesNotMatch(css, /border:\s*1px solid var\(--se-border-subtle\)/);
});

test("host observer resets sequence watermark when a new run starts or returns to idle", async () => {
  const { apply } = await import("../src/index.js");
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  let observer: WorkflowUiObserverService | undefined;
  apply({
    on: (ev: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(ev, fn);
      return () => {
        handlers.delete(ev);
      };
    },
    effect: (fn: () => (() => void) | void) => {
      const cleanup = fn();
      return () => {
        if (typeof cleanup === "function") cleanup();
      };
    },
    provide: (name: string, svc: unknown) => {
      if (name === "workflowUiObserver") observer = svc as WorkflowUiObserverService;
    },
  });
  const emit = handlers.get("workflow/snapshot-updated");
  assert.ok(emit && observer);
  emit({ sessionId: "s1", snapshot: { ...snapshot, runId: "run-1", sequence: 50 } });
  assert.equal(observer.getLatestSnapshot("s1")?.sequence, 50);
  emit({ sessionId: "s1", snapshot: { ...snapshot, runId: "run-1", sequence: 40 } });
  assert.equal(observer.getLatestSnapshot("s1")?.sequence, 50);
  emit({ sessionId: "s1", snapshot: { ...snapshot, runId: "run-2", sequence: 1 } });
  assert.equal(observer.getLatestSnapshot("s1")?.runId, "run-2");
  assert.equal(observer.getLatestSnapshot("s1")?.sequence, 1);
  emit({ sessionId: "s1", snapshot: { ...idleSnapshot, runId: null, sequence: 0 } });
  assert.equal(observer.getLatestSnapshot("s1")?.runId, null);
  assert.equal(observer.getLatestSnapshot("s1")?.stateTag, "Idle");
});

test("band inspector preserves host order for wave artifacts and shows updated markers", async () => {
  const opened: string[] = [];
  const c = createUiController("session-1", {
    sidebarRight: {
      openResource: (addr: string) => {
        opened.push(addr);
      },
    },
    rpc: {
      fetchSnapshot: async () => ({
        ...snapshot,
        stateTag: "Pipeline",
        wave: 2,
        lastSignOffRewindAtMs: 1000,
        bands: [{ band: "W2_VERIFY", wave: 2, completed: true, nodeIds: ["fv1"] }],
        artifacts: [
          { kind: "context", label: "Context", path: ".wave/s/.context", exists: true, wave: 0, mtimeMs: 500 },
          {
            kind: "design",
            label: "02-state",
            path: ".wave/s/designs/02-state.md",
            exists: true,
            wave: 2,
            mtimeMs: 900,
          },
          {
            kind: "proof",
            label: "Proof INV-1/v2",
            path: "provness/s/INV-1/v2/result.md",
            exists: true,
            wave: 2,
            mtimeMs: 2000,
          },
        ],
      }),
      subscribe: () => () => {},
    },
  });
  await flush();
  assert.equal(c.handleAction("select-band", { band: "W2_VERIFY" }), true);
  const html = c.renderHtml();
  assert.match(html, /Wave artifacts \(2\)/);
  assert.doesNotMatch(html, /\.wave\/s\/\.context/);
  const proofPos = html.indexOf("provness/s/INV-1/v2/result.md");
  const designPos = html.indexOf(".wave/s/designs/02-state.md");
  assert.ok(designPos > 0 && proofPos > designPos, "The inspector should preserve the snapshot order");
  assert.match(html, /data-updated-since-signoff="true"/);
  assert.doesNotMatch(html, /data-updated-count/);
  c.handleAction("select-phase", { phase: "files" });
  assert.match(c.renderHtml(), /data-updated-count="1"/);
  c.handleAction("open-artifact", { path: "provness/s/INV-1/v2/result.md" });
  assert.equal(opened[0], "dsh-resource://file/session/session-1/provness/s/INV-1/v2/result.md");
  c.dispose();
});

test("gate matrix pills open gate worker outputFile or EXECUTION.md fallback and keep pending gates non-interactive", async () => {
  const opened: string[] = [];
  const c = createUiController("session-1", {
    sidebarRight: {
      openResource: (addr: string) => {
        opened.push(addr);
      },
    },
    rpc: {
      fetchSnapshot: async () => ({
        ...snapshot,
        stateTag: "Impl",
        unitId: "U1",
        requiredGates: ["GATE_BEH", "GATE_SEC", "GATE_DOCS"],
        passedGates: ["GATE_BEH"],
        failureSummary: { consecutiveFailureCount: 1, lastErrorSig: "sec-err", lastFailedGate: "GATE_SEC" },
        attempts: [
          {
            attemptId: "a-old",
            name: "g1",
            nodeId: "U1",
            role: "GATE_BEH",
            status: "settled",
            verdict: "FAIL",
            outputFile: ".wave/s/scratchs/old.md",
            invalidated: true,
          },
          {
            attemptId: "a-new",
            name: "g2",
            nodeId: "U1",
            role: "GATE_BEH",
            status: "settled",
            verdict: "PASS",
            outputFile: ".wave/s/scratchs/beh-pass.md",
          },
        ],
        artifacts: [
          {
            kind: "review",
            label: "Test Execution Report",
            path: "tests/EXECUTION.md",
            exists: true,
            wave: 5,
            mtimeMs: 3000,
          },
        ],
      }),
      subscribe: () => () => {},
    },
  });
  await flush();
  const html = c.renderHtml();
  assert.match(
    html,
    /<button[^>]*data-gate="GATE_BEH"[^>]*data-action="open-artifact" data-path="\.wave\/s\/scratchs\/beh-pass\.md"/
  );
  assert.match(
    html,
    /<button[^>]*data-gate="GATE_SEC"[^>]*data-action="open-artifact" data-path="tests\/EXECUTION\.md"/
  );
  assert.match(html, /<span[^>]*data-gate="GATE_DOCS" data-status="PENDING"/);
  assert.doesNotMatch(html, /<button[^>]*data-gate="GATE_DOCS"/);
  assert.match(html, /sec-err/);
  assert.doesNotMatch(html, /repair|effort unlocked|triggers halt/i);
  c.handleAction("open-artifact", { path: ".wave/s/scratchs/beh-pass.md" });
  assert.equal(opened[0], "dsh-resource://file/session/session-1/.wave/s/scratchs/beh-pass.md");
  c.dispose();
});

test("host observer and cold-start RunJournal track lastSignOffRewindAtMs across REVISE rewinds", async () => {
  const { apply } = await import("../src/index.js");
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  let observer: WorkflowUiObserverService | undefined;
  apply({
    on: (ev: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(ev, fn);
      return () => {
        handlers.delete(ev);
      };
    },
    effect: (fn: () => (() => void) | void) => {
      const cleanup = fn();
      return () => {
        if (typeof cleanup === "function") cleanup();
      };
    },
    provide: (name: string, svc: unknown) => {
      if (name === "workflowUiObserver") observer = svc as WorkflowUiObserverService;
    },
  });
  const emit = handlers.get("workflow/snapshot-updated");
  assert.ok(emit && observer);
  emit({
    sessionId: "s-rev",
    snapshot: { ...snapshot, runId: "run-r", sequence: 10, stateTag: "WaitingSignOff", afterWave: 3 },
  });
  assert.equal(observer.getLatestSnapshot("s-rev")?.lastSignOffRewindAtMs, undefined);
  emit({ sessionId: "s-rev", snapshot: { ...snapshot, runId: "run-r", sequence: 11, stateTag: "Pipeline", wave: 2 } });
  const rewindTs = observer.getLatestSnapshot("s-rev")?.lastSignOffRewindAtMs;
  assert.equal(typeof rewindTs, "number");
  emit({
    sessionId: "s-rev",
    snapshot: { ...snapshot, runId: "run-r", sequence: 12, stateTag: "WaitingSignOff", afterWave: 3 },
  });
  assert.equal(observer.getLatestSnapshot("s-rev")?.lastSignOffRewindAtMs, rewindTs);
  emit({
    sessionId: "s-rev",
    snapshot: { ...snapshot, runId: "run-next", sequence: 1, stateTag: "Pipeline", wave: 0 },
  });
  assert.equal(observer.getLatestSnapshot("s-rev")?.lastSignOffRewindAtMs, undefined);

  // Cold-start journal hydration also recovers RewindToWave mtime
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "se-ui-rewind-"));
  try {
    const ws = fs.realpathSync.native(tmp);
    const sessionId = "root-rewind";
    const scope = createHash("sha256")
      .update(JSON.stringify([ws, sessionId]))
      .digest("hex");
    const dir = path.join(ws, ".wave", ".dsh-workflows", scope);
    fs.mkdirSync(dir, { recursive: true });
    const writeFrame = (seq: number, state: Record<string, unknown>, event: Record<string, unknown>): void => {
      const data = JSON.stringify({ scope, sequence: seq, record: { runId: "run-j", state, attempts: {} }, event });
      const digest = createHash("sha256").update(data, "utf8").digest("hex");
      fs.writeFileSync(path.join(dir, `${String(seq).padStart(16, "0")}.frame`), `v1 ${digest}\n${data}`);
    };
    writeFrame(1, { tag: "Pipeline", slotDir: ".wave/r", wave: 2, workerScopes: {} }, { tag: "RewindToWave" });
    writeFrame(
      2,
      { tag: "WaitingSignOff", slotDir: ".wave/r", afterWave: 3, workerScopes: {} },
      { tag: "EnterSignOff" }
    );
    const hydrated = hydrateSnapshotFromJournalReadOnly(ws, sessionId);
    assert.ok(hydrated);
    assert.equal(typeof hydrated.lastSignOffRewindAtMs, "number");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("idle disconnection exposes Refresh and an unconfigured pipeline is not blank", async () => {
  const rpc = controlledRpc();
  const c = createUiController("session-1", { rpc });
  const req0 = rpc.requests[0];
  assert.ok(req0);
  req0.resolve(idleSnapshot);
  await flush();
  c.dispatch({ tag: "StreamDropped" });
  assert.match(c.renderHtml(), /data-action="retry-fetch"/);
  c.dispatch({ tag: "StreamPush", snapshot });
  assert.doesNotMatch(c.renderHtml(), /data-action="retry-fetch"/);
  assert.ok(c.renderHtml().includes(VIEW_MESSAGES.en.preparing));
  c.dispose();
});

test("all 3 phase tabs and Files have panel targets, roving tabindex, and DSH WCAG invariants", () => {
  const c = createUiController("session-1", {});
  for (const phase of ["context", "execute", "impl", "files"]) {
    c.handleAction("select-phase", { phase });
    const html = c.renderHtml();
    assert.doesNotMatch(html, /<main\b|<h1\b/i, "DSH panel must not emit <main> or <h1>");
    const buttonsWithoutType = [...html.matchAll(/<button\b(?![^>]*type="button")[^>]*>/g)];
    assert.equal(buttonsWithoutType.length, 0, 'every button must have explicit type="button"');
    const targets = [...html.matchAll(/role="tab" id="([^"]+)" aria-controls="([^"]+)" aria-selected="(true|false)"/g)];
    assert.equal(targets.length, 4);
    const activeTabindex = [...html.matchAll(/role="tab"[^>]*tabindex="0"/g)];
    assert.equal(activeTabindex.length, 1, 'roving tabindex must expose exactly one tabindex="0" tab');
    for (const [, id, panel, selected] of targets) {
      assert.ok(id && panel && selected);
      const tag = html.match(new RegExp(`<div id="${panel}" role="tabpanel" aria-labelledby="${id}"[^>]*>`));
      assert.ok(tag);
      assert.equal(tag[0].includes(" hidden"), selected === "false");
    }
  }
  c.dispose();
});

test("idle context SVG groups explicit domain objects without writes or workflow commands", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "se-context-svg-"));
  try {
    const slot = path.join(tmp, ".wave", "orders");
    fs.mkdirSync(slot, { recursive: true });
    const file = path.join(slot, ".context");
    const source = [
      "# Context: orders",
      "",
      "## Problem, Goals & Constraints",
      "Orders lifecycle with payment confirmation.",
      "",
      "## Domains",
      "",
      "### Domain: Orders",
      "#### Object: Order",
      "- **State**: `Draft`, `Pending`",
      "- **Behaviour**:",
      "  ```text",
      "  [Orders.Order] In: Submit -> Draft -> Pending -> Fx: Charge<card>",
      "  [Orders.Order] In: Retry -> Pending -> Pending (Fx = [])",
      "  ```",
      "- **Side Effects**: none",
      "",
      "### Domain: Payments",
      "#### Object: Payment",
      "- **State**: `Pending`, `Paid`",
      "- **Behaviour**:",
      "  ```text",
      "  [Payments.Payment] In: Confirm -> Pending -> Paid",
      "  ```",
      "- **Side Effects**: none",
    ].join("\n");
    fs.writeFileSync(file, source);
    const tasks = indexWorkspaceTasksReadOnly(tmp);
    const precomputedLayouts = await precomputeSnapshotLayouts({ tasks });
    const c = createUiController("context", {
      rpc: {
        fetchSnapshot: async () => ({
          ...snapshot,
          stateTag: "Idle",
          runId: null,
          bands: [],
          attempts: [],
          tasks,
          precomputedLayouts,
        }),
        subscribe: () => () => {},
      },
    });
    await flush();
    const html = c.renderHtml();
    assert.equal(html, c.renderHtml());
    assert.equal(html.match(/<svg class="protocolSvg"/g)?.length, 2);
    assert.equal(html.match(/data-focus-key="sequence:context:/g)?.length ?? 0, 0);
    assert.match(html, /unverified examples · Orders.Order/);
    assert.match(html, /Pending → Paid: Confirm/);
    assert.match(html, /protocolEdgeSelf/);
    assert.match(html, /Charge&lt;card&gt;/);
    assert.doesNotMatch(html, /Charge<card>|StartPipeline|PrepareWorker/);
    assert.equal(fs.readFileSync(file, "utf8"), source);
    c.dispose();
    fs.writeFileSync(file, "## Problem, Goals & Constraints\nStill visible\n## Domains\n");
    assert.equal(indexWorkspaceTasksReadOnly(tmp)[0]?.problem, "Still visible");
    assert.equal(indexWorkspaceTasksReadOnly(tmp)[0]?.domainObjects, undefined);
    fs.writeFileSync(file, source);
    fs.writeFileSync(path.join(slot, "REVIEW.md"), "review");
    assert.equal(indexWorkspaceTasksReadOnly(tmp)[0]?.domainObjects?.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("indexWorkspaceTasksReadOnly discovers .wave tasks and Idle view renders read-only copyable prompts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "se-ui-tasks-"));
  try {
    const slot = path.join(tmp, ".wave", "euro-invoices");
    fs.mkdirSync(path.join(slot, "designs"), { recursive: true });
    fs.writeFileSync(
      path.join(slot, ".context"),
      "## Problem, Goals & Constraints\nAdd euro invoices while keeping USD default.\n\n## Domains\n"
    );
    fs.writeFileSync(
      path.join(slot, "designs", "01-overview.md"),
      "# Overview\n```text\n[Orders.Order] In: Submit\n  → Draft -> AwaitingPayment\n  → Err: EmptyOrder\n```\n"
    );
    fs.writeFileSync(
      path.join(slot, ".01.impl"),
      JSON.stringify({
        units: [
          {
            id: "U1",
            dependsOn: [],
            requiredGates: ["GATE_BEH"],
            roleInputs: { code: { writePaths: ["src/orders.ts"] } },
          },
        ],
      })
    );

    const tasks = indexWorkspaceTasksReadOnly(tmp);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.slug, "euro-invoices");
    assert.equal(tasks[0]?.stage, "Handoff");
    assert.equal(tasks[0]?.unitCount, 1);
    assert.match(tasks[0]?.problem ?? "", /Add euro invoices/);

    const trace =
      "[Orders.Order] In: Pay -> Draft -> Paid -> Fx: Receipt -> mail.fake\n[Orders.Order] In: Pay (duplicate) -> Paid -> Paid (Fx = [])\n[Orders.Order] Query: Get -> read.fake -> OrderView";
    fs.writeFileSync(
      path.join(slot, ".02.impl"),
      JSON.stringify({
        units: [
          { id: "payments", protocolTraces: { tag: "Traces", flows: [{ id: "pay-order", trace }] } },
          { id: "other", protocolTraces: { tag: "None", reason: "No messages" } },
        ],
      })
    );
    const selected = indexSlotArtifactsReadOnly(tmp, ".wave/euro-invoices", ".02.impl");
    assert.equal(selected.protocols.length, 2);
    const flow = selected.protocols[1]!;
    assert.equal(flow.sourcePath, ".wave/euro-invoices/.02.impl");
    assert.equal(flow.text, trace);
    assert.deepEqual(parseMessageProtocol(flow.text).machines[0]?.states, ["Draft", "Paid"]);
    const diagramLayouts = await precomputeSnapshotLayouts({ protocols: [flow] });
    const diagram = renderProtocolVisualizer([flow], (key) => key, "test", undefined, diagramLayouts);
    assert.match(diagram, /Expected test · payments · pay-order/);
    assert.match(diagram, /protocolEdgeSelf/);
    assert.match(diagram, /Query: Get → read\.fake → OrderView/);
    assert.match(diagram, />FAKE</);
    const indexed = indexSlotArtifactsReadOnly(tmp, ".wave/euro-invoices");
    assert.equal(indexed.protocols.length, 1);
    const parsed = parseMessageProtocol(indexed.protocols[0]!.text);
    assert.equal(parsed.machines.length, 1);
    assert.equal(parsed.machines[0]?.name, "Orders.Order");
    assert.deepEqual(parsed.machines[0]?.states, ["Draft", "AwaitingPayment"]);
    assert.deepEqual(parsed.machines[0]?.errors, ["EmptyOrder"]);

    const precomputedLayouts = await precomputeSnapshotLayouts({ tasks });
    const c = createUiController("session-1", {
      rpc: {
        fetchSnapshot: async () => ({
          schemaVersion: 1,
          sequence: 0,
          runId: null,
          stateTag: "Idle",
          worktreeStage: "all",
          requiredGates: [],
          passedGates: [],
          bands: [],
          attempts: [],
          handoffUnits: [],
          artifacts: [],
          tasks,
          precomputedLayouts,
          activeScopes: [],
          failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
        }),
        subscribe: () => () => {},
      },
    });
    await flush();
    const html = c.renderHtml();
    assert.match(html, /euro-invoices/);
    assert.match(html, /Handoff/);
    assert.doesNotMatch(html, /data-action="copy-command"/);
    c.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("context keeps rejection, query and unresolved evidence without drawing invented states", () => {
  const domainObjects = [
    {
      domain: "Orders",
      object: "Order",
      states: [],
      behaviour: [
        "[Orders.Order] In: Submit -> Err: EmptyOrder (S unchanged, Fx = [])",
        "[Orders.Order] In: Submit -> Draft -> ?",
      ],
      sideEffects: [],
    },
    {
      domain: "Catalog",
      object: "Product",
      states: [],
      behaviour: ["[Catalog.Product] Query: Get -> productRepo.db -> ProductView"],
      sideEffects: [],
    },
  ];
  const html = renderContextMachines(domainObjects, (key) => key);
  assert.match(html, /Err: EmptyOrder/);
  assert.match(html, /Draft -&gt; \?/);
  assert.match(html, /Query: Get → productRepo\.db → ProductView/);
  assert.equal(html.match(/<svg/g)?.length ?? 0, 0);
  assert.doesNotMatch(html, /<title>Draft →|contextExamples ·/);
});

test("placeholder Before/After states and single-participant traces do not draw fake diagrams", async () => {
  const domainObjects = [
    {
      domain: "Orders",
      object: "Order",
      states: ["Before", "After", "Draft", "Pending"],
      behaviour: ["[Orders.Order] In: Event -> Before -> After", "[Orders.Order] In: Submit -> Draft -> Pending"],
      sideEffects: [],
    },
  ];
  const layouts = await precomputeSnapshotLayouts({ contextDomainObjects: domainObjects });
  const html = renderContextMachines(domainObjects, (key) => key, layouts);
  assert.doesNotMatch(html, /<title>Before<\/title>|<title>After<\/title>/);
  assert.doesNotMatch(html, /data-focus-key="cfsm:context/);
  assert.match(html, /<title>Draft → Pending: Submit<\/title>/);
  assert.doesNotMatch(html, /protocolStateFinal/);
});

test("CFSM causal effect graph, static linter, and merged system view work end-to-end", async () => {
  const text = [
    "[Orders.Order] In: Submit -> Draft -> Pending -> Fx: Charge -> paymentPort.live",
    "[Orders.Order] In: Submit -> Err: EmptyOrder",
    "[Orders.Order] In: Confirm (duplicate) -> Draft -> Pending -> Fx: Dangling",
  ].join("\n");
  const parsed = parseMessageProtocol(text);
  const diags = lintParsedProtocol(parsed, { isTestTrace: true });
  assert.ok(diags.some((d) => d.code === "live-port-in-test"));
  assert.ok(diags.some((d) => d.code === "idempotency-violation"));
  assert.ok(diags.some((d) => d.code === "dangling-effect"));

  const merged = mergeParsedProtocols([
    parseMessageProtocol(
      "[Orders.Order] In: Submit -> Draft -> Pending -> Fx: Charge -> [Payments.Gateway] In: Charge -> Open -> Paid"
    ),
    parseMessageProtocol("[Orders.Order] In: Cancel -> Pending -> Cancelled"),
  ]);
  const order = merged.machines.find((m) => m.name === "Orders.Order");
  assert.deepEqual(order?.states, ["Draft", "Pending", "Cancelled"]);
  assert.equal(merged.effects.length, 1);

  const cov = computeProtocolCoverage(merged, parseMessageProtocol("[Orders.Order] In: Submit -> Draft -> Pending"));
  assert.equal(cov.visitedStates, 2);
  assert.equal(cov.totalStates, 5);
  assert.equal(cov.matchedTransitions, 1);

  const blocks = [{ sourcePath: "flow.impl", label: "Flow", text }];
  const layouts = await precomputeSnapshotLayouts({ protocols: blocks });
  const html = renderProtocolVisualizer(blocks, (key) => key, "cfsm", undefined, layouts);
  assert.match(html, /data-focus-key="cfsm:/);
  assert.match(html, /Orders\.Order → paymentPort\.live: Charge/);
  assert.match(html, /Err: EmptyOrder/);
  assert.match(html, /Test trace uses live port/);
});

test("context distinguishes qualified inputs, feedback scopes and repeated edges", async () => {
  const trace = "[Orders.Order] State: Paid\n  → In: Confirm (duplicate)\n    → Paid -> Paid (Fx = [])";
  const flow =
    "[Orders.Order] In: Cancel -> Paid -> Cancelled -> Fx: Refund -> [Payments.Payment] In: Refund -> Captured -> Refunded";
  const domainObjects = [
    {
      domain: "Orders",
      object: "Order",
      states: ["Paid", "Cancelled"],
      behaviour: [trace, trace, flow],
      sideEffects: [],
    },
  ];
  const layouts = await precomputeSnapshotLayouts({ contextDomainObjects: domainObjects });
  const html = renderContextMachines(domainObjects, (key) => key, layouts);
  assert.equal(html.match(/<title>Paid → Paid: Confirm \(duplicate\)<\/title>/g)?.length, 1);
  assert.match(html, /<title>Paid → Cancelled: Cancel \/ Refund<\/title>/);
  assert.match(html, /<title>Captured → Refunded: Refund<\/title>/);
  const [states, refund] = html.split('data-focus-key="cfsm:context-domains"');
  assert.equal(states!.match(/<path class="protocolEdge/g)?.length, 3);
  assert.equal(html.match(/data-focus-key="cfsm:context-domains"/g)?.length, 1);
  assert.match(refund!, /Orders\.Order → Payments\.Payment: Refund/);
  assert.doesNotMatch(html, /Cancelled → Captured|Refunded → Paid/);
});

test("protocol SVG rebuilds deterministically and isolates invalid and oversized traces", async () => {
  const blocks = [
    "<script>bad</script>",
    "[Bad.Node] State: " + "x".repeat(4000),
    "[Orders.Order] In: Retry -> Paid -> Paid\n  → Fx: Send<script>",
  ].map((text) => ({ text, label: "Trace", sourcePath: "trace.md" }));
  const layouts = await precomputeSnapshotLayouts({ protocols: blocks });
  const render = () => renderProtocolVisualizer(blocks, (key) => key, "panel", undefined, layouts);
  const html = render();
  assert.equal(render(), html);
  assert.equal(html.match(/protocolFallback/g)?.length, 2);
  assert.match(html, /protocolEdgeSelf/);
  assert.match(html, /Send&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>|Bad\.Node|NaN|Infinity/);
});

test("WaitingSignOff renders protocol visualizer without injecting command buttons", async () => {
  const protocols = [
    {
      sourcePath: ".wave/feat/designs/02-state.md",
      label: "02-state",
      text: "[Web.Checkout] State: Ready\n  → In: Click(Submit)\n    → Ready -> Submitting\n    → Fx(charge): POST /orders -> paymentPort.live\n    → Fx: Submit -> [Orders.Order] In: Submit -> Draft -> Paid\n        → Fx: Notify -> [Web.Checkout] In: Done -> Submitting -> Ready",
    },
  ];
  const precomputedLayouts = await precomputeSnapshotLayouts({ protocols });
  const c = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => ({
        ...snapshot,
        stateTag: "WaitingSignOff",
        afterWave: 3,
        protocols,
        precomputedLayouts,
      }),
      subscribe: () => () => {},
    },
  });
  await flush();
  const html = c.renderHtml();
  assert.doesNotMatch(html, /data-action="copy-command"/);
  assert.match(html, /Web\.Checkout/);
  assert.match(html, /Submitting/);
  assert.match(html, /<svg class="protocolSvg"/);
  for (const kind of ["protocol", "machine", "cfsm", "trace"]) {
    assert.ok(html.includes(`data-focus-key="${kind}:`), kind);
  }
  assert.match(html, /<details open class="protocolMachine"><summary/);
  assert.match(html, /class="protocolSvgWrap" tabindex="0"/);
  assert.match(html, /aria-label="Web\.Checkout state diagram"[^]*?>Click\(Submit\)<\/text>/);
  assert.match(
    html,
    /aria-label="Object interactions"[^]*?<title>Orders\.Order → Web\.Checkout: Notify \/ In: Done<\/title>/
  );
  assert.match(html, />LIVE</);
  c.dispose();
});

test("renders invariant matrix, ADR digest, FR coverage bar, write-scope map, and dimmed prior-revision attempts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "se-ui-viz-"));
  try {
    const slot = path.join(tmp, ".wave", "viz");
    fs.mkdirSync(path.join(slot, "designs"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "provness", "viz", "INV-1", "v2"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "adr"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "provness", "viz", "INV-1", "v2", "result.md"), "Status: PROVED\n");
    fs.writeFileSync(path.join(tmp, "adr", "ADR-001.md"), "# ADR-001: Use Event Sourcing\nStatus: Accepted\n");

    const indexed = indexSlotArtifactsReadOnly(tmp, ".wave/viz");
    assert.equal(indexed.invariants.length, 1);
    assert.equal(indexed.invariants[0]?.status, "PROVED");
    assert.equal(indexed.adrs.length, 1);
    assert.equal(indexed.adrs[0]?.title, "Use Event Sourcing");
    assert.equal(indexed.adrs[0]?.status, "Accepted");

    const c = createUiController("session-1", {
      rpc: {
        fetchSnapshot: async () => ({
          ...snapshot,
          stateTag: "Impl",
          unitId: "U1",
          handoffSummary: {
            summary: "Checkout core",
            frCoverage: ["FR-1", "FR-2"],
            verifiedInvariants: ["INV-1"],
            deferredFrs: ["FR-3"],
          },
          handoffUnits: [{ id: "U1", dependsOn: [], requiredGates: ["GATE_BEH"], writePaths: ["src/orders.ts"] }],
          activeScopes: [{ sessionId: "session-1", role: "Ui.code", scope: "src/orders.ts" }],
          invariants: indexed.invariants,
          adrs: indexed.adrs,
          attempts: [
            {
              attemptId: "a1",
              name: "w1",
              nodeId: "U1.code",
              role: "Ui.code",
              status: "settled",
              result: "done",
              invalidated: true,
            },
            { attemptId: "a2", name: "w2", nodeId: "U1.code", role: "Ui.code", status: "settled", result: "done" },
          ],
        }),
        subscribe: () => () => {},
      },
    });
    await flush();
    const html = c.renderHtml();
    assert.match(html, /role="progressbar" aria-label="[^"]+" aria-valuenow="67"/);
    assert.match(html, /INV-1 v2 · PROVED/);
    assert.match(html, /ADR-001 · Use Event Sourcing/);
    assert.match(html, /src\/orders\.ts/);
    assert.match(html, /data-action="open-artifact" data-path="src\/orders\.ts"/);
    assert.match(html, /LOCKED/);
    assert.match(html, /workerHistoryDimmed/);
    c.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Idle task cards, Idle Files tab, header slotDir, and concrete write-scope paths open artifacts via sidebarRight", async () => {
  const opened: string[] = [];
  const idleWithTasks = {
    schemaVersion: 1,
    sequence: 0,
    runId: null,
    stateTag: "Idle",
    worktreeStage: "all",
    requiredGates: [],
    passedGates: [],
    bands: [],
    attempts: [],
    handoffUnits: [],
    artifacts: [],
    tasks: [
      {
        slug: "euro-invoices",
        slotDir: ".wave/euro-invoices",
        stage: "Handoff",
        artifactCount: 3,
        handoffFiles: [".01.impl"],
        hasContext: true,
        hasReview: true,
        unitCount: 1,
      },
    ],
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
  };
  const c = createUiController("session-1", {
    rpc: { fetchSnapshot: async () => idleWithTasks, subscribe: () => () => {} },
    sidebarRight: { openResource: (addr) => opened.push(addr) },
  });
  await flush();
  const idleHtml = c.renderHtml();
  assert.match(idleHtml, /data-action="open-artifact" data-path="\.wave\/euro-invoices\/\.context"/);
  assert.match(idleHtml, /data-action="open-artifact" data-path="\.wave\/euro-invoices\/REVIEW\.md"/);
  assert.match(idleHtml, /data-action="open-artifact" data-path="\.wave\/euro-invoices\/\.01\.impl"/);
  c.handleAction("open-artifact", { path: ".wave/euro-invoices/.context" });
  assert.deepEqual(opened, ["dsh-resource://file/session/session-1/.wave/euro-invoices/.context"]);

  // Idle Files tab exposes discovered task files
  c.handleAction("select-phase", { phase: "files" });
  const filesHtml = c.renderHtml();
  assert.match(filesHtml, /euro-invoices · \.context/);
  assert.match(filesHtml, /euro-invoices · REVIEW\.md/);
  assert.match(filesHtml, /euro-invoices · \.01\.impl/);
  c.dispose();

  // Active header slotDir pill & concrete vs directory write-scope paths
  const active = createUiController("session-1", {
    rpc: {
      fetchSnapshot: async () => ({
        ...snapshot,
        stateTag: "Impl",
        slotDir: ".wave/euro-invoices",
        artifacts: [{ kind: "context", label: "Context", path: ".wave/euro-invoices/.context", exists: true, wave: 0 }],
        handoffUnits: [
          {
            id: "U1",
            dependsOn: [],
            requiredGates: ["GATE_BEH"],
            writePaths: ["src/orders.ts", "src/dir/", "src/*.spec.ts"],
          },
        ],
      }),
      subscribe: () => () => {},
    },
  });
  await flush();
  const activeHtml = active.renderHtml();
  assert.match(
    activeHtml,
    /class="stagePill slotLink" data-action="open-artifact" data-path="\.wave\/euro-invoices\/\.context"/
  );
  assert.match(activeHtml, /class="routePill scopeFileButton" data-action="open-artifact" data-path="src\/orders\.ts"/);
  assert.match(activeHtml, /<code class="routePill">src\/dir\/<\/code>/);
  assert.match(activeHtml, /<code class="routePill">src\/\*\.spec\.ts<\/code>/);
  active.dispose();
});

test("protocol lexer and parser support chained transitions, compact arrows, and malformed/oversized fallback", () => {
  const line = parseProtocolLine("[Orders.Order] In: Advance -> Draft->Pending->Paid -> Fx: Notify", "preview");
  assert.equal(line.ok, true);
  if (line.ok) {
    assert.deepEqual(
      line.segments.map((s) => s.kind),
      ["In", "Plain", "Plain", "Plain", "Fx"]
    );
    assert.equal(line.segments[0]?.node, "Orders.Order");
  }

  const chained = parseMessageProtocol("[Orders.Order] In: Advance -> Draft -> Pending -> Paid");
  assert.deepEqual(chained.machines[0]?.states, ["Draft", "Pending", "Paid"]);
  assert.deepEqual(
    chained.machines[0]?.transitions.map(({ from, to, trigger }) => ({ from, to, trigger })),
    [
      { from: "Draft", to: "Pending", trigger: "Advance" },
      { from: "Pending", to: "Paid", trigger: "Advance" },
    ]
  );

  const compact = parseMessageProtocol("[Orders.Order] In: Pay->Draft->Paid");
  assert.deepEqual(compact.machines[0]?.states, ["Draft", "Paid"]);
  assert.deepEqual(
    compact.machines[0]?.transitions.map(({ from, to, trigger }) => ({ from, to, trigger })),
    [{ from: "Draft", to: "Paid", trigger: "Pay" }]
  );

  // Arrows inside parentheses do not split a segment
  const parens = parseMessageProtocol("[Orders.Order] In: Check (a -> b) -> Draft -> Paid");
  assert.deepEqual(
    parens.machines[0]?.transitions.map(({ from, to, trigger }) => ({ from, to, trigger })),
    [{ from: "Draft", to: "Paid", trigger: "Check (a -> b)" }]
  );

  const nested = parseMessageProtocol("[A.B] In: Move([A -> B], Route(C → D)) → S->T");
  assert.deepEqual(
    nested.machines[0]?.transitions.map(({ from, to, trigger }) => ({ from, to, trigger })),
    [{ from: "S", to: "T", trigger: "Move([A -> B], Route(C → D))" }]
  );
  const unclosed = parseProtocolLine("[A.B] In: Move(A -> B", "preview");
  assert.equal(unclosed.ok, true);
  if (unclosed.ok)
    assert.deepEqual(
      unclosed.segments.map((s) => [s.node, s.kind]),
      [["A.B", "In"]]
    );

  // Oversized input returns empty without throwing
  const oversized = parseMessageProtocol("[Orders.Order] State: " + "x".repeat(70_000));
  assert.deepEqual(oversized, { machines: [], effects: [], steps: [], ast: { roots: [] } });
});

test("idle handoff task cards preserve CONTEXT diagrams and render completed design diagrams", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "se-ui-idle-diagrams-"));
  try {
    const slot = path.join(tmp, ".wave", "billing");
    fs.mkdirSync(path.join(slot, "designs"), { recursive: true });
    fs.writeFileSync(
      path.join(slot, ".context"),
      [
        "# Context: billing",
        "",
        "## Problem, Goals & Constraints",
        "Support multi-currency billing.",
        "",
        "## Domains",
        "### Domain: Billing",
        "#### Object: Invoice",
        "- **State**: `Draft`, `Issued`",
        "- **Behaviour**: `[Billing.Invoice] In: Issue -> Draft -> Issued`",
        "- **Side Effects**: none",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(slot, "designs", "02-billing.md"),
      "```text\n[Billing.Invoice] In: Settle -> Issued -> Paid\n```\n"
    );
    fs.writeFileSync(
      path.join(slot, ".01.impl"),
      JSON.stringify({
        units: [
          {
            id: "U1",
            protocolTraces: {
              tag: "Traces",
              flows: [{ id: "settle", trace: "[Billing.Invoice] In: Settle -> Issued -> Paid" }],
            },
          },
        ],
      })
    );

    const tasks = indexWorkspaceTasksReadOnly(tmp);
    assert.equal(tasks.length, 1);
    const task = tasks[0]!;
    assert.equal(task.stage, "Handoff");
    assert.equal(task.domainObjects?.length, 1);
    assert.equal(task.protocols?.length, 2);

    const precomputedLayouts = await precomputeSnapshotLayouts({ tasks });
    const c = createUiController("session-1", {
      rpc: {
        fetchSnapshot: async () => ({
          schemaVersion: 1,
          sequence: 0,
          runId: null,
          stateTag: "Idle",
          worktreeStage: "all",
          requiredGates: [],
          passedGates: [],
          bands: [],
          attempts: [],
          handoffUnits: [],
          artifacts: [],
          tasks,
          precomputedLayouts,
          activeScopes: [],
          failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
        }),
        subscribe: () => () => {},
      },
    });
    await flush();
    const html = c.renderHtml();
    // Both CONTEXT diagram and completed design/handoff protocol diagrams are visible on the Handoff card
    assert.match(html, /Draft → Issued: Issue/);
    assert.match(html, /Issued → Paid: Settle/);
    assert.match(html, /Expected test · U1 · settle/);
    c.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("protocol diagrams distinguish forward, self-loop, and return edges with WCAG/forced-colors CSS", async () => {
  const blocks = [
    {
      sourcePath: ".wave/orders/designs/02-flow.md",
      label: "02-flow",
      text: "[Orders.Order] In: Submit -> Draft -> Pending -> In: Retry -> Pending -> Pending -> In: Reopen -> Pending -> Draft",
    },
  ];
  const layouts = await precomputeSnapshotLayouts({ protocols: blocks });
  const html = renderProtocolVisualizer(blocks, (key) => key, "a11y", undefined, layouts);
  assert.match(html, /class="protocolEdge"/);
  assert.match(html, /class="protocolEdge protocolEdgeSelf"/);
  assert.match(html, /class="protocolEdgeHead protocolEdgeHeadSelf"/);
  assert.match(html, /class="protocolEdge protocolEdgeBack"/);
  assert.match(html, /class="protocolEdgeHead protocolEdgeHeadBack"/);

  const css = fs.readFileSync(path.resolve("packages/dsh-software-engineer-ui/src/view.module.css"), "utf8");
  assert.match(css, /@media \(prefers-contrast: more\)/);
  assert.match(css, /\.protocolSvgWrap:focus-visible/);
  assert.match(css, /\.protocolSvgNode rect\s*\{\s*fill:\s*Canvas;\s*stroke:\s*CanvasText;/);
});

test("state, relation, and sequence diagrams render as 2D layered graphs and UML sequence diagrams", async () => {
  const blocks = [
    {
      sourcePath: ".wave/orders/designs/03-lifecycle.md",
      label: "03-lifecycle",
      text: [
        "[Orders.Order] In: Pay -> Draft -> Paid -> Fx: Charge -> [Payments.Gateway] In: Charge -> Pending -> Captured -> stripe.live -> Receipt",
        "[Orders.Order] In: Cancel -> Draft -> Cancelled",
        "[Orders.Order] In: Retry -> Paid -> Paid",
        "[Orders.Order] In: Reopen -> Paid -> Draft",
        "[Orders.Order] In: Fail -> Err: CardDeclined",
        "[Web.Checkout] State: Ready\n  → View: Foreground(Form: enabled)\n  → Sub: BeforeUnload",
      ].join("\n"),
    },
  ];
  const layouts = await precomputeSnapshotLayouts({ protocols: blocks });
  const html = renderProtocolVisualizer(blocks, (key) => key, "real-diagrams", undefined, layouts);

  // 2D layered state machine: Draft branches into Paid and Cancelled on distinct Y coordinates
  const stateSection = html.slice(
    html.indexOf('aria-label="Orders.Order state diagram"'),
    html.indexOf('aria-label="Payments.Gateway state diagram"')
  );
  assert.match(stateSection, /protocolInitDot/);
  assert.match(stateSection, /protocolStateStart/);
  assert.match(stateSection, /protocolStateFinal/);
  assert.match(stateSection, /protocolStateError/);
  assert.match(stateSection, /protocolEdgeLabelBg/);
  assert.match(stateSection, /class="protocolEdge protocolEdgeSelf" d="M [^"]+ C /);
  assert.match(stateSection, /class="protocolEdge protocolEdgeBack" d="M [^"]+ L /);
  const paidY = stateSection.match(/<title>Paid<\/title>[^]*?<rect[^>]*y="([^"]+)"/)?.[1];
  const cancelledY = stateSection.match(/<title>Cancelled<\/title>[^]*?<rect[^>]*y="([^"]+)"/)?.[1];
  assert.ok(
    paidY && cancelledY && paidY !== cancelledY,
    `expected Paid (${paidY}) and Cancelled (${cancelledY}) on distinct 2D rows`
  );

  const gatewayState = html.slice(
    html.indexOf('aria-label="Payments.Gateway state diagram"'),
    html.indexOf('aria-label="objectLinks"')
  );
  assert.match(gatewayState, /protocolStateTerminal/);

  // CFSM causal effect graph renders component cards with accent bars, domain tones, and domain eyebrows (no init dots)
  const cfsmGraph = html.slice(html.indexOf('aria-label="objectLinks"'));
  assert.match(cfsmGraph, /protocolRelationNode protocolTone-[0-3]/);
  assert.match(cfsmGraph, /protocolNodeAccent/);
  assert.match(cfsmGraph, /protocolNodeDomain/);
  assert.match(cfsmGraph, /protocolNodeTitle/);
  assert.doesNotMatch(cfsmGraph, /protocolInitDot|protocolStateFinal/);
  assert.match(html, /Ready · View: Foreground\(Form: enabled\)/);
  assert.match(html, /Ready · Sub: BeforeUnload/);
  assert.doesNotMatch(html, /NaN|Infinity/);
});

test("CONTEXT DDD domain objects feed FSM state diagram and causal diagram without duplicating transitions", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "se-ui-domain-objects-"));
  try {
    const slot = path.join(tmp, ".wave", "orders");
    fs.mkdirSync(slot, { recursive: true });
    fs.writeFileSync(
      path.join(slot, ".context"),
      [
        "# Context: orders",
        "",
        "## Problem, Goals & Constraints",
        "Order lifecycle with notification side effect.",
        "",
        "## Domains",
        "### Domain: Orders",
        "#### Object: Order",
        "- **State**: `Draft`, `Pending`, `Cancelled`",
        "- **Behaviour**:",
        "  ```text",
        "  [Orders.Order] In: Submit -> Draft -> Pending",
        "  [Orders.Order] In: Submit -> Draft -> Pending",
        "  [Orders.Order] In: Cancel -> Pending -> Cancelled",
        "  ```",
        "- **Side Effects**:",
        "  ```text",
        "  [Orders.Order]",
        "    → Fx: EmitNotice -> [Notify.Mailer] In: Send",
        "  ```",
      ].join("\n")
    );

    const tasks = indexWorkspaceTasksReadOnly(tmp);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.domainObjects?.length, 1);

    const precomputedLayouts = await precomputeSnapshotLayouts({ tasks });
    const c = createUiController("session-1", {
      rpc: {
        fetchSnapshot: async () => ({
          schemaVersion: 1,
          sequence: 0,
          runId: null,
          stateTag: "Idle",
          worktreeStage: "all",
          requiredGates: [],
          passedGates: [],
          bands: [],
          attempts: [],
          handoffUnits: [],
          artifacts: [],
          tasks,
          precomputedLayouts,
          activeScopes: [],
          failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
        }),
        subscribe: () => () => {},
      },
    });
    await flush();
    const html = c.renderHtml();
    // FSM state diagram includes both Submit and Cancel transitions without duplicating Submit
    assert.match(html, /Draft → Pending: Submit/);
    assert.match(html, /Pending → Cancelled: Cancel/);
    assert.equal((html.match(/Draft → Pending: Submit/g) ?? []).length, 1);
    // Side effect is recorded on the object card and rendered in the sequence diagram
    assert.match(html, /Fx: EmitNotice/);
    assert.match(html, /Notify\.Mailer/);
    assert.doesNotMatch(html, /NaN|Infinity/);
    c.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Markdown DDD .context parses Problem/Goals/Constraints and Domain Objects into accurate FSM and unified causal diagrams", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "se-ui-md-context-"));
  try {
    const slot = path.join(tmp, ".wave", "orders-ddd");
    fs.mkdirSync(slot, { recursive: true });
    fs.writeFileSync(
      path.join(slot, ".context"),
      [
        "# Context: orders-ddd",
        "",
        "## Problem, Goals & Constraints",
        "Keep order payment atomic and reserve stock only after payment succeeds.",
        "- Goal: zero double-charges on duplicate webhooks.",
        "- Constraint: Orders and Inventory stay decoupled via messages.",
        "",
        "## Domains",
        "",
        "### Domain: Orders",
        "Order lifecycle bounded context.",
        "",
        "#### Object: Order",
        "- **State**: `None`, `Draft`, `AwaitingPayment`, `Paid`, `Cancelled`",
        "- **Behaviour**:",
        "  ```text",
        "  [Orders.Order] In: Create -> None -> Draft",
        "  [Orders.Order] In: Submit -> Draft -> AwaitingPayment",
        "  [Orders.Order] In: Submit -> Err: EmptyOrder",
        "  [Orders.Order] In: PaymentSucceeded (Fact) -> AwaitingPayment -> Paid",
        "  ```",
        "- **Side Effects**:",
        "  ```text",
        "  [Orders.Order]",
        "    → Fx: ChargeCard -> paymentPort -> [Orders.Order] In: PaymentSucceeded",
        "    → Fx: ReserveStock -> [Inventory.Stock] In: Reserve -> Available -> Reserved",
        "    → Fx: SendReceipt -> emailPort",
        "  ```",
        "",
        "### Domain: Inventory",
        "Stock reservation bounded context.",
        "",
        "#### Object: Stock",
        "- **State**: `Available`, `Reserved`",
        "- **Behaviour**:",
        "  ```text",
        "  [Inventory.Stock] In: Reserve -> Available -> Reserved",
        "  ```",
        "- **Side Effects**: none",
      ].join("\n")
    );

    const tasks = indexWorkspaceTasksReadOnly(tmp);
    assert.equal(tasks.length, 1);
    assert.match(tasks[0]!.problem ?? "", /Keep order payment atomic/);
    assert.equal(tasks[0]!.domainObjects?.length, 2);
    assert.equal(tasks[0]!.domainObjects?.[0]?.domain, "Orders");
    assert.equal(tasks[0]!.domainObjects?.[0]?.object, "Order");
    assert.deepEqual(tasks[0]!.domainObjects?.[0]?.states, ["None", "Draft", "AwaitingPayment", "Paid", "Cancelled"]);

    const precomputedLayouts = await precomputeSnapshotLayouts({ tasks });
    const c = createUiController("session-1", {
      rpc: {
        fetchSnapshot: async () => ({
          schemaVersion: 1,
          sequence: 0,
          runId: null,
          stateTag: "Idle",
          worktreeStage: "all",
          requiredGates: [],
          passedGates: [],
          bands: [],
          attempts: [],
          handoffUnits: [],
          artifacts: [],
          tasks,
          precomputedLayouts,
          activeScopes: [],
          failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
        }),
        subscribe: () => () => {},
      },
    });
    await flush();
    const html = c.renderHtml();
    // Both Domains & Domain Object FSMs render with concrete transitions and rejections
    assert.match(html, /None → Draft: Create/);
    assert.match(html, /Draft → AwaitingPayment: Submit/);
    assert.match(html, /AwaitingPayment → Paid: PaymentSucceeded/);
    assert.match(html, /Available → Reserved: Reserve/);
    assert.match(html, /Err: EmptyOrder/);
    // Unified causal effect graph includes self-feedback via non-dotted port, cross-domain handoff, and leaf port
    assert.match(html, /cfsm:context-domains/);
    assert.match(html, /ChargeCard/);
    assert.match(html, /via paymentPort/);
    assert.match(html, /ReserveStock/);
    assert.match(html, /Inventory\.Stock/);
    assert.match(html, /SendReceipt/);
    assert.match(html, /emailPort/);
    // Clean per-line notes without raw multi-line header dumps
    assert.doesNotMatch(html, /Fx: \[Orders\.Order\]/);
    // Wave insights includes DDD Domain summary for the 2-section .context
    assert.match(html, /Orders\.Order<\/strong> — 5 states/);
    assert.match(html, /Inventory\.Stock<\/strong> — 2 states/);
    assert.doesNotMatch(html, /NaN|Infinity/);
    c.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("UX extractions surface design headings/modes, context notes, unit contract fields, and unit-prioritized traces", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "se-ui-ux-"));
  try {
    const slot = path.join(tmp, ".wave", "checkout");
    fs.mkdirSync(path.join(slot, "designs"), { recursive: true });
    fs.writeFileSync(
      path.join(slot, ".context"),
      [
        "# Context: checkout",
        "",
        "## Problem, Goals & Constraints",
        "Checkout with idempotent payment.",
        "- Open question: Should expired carts auto-cancel?",
        "",
        "## Domains",
        "### Domain: Orders",
        "#### Object: Cart",
        "- **State**: `Draft`, `Paid`",
        "- **Behaviour**: `[Orders.Cart] In: Pay -> Draft -> Paid`",
        "- **Side Effects**: none",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(slot, "designs", "01-system-overview.md"),
      "## FR-1 Checkout\n\nProduction:\n```text\n[Orders.Cart] In: Pay -> Draft -> Paid\n```\n"
    );
    fs.writeFileSync(
      path.join(slot, ".01.impl"),
      JSON.stringify({
        metadata: {
          sequence: 1,
          summary: "Checkout",
          frCoverage: ["FR-1"],
          verifiedInvariants: ["no-double-charge"],
          deferredFrs: [],
        },
        units: [
          {
            id: "U1",
            slug: "cart-core",
            dependsOn: [],
            requiredGates: ["GATE_BEH"],
            frIds: ["FR-1"],
            invariantSlugs: ["no-double-charge"],
            domainShapes: ["CartState"],
            errorTypes: ["CartError::Expired"],
            roleInputs: {
              code: { writePaths: ["src/cart"] },
              tests: { writePaths: ["tests/cart.conformance.test.ts"] },
            },
            protocolTraces: {
              tag: "Traces",
              flows: [{ id: "cart-pay", trace: "[Orders.Cart] In: Pay -> Draft -> Paid" }],
            },
          },
          {
            id: "U2",
            slug: "payment-shell",
            dependsOn: ["U1"],
            requiredGates: ["GATE_BEH"],
            frIds: ["FR-2"],
            invariantSlugs: ["idempotent-charge"],
            domainShapes: ["PaymentIntent"],
            errorTypes: ["PaymentError::Timeout"],
            roleInputs: { code: { writePaths: ["src/pay"] }, tests: { writePaths: ["tests/pay.conformance.test.ts"] } },
            protocolTraces: {
              tag: "Traces",
              flows: [{ id: "pay-charge", trace: "[Payments.Pay] In: Charge -> Idle -> Charged" }],
            },
          },
        ],
      })
    );

    const tasks = indexWorkspaceTasksReadOnly(tmp);
    assert.equal(tasks.length, 1);
    const task = tasks[0]!;
    assert.match(task.problem ?? "", /Should expired carts auto-cancel\?/);
    assert.ok(task.protocols?.some((p) => p.label === "01-system-overview · FR-1 Checkout (Production)"));

    const idleCtrl = createUiController("session-idle", {
      rpc: {
        fetchSnapshot: async () => ({
          schemaVersion: 1,
          sequence: 0,
          runId: null,
          stateTag: "Idle",
          worktreeStage: "all",
          requiredGates: [],
          passedGates: [],
          bands: [],
          attempts: [],
          handoffUnits: [],
          artifacts: [],
          tasks,
          activeScopes: [],
          failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
        }),
        subscribe: () => () => {},
      },
    });
    await flush();
    const idleHtml = idleCtrl.renderHtml();
    assert.match(idleHtml, /Should expired carts auto-cancel\?/);
    assert.match(idleHtml, /01-system-overview · FR-1 Checkout \(Production\)/);
    assert.match(
      idleHtml,
      /<details class="protocolBlock contextUnverifiedBlock"><summary class="protocolSummary">Expected behaviour/
    );
    assert.match(idleHtml, /domainGroupHeader protocolTone-[0-3]/);
    idleCtrl.dispose();

    const slotIdx = indexSlotArtifactsReadOnly(tmp, ".wave/checkout", ".01.impl");
    const implCtrl = createUiController("session-impl", {
      rpc: {
        fetchSnapshot: async () => ({
          schemaVersion: 1,
          sequence: 1,
          runId: "run-1",
          stateTag: "Impl",
          worktreeStage: "all",
          slotDir: ".wave/checkout",
          handoffFile: ".01.impl",
          unitId: "U2",
          handoffUnitIndex: 1,
          requiredGates: ["GATE_BEH"],
          passedGates: [],
          bands: [],
          attempts: [],
          handoffUnits: slotIdx.handoffUnits,
          handoffSummary: slotIdx.handoffSummary,
          protocols: slotIdx.protocols,
          artifacts: slotIdx.artifacts,
          activeScopes: [],
          failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
        }),
        subscribe: () => () => {},
      },
    });
    await flush();
    const implHtml = implCtrl.renderHtml();
    assert.match(implHtml, /inspectorCard panelFocal/);
    assert.match(implHtml, /unitContractGrid/);
    assert.match(implHtml, /payment-shell/);
    assert.match(implHtml, /FRs: FR-2/);
    assert.match(implHtml, /Invariants: idempotent-charge/);
    assert.match(implHtml, /Domain shapes: PaymentIntent/);
    assert.match(implHtml, /Errors: PaymentError::Timeout/);
    // U2's expected test trace is ordered before U1's
    assert.ok(implHtml.indexOf("Expected test · U2 · pay-charge") < implHtml.indexOf("Expected test · U1 · cart-pay"));
    implCtrl.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ELK layout routes orthogonal edges, groups domain clusters, and renders interactive toolbar + observed overlays", async () => {
  const layout = await computeElkGraphLayout(
    ["A", "B", "C", "D"],
    [
      { from: 0, to: 1, label: "Start", label2: "/ Fx: init" },
      { from: 1, to: 2, label: "Step" },
      { from: 2, to: 3, label: "Finish" },
      { from: 0, to: 3, label: "FastTrack" },
    ],
    "state"
  );
  assert.ok(layout && layout.engine === "elk");
  const skipEdge = layout.edges.find((e) => e.from === 0 && e.to === 3);
  assert.ok(skipEdge && skipEdge.points.length >= 2, "expected orthogonal ELK route for A -> D");
  assert.ok(skipEdge.labelPos, "ELK should compute edge label coordinates");

  const relLayout = await computeElkGraphLayout(
    ["Orders.Cart", "Orders.Checkout", "Payments.Gateway"],
    [
      { from: 0, to: 1 },
      { from: 1, to: 2 },
    ],
    "relation"
  );
  assert.ok(relLayout?.clusters?.length === 1);
  assert.equal(relLayout.clusters[0]!.name, "Orders");

  const msg = (k: keyof typeof VIEW_MESSAGES.en, v?: Readonly<Record<string, string | number>>) =>
    VIEW_MESSAGES.en[k].replace(/\{(\w+)\}/g, (_, n: string) => String(v?.[n] ?? ""));
  const blocks = [
    {
      sourcePath: ".wave/demo/.01.impl",
      label: "Expected test · U1 · order-flow",
      text: "[Orders.Cart] In: Checkout -> Open -> Paid\n  → Fx: Charge -> [Payments.Gateway] In: Authorize -> Pending -> Settled",
    },
  ];
  const layouts = await precomputeSnapshotLayouts({ protocols: blocks });
  const html = renderProtocolVisualizer(
    blocks,
    msg,
    "test",
    [
      {
        flowId: "order-flow",
        sourcePath: ".dsh-traces/order-flow.trace",
        trace: "[Orders.Cart] In: Checkout -> Open -> Paid",
      },
    ],
    layouts
  );
  assert.match(html, /data-diagram-frame/);
  assert.match(html, /data-diagram-action="zoom-fit"/);
  assert.match(html, /data-interactive-graph/);
  assert.match(html, /edgeHitTarget/);
  assert.match(html, /protocolEdgeObserved/);
  assert.match(html, /protocolEdgeExpected/);
  assert.match(html, /Observed 1\/2/);
  assert.match(html, /2\/4S/);
  assert.match(html, /data-protocol-symbol="Orders\.Cart"/);
});

test("Wave 0..5 extractors populate traceability, architecture, insights, critical path DAG, and gate telemetry", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wave-all-"));
  try {
    const slot = path.join(tmp, ".wave", "billing");
    fs.mkdirSync(path.join(slot, "scratchs"), { recursive: true });
    fs.mkdirSync(path.join(slot, "researchs"), { recursive: true });
    fs.mkdirSync(path.join(slot, "designs"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "ref"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "provness", "billing", "no-double-charge", "v1"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "provness", "billing", "no-double-charge", "v2"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "adr"), { recursive: true });
    fs.mkdirSync(path.join(tmp, ".dsh-traces"), { recursive: true });

    fs.writeFileSync(
      path.join(slot, ".context"),
      [
        "# Context: billing",
        "",
        "## Problem, Goals & Constraints",
        "Prevent duplicate invoice charges.",
        "- Constraint: Zero external runtime deps; Core stays pure.",
        "",
        "## Domains",
        "### Domain: Billing",
        "#### Object: Invoice",
        "- **State**: `Open`, `Paid`",
        "- **Behaviour**: `[Billing.Invoice] In: Charge -> Open -> Paid`",
        "- **Side Effects**: none",
      ].join("\n")
    );

    fs.writeFileSync(
      path.join(slot, "scratchs", "c1_idempotency.md"),
      "KNOWN: Stripe uses Idempotency-Key.\nUNKNOWN: TTL policy.\nCONTESTED: Retry window."
    );
    fs.writeFileSync(
      path.join(slot, "scratchs", "rc1_review_idempotency.md"),
      [
        "# Cross-Examination: idempotency",
        "## Verdict: PASS",
        "## Claim Inventory",
        "| Claim | Status | Source |",
        "| --- | --- | --- |",
        "| Stripe key | VERIFIED | docs |",
        "| Old TTL | DISPUTED | RFC |",
        "## Coverage Gaps",
        "| Gap | Type | Priority |",
        "| --- | --- | --- |",
        "| Multi-currency | MISSING_UNKNOWN | High |",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(tmp, "ref", "INDEX.md"),
      "| Name | Kind | URL | Description | Node |\n| --- | --- | --- | --- | --- |\n| stripe | ref | https://example.com | API | C1 |"
    );
    fs.writeFileSync(
      path.join(slot, "researchs", "01-idempotency.md"),
      "# billing — idempotency\n## Synopsis\nIdempotent charges require durable keys.\n## Known Gaps\n- Missing TTL rule\n## Open Questions\n1. Key retention?"
    );

    fs.writeFileSync(
      path.join(slot, "designs", "01-system-overview.md"),
      [
        "# billing — System Overview",
        "## 5. Module / Crate Plan",
        "| Module/Crate | Action | Responsibility | Rationale |",
        "| --- | --- | --- | --- |",
        "| billing-core | create | Pure invoice FSM | Isolation |",
        "## 6. Functional Requirements",
        "| FR-id | Statement | Segment | Status | Design Section |",
        "| --- | --- | --- | --- | --- |",
        "| FR-1 | Idempotent charge | Core | addressed | §2 |",
        "## Invariants",
        "- no-double-charge: Never charge twice (shape, SEC)",
        "FV_REQUIRED: [no-double-charge]",
      ].join("\n")
    );

    fs.writeFileSync(
      path.join(slot, "designs", "02-app-architecture.md"),
      [
        "# billing — Application Design",
        "## §Error Topology",
        "ParseError for bad payload, DomainError for DuplicateCharge, InfraError for timeout.",
        "## §Crate / Module Implementation Plan",
        "| Module/Crate | Action | Primary Types | Message Protocol Flows | Error Types Scoped | R Requirements |",
        "| --- | --- | --- | --- | --- | --- |",
        "| billing-core | create | Invoice, ChargeKey | Charge | DomainError | ChargeGatewayPort |",
        "## §Security Findings",
        "- Replay attack prevented by ChargeKey uniqueness",
        "## §Surface Inventory",
        "| Surface | Type | User | Production-Required | Rationale |",
        "| --- | --- | --- | --- | --- |",
        "| BillingPanel | web | Operator | true | Inspect charges |",
      ].join("\n")
    );

    fs.writeFileSync(
      path.join(slot, "designs", "03-web-surface.md"),
      [
        "# billing — web Design",
        "## Job",
        "Let operators trigger and audit invoice charges.",
        "## Surfaces",
        "- ChargeButton",
        "## Void States",
        "- loading spinner, empty state, error banner, denied notice",
      ].join("\n")
    );

    fs.writeFileSync(
      path.join(tmp, "provness", "billing", "no-double-charge", "v1", "result.md"),
      "# no-double-charge\n## Verdict: COUNTEREXAMPLE\n## Invariant\nNever charge twice.\nquint run failed"
    );
    fs.writeFileSync(
      path.join(tmp, "provness", "billing", "no-double-charge", "v2", "result.md"),
      "# no-double-charge\n## Verdict: PROVED\n## Invariant\nNever charge twice.\nquint run ok"
    );

    fs.writeFileSync(
      path.join(slot, "scratchs", "p1_review_core.md"),
      "# Review: core\n## Verdict: PASS\n## Findings\n| Item | Severity | Location | Required Resolution |\n| --- | --- | --- | --- |\n| Ok | OK | §1 | none |"
    );
    fs.writeFileSync(
      path.join(slot, "REVIEW.md"),
      "# Pre-Impl Review\n## Verdict: PASS\n## Blockers\nNone\n## Gaps\nNone\n## Weak Specs\nNone"
    );
    fs.writeFileSync(
      path.join(tmp, "adr", "ADR-001.md"),
      "# ADR-001: Durable Charge Keys\n- Date: 2026-12-19\n- Status: Accepted\n- Scope: billing-core\nReferences ADR-000."
    );

    fs.writeFileSync(
      path.join(slot, ".01.impl"),
      JSON.stringify({
        metadata: {
          sequence: 1,
          summary: "Billing core",
          frCoverage: ["FR-1"],
          verifiedInvariants: ["no-double-charge"],
          deferredFrs: [],
          variant: "standard",
          strategies: ["clean-room"],
        },
        units: [
          {
            id: "U1",
            slug: "billing-core",
            waveGroup: 1,
            dependsOn: [],
            requiredGates: ["GATE_BEH", "GATE_SEC"],
            frIds: ["FR-1"],
            invariantSlugs: ["no-double-charge"],
            domainShapes: ["Invoice"],
            errorTypes: ["DuplicateCharge"],
            portDeps: ["ChargeGatewayPort"],
            protocolTraces: {
              tag: "Traces",
              flows: [{ id: "charge-ok", trace: "[Billing.Invoice] In: Charge -> Open -> Paid" }],
            },
            roleInputs: {
              code: { writePaths: ["src/billing-core.ts"], requirements: ["Pure step"] },
              tests: { writePaths: ["tests/billing.conformance.test.ts"], cases: ["Idempotent"] },
              gates: {
                GATE_BEH: ["Idempotency check passes"],
                GATE_PERF: [],
                GATE_RUN: [],
                GATE_SEC: [],
                GATE_DOCS: [],
              },
            },
          },
          {
            id: "U2",
            slug: "billing-ui",
            waveGroup: 2,
            dependsOn: ["U1"],
            requiredGates: ["GATE_BEH"],
            frIds: ["FR-1"],
            protocolTraces: { tag: "None", reason: "Pure layout view" },
            roleInputs: {
              code: { writePaths: ["src/billing-ui.ts"], requirements: [] },
              tests: { writePaths: ["tests/billing-ui.conformance.test.ts"], cases: [] },
              gates: { GATE_BEH: [], GATE_PERF: [], GATE_RUN: [], GATE_SEC: [], GATE_DOCS: [] },
            },
          },
        ],
      })
    );
    fs.writeFileSync(path.join(tmp, ".dsh-traces", "charge-ok.trace"), "[Billing.Invoice] In: Charge -> Open -> Paid");

    const indexed = indexSlotArtifactsReadOnly(tmp, ".wave/billing", ".01.impl");
    assert.equal(indexed.contextSummary?.domainObjects[0]?.domain, "Billing");
    assert.equal(indexed.contextSummary?.domainObjects[0]?.object, "Invoice");
    assert.equal(indexed.research?.verifiedClaims, 1);
    assert.equal(indexed.research?.disputedClaims, 1);
    assert.equal(indexed.overview?.modules[0]?.name, "billing-core");
    assert.equal(indexed.architecture?.modules[0]?.ports[0], "ChargeGatewayPort");
    assert.equal(indexed.surfaces?.[0]?.voidStates.denied, true);
    assert.equal(indexed.review?.verdict, "PASS");
    assert.equal(indexed.invariants[0]?.versions?.length, 2);
    assert.equal(indexed.invariants[0]?.tool, "quint");
    assert.equal(indexed.adrs[0]?.scope, "billing-core");
    assert.equal(indexed.handoffUnits[0]?.portDeps?.[0], "ChargeGatewayPort");
    assert.deepEqual(indexed.handoffUnits[0]?.gateCriteria?.GATE_BEH, ["Idempotency check passes"]);
    assert.equal(indexed.handoffUnits[1]?.protocolReason, "Pure layout view");
    assert.equal(indexed.observedTraces?.[0]?.flowId, "charge-ok");

    const gateMetrics = parseGateObserveMetrics([
      { role: "GATE_BEH", verdict: "PASS", summary: 'OBSERVE: {"TEST_PASSED":12,"TEST_FAILED":0,"LINT_WARNS":0}' },
      { role: "GATE_PERF", verdict: "PASS", summary: "SIZE_DELTA=1024 COMPILE_TIME=2.4" },
    ]);
    assert.equal(gateMetrics.length, 2);
    assert.equal(gateMetrics[0]!.metrics.TEST_PASSED, 12);

    const html = renderOperatorPanelHtml({
      selection: { tag: "None" },
      layout: "single-column",
      bodyPresence: "Foreground",
      guideModalPresence: "Unmounted",
      livePhase: "impl",
      viewPhase: "impl",
      isPeeking: false,
      phases: [
        { id: "context", index: 1, status: "done" },
        { id: "execute", index: 2, status: "done" },
        { id: "impl", index: 3, status: "active" },
      ],
      reducedMotion: false,
      headerBadge: { label: "Impl", tone: "active", glyph: "◐" },
      alertBanner: null,
      freshnessBanner: null,
      notice: { tag: "None" },
      copyAnnouncement: null,
      remote: {
        tag: "Ready",
        freshness: "Live",
        snapshot: {
          schemaVersion: 1,
          sequence: 5,
          runId: "run-b",
          stateTag: "Impl",
          worktreeStage: "all",
          slotDir: ".wave/billing",
          handoffFile: ".01.impl",
          unitId: "U1",
          handoffUnitIndex: 0,
          requiredGates: ["GATE_BEH", "GATE_SEC"],
          passedGates: ["GATE_BEH"],
          bands: [],
          attempts: [],
          activeScopes: [],
          failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
          ...indexed,
          gateMetrics,
          timeline: [
            { seq: 1, label: "StartPipeline", kind: "wave", wave: 0 },
            { seq: 2, label: "RewindToWave", kind: "rewind", wave: 2 },
            { seq: 3, label: "RecordGatePass", kind: "gate" },
          ],
        },
      },
    });
    assert.match(html, /End-to-End Traceability/);
    assert.match(html, /Architecture &amp; Port Map/);
    assert.match(html, /Wave Evidence &amp; Insights/);
    assert.match(html, /Execution Timeline &amp; Gate Telemetry/);
    assert.match(html, /data-critical="true"/);
    assert.match(html, /Critical path 2/);
    assert.match(html, /dagGroupBox/);
    assert.match(html, /Observed 1\/1/);
    assert.match(html, /TEST_PASSED=12/);
    assert.match(html, /Ports: ChargeGatewayPort/);
    assert.match(html, /Requirements \(1\)/);
    assert.match(html, /Test cases \(1\)/);
    assert.match(html, /Gate criteria \(1\)/);
    assert.match(html, /Idempotency check passes/);
    assert.match(html, /clean-room/);
    assert.match(html, /6 stages/);
    assert.match(html, /Billing\.Invoice<\/strong> — 2 states/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Host marked GFM lexer, ELK orthogonal pre-layout, and Protocol AST preserve flags, queries, and Fx keys", async () => {
  const md = [
    "# System Overview",
    "```markdown",
    "## Fake Heading Inside Fence",
    "| Fake | Table |",
    "| --- | --- |",
    "| x | y |",
    "```",
    "## Real Table",
    "| ColA | ColB |",
    "| --- | --- |",
    "| alpha | beta |",
  ].join("\n");
  const { sections } = lexMarkedSections(md);
  assert.equal(
    sections.some((s) => /Fake Heading/.test(s.heading)),
    false,
    "fenced headings must not become sections"
  );
  assert.equal(
    sections.some((s) => /Real Table/.test(s.heading)),
    true
  );

  const traceText =
    "[Orders.Order] In: Pay (duplicate)\n  → Draft -> Paid (Fx = [])\n  → Fx(charge): ChargeCard\n[Orders.Order] Query: Status -> read.fake -> OrderView";
  const parsed = parseMessageProtocol(traceText);
  assert.ok(parsed.ast && parsed.ast.roots.length === 2);
  assert.equal(
    parsed.steps.some((s) => s.kind === "query"),
    true
  );
  assert.deepEqual(parsed.machines[0]?.transitions[0]?.flags, ["duplicate", "noFx"]);
  assert.equal(parsed.machines[0]?.transitions[0]?.triggerKind, "duplicate");
  assert.equal(parsed.machines[0]?.transitions[0]?.output, "Fx(charge): ChargeCard");
  assert.deepEqual(parsed.machines[0]?.queries, [
    { query: "Status", port: "read.fake", portMode: "fake", returns: "OrderView" },
  ]);

  const elkLayout = await computeElkGraphLayout(
    ["Draft", "Pending", "Paid"],
    [
      { from: 0, to: 1 },
      { from: 1, to: 2 },
      { from: 0, to: 2 },
    ],
    "state"
  );
  assert.ok(elkLayout && elkLayout.engine === "elk");
  assert.equal(elkLayout.nodes.length, 3);
  assert.equal(elkLayout.edges.length, 3);

  const precomputed = await precomputeSnapshotLayouts({
    protocols: [{ sourcePath: ".wave/demo/.01.impl", label: "Expected test · U1 · pay", text: traceText }],
  });
  const payOrderKey = machineLayoutKey(
    protocolBlockKey(".wave/demo/.01.impl", "Expected test · U1 · pay"),
    "Orders.Order"
  );
  assert.ok(precomputed[payOrderKey]);
  const msg = (k: keyof typeof VIEW_MESSAGES.en, v?: Readonly<Record<string, string | number>>) =>
    VIEW_MESSAGES.en[k].replace(/\{(\w+)\}/g, (_, n: string) => String(v?.[n] ?? ""));
  const html = renderProtocolVisualizer(
    [{ sourcePath: ".wave/demo/.01.impl", label: "Expected test · U1 · pay", text: traceText }],
    msg,
    "elk-test",
    undefined,
    precomputed
  );
  assert.match(html, /data-layout-engine="elk"/);
  assert.match(html, />ELK</);
});

test("parseMessageProtocol extracts 2-layer Extended FSM and causal effect links losslessly", () => {
  const full = [
    "[Web.Checkout] State: Ready(tab = Payment)",
    "  → View: Foreground(PaymentForm: enabled) | Hidden(ShippingForm)",
    "  → Sub: BeforeUnload (while dirty)",
    "  → In: Click(Submit)",
    "    → Ready -> Submitting",
    "    → View: Foreground(PaymentForm: disabled)",
    "    → Fx(charge): POST /orders/:id/submit",
    "      → [Orders.Order] In: Submit",
    "        → Draft -> AwaitingPayment",
    "        → Fx: ChargeCard",
    "          → paymentPort.live (retry, timeout)",
    "            → [Orders.Order] In: PaymentSucceeded (Fact)",
    "              → AwaitingPayment -> Paid",
    "              → Fx: SendReceipt -> emailPort.live",
    "              → Fx: ReserveStock -> [Inventory.Stock] In: Reserve -> Available -> Reserved",
    "              → Fx: NotifyPaid -> [Web.Checkout] In: ChargeOk(id)",
    "                → Submitting -> Done",
    "[Orders.Order] In: Submit -> Err: EmptyOrder (S unchanged, Fx = [])",
    "[Orders.Order] Query: GetById -> readRepo.db -> OrderView",
  ].join("\n");

  const parsed = parseMessageProtocol(full);
  const checkout = parsed.machines.find((m) => m.name === "Web.Checkout");
  const order = parsed.machines.find((m) => m.name === "Orders.Order");
  const stock = parsed.machines.find((m) => m.name === "Inventory.Stock");
  assert.ok(checkout && order && stock);

  // Parameterized state is normalized to base state name with params, views, and subs preserved
  assert.equal(checkout.initialState, "Ready");
  assert.deepEqual(checkout.states, ["Ready", "Submitting", "Done"]);
  const readyDetail = checkout.stateDetails.find((s) => s.name === "Ready");
  assert.equal(readyDetail?.params, "tab = Payment");
  assert.deepEqual(readyDetail?.views, ["Foreground(PaymentForm: enabled) | Hidden(ShippingForm)"]);
  assert.deepEqual(readyDetail?.subs, ["BeforeUnload (while dirty)"]);
  const submittingDetail = checkout.stateDetails.find((s) => s.name === "Submitting");
  assert.deepEqual(submittingDetail?.views, ["Foreground(PaymentForm: disabled)"]);

  // Fact flag propagates to transition; stateless Err is recorded on machine
  const paidTx = order.transitions.find((t) => t.from === "AwaitingPayment" && t.to === "Paid");
  assert.equal(paidTx?.triggerKind, "fact");
  assert.deepEqual(paidTx?.flags, ["fact"]);
  const errTx = order.transitions.find((t) => t.error === "EmptyOrder");
  assert.ok(errTx);
  assert.equal(errTx.from, "*");
  assert.equal(errTx.to, "*");
  assert.deepEqual(errTx.flags, ["noFx", "unchanged"]);

  // Query is extracted with port and return type
  assert.deepEqual(order.queries, [{ query: "GetById", port: "readRepo.db", returns: "OrderView" }]);

  // Causal effect graph captures Fx -> Port(mode, annotations) -> Target.In
  const chargeFx = parsed.effects.find((e) => e.intent === "ChargeCard");
  assert.equal(chargeFx?.fromNode, "Orders.Order");
  assert.equal(chargeFx?.port, "paymentPort.live");
  assert.equal(chargeFx?.portMode, "live");
  assert.deepEqual(chargeFx?.portAnnotations, ["retry", "timeout"]);
  assert.equal(chargeFx?.toNode, "Orders.Order");
  assert.equal(chargeFx?.toInput, "PaymentSucceeded");
  assert.equal(chargeFx?.toInputKind, "fact");

  const reserveFx = parsed.effects.find((e) => e.intent === "ReserveStock");
  assert.equal(reserveFx?.fromNode, "Orders.Order");
  assert.equal(reserveFx?.toNode, "Inventory.Stock");
  assert.equal(reserveFx?.toInput, "Reserve");
});

test("3-phase stepper rail reflects Context, Execute, and Impl with aria-current and grouped Command Guide", async () => {
  const makeCtrl = (stateTag: "Idle" | "Pipeline" | "Impl") =>
    createUiController("session-phase", {
      rpc: {
        fetchSnapshot: async () => ({
          ...snapshot,
          stateTag,
          wave: stateTag === "Pipeline" ? 2 : undefined,
          unitId: stateTag === "Impl" ? "U1" : undefined,
        }),
        subscribe: () => () => {},
      },
    });

  const cIdle = makeCtrl("Idle");
  await flush();
  const idleHtml = cIdle.renderHtml();
  assert.match(idleHtml, /data-live-phase="context"/);
  assert.match(idleHtml, /aria-current="step"[^>]*data-phase="context" data-phase-status="active"/);
  assert.match(idleHtml, /data-phase="execute" data-phase-status="pending"/);
  assert.match(idleHtml, /data-phase="impl" data-phase-status="pending"/);
  cIdle.dispatch({ tag: "OpenGuide" });
  const guideHtml = cIdle.renderHtml();
  assert.match(guideHtml, /1\. Context · Scope &amp; Domain/);
  assert.match(guideHtml, /2\. Execute · Exploration &amp; Sign-Off/);
  assert.match(guideHtml, /3\. Impl · Real Coding &amp; Gates/);
  cIdle.dispose();

  const cExec = makeCtrl("Pipeline");
  await flush();
  const execHtml = cExec.renderHtml();
  assert.match(execHtml, /data-live-phase="execute"/);
  assert.match(execHtml, /data-phase="context" data-phase-status="done"/);
  assert.match(execHtml, /aria-current="step"[^>]*data-phase="execute" data-phase-status="active"/);
  cExec.handleAction("select-phase", { phase: "context" });
  const peekHtml = cExec.renderHtml();
  assert.match(peekHtml, /peekBanner/);
  assert.match(peekHtml, /data-action="follow-live"/);
  cExec.handleAction("follow-live", {});
  assert.equal(cExec.getViewModel().viewPhase, "execute");
  cExec.dispose();

  const cImpl = makeCtrl("Impl");
  await flush();
  const implHtml = cImpl.renderHtml();
  assert.match(implHtml, /data-live-phase="impl"/);
  assert.match(implHtml, /data-phase="execute" data-phase-status="done"/);
  assert.match(implHtml, /aria-current="step"[^>]*data-phase="impl" data-phase-status="active"/);
  cImpl.dispose();
});

test("ELK-only renderer outputs full UML statechart compartments, edge semantics, merged CFSM, and context/task ELK layouts without legacy fallback", async () => {
  const fullTrace = [
    "[Orders.Order] State: Pending(id = 42)",
    "  → View: OrderCard(Pending)",
    "  → Sub: PaymentWebhook",
    "  → In: Pay",
    "    → Pending -> Paid",
    "    → Fx(charge): ChargeCard",
    "      → paymentPort.live (retry)",
    "        → [Orders.Ledger] In: Credit (Fact)",
    "          → Open -> Settled",
    "  → In: RetryPay (duplicate)",
    "    → Pending -> Paid (Fx = [])",
    "  → In: Expire",
    "    → Pending -> Failed",
    "    → Err: Timeout",
  ].join("\n");
  const secondTrace = [
    "[Orders.Ledger] In: Reconcile",
    "  → Settled -> Archived",
    "  → Fx(audit): WriteAudit",
    "    → auditPort.live",
    "[Orders.Order] In: Refund",
    "  → Paid -> Refunded",
  ].join("\n");
  const protocols = [
    { sourcePath: ".wave/demo/.01.impl", label: "Flow A", text: fullTrace },
    { sourcePath: ".wave/demo/.01.impl", label: "Flow B", text: secondTrace },
  ];
  const domainObjects = [
    {
      domain: "Orders",
      object: "Cart",
      states: ["Empty", "Active", "CheckedOut"],
      behaviour: ["AddItem: Empty -> Active", "Checkout: Active -> CheckedOut"],
      sideEffects: ["EmitCartUpdated"],
    },
  ];

  const layouts = await precomputeSnapshotLayouts({
    protocols,
    contextDomainObjects: domainObjects,
  });
  const flowAOrderKey = machineLayoutKey(protocolBlockKey(".wave/demo/.01.impl", "Flow A"), "Orders.Order");
  const flowBOrderKey = machineLayoutKey(protocolBlockKey(".wave/demo/.01.impl", "Flow B"), "Orders.Order");
  assert.ok(layouts[flowAOrderKey], "must precompute Flow A state machine ELK layout");
  assert.ok(layouts[flowBOrderKey], "must precompute Flow B same-named machine without colliding with Flow A");
  assert.equal(layouts[flowAOrderKey]!.nodes.length, 3);
  assert.equal(layouts[flowBOrderKey]!.nodes.length, 2);
  assert.ok(layouts["cfsm:merged"], "must precompute merged System CFSM ELK layout");
  assert.ok(layouts["ctx:Orders.Cart"], "must precompute context domain object ELK layout");
  // Parallel transitions Pending -> Paid (Pay + RetryPay) must both have distinct ELK edge routes
  const parallelRoutes = layouts[flowAOrderKey]!.edges.filter((e) => e.from === 0 && e.to === 1);
  assert.equal(parallelRoutes.length, 2, "parallel transitions must preserve distinct ELK routes");
  assert.ok(parallelRoutes[0]!.labelPos, "ELK must compute edge label position");

  const msg = (k: keyof typeof VIEW_MESSAGES.en, v?: Readonly<Record<string, string | number>>) =>
    VIEW_MESSAGES.en[k].replace(/\{(\w+)\}/g, (_, n: string) => String(v?.[n] ?? ""));

  // ELK renders full UML statechart compartments and rich transition semantics; missing ELK layout never falls back to legacy Sugiyama
  const html = renderProtocolVisualizer(protocols, msg, "fsm-rich", undefined, layouts);
  assert.match(html, /data-layout-engine="elk"/);
  assert.match(html, />ELK</);
  assert.match(html, /protocolStateBox/);
  assert.match(html, /protocolStateDivider/);
  assert.match(html, /protocolStateCompartment/);
  assert.match(html, /entry \/ OrderCard\(Pending\)/);
  assert.match(html, /do \/ PaymentWebhook/);
  assert.match(html, /protocolEdgeError/);
  assert.match(html, /protocolEdgeDup/);
  assert.match(html, /\[DUP·NO-FX\]/);
  const withoutElk = renderProtocolVisualizer(protocols, msg, "fsm-no-elk");
  assert.doesNotMatch(withoutElk, /<svg\b/);

  // Context diagrams also render with ELK when precomputedLayouts are provided
  const ctxHtml = renderContextMachines(domainObjects, msg, layouts);
  assert.match(ctxHtml, /data-layout-engine="elk"/);

  // Host observer getLatestSnapshotAsync awaits ELK so first HTTP fetch returns ELK layouts immediately
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-ui-elk-async-"));
  try {
    fs.mkdirSync(path.join(ws, ".wave", "demo"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, ".wave", "demo", ".context"),
      [
        "# Context: demo",
        "",
        "## Problem, Goals & Constraints",
        "Demo shopping cart.",
        "",
        "## Domains",
        "### Domain: Orders",
        "#### Object: Cart",
        "- **State**: `Empty`, `Active`",
        "- **Behaviour**: `[Orders.Cart] In: AddItem -> Empty -> Active`",
        "- **Side Effects**: none",
      ].join("\n"),
      "utf8"
    );
    let provided: WorkflowUiObserverService | undefined;
    const cleanups: (() => void)[] = [];
    applyUiPlugin({
      on: () => () => {},
      effect: (fn) => {
        const d = fn();
        if (d) cleanups.push(d);
        return () => d?.();
      },
      provide: (_name, svc) => {
        provided = svc as WorkflowUiObserverService;
      },
    });
    assert.ok(provided?.getLatestSnapshotAsync);
    const snap = await provided!.getLatestSnapshotAsync("sess-elk", ws);
    assert.ok(
      snap?.precomputedLayouts?.["ctx:task:demo:Orders.Cart"],
      "first async snapshot must include scoped task ELK layouts"
    );
    for (const d of cleanups) d();
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("indentation-sensitive protocol readers and formal EFSM/CFSM lint checks (reachability, determinism, unspecified reception)", () => {
  // 1. Readers & normalizers preserve indentation and emit valid '→ ' children
  const md = [
    "### Checkout",
    "Production:",
    "```text",
    "",
    "  → [Orders.Order] In: Submit -> Draft -> Paid",
    "```",
    "```text",
    "[Web.Checkout] State: Ready(tab = Payment)",
    "  → In: Click(Submit)",
    "    → Ready -> Submitting",
    "```",
  ].join("\n");
  const blocks = extractProtocolBlocksFromMarkdown("designs/01.md", "01", md);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0]!.text, "  → [Orders.Order] In: Submit -> Draft -> Paid");
  assert.ok(lintParsedProtocol(parseMessageProtocol(blocks[0]!.text)).some((d) => d.code === "indentation-error"));
  assert.equal(lintParsedProtocol(parseMessageProtocol(blocks[1]!.text)).length, 0);

  const fxNormalized = normalizeDomainSideEffectTrace("Orders.Order", "SendReceipt -> emailPort.live");
  assert.equal(fxNormalized, "[Orders.Order]\n  → Fx: SendReceipt -> emailPort.live");
  assert.equal(lintParsedProtocol(parseMessageProtocol(fxNormalized!)).length, 0);

  const multiLineBeh = "[Orders.Order] State: Draft\n  → In: Submit\n    → Draft -> Paid";
  assert.equal(normalizeDomainBehaviourTrace("Orders.Order", `\n${multiLineBeh}\n`), multiLineBeh);

  // 2. Canonical Production & Tests blocks pass with zero false-positive diagnostics
  const canonicalProd = [
    "[Web.Checkout] State: Ready(tab = Payment)",
    "  → View: Foreground(PaymentForm: enabled) | Hidden(ShippingForm)",
    "  → Sub: BeforeUnload (while dirty)",
    "  → In: Click(Submit)",
    "    → Ready -> Submitting",
    "    → View: Foreground(PaymentForm: disabled)",
    "    → Fx(charge): POST /orders/:id/submit",
    "      → [Orders.Order] In: Submit",
    "        → Draft -> AwaitingPayment",
    "        → Fx: ChargeCard",
    "          → paymentPort.live (retry, timeout)",
    "            → [Orders.Order] In: PaymentSucceeded (Fact)",
    "              → AwaitingPayment -> Paid",
    "              → Fx: SendReceipt -> emailPort.live",
    "              → Fx: ReserveStock -> [Inventory.Stock] In: Reserve -> Available -> Reserved",
    "              → Fx: NotifyPaid -> [Web.Checkout] In: ChargeOk(id)",
    "                → Submitting -> Done",
    "                → Fx: Navigate(/receipt/:id) -> routerPort.live",
  ].join("\n");
  assert.deepEqual(lintParsedProtocol(parseMessageProtocol(canonicalProd)), []);
  const canonicalTabbed = canonicalProd.replace(/^( +)/gm, (m) => "\t".repeat(m.length / 2));
  assert.deepEqual(lintParsedProtocol(parseMessageProtocol(canonicalTabbed)), []);
  assert.deepEqual(
    parseMessageProtocol(canonicalTabbed).machines.map((m) => m.name),
    parseMessageProtocol(canonicalProd).machines.map((m) => m.name)
  );

  // .context deliverables enforce the same strict indentation hierarchy and surface diagnostics
  const badContextHtml = renderContextMachines(
    [
      {
        domain: "Orders",
        object: "Order",
        states: ["Draft", "Paid"],
        behaviour: ["[Orders.Order] In: Submit\n\t→ Draft -> Paid\n  → Fx: Mixed"],
        sideEffects: [],
      },
    ],
    (k) => k
  );
  assert.match(badContextHtml, /indentation-error/);
  assert.match(badContextHtml, /do not mix tabs and spaces/);

  // 3. Formal BFS reachability detects disconnected cycles (X -> Y -> X unreachable from s0)
  const disconnectedCycle = [
    "[Orders.Order] State: Draft",
    "  → In: Submit -> Draft -> Paid",
    "[Orders.Order] In: LoopA -> GhostA -> GhostB",
    "[Orders.Order] In: LoopB -> GhostB -> GhostA",
  ].join("\n");
  const cycleDiags = lintParsedProtocol(parseMessageProtocol(disconnectedCycle));
  assert.ok(cycleDiags.some((d) => d.code === "unreachable-state" && d.message.includes("GhostA")));
  assert.ok(cycleDiags.some((d) => d.code === "unreachable-state" && d.message.includes("GhostB")));

  // 4. EFSM determinism detects δ(s, i) branching to distinct target states
  const nonDet = [
    "[Orders.Order] In: Submit -> Draft -> Pending",
    "[Orders.Order] In: Submit -> Draft -> Cancelled",
  ].join("\n");
  assert.ok(lintParsedProtocol(parseMessageProtocol(nonDet)).some((d) => d.code === "non-deterministic-transition"));

  // 5. Brand-Zafiropulo CFSM unspecified reception detects unhandled !M sent to modeled target
  const unspecRec = [
    "[Orders.Order] In: Submit -> Draft -> Paid",
    "  → Fx: Ping -> [Billing.Ledger] In: UnknownEvent",
    "[Billing.Ledger] In: Record -> Idle -> Recorded",
  ].join("\n");
  assert.ok(
    lintParsedProtocol(parseMessageProtocol(unspecRec)).some(
      (d) => d.code === "unspecified-reception" && d.node === "Billing.Ledger"
    )
  );

  // 6. TyDD Fact non-rejectability: external Facts cannot be refused with Err(E)
  const rejectedFact = "[Orders.Order] In: PaymentSucceeded (Fact) -> Err: InvalidTransition";
  assert.ok(
    lintParsedProtocol(parseMessageProtocol(rejectedFact)).some(
      (d) => d.code === "fact-rejected" && d.severity === "error"
    )
  );

  // 7. Error atomicity: Err(E) must not mutate state or emit side effects
  const impureErr = [
    "[Orders.Order] In: Submit",
    "  → Draft -> Paid",
    "  → Err: EmptyOrder",
    "  → Fx: ChargeCard -> paymentPort.live",
  ].join("\n");
  const impureDiags = lintParsedProtocol(parseMessageProtocol(impureErr));
  assert.ok(impureDiags.some((d) => d.code === "error-atomicity-violation" && d.message.includes("mutates state")));
  assert.ok(impureDiags.some((d) => d.code === "error-atomicity-violation" && d.message.includes("side effect")));

  // 8. CFSM subsystem boundary isolation: no direct cross-node call without Fx/Query
  const directCall = [
    "[Orders.Order] In: Submit",
    "  → Draft -> Paid",
    "  → [Inventory.Stock] In: Reserve -> Available -> Reserved",
  ].join("\n");
  assert.ok(
    lintParsedProtocol(parseMessageProtocol(directCall)).some(
      (d) => d.code === "direct-cross-node-call" && d.node === "Orders.Order"
    )
  );

  // 9. Context renderer surfaces cross-object unspecified-reception and new formal errors
  const contextDiagHtml = renderContextMachines(
    [
      {
        domain: "Orders",
        object: "Order",
        states: [],
        behaviour: [
          [
            "[Orders.Order] State: Draft",
            "  → In: Submit",
            "    → Draft -> Paid",
            "    → Fx: Ping -> [Billing.Ledger] In: UnknownEvent",
          ].join("\n"),
        ],
        sideEffects: [],
      },
      {
        domain: "Billing",
        object: "Ledger",
        states: [],
        behaviour: ["[Billing.Ledger] In: Record -> Idle -> Recorded"],
        sideEffects: [],
      },
    ],
    (k) => k
  );
  assert.match(contextDiagHtml, /unspecified-reception/);
});

test("Unified world-model .context (>512 chars) renders accurate counts, subheadings, FSMs, and CFSM In: labels", async () => {
  const richOrderBlock = [
    "[Orders.Order] State: Draft",
    "  → In: Submit",
    "    → Draft -> AwaitingPayment",
    "    → Fx: ChargeCard -> [Billing.Charge] In: Create",
    "  → In: Submit -> Err: EmptyOrder (S unchanged, Fx = [])",
    "  → In: Cancel",
    "    → Draft -> Cancelled",
    "",
    "[Orders.Order] State: AwaitingPayment",
    "  → In: PaymentSucceeded (Fact)",
    "    → AwaitingPayment -> Paid",
    "    → Fx: ReserveStock -> [Inventory.Stock] In: Reserve",
    "    → Fx: SendReceipt",
    "  → In: PaymentSucceeded (Fact, duplicate)",
    "    → Paid -> Paid (Fx = [])",
    "  → In: PaymentFailed (Fact)",
    "    → AwaitingPayment -> Failed",
    "    → Fx: ReleaseHold -> [Billing.Charge] In: Void",
  ].join("\n");
  assert.ok(richOrderBlock.length > 512, "fixture must exceed legacy 512-char limit");

  const contextMd = [
    "# Context: checkout-world",
    "",
    "## Problem, Goals & Constraints",
    "### Problem",
    "Duplicate payment webhooks currently reserve inventory twice.",
    "### Goals",
    "- Order transitions cleanly from Draft to Paid and reserves Stock once.",
    "### Constraints",
    "- Duplicate PaymentSucceeded facts must be idempotent no-ops.",
    "",
    "## Domains",
    "",
    "### Domain: Orders",
    "Order lifecycle rules.",
    "",
    "#### Object: Order",
    "```text",
    richOrderBlock,
    "```",
    "",
    "### Domain: Inventory",
    "Stock reservation rules.",
    "",
    "#### Object: Stock",
    "```text",
    "[Inventory.Stock] State: Available",
    "  → In: Reserve",
    "    → Available -> Reserved",
    "```",
  ].join("\n");

  const summary = parseContextDocument(contextMd);
  assert.equal(summary.domainObjects.length, 2, "must not drop >512-char unified Domain Object");
  const precomputedLayouts = await precomputeSnapshotLayouts({ contextDomainObjects: summary.domainObjects });
  const snap: WorkflowUiSnapshot = {
    schemaVersion: 1,
    sequence: 1,
    runId: "run-world",
    stateTag: "Pipeline",
    slotDir: ".wave/checkout-world",
    worktreeStage: "all",
    requiredGates: [],
    passedGates: [],
    bands: [],
    attempts: [],
    handoffUnits: [],
    artifacts: [],
    activeScopes: [],
    failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
    contextSummary: summary,
    precomputedLayouts,
  };
  const c = createUiController("session-world", {
    rpc: {
      fetchSnapshot: async () => snap,
      subscribe: () => () => {},
    },
  });
  await flush();
  c.dispatch({ tag: "SelectPhase", phase: "context" });
  const html = c.renderHtml();
  c.dispose();

  // 1. Accurate Phase 0 heading and structured subheadings (no raw ###)
  assert.match(html, /Phase 0 · Problem, Goals &amp; Constraints/);
  assert.match(html, /<h4 class="guidePhaseHeading">Problem<\/h4>/);
  assert.match(html, /<h4 class="guidePhaseHeading">Goals<\/h4>/);
  assert.match(html, /<h4 class="guidePhaseHeading">Constraints<\/h4>/);
  assert.doesNotMatch(html, /### Problem/);

  // 2. Real parsed state/transition/fx counts in Insights (never 0 states · 1 behaviour · 0 fx)
  assert.match(html, /Orders\.Order<\/strong> — 5 states · 6 transitions · 4 fx/);
  assert.match(html, /Inventory\.Stock<\/strong> — 2 states · 1 transitions · 0 fx/);

  // 3. ELK state machine diagrams + error chip + CFSM causal graph with target In: labels
  assert.match(html, /data-layout-engine="elk"/);
  assert.match(html, /Err: EmptyOrder/);
  assert.match(html, /Object interactions · Domains/);
  assert.match(html, /ReserveStock/);
  assert.match(html, /In: Reserve/);
  assert.match(html, /ChargeCard/);
  assert.match(html, /In: Create/);
});
