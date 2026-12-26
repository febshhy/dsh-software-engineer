import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { Context } from "@deepseek-ai/cordis";
import type { WorkflowUiObserver } from "../../packages/dsh-software-engineer-ui/src/index.js";
import { mountCordisHarness, withTempGitRepo } from "./dsl.cordis.js";
import { seedHandoff } from "./dsl.workflow.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = fs.existsSync(
  path.resolve(HERE, "../../packages/dsh-software-engineer/package.json"),
)
  ? path.resolve(HERE, "../..")
  : path.resolve(HERE, "../../..");

interface PackageManifest {
  main?: string;
  exports?: Record<string, string>;
  dsh?: { bundle?: { patch?: string } };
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

function readManifest(dir: string): PackageManifest {
  return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as PackageManifest;
}

function createPackedConsumerEnv(): PackedConsumerEnv {
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dsh-npm-pack-smoke-")));
  const consumerDir = path.join(workDir, "consumer");
  const pkgRoot = path.join(consumerDir, "node_modules", "dsh-software-engineer");
  fs.mkdirSync(pkgRoot, { recursive: true });
  fs.writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify({ name: "smoke-consumer", private: true, type: "module" }) + "\n",
  );

  const rawJson = execFileSync("npm", ["pack", "--pack-destination", workDir, "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const parsed = JSON.parse(rawJson) as PackMetadata[];
  assert.ok(
    Array.isArray(parsed) && parsed.length === 1,
    "npm pack --json must return one tarball descriptor",
  );
  const packMeta = parsed[0]!;
  const tgzPath = path.join(workDir, packMeta.filename);
  assert.ok(fs.existsSync(tgzPath), `packed tarball ${packMeta.filename} must exist`);

  execFileSync("tar", ["-xzf", tgzPath, "-C", pkgRoot, "--strip-components=1"], { stdio: "pipe" });
  const packedPkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  for (const dep of Object.keys(packedPkg.dependencies ?? {})) {
    const src = path.join(REPO_ROOT, "node_modules", dep);
    const dst = path.join(consumerDir, "node_modules", dep);
    assert.ok(
      fs.existsSync(src),
      `declared runtime dependency '${dep}' must exist in repo node_modules`,
    );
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
  if (!sharedEnv) {
    sharedEnv = createPackedConsumerEnv();
  }
  return sharedEnv;
}

test.after(() => {
  sharedEnv?.cleanup();
  sharedEnv = null;
});

async function withStagedPackage<T>(
  run: (pkgRoot: string, env: PackedConsumerEnv) => Promise<T> | T,
): Promise<T> {
  const env = getPackedEnv();
  return run(env.pkgRoot, env);
}

function assertExportsExist(pkgRoot: string): void {
  const manifest = readManifest(pkgRoot);
  assert.ok(
    manifest.main && fs.existsSync(path.resolve(pkgRoot, manifest.main)),
    `${pkgRoot}: main missing`,
  );
  if (manifest.dsh?.bundle?.patch) {
    assert.ok(
      fs.existsSync(path.resolve(pkgRoot, manifest.dsh.bundle.patch)),
      `${pkgRoot}: bundle patch missing`,
    );
  }
  for (const [key, target] of Object.entries(manifest.exports ?? {})) {
    if (target.includes("*")) {
      const dir = path.resolve(pkgRoot, path.dirname(target));
      const ext = path.extname(target);
      const matches = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(ext)) : [];
      assert.ok(matches.length > 0, `${pkgRoot}: glob export ${key} matched no shipped files`);
    } else {
      assert.ok(fs.existsSync(path.resolve(pkgRoot, target)), `${pkgRoot}: export ${key} missing`);
    }
  }
}

function listJsRecursive(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) {
    return out;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listJsRecursive(abs));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      out.push(abs);
    }
  }
  return out;
}

test("Smoke S1: real npm pack tarball passes size budgets, exports-map resolution, bundle syntax, and zero-dep checks", async () => {
  await withStagedPackage((stagedRoot, env) => {
    assert.ok(
      env.packMeta.size > 0 && env.packMeta.size < 512 * 1024,
      `tarball size ${env.packMeta.size}B must stay < 512KB`,
    );
    assert.ok(
      env.packMeta.unpackedSize > 0 && env.packMeta.unpackedSize < 2 * 1024 * 1024,
      `unpacked size ${env.packMeta.unpackedSize}B must stay < 2MB`,
    );
    for (const entry of env.packMeta.files) {
      assert.equal(
        /^(?:dev|adr|dist-test|\.git|\.wave|node_modules)\//i.test(entry.path)
          || /\.test\.(?:js|ts|mjs)$/i.test(entry.path),
        false,
        `tarball must not ship dev/test artifact: ${entry.path}`,
      );
    }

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

    for (const rel of [
      "packages/dsh-software-engineer-ui/dist/client.js",
      "packages/dsh-software-engineer-ui/dist/client-standalone.js",
    ]) {
      const abs = path.join(stagedRoot, rel);
      assert.ok(
        fs.existsSync(abs) && fs.statSync(abs).size > 0,
        `${rel} must exist and be non-empty`,
      );
      execFileSync(process.execPath, ["--check", abs], { stdio: "pipe" });
    }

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
          if (spec.startsWith("node:")) {
            continue;
          }
          if (spec.startsWith("./") || spec.startsWith("../")) {
            const resolved = path.resolve(path.dirname(file), spec);
            assert.ok(
              resolved.startsWith(`${stagedRoot}${path.sep}`) && fs.existsSync(resolved),
              `${path.relative(stagedRoot, file)}: relative import "${spec}" missing`,
            );
            continue;
          }
          if (pkgName === "dsh-software-engineer-ui" && allowedUiHostDeps.has(spec)) {
            continue;
          }
          assert.fail(`${path.relative(stagedRoot, file)}: unexpected runtime import "${spec}"`);
        }
      }
    }
  });
});

test("Smoke S2: staged dist/ plugins boot on Cordis, run full W5 Impl happy path, expose HTTP snapshot, and cleanly dispose", async () => {
  await withStagedPackage(async (stagedRoot) => {
    await withTempGitRepo("dsh-smoke-impl-", async (ws) => {
      const mainPlugin = await import(
        pathToFileURL(path.join(stagedRoot, "packages/dsh-software-engineer/dist/src/index.js"))
          .href
      );
      const uiPlugin = await import(
        pathToFileURL(path.join(stagedRoot, "packages/dsh-software-engineer-ui/dist/src/index.js"))
          .href
      );
      const h = await mountCordisHarness({
        ws,
        mainPlugin,
        uiPlugin,
        withUi: true,
        withConnection: true,
        withPromptsAndSkills: true,
      });
      try {
        const root = h.registerRoot("smoke-root");

        assert.ok(h.tools.get("workflow_transition"), "workflow_transition tool must register");
        const coordSection = h.promptSections.get("dsh-software-engineer-coordinator");
        const workerSection = h.promptSections.get("dsh-software-engineer-worker");
        assert.ok(coordSection && workerSection, "prompt sections must register");
        const idlePrompt = coordSection.text({ agent: root.agent });
        assert.match(idlePrompt, /Software Engineer — Idle/);
        assert.deepEqual([...h.skills.keys()].sort(), [
          "cs-fundamentals",
          "design-thinking",
          "gui-design-graph",
          "message-protocol",
          "profiling",
          "ui-design-math",
        ]);

        const observer = h.ctx.get("workflowUiObserver") as WorkflowUiObserver | undefined;
        assert.ok(observer?.readOnly === true, "read-only UI observer must register");
        const snapshotRoute = h.httpRoutes.get("/api/software-engineer/snapshot");
        assert.ok(snapshotRoute, "UI snapshot HTTP route must register");

        const snapshots: Array<{ sequence: number; stateTag: string }> = [];
        const unsub = observer.subscribe(root.agent.id, (s) =>
          snapshots.push({ sequence: s.sequence, stateTag: s.stateTag }),
        );

        const slotDir = seedHandoff(ws, "smoke-slot");
        const started = await h.transitionOk(root.agent, {
          tag: "StartImplUnit",
          slotDir: ".wave/smoke-slot",
          fileName: ".01.impl",
          unitId: "U1",
          verificationTier: "pbt_fuzz",
        });
        const runId = started.data!.runId as string;
        assert.equal(started.data?.stateTag, "Impl");
        assert.match(coordSection.text({ agent: root.agent }), /Dispatch: Ui\.code/);

        // Prepare parallel [Ui.code || Ui.tests] and verify worker prompt & clean-room blindness while active
        const codePrep = await h.transitionOk(root.agent, {
          tag: "PrepareWorker",
          runId,
          nodeId: "U1.code",
          role: "Ui.code",
          writeScope: { tag: "Prefixes", prefixes: ["src/u1.ts"] },
        });
        const testsPrep = await h.transitionOk(root.agent, {
          tag: "PrepareWorker",
          runId,
          nodeId: "U1.tests",
          role: "Ui.tests",
          writeScope: { tag: "Prefixes", prefixes: ["tests/u1.conformance.test.ts"] },
        });
        const codeChild = h.registerChild("child-code", root.agent, codePrep.data!.name as string);
        const testChild = h.registerChild(
          "child-tests",
          root.agent,
          testsPrep.data!.name as string,
        );
        h.emit("subagent/start", {
          runId: "act-code",
          id: codeChild.agent.id,
          parentSessionId: root.agent.id,
          local: true,
        });
        h.emit("subagent/start", {
          runId: "act-tests",
          id: testChild.agent.id,
          parentSessionId: root.agent.id,
          local: true,
        });

        assert.equal(coordSection.text({ agent: codeChild.agent }), "");
        assert.match(workerSection.text({ agent: codeChild.agent }), /Assigned role: Ui\.code/);
        assert.ok(
          h.checkGuard({
            name: "read",
            arguments: { file_path: "src/u1.ts" },
            agent: testChild.agent,
          }),
          "Ui.tests must be blind to Ui.code",
        );
        fs.mkdirSync(path.join(ws, "src"), { recursive: true });
        fs.mkdirSync(path.join(ws, "tests"), { recursive: true });
        fs.writeFileSync(path.join(ws, "src/u1.ts"), "export const ok = true;\n", "utf8");
        fs.writeFileSync(
          path.join(ws, "tests/u1.conformance.test.ts"),
          "export const checked = true;\n",
          "utf8",
        );
        const passMsg = [
          {
            type: "text" as const,
            text: "---RESULT---\nSTATUS: done\nVERDICT: PASS\nSUMMARY: ok\n---END---",
          },
        ];
        h.emit("subagent/end", {
          runId: "act-code",
          id: codeChild.agent.id,
          parentSessionId: root.agent.id,
          local: true,
          stopReason: "completed",
          lastAssistantMessage: passMsg,
        });
        h.emit("subagent/end", {
          runId: "act-tests",
          id: testChild.agent.id,
          parentSessionId: root.agent.id,
          local: true,
          stopReason: "completed",
          lastAssistantMessage: passMsg,
        });
        await h.transitionOk(root.agent, {
          tag: "RecordWorkerResult",
          runId,
          attemptId: codePrep.data!.attemptId,
          status: "done",
        });
        await h.transitionOk(root.agent, {
          tag: "RecordWorkerResult",
          runId,
          attemptId: testsPrep.data!.attemptId,
          status: "done",
        });

        await h.passGate(root.agent, { runId, unitId: "U1", gate: "GATE_BEH", epoch: 1 });
        h.commitFiles(["src/u1.ts", "tests/u1.conformance.test.ts"], "feat: smoke unit");
        await h.transitionOk(root.agent, { tag: "RecordCommit", runId });

        const httpRes = await snapshotRoute(
          new Request(
            `http://localhost/api/software-engineer/snapshot?sessionId=${encodeURIComponent(root.agent.id)}`,
          ),
        );
        assert.equal(httpRes.status, 200);
        const httpBody = (await httpRes.json()) as {
          runId: string | null;
          handoffUnits: Array<{ writePaths: string[] }>;
        };
        assert.equal(httpBody.runId, runId);
        assert.deepEqual(httpBody.handoffUnits[0]?.writePaths, [
          "src/u1.ts",
          "tests/u1.conformance.test.ts",
        ]);

        fs.rmSync(slotDir, { recursive: true, force: true });
        const done = await h.transitionOk(root.agent, { tag: "CleanupCompleted", runId });
        assert.equal(done.data?.stateTag, "Idle");
        assert.equal(coordSection.text({ agent: root.agent }), idlePrompt);
        assert.ok(snapshots.length >= 6);
        for (let i = 1; i < snapshots.length; i++) {
          assert.ok(snapshots[i]!.sequence > snapshots[i - 1]!.sequence);
        }

        unsub();
      } finally {
        await h.dispose();
      }
      assert.equal(h.tools.size, 0);
      assert.equal(h.guards.length, 0);
      assert.equal(h.httpRoutes.size, 0);
    });
  });
});

test("Smoke S3: staged dist/ plugin boots Pipeline mode (StartPipeline -> ConfigureBand Ci -> workers -> CompleteBand -> Reset)", async () => {
  await withStagedPackage(async (stagedRoot) => {
    await withTempGitRepo("dsh-smoke-pipe-", async (ws) => {
      const mainPlugin = await import(
        pathToFileURL(path.join(stagedRoot, "packages/dsh-software-engineer/dist/src/index.js"))
          .href
      );
      const h = await mountCordisHarness({ ws, mainPlugin });
      const root = h.registerRoot("pipe-root");

      const started = await h.transitionOk(root.agent, {
        tag: "StartPipeline",
        slotDir: ".wave/pipe-smoke",
        verificationTier: "pbt_fuzz",
      });
      const runId = started.data!.runId as string;
      const nodeIds = ["C1", "C2", "C3"] as const;
      await h.transitionOk(root.agent, {
        tag: "ConfigureBand",
        runId,
        band: "Ci",
        nodes: nodeIds.map((nodeId) => ({ nodeId, role: "W0.Ci", dependsOn: [] })),
      });
      for (const nodeId of nodeIds) {
        await h.runWorker(root.agent, {
          runId,
          nodeId,
          role: "W0.Ci",
          writeScope: {
            tag: "Prefixes",
            prefixes: [`.wave/pipe-smoke/scratchs/${nodeId.toLowerCase()}.md`],
          },
        });
      }
      await h.transitionOk(root.agent, { tag: "CompleteBand", runId, band: "Ci" });
      const reset = await h.transitionOk(root.agent, { tag: "Reset", runId });
      assert.equal(reset.data?.stateTag, "Idle");
      await h.dispose();
    });
  });
});

test("Smoke S4: shipped browser client bundles mount 3-phase UI and render ELK diagrams", async () => {
  await withStagedPackage(async (stagedRoot) => {
    await withTempGitRepo("dsh-smoke-ui-bundle-", async (ws) => {
      const uiDist = await import(
        pathToFileURL(path.join(stagedRoot, "packages/dsh-software-engineer-ui/dist/src/index.js"))
          .href
      );
      const slot = seedHandoff(ws, "checkout-smoke", ".01.impl", 2);
      fs.mkdirSync(path.join(slot, "designs"), { recursive: true });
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
        ].join("\n"),
      );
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
          "### Domain: Orders",
          "#### Object: Order",
          "```text",
          "[Orders.Order] State: Draft",
          "  → In: Submit",
          "    → Draft -> AwaitingPayment",
          "    → Fx: ChargeCard -> [Billing.Charge] In: Create",
          "```",
        ].join("\n"),
      );

      const ctx = new Context();
      const uiFiber = ctx.plugin(uiDist);
      try {
        await new Promise((r) => setTimeout(r, 20));
        const observer = ctx.get("workflowUiObserver") as WorkflowUiObserver;
        (ctx.emit as (e: string, p: unknown) => void)("workflow/snapshot-updated", {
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
        assert.ok(
          snapshot?.precomputedLayouts?.["unit-dag"],
          "ELK unit-dag layout must be precomputed",
        );

        for (const [rel, expectedId] of [
          ["packages/dsh-software-engineer-ui/dist/client.js", "dsh-software-engineer"],
          [
            "packages/dsh-software-engineer-ui/dist/client-standalone.js",
            "dsh-software-engineer-ui",
          ],
        ] as const) {
          const bundleSrc = fs.readFileSync(path.join(stagedRoot, rel), "utf8");
          type LoadedClientModule = {
            id: string;
            factory: (req: (name: string) => unknown) => {
              inject: string[];
              apply: (bctx: unknown) => void;
            };
          };
          const loaderState: { mod: LoadedClientModule | null } = { mod: null };
          let renderedHtml = "";
          const effects: Array<() => (() => void) | void> = [];
          vm.runInNewContext(bundleSrc, {
            window: {
              __ModuleLoader__: {
                load(loadedMod: LoadedClientModule) {
                  loaderState.mod = loadedMod;
                },
              },
              addEventListener() {},
              removeEventListener() {},
              matchMedia: () => ({ matches: false, addEventListener() {} }),
            },
            document: {
              hidden: false,
              addEventListener() {},
              removeEventListener() {},
              activeElement: null,
            },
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
          });
          assert.equal(loaderState.mod?.id, expectedId);

          const stateSlots: unknown[] = [];
          let stateCursor = 0;
          const fakeReact = {
            createElement(
              _type: string,
              props: Record<string, unknown> | null,
              ...children: unknown[]
            ) {
              const inner = props?.dangerouslySetInnerHTML as { __html?: string } | undefined;
              if (typeof inner?.__html === "string") {
                renderedHtml = inner.__html;
              }
              return { props, children };
            },
            useId: () => "se-smoke",
            useRef: <T>(initial: T) => ({ current: initial }),
            useState: <T>(initial: T) => {
              const idx = stateCursor;
              stateCursor += 1;
              if (!(idx in stateSlots)) {
                stateSlots[idx] = initial;
              }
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

          const mod = loaderState.mod!.factory((dep) => {
            assert.equal(dep, "react", `${rel} may only require react`);
            return fakeReact;
          });
          const slotState: { view: ((props: { sessionId: string }) => unknown) | null } = {
            view: null,
          };
          mod.apply({
            effect: (fn: () => void) => fn(),
            locale: {
              register: () => () => {},
              bind: () => () => undefined,
              subscribe: () => () => {},
            },
            sidebarRight: { openResource() {} },
            slots: {
              inject: (_name: string, fn: () => () => void) => fn(),
              register: (_meta: unknown, comp: (props: { sessionId: string }) => unknown) => {
                slotState.view = comp;
                return () => {};
              },
            },
          });
          assert.ok(slotState.view, `${rel} must register conversation.view component`);
          slotState.view({ sessionId: "smoke-ui-sess" });
          const cleanups = effects
            .map((fn) => fn())
            .filter((c): c is () => void => typeof c === "function");
          try {
            await new Promise((r) => setTimeout(r, 30));
            stateCursor = 0;
            slotState.view({ sessionId: "smoke-ui-sess" });

            assert.match(renderedHtml, /class="root"/);
            assert.match(renderedHtml, /class="phaseRail"/);
            assert.match(renderedHtml, /class="dagEdges" data-layout-engine="elk"/);
            assert.match(
              renderedHtml,
              /class="protocolSvg" data-interactive-graph data-layout-engine="elk"/,
            );
          } finally {
            for (const cleanup of cleanups) {
              cleanup();
            }
          }
        }
      } finally {
        await uiFiber.dispose();
      }
    });
  });
});
