import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as coreProtocol from "../../packages/dsh-software-engineer/src/core.protocol.js";
import {
  type PluginState,
  type RunId,
  type SlotDir,
  WorkflowInfraError,
  WorkflowParseError,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import {
  evaluatePreToolPure,
  type PathOraclePort,
} from "../../packages/dsh-software-engineer/src/guards.js";
import {
  createNodeGitPort,
  createNodePathOracle,
  createUuidV7Generator,
  type GitPort,
  type IdPort,
} from "../../packages/dsh-software-engineer/src/host.git.js";
import {
  appendRunJournal,
  findLatestRunForSlot,
  listResumableSlots,
  loadRunJournal,
  openRunJournal,
  type PersistedRun,
  readRunJournalEvents,
  recordSlotJournalLink,
} from "../../packages/dsh-software-engineer/src/store.journal.js";
import * as uiProtocolSyntax from "../../packages/dsh-software-engineer-ui/src/protocol.syntax.js";
import { withTempGitRepo } from "./dsl.cordis.js";
import {
  createMemoryGitPort,
  createMemoryIdPort,
  createMemoryPathOracle,
  createMemoryRunJournal,
  type RunJournalContractAdapter,
} from "./dsl.fakes.js";
import { baseImplState } from "./dsl.workflow.js";

interface PathOracleContractEnv {
  readonly oracle: PathOraclePort;
  readonly seedFile: (rel: string) => void;
  readonly seedDir: (rel: string) => void;
  readonly seedSymlink: (rel: string, target: string) => void;
  readonly seedHardlink: (existingRel: string, linkRel: string) => void;
  readonly externalTarget: string;
}

function runPathOracleContract(
  name: string,
  withEnv: (run: (env: PathOracleContractEnv) => void) => void,
): void {
  test(`Conformance [PathOraclePort] (${name}): resolves real paths, detects symlinks/hardlinks, and enforces guard boundaries`, () => {
    withEnv((env) => {
      env.seedDir("src");
      env.seedFile("src/core.ts");
      env.seedSymlink("src/link-inside.ts", "core.ts");
      env.seedSymlink("src/link-escape.ts", env.externalTarget);
      env.seedHardlink("src/core.ts", "src/hardlink.ts");

      // Normal file & directory
      assert.equal(env.oracle.resolvePhysical("src/core.ts"), "src/core.ts");
      assert.equal(env.oracle.hasSymlinkSegment("src/core.ts"), false);
      assert.deepEqual(env.oracle.statTarget("src"), {
        isDirectory: true,
        nlink:
          env.oracle.statTarget("src") === "missing" || env.oracle.statTarget("src") === "error"
            ? 0
            : (env.oracle.statTarget("src") as { nlink: number }).nlink,
      });
      const dirStat = env.oracle.statTarget("src");
      assert.ok(dirStat !== "missing" && dirStat !== "error" && dirStat.isDirectory === true);

      // Missing path resolves cleanly without throwing
      assert.equal(env.oracle.resolvePhysical("src/does-not-exist.ts"), "src/does-not-exist.ts");
      assert.equal(env.oracle.hasSymlinkSegment("src/does-not-exist.ts"), false);
      assert.equal(env.oracle.statTarget("src/does-not-exist.ts"), "missing");

      // Symlink inside workspace & symlink escaping workspace
      assert.equal(env.oracle.hasSymlinkSegment("src/link-inside.ts"), true);
      assert.equal(env.oracle.resolvePhysical("src/link-inside.ts"), "src/core.ts");
      assert.equal(env.oracle.hasSymlinkSegment("src/link-escape.ts"), true);
      assert.equal(env.oracle.resolvePhysical("src/link-escape.ts"), null);

      // Hardlink reports nlink >= 2
      const hardStat = env.oracle.statTarget("src/hardlink.ts");
      assert.ok(hardStat !== "missing" && hardStat !== "error" && hardStat.nlink >= 2);

      // Guard integration: symlink write is denied identically on both adapters
      const impl = baseImplState({
        workerScopes: {
          "w-code": { role: "Ui.code", writeScope: { tag: "Prefixes", prefixes: ["src"] } },
        },
      });
      const escapedDecision = evaluatePreToolPure(
        impl,
        {
          sessionId: "w-code",
          operation: "write",
          targetPath: "src/link-escape.ts",
          isExistingFile: true,
        },
        env.oracle,
      );
      assert.equal(escapedDecision.kind, "deny");
    });
  });
}

runPathOracleContract("real:createNodePathOracle", (run) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dsh-conf-oracle-")));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dsh-conf-outside-")));
  const outsideFile = path.join(outside, "secret.txt");
  fs.writeFileSync(outsideFile, "secret\n", "utf8");
  try {
    const oracle = createNodePathOracle(dir);
    run({
      oracle,
      seedFile: (rel) => {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, "export const x = 1;\n", "utf8");
      },
      seedDir: (rel) => fs.mkdirSync(path.join(dir, rel), { recursive: true }),
      seedSymlink: (rel, target) => {
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.symlinkSync(target, abs);
      },
      seedHardlink: (existingRel, linkRel) => {
        const dst = path.join(dir, linkRel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.linkSync(path.join(dir, existingRel), dst);
      },
      externalTarget: outsideFile,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

runPathOracleContract("fake:createMemoryPathOracle", (run) => {
  const oracle = createMemoryPathOracle("/mem-ws");
  run({
    oracle,
    seedFile: (rel) => oracle.addFile(rel, 1),
    seedDir: (rel) => oracle.addDir(rel),
    seedSymlink: (rel, target) => oracle.addSymlink(rel, target),
    seedHardlink: (existingRel, linkRel) => {
      oracle.addFile(existingRel, 2);
      oracle.addFile(linkRel, 2);
    },
    externalTarget: "/outside/secret.txt",
  });
});

function runGitPortContract(
  name: string,
  withPort: (run: (port: GitPort, workspace: string) => Promise<void> | void) => Promise<void>,
): void {
  test(`Conformance [GitPort] (${name}): rev-parse, status, check-ignore, realpath, entryExists, and WorkflowInfraError wrapping`, async () => {
    await withPort((port, workspace) => {
      assert.equal(port.realpath(workspace), workspace);
      assert.equal(port.entryExists(path.join(workspace, "README.md")), true);
      assert.equal(port.entryExists(path.join(workspace, "nonexistent-file.txt")), false);
      assert.equal(port.exec(workspace, "rev-parse", "--show-toplevel").trim(), workspace);
      assert.equal(
        port.exec(workspace, "status", "--porcelain=v1", "--untracked-files=all", "-z"),
        "",
      );
      assert.equal(port.exec(workspace, "check-ignore", "-q", "--", ".wave/probe"), "");
      assert.throws(
        () => port.exec(workspace, "check-ignore", "-q", "--", "README.md"),
        WorkflowInfraError,
      );
      assert.throws(
        () => port.realpath(path.join(workspace, "missing-target")),
        WorkflowInfraError,
      );
    });
  });
}

runGitPortContract("real:createNodeGitPort", async (run) => {
  await withTempGitRepo("dsh-conf-git-", async (ws) => {
    await run(createNodeGitPort(), ws);
  });
});

runGitPortContract("fake:createMemoryGitPort", async (run) => {
  const fake = createMemoryGitPort({ workspace: "/mem-repo" });
  await run(fake, fake.state.workspace);
});

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function runIdPortContract(name: string, makePort: () => IdPort): void {
  test(`Conformance [IdPort] (${name}): produces unique, strictly monotonic RFC 9562 UUIDv7 identifiers`, () => {
    const port = makePort();
    const seen = new Set<string>();
    let prev = "";
    for (let i = 0; i < 64; i++) {
      const id = port.nextId();
      assert.match(id, UUID_V7_RE, `${name}: invalid UUIDv7 format '${id}'`);
      assert.equal(seen.has(id), false, `${name}: duplicate id '${id}'`);
      if (prev) {
        assert.ok(id > prev, `${name}: id '${id}' must sort strictly after '${prev}'`);
      }
      seen.add(id);
      prev = id;
    }
  });
}

runIdPortContract("real:createUuidV7Generator", () => ({ nextId: createUuidV7Generator() }));
runIdPortContract("fake:createMemoryIdPort", () => createMemoryIdPort());

function makePersistedRun(runId: string, state: PluginState, ownedSlot?: SlotDir): PersistedRun {
  return {
    runId: runId as RunId,
    state,
    attempts: {},
    ...(ownedSlot !== undefined ? { ownedSlot } : {}),
  };
}

function runJournalContract(
  name: string,
  withAdapter: (run: (adapter: RunJournalContractAdapter) => void) => void,
): void {
  test(`Conformance [RunJournal] (${name}): atomic load, OCC append, active-run lock, event slicing, and slot pointers`, () => {
    withAdapter(function verifyJournalContract(adapter) {
      const slot = ".wave/conf-slot" as SlotDir;
      const idle: PluginState = { tag: "Idle" };
      const pipeline: PluginState = {
        tag: "Pipeline",
        slotDir: slot,
        wave: 1,
        verificationTier: "pbt_fuzz",
        workerScopes: {},
        failureCounts: {},
        lastErrorSig: null,
      };

      // 1. Empty load
      assert.deepEqual(adapter.load("scope-a"), { record: undefined, sequence: 0 });
      assert.deepEqual(adapter.readEvents("scope-a", 5), []);
      assert.deepEqual(adapter.readEvents("scope-a", 0), []);
      assert.throws(() => adapter.readEvents("scope-a", -1), WorkflowParseError);

      // 2. Sequential append + OCC conflict detection
      const r1 = makePersistedRun("run-1", pipeline, slot);
      const seq1 = adapter.append("scope-a", 0, r1, { tag: "StartPipeline" });
      assert.equal(seq1, 1);
      assert.equal(adapter.load("scope-a").sequence, 1);
      assert.equal(adapter.load("scope-a").record?.runId, "run-1");

      assert.throws(
        () => adapter.append("scope-a", 0, r1, { tag: "StaleWrite" }),
        WorkflowInfraError,
        "stale expectedSequence must be rejected",
      );

      // 3. Active run blocks a different runId on the same scope
      const rOther = makePersistedRun("run-other", pipeline, slot);
      assert.throws(
        () => adapter.append("scope-a", 1, rOther, { tag: "Hijack" }),
        WorkflowInfraError,
        "different runId cannot overwrite non-terminal run",
      );

      // 4. Slot pointer discovery across sessions
      adapter.recordSlotLink("scope-a", slot, r1);
      const found = adapter.findLatestForSlot(slot);
      assert.equal(found?.record.runId, "run-1");
      assert.deepEqual(
        adapter
          .listResumableSlots()
          .map((s) => ({ slotDir: s.slotDir, runId: s.runId, wave: s.wave })),
        [{ slotDir: slot, runId: "run-1", wave: 1 }],
      );

      // 5. Idle release from a DIFFERENT scope must not clear an active slot owner
      adapter.recordSlotLink("scope-b", slot, makePersistedRun("run-b", idle));
      assert.equal(adapter.findLatestForSlot(slot)?.record.runId, "run-1");

      // 6. Terminal state (Idle) unlocks scope for a new runId and clears slot pointer
      const r1Idle = makePersistedRun("run-1", idle);
      const seq2 = adapter.append("scope-a", 1, r1Idle, { tag: "Reset" });
      assert.equal(seq2, 2);
      adapter.recordSlotLink("scope-a", slot, r1Idle);
      assert.equal(adapter.findLatestForSlot(slot), undefined);
      assert.deepEqual(adapter.listResumableSlots(), []);

      const r2 = makePersistedRun("run-2", pipeline, slot);
      const seq3 = adapter.append("scope-a", 2, r2, { tag: "StartPipeline2" });
      assert.equal(seq3, 3);

      // 7. WaitingSignOff + Impl + rich attempts persist & surface in listResumableSlots
      const signOffRun = makePersistedRun(
        "run-2",
        { tag: "WaitingSignOff", slotDir: slot, verificationTier: "pbt_fuzz", afterWave: 3 },
        slot,
      );
      assert.equal(adapter.append("scope-a", 3, signOffRun, { tag: "EnterWaitingSignOff" }), 4);
      adapter.recordSlotLink("scope-a", slot, signOffRun);
      assert.deepEqual(
        adapter.listResumableSlots().map((s) => ({ stateTag: s.stateTag, afterWave: s.afterWave })),
        [{ stateTag: "WaitingSignOff", afterWave: 3 }],
      );

      const implRun: PersistedRun = {
        ...makePersistedRun("run-2", baseImplState({ slotDir: slot }), slot),
        handoff: { fileName: ".01.impl", digest: "a".repeat(64), unitIndex: 0, baselineHead: null },
        coordinatorRoute: {
          provider: "agy-acp",
          model: "gemini-4-helium",
          reasoningEffort: "medium",
        },
        attempts: {
          a1: { name: "w-1", nodeId: "U1.code" as never, role: "Ui.code", status: "reserved" },
          a2: {
            name: "w-2",
            nodeId: "U1.tests" as never,
            role: "Ui.tests",
            status: "settled",
            outcome: "completed",
            verdict: "FAIL",
            result: "failed",
            summary: "test failed",
          },
        },
      };
      assert.equal(adapter.append("scope-a", 4, implRun, { tag: "StartImplUnit" }), 5);
      adapter.recordSlotLink("scope-a", slot, implRun);
      assert.deepEqual(
        adapter.listResumableSlots().map((s) => ({ stateTag: s.stateTag, unitId: s.unitId })),
        [{ stateTag: "Impl", unitId: "U1" }],
      );

      // 8. readEvents returns oldest-first bounded window
      const lastTwo = adapter.readEvents("scope-a", 2);
      assert.equal(lastTwo.length, 2);
      assert.deepEqual(
        lastTwo.map((e) => e.sequence),
        [4, 5],
      );
    });
  });
}

runJournalContract("real:store.journal.ts", (run) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dsh-conf-journal-")));
  try {
    const adapter: RunJournalContractAdapter = {
      load: (scope) => loadRunJournal(openRunJournal(dir, scope)),
      append: (scope, expected, record, event) =>
        appendRunJournal(openRunJournal(dir, scope), expected, record, event),
      readEvents: (scope, limit) => readRunJournalEvents(openRunJournal(dir, scope), limit),
      recordSlotLink: (scope, slotDir, record) =>
        recordSlotJournalLink(openRunJournal(dir, scope), slotDir, record),
      findLatestForSlot: (slotDir) => findLatestRunForSlot(dir, slotDir),
      listResumableSlots: () => listResumableSlots(dir),
    };
    run(adapter);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

runJournalContract("fake:createMemoryRunJournal", (run) => {
  run(createMemoryRunJournal());
});

const PROTOCOL_SAMPLES = [
  '[Orders.Order] State: Draft | AwaitingPayment\n  → In: Submit(id: "a -> b")\n    → Draft -> AwaitingPayment\n    → Fx(charge): ChargeCard -> paymentPort.fake',
  "[Web.Checkout] In: Click(Submit)\n  → Ready -> Submitting\n  → View: Foreground(Form: disabled)\n  → Err: EmptyOrder (S unchanged, Fx = [])",
  "  [Bad.Indent]\n\t→ Mixed -> Tabs",
];

test("Conformance [ProtocolSyntax]: core.protocol.ts and ui/protocol.syntax.ts produce identical lex tokens and ASTs", () => {
  for (const sample of PROTOCOL_SAMPLES) {
    for (const mode of ["strict", "preview"] as const) {
      const coreAst = coreProtocol.parseProtocolAst(sample, mode);
      const uiAst = uiProtocolSyntax.parseProtocolAst(sample, mode);
      assert.deepEqual(uiAst, coreAst, `AST mismatch in mode=${mode}`);
    }
    for (const [idx, line] of sample.split("\n").entries()) {
      assert.deepEqual(
        uiProtocolSyntax.lexProtocolSourceLine(line, idx + 1),
        coreProtocol.lexProtocolSourceLine(line, idx + 1),
      );
      assert.deepEqual(
        uiProtocolSyntax.parseProtocolLine(line, "strict", idx + 1),
        coreProtocol.parseProtocolLine(line, "strict", idx + 1),
      );
    }
  }
});
