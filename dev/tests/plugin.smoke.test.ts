import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { Context } from "@deepseek-ai/cordis";
import type {
  AgentLike,
  ToolDefinitionLike,
  ToolExecutionLike,
  ToolGuardDenialLike,
} from "../../packages/dsh-software-engineer/src/host.types.js";
import type { WorkflowUiObserverService } from "../../packages/dsh-software-engineer-ui/src/index.js";
import { withTempGitRepo } from "./cordis.harness.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = fs.existsSync(path.resolve(HERE, "../../packages/dsh-software-engineer/package.json"))
  ? path.resolve(HERE, "../..")
  : path.resolve(HERE, "../../..");

interface PackageManifest {
  main?: string;
  exports?: Record<string, string>;
  files?: string[];
  dsh?: { bundle?: { patch?: string } };
}

function readManifest(dir: string): PackageManifest {
  return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as PackageManifest;
}

interface PackMetadata {
  filename: string;
  size: number;
  unpackedSize: number;
  files: Array<{ path: string; size: number }>;
}

interface PackedConsumerEnv {
  consumerDir: string;
  pkgRoot: string;
  packMeta: PackMetadata;
  cleanup: () => void;
}

/**
 * Pack the real npm release tarball via `npm pack --pack-destination` and extract it into
 * an isolated consumer project's `node_modules/dsh-software-engineer/`.
 */
function createPackedConsumerEnv(): PackedConsumerEnv {
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dsh-npm-pack-smoke-")));
  const consumerDir = path.join(workDir, "consumer");
  const pkgRoot = path.join(consumerDir, "node_modules", "dsh-software-engineer");
  fs.mkdirSync(pkgRoot, { recursive: true });
  fs.writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify({ name: "smoke-consumer", private: true, type: "module" }) + "\n"
  );

  const rawJson = execFileSync("npm", ["pack", "--pack-destination", workDir, "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(rawJson) as PackMetadata[];
  assert.ok(Array.isArray(parsed) && parsed.length === 1, "npm pack --json must return one tarball descriptor");
  const packMeta = parsed[0]!;
  const tgzPath = path.join(workDir, packMeta.filename);
  assert.ok(fs.existsSync(tgzPath), `packed tarball ${packMeta.filename} must exist`);

  execFileSync("tar", ["-xzf", tgzPath, "-C", pkgRoot, "--strip-components=1"], { stdio: "pipe" });
  // Stage declared runtime dependencies from local node_modules to mirror `npm install` offline.
  const packedPkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  for (const dep of Object.keys(packedPkg.dependencies ?? {})) {
    const src = path.join(REPO_ROOT, "node_modules", dep);
    const dst = path.join(consumerDir, "node_modules", dep);
    assert.ok(fs.existsSync(src), `declared runtime dependency '${dep}' must exist in repo node_modules`);
    fs.symlinkSync(src, dst, "dir");
  }
  return {
    consumerDir,
    pkgRoot,
    packMeta,
    cleanup: () => fs.rmSync(workDir, { recursive: true, force: true }),
  };
}

let sharedEnv: PackedConsumerEnv | null = null;
function getPackedEnv(): PackedConsumerEnv {
  if (!sharedEnv) sharedEnv = createPackedConsumerEnv();
  return sharedEnv;
}

test.after(() => {
  sharedEnv?.cleanup();
  sharedEnv = null;
});

async function withStagedPackage<T>(run: (pkgRoot: string, env: PackedConsumerEnv) => Promise<T> | T): Promise<T> {
  const env = getPackedEnv();
  return run(env.pkgRoot, env);
}

function assertExportsExist(pkgRoot: string): void {
  const manifest = readManifest(pkgRoot);
  assert.ok(
    manifest.main && fs.existsSync(path.resolve(pkgRoot, manifest.main)),
    `${pkgRoot}: main missing in shipped files`
  );
  if (manifest.dsh?.bundle?.patch) {
    assert.ok(
      fs.existsSync(path.resolve(pkgRoot, manifest.dsh.bundle.patch)),
      `${pkgRoot}: bundle patch missing in shipped files`
    );
  }
  for (const [key, target] of Object.entries(manifest.exports ?? {})) {
    if (target.includes("*")) {
      const dir = path.resolve(pkgRoot, path.dirname(target));
      const ext = path.extname(target);
      const matches = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(ext)) : [];
      assert.ok(matches.length > 0, `${pkgRoot}: glob export ${key} (${target}) matched no shipped files`);
    } else {
      assert.ok(
        fs.existsSync(path.resolve(pkgRoot, target)),
        `${pkgRoot}: export ${key} (${target}) missing in shipped files`
      );
    }
  }
}

function listJsRecursive(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsRecursive(abs));
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(abs);
  }
  return out;
}

test("Smoke S1: real npm pack tarball passes hygiene/size budgets, consumer exports-map resolution, bundle syntax, and zero-dep checks", async () => {
  await withStagedPackage((stagedRoot, env) => {
    // 1. Real tarball hygiene & size budgets (catch accidental dev/test/bloat leaks before npm publish)
    assert.ok(
      env.packMeta.size > 0 && env.packMeta.size < 512 * 1024,
      `tarball size ${env.packMeta.size}B must stay < 512KB`
    );
    assert.ok(
      env.packMeta.unpackedSize > 0 && env.packMeta.unpackedSize < 2 * 1024 * 1024,
      `unpacked size ${env.packMeta.unpackedSize}B must stay < 2MB`
    );
    for (const entry of env.packMeta.files) {
      assert.equal(
        /^(?:dev|adr|dist-test|\.git|\.wave|node_modules)\//i.test(entry.path) ||
          /\.test\.(?:js|ts|mjs)$/i.test(entry.path),
        false,
        `tarball must not ship dev/test artifact: ${entry.path}`
      );
    }

    // 2. Real Node.js consumer package exports-map resolution & subpath encapsulation
    const consumerCheck = `
      import assert from "node:assert/strict";
      import { createRequire } from "node:module";
      const mainMod = await import("dsh-software-engineer");
      const uiMod = await import("dsh-software-engineer/ui");
      assert.equal(typeof mainMod.apply, "function");
      assert.equal(typeof uiMod.apply, "function");
      const req = createRequire(import.meta.url);
      for (const spec of [
        "dsh-software-engineer/client",
        "dsh-software-engineer/ui/client",
        "dsh-software-engineer/icon",
        "dsh-software-engineer/ui/icon",
        "dsh-software-engineer/ui/styles",
        "dsh-software-engineer/locale/en.json",
        "dsh-software-engineer/ui/locale/en.json",
      ]) {
        assert.ok(req.resolve(spec), "must resolve " + spec);
      }
      let blocked = false;
      try {
        await import("dsh-software-engineer/packages/dsh-software-engineer/dist/src/core.state.js");
      } catch (err) {
        blocked = err && err.code === "ERR_PACKAGE_PATH_NOT_EXPORTED";
      }
      assert.equal(blocked, true, "unexported internal module path must be blocked by exports map");
    `;
    execFileSync(process.execPath, ["--input-type=module", "-e", consumerCheck], {
      cwd: env.consumerDir,
      stdio: "pipe",
    });

    assertExportsExist(stagedRoot);
    assertExportsExist(path.join(stagedRoot, "packages/dsh-software-engineer"));
    assertExportsExist(path.join(stagedRoot, "packages/dsh-software-engineer-ui"));

    // Verify browser bundles are non-empty and valid JS syntax
    for (const rel of [
      "packages/dsh-software-engineer-ui/dist/client.js",
      "packages/dsh-software-engineer-ui/dist/client-standalone.js",
    ]) {
      const abs = path.join(stagedRoot, rel);
      assert.ok(fs.existsSync(abs) && fs.statSync(abs).size > 0, `${rel} must exist and be non-empty`);
      execFileSync(process.execPath, ["--check", abs], { stdio: "pipe" });
    }

    // Verify every compiled Node runtime JS file under packages/*/dist/src/ imports only node:*,
    // existing relative files, or explicitly declared zero-transitive-dep UI host dependencies.
    const importRe = /(?:^|\n)\s*(?:import|export)\s+(?:[^"']*?\s+from\s+)?["']([^"']+)["']/g;
    const allowedUiHostDeps = new Set(["marked", "elkjs"]);
    for (const pkgName of ["dsh-software-engineer", "dsh-software-engineer-ui"]) {
      const distSrc = path.join(stagedRoot, "packages", pkgName, "dist/src");
      const files = listJsRecursive(distSrc);
      assert.ok(files.length > 0, `${pkgName}: compiled dist/src/ must contain JS files`);
      for (const file of files) {
        const src = fs.readFileSync(file, "utf8");
        for (const m of src.matchAll(importRe)) {
          const spec = m[1]!;
          if (spec.startsWith("node:")) continue;
          if (spec.startsWith("./") || spec.startsWith("../")) {
            const resolved = path.resolve(path.dirname(file), spec);
            assert.ok(
              resolved.startsWith(`${stagedRoot}${path.sep}`) && fs.existsSync(resolved),
              `${path.relative(stagedRoot, file)}: relative import "${spec}" does not resolve inside shipped package`
            );
            continue;
          }
          if (pkgName === "dsh-software-engineer-ui" && allowedUiHostDeps.has(spec)) continue;
          assert.fail(`${path.relative(stagedRoot, file)}: unexpected non-Node runtime import "${spec}"`);
        }
      }
    }
  });
});

test("Smoke S2: staged consumer dist/ plugins boot on real Cordis with prompts, skills, HTTP remote snapshot, full W5 Impl lifecycle, and clean disposal", async () => {
  await withStagedPackage(async (stagedRoot) => {
    await withTempGitRepo("dsh-smoke-impl-", async (ws) => {
      const mainDist = await import(
        pathToFileURL(path.join(stagedRoot, "packages/dsh-software-engineer/dist/src/index.js")).href
      );
      const uiDist = await import(
        pathToFileURL(path.join(stagedRoot, "packages/dsh-software-engineer-ui/dist/src/index.js")).href
      );

      const rootAgent: AgentLike = {
        id: "smoke-root",
        session: { id: "smoke-root", header: { origin: "user", delegationDepth: 0 } },
      };
      const agents = new Map<string, AgentLike>([[rootAgent.id, rootAgent]]);
      const childNames = new Map<string, string>();
      const tools = new Map<string, ToolDefinitionLike>();
      const guards: Array<(exec: Readonly<ToolExecutionLike>) => ToolGuardDenialLike | undefined> = [];
      const promptSections = new Map<string, { text: (assemble?: { agent?: AgentLike }) => string }>();
      const skills = new Map<string, { name: string }>();
      const httpRoutes = new Map<string, (req: Request) => Promise<Response>>();

      const ctx = new Context();
      ctx.provide("tools", {
        register(def: ToolDefinitionLike) {
          tools.set(def.name, def);
          return () => {
            tools.delete(def.name);
          };
        },
        guard(fn: (exec: Readonly<ToolExecutionLike>) => ToolGuardDenialLike | undefined) {
          guards.push(fn);
          return () => {
            const i = guards.indexOf(fn);
            if (i >= 0) guards.splice(i, 1);
          };
        },
      });
      ctx.provide("workingDirectory", { defaultDirectory: ws, get: () => ws });
      ctx.provide("agents", { get: (id: string) => agents.get(id) });
      ctx.provide("sessions", { get: (id: string) => agents.get(id)?.session });
      ctx.provide("subagents", {
        rootOf: () => rootAgent,
        namesOf: (a: AgentLike) => ({
          self: childNames.get(a.id) ?? a.id,
          parent: a.id === rootAgent.id ? undefined : rootAgent.id,
        }),
      });
      ctx.provide("systemPrompt", {
        section(def: { name: string; text: (assemble?: { agent?: AgentLike }) => string }) {
          promptSections.set(def.name, def);
        },
      });
      ctx.provide("skills", {
        register(skill: { name: string }) {
          skills.set(skill.name, skill);
        },
      });
      ctx.provide("connection", {
        admit: () => ({ peer: { principal: { kind: "owner" } } }),
        fetch: {
          register(route: { path: string; fetch: (req: Request) => Promise<Response> }) {
            httpRoutes.set(route.path, route.fetch);
            return async () => {
              httpRoutes.delete(route.path);
            };
          },
        },
      });

      const mainFiber = ctx.plugin(mainDist, { worktreeStage: "all" });
      const uiFiber = ctx.plugin(uiDist);
      await new Promise((r) => setTimeout(r, 20));

      const tool = tools.get("workflow_transition");
      assert.ok(tool, "workflow_transition tool must register from staged dist/");
      const coordSection = promptSections.get("dsh-software-engineer-coordinator");
      const workerSection = promptSections.get("dsh-software-engineer-worker");
      assert.ok(coordSection, "coordinator prompt must load from staged dist/");
      const idlePrompt = coordSection.text({ agent: rootAgent });
      assert.match(idlePrompt, /Software Engineer — Idle/);
      assert.match(idlePrompt, /ReadHandoff/);
      assert.doesNotMatch(idlePrompt, /ConfigureBand|PrepareWorker|AGENT SUBGRAPH/);
      assert.ok(workerSection, "worker prompt section must register from staged dist/");
      assert.deepEqual(
        [...skills.keys()].sort(),
        ["cs-fundamentals", "design-thinking", "gui-design-graph", "message-protocol", "profiling", "ui-design-math"],
        "all 6 bundled skills must register from staged dist/"
      );
      const observer = ctx.get("workflowUiObserver") as WorkflowUiObserverService | undefined;
      assert.ok(observer && observer.readOnly === true, "read-only UI observer must register from staged dist/");
      const snapshotRoute = httpRoutes.get("/api/software-engineer/snapshot");
      assert.ok(snapshotRoute, "UI snapshot HTTP route must register from staged dist/");

      const snapshots: Array<{ sequence: number; stateTag: string }> = [];
      const unsub = observer.subscribe(rootAgent.id, (s) =>
        snapshots.push({ sequence: s.sequence, stateTag: s.stateTag })
      );

      const sig = new AbortController().signal;
      const transition = async (args: Record<string, unknown>) =>
        (await tool.execute(args, { name: "workflow_transition", arguments: args, agent: rootAgent, signal: sig })) as {
          ok: boolean;
          summary?: string;
          data?: { runId?: string; stateTag?: string; attemptId?: string; name?: string };
        };
      const emitEvent = (event: string, payload: unknown) =>
        (ctx.emit as (e: string, p: unknown) => void)(event, payload);
      const checkGuard = (exec: Omit<ToolExecutionLike, "signal">): ToolGuardDenialLike | undefined => {
        for (const fn of guards) {
          const denied = fn({ ...exec, signal: sig });
          if (denied) return denied;
        }
        return undefined;
      };

      const slotDir = path.join(ws, ".wave", "smoke-slot");
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(
        path.join(slotDir, ".01.impl"),
        JSON.stringify({
          metadata: {
            sequence: 1,
            summary: "Smoke unit",
            frCoverage: ["FR-1"],
            verifiedInvariants: ["INV-1"],
            deferredFrs: [],
          },
          units: [
            {
              id: "U1",
              slug: "smoke-feature",
              dependsOn: [],
              requiredGates: ["GATE_BEH"],
              frIds: ["FR-1"],
              invariantSlugs: ["INV-1"],
              domainShapes: ["FeatureInput"],
              errorTypes: ["InvalidFeature"],
              portDeps: [],
              protocolTraces: { tag: "None", reason: "smoke" },
              roleInputs: {
                code: { writePaths: ["src/feature.ts"], requirements: ["Export compute()"] },
                tests: { writePaths: ["tests/feature.conformance.test.ts"], cases: ["compute() obeys contract"] },
                gates: { GATE_BEH: ["Run tests"], GATE_PERF: [], GATE_RUN: [], GATE_SEC: [], GATE_DOCS: [] },
              },
            },
          ],
        })
      );

      // 1. StartImplUnit
      const started = await transition({
        tag: "StartImplUnit",
        slotDir: ".wave/smoke-slot",
        fileName: ".01.impl",
        unitId: "U1",
        verificationTier: "pbt_fuzz",
      });
      assert.equal(started.ok, true, started.summary);
      const runId = started.data!.runId!;
      assert.equal(started.data?.stateTag, "Impl");
      const activePrompt = coordSection.text({ agent: rootAgent });
      assert.match(activePrompt, /Dispatch: Ui\.code/);
      assert.match(activePrompt, /Dispatch: GATE_BEH\nResult fields: STATUS, OBSERVE, VERDICT/);
      assert.match(activePrompt, /preserveDesignCache=false/);
      assert.doesNotMatch(activePrompt, /AGENT SUBGRAPH|^TASK$|^RETURN \(/m);

      // 2. Parallel [Ui.code || Ui.tests] preparation, worker prompt check, and clean-room guard check
      const codePrep = await transition({
        tag: "PrepareWorker",
        runId,
        nodeId: "U1.code",
        role: "Ui.code",
        writeScope: { tag: "Prefixes", prefixes: ["src/feature.ts"] },
      });
      const testsPrep = await transition({
        tag: "PrepareWorker",
        runId,
        nodeId: "U1.tests",
        role: "Ui.tests",
        writeScope: { tag: "Prefixes", prefixes: ["tests/feature.conformance.test.ts"] },
      });
      assert.equal(codePrep.ok, true, codePrep.summary);
      assert.equal(testsPrep.ok, true, testsPrep.summary);

      const codeChild: AgentLike = {
        id: "child-code",
        session: { id: "child-code", header: { origin: "subagent", delegationDepth: 1 } },
      };
      const testChild: AgentLike = {
        id: "child-tests",
        session: { id: "child-tests", header: { origin: "subagent", delegationDepth: 1 } },
      };
      agents.set(codeChild.id, codeChild);
      agents.set(testChild.id, testChild);
      childNames.set(codeChild.id, codePrep.data!.name!);
      childNames.set(testChild.id, testsPrep.data!.name!);

      emitEvent("subagent/start", { runId: "act-code", id: codeChild.id, parentSessionId: rootAgent.id, local: true });
      emitEvent("subagent/start", { runId: "act-tests", id: testChild.id, parentSessionId: rootAgent.id, local: true });

      assert.equal(coordSection.text({ agent: codeChild }), "");
      const workerPrompt = workerSection.text({ agent: codeChild });
      assert.match(workerPrompt, /Assigned role: Ui\.code/);
      assert.match(workerPrompt, /^TASK$/m);
      assert.match(workerPrompt, /^RETURN \(/m);
      assert.doesNotMatch(workerPrompt, /Assigned role: Ui\.tests|Dispatch: GATE_BEH/);
      assert.equal(
        checkGuard({
          name: "write",
          arguments: { file_path: "src/feature.ts", content: "export const ok = true;\n" },
          agent: codeChild,
        }),
        undefined
      );
      assert.equal(
        checkGuard({
          name: "write",
          arguments: { file_path: "tests/feature.conformance.test.ts", content: "import assert from 'node:assert';\n" },
          agent: testChild,
        }),
        undefined
      );
      assert.ok(
        checkGuard({ name: "read", arguments: { file_path: "src/feature.ts" }, agent: testChild }),
        "Ui.tests must be blind to Ui.code"
      );
      assert.ok(
        checkGuard({ name: "read", arguments: { file_path: "tests/feature.conformance.test.ts" }, agent: codeChild }),
        "Ui.code must be blind to Ui.tests"
      );

      fs.mkdirSync(path.join(ws, "src"), { recursive: true });
      fs.mkdirSync(path.join(ws, "tests"), { recursive: true });
      fs.writeFileSync(path.join(ws, "src/feature.ts"), "export const ok = true;\n", "utf8");
      fs.writeFileSync(path.join(ws, "tests/feature.conformance.test.ts"), "export const checked = true;\n", "utf8");

      const passMsg = [
        { type: "text" as const, text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ok\n---END---" },
      ];
      emitEvent("subagent/end", {
        runId: "act-code",
        id: codeChild.id,
        parentSessionId: rootAgent.id,
        local: true,
        stopReason: "completed",
        lastAssistantMessage: passMsg,
      });
      emitEvent("subagent/end", {
        runId: "act-tests",
        id: testChild.id,
        parentSessionId: rootAgent.id,
        local: true,
        stopReason: "completed",
        lastAssistantMessage: passMsg,
      });
      assert.equal(
        (await transition({ tag: "RecordWorkerResult", runId, attemptId: codePrep.data!.attemptId!, status: "done" }))
          .ok,
        true
      );
      assert.equal(
        (await transition({ tag: "RecordWorkerResult", runId, attemptId: testsPrep.data!.attemptId!, status: "done" }))
          .ok,
        true
      );

      // 3. GATE_BEH passes
      const gatePrep = await transition({
        tag: "PrepareWorker",
        runId,
        nodeId: "U1.gate.beh",
        role: "GATE_BEH",
        unitId: "U1",
        epoch: 1,
        writeScope: { tag: "ReadOnly" },
      });
      assert.equal(gatePrep.ok, true, gatePrep.summary);
      const gateChild: AgentLike = {
        id: "child-gate",
        session: { id: "child-gate", header: { origin: "subagent", delegationDepth: 1 } },
      };
      agents.set(gateChild.id, gateChild);
      childNames.set(gateChild.id, gatePrep.data!.name!);
      emitEvent("subagent/start", { runId: "act-gate", id: gateChild.id, parentSessionId: rootAgent.id, local: true });
      const gatePassMsg = [
        {
          type: "text" as const,
          text: '---RESULT---\nSTATUS: done\nOBSERVE: {"exitStatuses":[0],"diagnostics":[],"TEST_PASSED":1,"TEST_FAILED":0,"TEST_IGNORED":0,"REGRESSIONS":0,"LINT_WARNS":0,"RACE_DETECTED":0,"DEAD_COMMENTS":0,"LINT_SUPPRESSIONS":0}\nVERDICT: PASS\nSUMMARY: green\n---END---',
        },
      ];
      emitEvent("subagent/end", {
        runId: "act-gate",
        id: gateChild.id,
        parentSessionId: rootAgent.id,
        local: true,
        stopReason: "completed",
        lastAssistantMessage: gatePassMsg,
      });
      assert.equal(
        (
          await transition({
            tag: "RecordGatePass",
            runId,
            unitId: "U1",
            gate: "GATE_BEH",
            epoch: 1,
            attemptId: gatePrep.data!.attemptId!,
          })
        ).ok,
        true
      );

      // 4. Real git commit -> RecordCommit -> UI HTTP snapshot check -> CleanupCompleted
      assert.equal(
        checkGuard({
          name: "bash",
          arguments: { command: "git add -- src/feature.ts tests/feature.conformance.test.ts" },
          agent: rootAgent,
        }),
        undefined
      );
      assert.equal(
        checkGuard({ name: "bash", arguments: { command: 'git commit -m "feat: smoke unit"' }, agent: rootAgent }),
        undefined
      );
      execFileSync("git", ["add", "--", "src/feature.ts", "tests/feature.conformance.test.ts"], { cwd: ws });
      execFileSync("git", ["commit", "-q", "-m", "feat: smoke unit"], { cwd: ws });
      assert.equal((await transition({ tag: "RecordCommit", runId })).ok, true);

      const httpRes = await snapshotRoute(
        new Request(`http://localhost/api/software-engineer/snapshot?sessionId=${encodeURIComponent(rootAgent.id)}`)
      );
      assert.equal(httpRes.status, 200);
      const httpBody = (await httpRes.json()) as {
        runId: string | null;
        handoffUnits: Array<{ writePaths: string[] }>;
      };
      assert.equal(httpBody.runId, runId);
      assert.equal(httpBody.handoffUnits.length, 1);
      assert.deepEqual(httpBody.handoffUnits[0]?.writePaths, ["src/feature.ts", "tests/feature.conformance.test.ts"]);

      assert.equal(
        checkGuard({ name: "bash", arguments: { command: "rm -rf -- .wave/smoke-slot" }, agent: rootAgent }),
        undefined
      );
      fs.rmSync(slotDir, { recursive: true, force: true });
      const done = await transition({ tag: "CleanupCompleted", runId });
      assert.equal(done.ok, true, done.summary);
      assert.equal(done.data?.stateTag, "Idle");
      assert.equal(coordSection.text({ agent: rootAgent }), idlePrompt);

      // 5. Monotonic UI snapshots + clean disposal
      assert.ok(snapshots.length >= 6);
      for (let i = 1; i < snapshots.length; i++) {
        assert.ok(snapshots[i]!.sequence > snapshots[i - 1]!.sequence, "UI snapshot sequences must strictly increase");
      }
      assert.equal(snapshots.at(-1)?.stateTag, "Idle");

      unsub();
      await mainFiber.dispose();
      await uiFiber.dispose();
      assert.equal(tools.size, 0, "disposal must unregister tools");
      assert.equal(guards.length, 0, "disposal must unregister tool guards");
      assert.equal(httpRoutes.size, 0, "disposal must unregister UI HTTP routes");
    });
  });
});

test("Smoke S3: staged consumer dist/ plugin boots Pipeline mode (StartPipeline -> ConfigureBand Ci -> workers -> CompleteBand -> Reset)", async () => {
  await withStagedPackage(async (stagedRoot) => {
    await withTempGitRepo("dsh-smoke-pipe-", async (ws) => {
      const mainDist = await import(
        pathToFileURL(path.join(stagedRoot, "packages/dsh-software-engineer/dist/src/index.js")).href
      );
      const rootAgent: AgentLike = {
        id: "pipe-root",
        session: { id: "pipe-root", header: { origin: "user", delegationDepth: 0 } },
      };
      const agents = new Map<string, AgentLike>([[rootAgent.id, rootAgent]]);
      const childNames = new Map<string, string>();
      const tools = new Map<string, ToolDefinitionLike>();

      const ctx = new Context();
      ctx.provide("tools", {
        register(def: ToolDefinitionLike) {
          tools.set(def.name, def);
          return () => {
            tools.delete(def.name);
          };
        },
        guard: () => () => {},
      });
      ctx.provide("workingDirectory", { defaultDirectory: ws, get: () => ws });
      ctx.provide("agents", { get: (id: string) => agents.get(id) });
      ctx.provide("subagents", {
        rootOf: () => rootAgent,
        namesOf: (a: AgentLike) => ({
          self: childNames.get(a.id) ?? a.id,
          parent: a.id === rootAgent.id ? undefined : rootAgent.id,
        }),
      });

      const fiber = ctx.plugin(mainDist);
      await new Promise((r) => setTimeout(r, 15));

      const tool = tools.get("workflow_transition")!;
      const sig = new AbortController().signal;
      const transition = async (args: Record<string, unknown>) =>
        (await tool.execute(args, { name: "workflow_transition", arguments: args, agent: rootAgent, signal: sig })) as {
          ok: boolean;
          summary?: string;
          data?: { runId?: string; stateTag?: string; attemptId?: string; name?: string };
        };
      const emitEvent = (event: string, payload: unknown) =>
        (ctx.emit as (e: string, p: unknown) => void)(event, payload);

      const started = await transition({
        tag: "StartPipeline",
        slotDir: ".wave/pipe-smoke",
        verificationTier: "pbt_fuzz",
      });
      assert.equal(started.ok, true, started.summary);
      const runId = started.data!.runId!;
      assert.equal(started.data?.stateTag, "Pipeline");

      const nodeIds = ["C1", "C2", "C3"] as const;
      const configured = await transition({
        tag: "ConfigureBand",
        runId,
        band: "Ci",
        nodes: nodeIds.map((nodeId) => ({ nodeId, role: "W0.Ci", dependsOn: [] })),
      });
      assert.equal(configured.ok, true, configured.summary);

      for (const nodeId of nodeIds) {
        const prep = await transition({
          tag: "PrepareWorker",
          runId,
          nodeId,
          role: "W0.Ci",
          writeScope: { tag: "Prefixes", prefixes: [`.wave/pipe-smoke/scratchs/${nodeId.toLowerCase()}.md`] },
        });
        assert.equal(prep.ok, true, prep.summary);

        const child: AgentLike = {
          id: `child-${nodeId}`,
          session: { id: `child-${nodeId}`, header: { origin: "subagent", delegationDepth: 1 } },
        };
        agents.set(child.id, child);
        childNames.set(child.id, prep.data!.name!);
        emitEvent("subagent/start", {
          runId: `act-${nodeId}`,
          id: child.id,
          parentSessionId: rootAgent.id,
          local: true,
        });
        emitEvent("subagent/end", {
          runId: `act-${nodeId}`,
          id: child.id,
          parentSessionId: rootAgent.id,
          local: true,
          stopReason: "completed",
          lastAssistantMessage: [
            { type: "text", text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: context gathered\n---END---" },
          ],
        });
        assert.equal(
          (await transition({ tag: "RecordWorkerResult", runId, attemptId: prep.data!.attemptId!, status: "done" })).ok,
          true
        );
      }

      assert.equal((await transition({ tag: "CompleteBand", runId, band: "Ci" })).ok, true);
      const reset = await transition({ tag: "Reset", runId });
      assert.equal(reset.ok, true, reset.summary);
      assert.equal(reset.data?.stateTag, "Idle");

      await fiber.dispose();
    });
  });
});

test("Smoke S4: shipped browser client bundles execute via ModuleLoader, mount non-legacy 3-phase UI, and render ELK diagrams", async () => {
  await withStagedPackage(async (stagedRoot) => {
    await withTempGitRepo("dsh-smoke-ui-bundle-", async (ws) => {
      const uiDist = await import(
        pathToFileURL(path.join(stagedRoot, "packages/dsh-software-engineer-ui/dist/src/index.js")).href
      );
      const slot = path.join(ws, ".wave", "checkout-smoke");
      fs.mkdirSync(path.join(slot, "designs"), { recursive: true });
      fs.writeFileSync(
        path.join(slot, ".context"),
        [
          "# Context: checkout-smoke",
          "",
          "## Problem, Goals & Constraints",
          "### Problem",
          "Duplicate payment webhooks can charge orders twice.",
          "### Goals",
          "- Enforce idempotent payment transitions.",
          "",
          "## Domains",
          "",
          "### Domain: Orders",
          "#### Object: Order",
          "```text",
          "[Orders.Order] State: Draft",
          "  → In: Submit",
          "    → Draft -> AwaitingPayment",
          "    → Fx: ChargeCard -> [Billing.Charge] In: Create",
          "  → In: PaymentSucceeded (Fact)",
          "    → AwaitingPayment -> Paid",
          "```",
        ].join("\n")
      );
      fs.writeFileSync(
        path.join(slot, "designs", "02-architecture.md"),
        [
          "# Architecture",
          "## Order Flow",
          "```text",
          "[Orders.Order] State: Draft",
          "  → In: Submit",
          "    → Draft -> Paid",
          "    → Fx: EmitReceipt -> [Billing.Receipt] In: Issue",
          "```",
        ].join("\n")
      );
      fs.writeFileSync(
        path.join(slot, ".01.impl"),
        JSON.stringify({
          metadata: {
            sequence: 1,
            summary: "Checkout impl",
            frCoverage: ["FR-1"],
            verifiedInvariants: ["INV-1"],
            deferredFrs: [],
          },
          units: [
            {
              id: "U1",
              slug: "order-core",
              dependsOn: [],
              requiredGates: ["GATE_BEH"],
              roleInputs: {
                code: { writePaths: ["src/order.ts"] },
                tests: { writePaths: ["tests/order.test.ts"] },
                gates: { GATE_BEH: ["run"] },
              },
            },
            {
              id: "U2",
              slug: "billing-port",
              dependsOn: ["U1"],
              requiredGates: ["GATE_BEH"],
              roleInputs: {
                code: { writePaths: ["src/billing.ts"] },
                tests: { writePaths: ["tests/billing.test.ts"] },
                gates: { GATE_BEH: ["run"] },
              },
            },
          ],
        })
      );

      const ctx = new Context();
      const uiFiber = ctx.plugin(uiDist);
      await new Promise((r) => setTimeout(r, 20));
      const observer = ctx.get("workflowUiObserver") as WorkflowUiObserverService;
      const emitEvent = (event: string, payload: unknown) =>
        (ctx.emit as (e: string, p: unknown) => void)(event, payload);

      emitEvent("workflow/snapshot-updated", {
        sessionId: "smoke-ui-sess",
        snapshot: {
          schemaVersion: 1,
          sequence: 1,
          runId: "run-ui-smoke",
          stateTag: "Impl",
          slotDir: ".wave/checkout-smoke",
          handoffFile: ".01.impl",
          unitId: "U1",
          worktreeStage: "all",
          requiredGates: ["GATE_BEH"],
          passedGates: [],
          bands: [],
          attempts: [],
          handoffUnits: [],
          artifacts: [],
          activeScopes: [],
          failureSummary: { consecutiveFailureCount: 0, lastErrorSig: null },
        },
      });
      const snapshot = await observer.getLatestSnapshotAsync("smoke-ui-sess", ws);
      assert.ok(snapshot, "UI observer must produce hydrated snapshot");
      assert.ok(snapshot.precomputedLayouts?.["unit-dag"], "ELK unit-dag layout must be precomputed");

      for (const [rel, expectedId] of [
        ["packages/dsh-software-engineer-ui/dist/client.js", "dsh-software-engineer"],
        ["packages/dsh-software-engineer-ui/dist/client-standalone.js", "dsh-software-engineer-ui"],
      ] as const) {
        const bundleSrc = fs.readFileSync(path.join(stagedRoot, rel), "utf8");
        type LoadedClientModule = {
          id: string;
          factory: (req: (name: string) => unknown) => { inject: string[]; apply: (bctx: unknown) => void };
        };
        const loaderState: { mod: LoadedClientModule | null } = { mod: null };
        let renderedHtml = "";
        const effects: Array<() => (() => void) | void> = [];
        const sandbox = {
          window: {
            __ModuleLoader__: {
              load(mod: LoadedClientModule) {
                loaderState.mod = mod;
              },
            },
            addEventListener() {},
            removeEventListener() {},
            matchMedia: () => ({ matches: false, addEventListener() {} }),
          },
          document: { hidden: false, addEventListener() {}, removeEventListener() {}, activeElement: null },
          navigator: { clipboard: { writeText: async () => {} } },
          performance: { now: () => 0 },
          requestAnimationFrame: () => 0,
          cancelAnimationFrame: () => {},
          fetch: async () => ({ ok: true, status: 200, json: async () => snapshot }),
          console,
          AbortController,
          AbortSignal,
          URL,
          setTimeout,
          clearTimeout,
        };
        vm.runInNewContext(bundleSrc, sandbox);
        const loaded = loaderState.mod;
        assert.ok(loaded, `${rel} must register via __ModuleLoader__`);
        assert.equal(loaded.id, expectedId);

        const stateSlots: unknown[] = [];
        let stateCursor = 0;
        const fakeReact = {
          createElement(_type: string, props: Record<string, unknown> | null, ...children: unknown[]) {
            const inner = props?.dangerouslySetInnerHTML as { __html?: string } | undefined;
            if (typeof inner?.__html === "string") renderedHtml = inner.__html;
            return { props, children };
          },
          useId: () => "se-smoke",
          useRef: <T>(initial: T) => ({ current: initial }),
          useState: <T>(initial: T) => {
            const idx = stateCursor++;
            if (!(idx in stateSlots)) stateSlots[idx] = initial;
            return [
              stateSlots[idx] as T,
              (next: T) => {
                stateSlots[idx] = next;
              },
            ];
          },
          useMemo: <T>(fn: () => T) => fn(),
          useEffect: (fn: () => (() => void) | void) => {
            effects.push(fn);
          },
          useLayoutEffect: () => {},
        };

        const mod = loaded.factory((dep) => {
          assert.equal(dep, "react", `${rel} may only require react`);
          return fakeReact;
        });
        const slotState: { view: ((props: { sessionId: string }) => unknown) | null } = { view: null };
        mod.apply({
          effect: (fn: () => void) => fn(),
          locale: { register: () => () => {}, bind: () => () => undefined, subscribe: () => () => {} },
          sidebarRight: { openResource() {} },
          slots: {
            inject: (_name: string, fn: () => () => void) => fn(),
            register: (_meta: unknown, comp: (props: { sessionId: string }) => unknown) => {
              slotState.view = comp;
              return () => {};
            },
          },
        });
        const registeredView = slotState.view;
        assert.ok(registeredView, `${rel} must register conversation.view component`);
        registeredView({ sessionId: "smoke-ui-sess" });
        const cleanups = effects.map((fn) => fn()).filter((c): c is () => void => typeof c === "function");
        await new Promise((r) => setTimeout(r, 30));
        stateCursor = 0;
        registeredView({ sessionId: "smoke-ui-sess" });

        assert.match(renderedHtml, /class="root"/, `${rel} must render non-legacy operator panel root`);
        assert.match(renderedHtml, /class="phaseRail"/, `${rel} must render 3-phase navigation rail`);
        assert.match(
          renderedHtml,
          /class="dagEdges" data-layout-engine="elk"/,
          `${rel} must render ELK unit dependency DAG`
        );
        assert.match(
          renderedHtml,
          /class="protocolSvg" data-interactive-graph data-layout-engine="elk"/,
          `${rel} must render ELK protocol SVG diagrams`
        );
        for (const cleanup of cleanups) cleanup();
      }

      await uiFiber.dispose();
    });
  });
});
