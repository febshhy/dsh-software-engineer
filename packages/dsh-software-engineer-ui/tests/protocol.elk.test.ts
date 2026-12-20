import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { renderUnitDependencyGraph } from "../src/graph.js";
import { precomputeSnapshotLayouts } from "../src/indexer.elk.js";
import { hydrateSnapshotFromJournalReadOnlyAsync, parseVerifiedJournalFrame } from "../src/indexer.js";
import { VIEW_MESSAGES } from "../src/messages.js";
import { BASE_SNAPSHOT } from "./controller.harness.js";

test("Unit dependency DAG uses ELK orthogonal routing when precomputedLayouts contains unit-dag", async () => {
  const handoffUnits = [
    { id: "U1", dependsOn: [], requiredGates: ["GATE_BEH" as const], writePaths: [], waveGroup: 1 },
    { id: "U2", dependsOn: ["U1"], requiredGates: ["GATE_BEH" as const], writePaths: [], waveGroup: 2 },
    { id: "U3", dependsOn: ["U1"], requiredGates: ["GATE_BEH" as const], writePaths: [], waveGroup: 2 },
    { id: "U4", dependsOn: ["U2", "U3"], requiredGates: ["GATE_BEH" as const], writePaths: [], waveGroup: 3 },
  ];
  const precomputedLayouts = await precomputeSnapshotLayouts({ handoffUnits });
  assert.ok(precomputedLayouts["unit-dag"], "must precompute unit-dag ELK layout");
  assert.equal(precomputedLayouts["unit-dag"]!.nodes.length, 4);
  assert.equal(precomputedLayouts["unit-dag"]!.edges.length, 4);

  const msg = (k: keyof typeof VIEW_MESSAGES.en, v?: Readonly<Record<string, string | number>>) =>
    VIEW_MESSAGES.en[k].replace(/\{(\w+)\}/g, (_, n: string) => String(v?.[n] ?? ""));
  const res = renderUnitDependencyGraph({ ...BASE_SNAPSHOT, handoffUnits, precomputedLayouts }, "U2", msg, "unit-elk");
  assert.match(res.html, /data-layout-engine="elk"/);
  assert.match(res.html, /data-unit="U4"/);
  assert.deepEqual(res.downstreamIds, ["U4"]);
});

test("parseVerifiedJournalFrame verifies SHA-256 and hydrateSnapshotFromJournalReadOnlyAsync reads frames without blocking", async () => {
  const payload = JSON.stringify({ sequence: 1, record: { runId: "run-1", state: { tag: "Idle" } } });
  const digest = createHash("sha256").update(payload, "utf8").digest("hex");
  const valid = parseVerifiedJournalFrame(`v1 ${digest}\n${payload}`);
  assert.ok(valid && valid.sequence === 1);
  assert.equal(parseVerifiedJournalFrame(`v1 ${"0".repeat(64)}\n${payload}`), null);

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-ui-async-journal-"));
  try {
    const rootReal = fs.realpathSync.native(ws);
    const scope = createHash("sha256")
      .update(JSON.stringify([rootReal, "sess-async"]))
      .digest("hex");
    const journalDir = path.join(rootReal, ".wave", ".dsh-workflows", scope);
    fs.mkdirSync(journalDir, { recursive: true });
    fs.writeFileSync(path.join(journalDir, "0000000000000001.frame"), `v1 ${digest}\n${payload}`, "utf8");
    const snap = await hydrateSnapshotFromJournalReadOnlyAsync(ws, "sess-async");
    assert.ok(snap);
    assert.equal(snap.sequence, 1);
    assert.equal(snap.stateTag, "Idle");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
