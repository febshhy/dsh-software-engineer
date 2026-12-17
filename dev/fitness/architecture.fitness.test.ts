import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = process.cwd();
const SRC_ROOT = path.join(REPO_ROOT, "packages/dsh-software-engineer/src");
const UI_SRC_ROOT = path.join(REPO_ROOT, "packages/dsh-software-engineer-ui/src");
const ALL_SRC_ROOTS = [SRC_ROOT, UI_SRC_ROOT] as const;
const PACKAGES_ROOT = path.join(REPO_ROOT, "packages");
const MAX_FILE_LOC = 800;

function collectTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function extractImports(source: string): string[] {
  const imports: string[] = [];
  const regex = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source)) !== null) {
    if (match[1]) imports.push(match[1]);
  }
  return imports;
}

function toPosixRel(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).replace(/\\/g, "/");
}

function resolveLocalImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), spec.replace(/\.js$/, ".ts"));
  if (fs.existsSync(base)) return toPosixRel(base);
  return null;
}

test("Fitness 1: src/ module import graph is strictly acyclic across all packages", () => {
  const files = ALL_SRC_ROOTS.flatMap((root) => collectTsFiles(root));
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const rel = toPosixRel(file);
    const source = fs.readFileSync(file, "utf8");
    const edges = extractImports(source)
      .map((spec) => resolveLocalImport(file, spec))
      .filter((target): target is string => target !== null);
    graph.set(rel, edges);
  }

  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];

  function dfs(node: string): void {
    state.set(node, "visiting");
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const s = state.get(next);
      if (s === "visiting") {
        const cycleStart = stack.indexOf(next);
        const cycle = [...stack.slice(cycleStart), next].join(" -> ");
        assert.fail(`Cyclic import detected in src/: ${cycle}`);
      }
      if (s === undefined) dfs(next);
    }
    stack.pop();
    state.set(node, "visited");
  }

  for (const node of graph.keys()) {
    if (!state.has(node)) dfs(node);
  }
});

test("Fitness 2 (Flat Cordis Ratchet): src/ is flat (zero subfolders, <= 800 LOC/file) and pure modules have zero I/O or async", () => {
  for (const root of ALL_SRC_ROOTS) {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const subdirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    assert.deepEqual(subdirs, [], `${toPosixRel(root)} must remain flat with zero subdirectories, found: ${subdirs.join(", ")}`);
  }

  const files = ALL_SRC_ROOTS.flatMap((root) => collectTsFiles(root));
  for (const file of files) {
    const rel = toPosixRel(file);
    const lineCount = fs.readFileSync(file, "utf8").split("\n").length;
    assert.equal(
      lineCount <= MAX_FILE_LOC,
      true,
      `LOC cap exceeded in ${rel}: ${lineCount} lines (max ${MAX_FILE_LOC})`
    );
  }

  const pureCoreFiles = files
    .map(toPosixRel)
    .filter((rel) => rel.startsWith("packages/dsh-software-engineer/src/core."));
  const pureGuardFiles = files
    .map(toPosixRel)
    .filter((rel) => rel.startsWith("packages/dsh-software-engineer/src/guards."));
  const pureUiFiles = files
    .map(toPosixRel)
    .filter((rel) => /^packages\/dsh-software-engineer-ui\/src\/(?:core|viewmodel|messages|graph|protocol|view)\.ts$/.test(rel));
  const pureFiles = [...pureCoreFiles, ...pureGuardFiles, ...pureUiFiles];
  const forbiddenNodeModules = new Set([
    "node:fs",
    "fs",
    "node:child_process",
    "child_process",
    "node:crypto",
    "crypto",
    "node:os",
    "os",
  ]);
  assert.equal(pureCoreFiles.length > 0, true, "Expected at least one core.*.ts pure module");
  assert.equal(pureGuardFiles.length > 0, true, "Expected at least one guards.*.ts pure module");
  const allowedCoreTargets = new Set(pureCoreFiles);
  const allowedGuardTargets = new Set([...pureCoreFiles, ...pureGuardFiles]);
  const allowedUiTargets = new Set(pureUiFiles);

  for (const rel of pureFiles) {
    const isCore = allowedCoreTargets.has(rel);
    const isUiPure = allowedUiTargets.has(rel);
    const allowedTargets = isCore ? allowedCoreTargets : isUiPure ? allowedUiTargets : allowedGuardTargets;
    const abs = path.join(REPO_ROOT, rel);
    const source = fs.readFileSync(abs, "utf8");
    const imports = extractImports(source);
    for (const spec of imports) {
      assert.equal(
        forbiddenNodeModules.has(spec),
        false,
        `Purity violation in ${rel}: forbidden I/O import '${spec}'`
      );
      if (isCore || isUiPure) {
        assert.equal(
          spec.startsWith("node:") || spec === "path",
          false,
          `Runtime-agnostic purity violation in ${rel}: forbidden Node import '${spec}'`
        );
      }
      const local = resolveLocalImport(abs, spec);
      if (local !== null) {
        assert.equal(
          allowedTargets.has(local),
          true,
          `Layering violation in ${rel}: pure module cannot import '${local}'`
        );
      }
    }
    assert.equal(
      /\basync\s+(?:function|\()/.test(source),
      false,
      `Purity violation in ${rel}: async functions are forbidden in pure modules`
    );
    if (isCore || isUiPure) {
      const strippedAssertNever = source.replace(/export function assertNever\([^)]*\): never \{[\s\S]*?\n\}/g, "");
      assert.equal(
        /\bthrow\s+/.test(strippedAssertNever),
        false,
        `Purity violation in ${rel}: throwing exceptions is forbidden in pure core modules (outside assertNever)`
      );
    }
  }
});

test("Fitness 3: src/ contains zero stubs, lint suppressions, or dead comment markers", () => {
  const files = ALL_SRC_ROOTS.flatMap((root) => collectTsFiles(root));
  const forbidden = /\b(?:TODO|FIXME|HACK)\b|@ts-ignore|@ts-expect-error|eslint-disable/;
  for (const file of files) {
    const rel = toPosixRel(file);
    const source = fs.readFileSync(file, "utf8");
    assert.equal(forbidden.test(source), false, `Forbidden marker found in ${rel}`);
  }
});

test("Fitness 4 (Final ADR Compliance): flat dot-separated tests/, unit-test banlist, canonical adr/ log, and thin Cordis index.ts", () => {
  const testEntries = fs.readdirSync(path.join(REPO_ROOT, "dev", "tests"), { withFileTypes: true });
  const testDirs = testEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.equal(
    testDirs.length,
    0,
    `tests/ must be flat with no subdirectories (found: ${testDirs.join(", ")})`
  );
  const conformanceFiles = testEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".conformance.test.ts"))
    .map((entry) => entry.name);
  assert.equal(
    conformanceFiles.length > 0,
    true,
    "tests/ must contain at least one permanent *.conformance.test.ts suite"
  );
  const bannedUnitPattern = /(?:^|\/)tests\/unit(?:\/|$)|(?:^|\/)[^/]+\.unit(?:\.[^/]+)+$/i;
  for (const dir of [path.join(REPO_ROOT, "dev", "tests"), SRC_ROOT]) {
    for (const file of collectTsFiles(dir)) {
      const rel = toPosixRel(file);
      assert.equal(bannedUnitPattern.test(rel), false, `Banned unit-test path per ADR-014: ${rel}`);
    }
  }
  for (const ephemeral of ["pbt", "fuzz"]) {
    assert.equal(
      testDirs.includes(ephemeral),
      false,
      `tests/${ephemeral}/ must remain ephemeral and not be committed permanently (ADR-009)`
    );
  }

  assert.equal(
    fs.existsSync(path.join(REPO_ROOT, "decisions")),
    false,
    "Legacy decisions/ directory must not exist after ADR-010 rename to adr/"
  );
  const adrFiles = fs
    .readdirSync(path.join(REPO_ROOT, "adr"))
    .filter((name) => /^ADR-\d{3}\.md$/.test(name))
    .sort();
  assert.equal(adrFiles.length >= 10, true, `Expected >= 10 append-only ADRs in adr/, found ${adrFiles.length}`);
  for (const adrName of adrFiles) {
    const adrContent = fs.readFileSync(path.join(REPO_ROOT, "adr", adrName), "utf8");
    const statusLines = [...adrContent.matchAll(/^[ \t]*(?:-[ \t]+)?Status:[ \t]*(.*)$/gim)];
    assert.equal(
      statusLines.length === 1 && (statusLines[0]?.[1] ?? "").trim() === "Accepted",
      true,
      `${adrName} must declare exactly one 'Status: Accepted' line (no Superseded, Proposed, or Requested status)`
    );
    assert.equal(
      /^[ \t]*(?:-[ \t]+)?(?:Evolves|Supersedes|Supercedes|Replaces)[ \t]*:/im.test(adrContent),
      false,
      `${adrName} must not declare Evolves/Supersedes metadata headers (ADRs are strictly append-only)`
    );
  }

  const indexSource = fs.readFileSync(path.join(SRC_ROOT, "index.ts"), "utf8");
  assert.equal(
    extractImports(indexSource).includes("node:child_process"),
    false,
    "src/index.ts must stay thin Cordis wiring without subprocess imports (ADR-006)"
  );
  assert.equal(
    indexSource.includes("evaluateCordisToolGuard"),
    true,
    "src/index.ts must delegate tool-guard policy to evaluateCordisToolGuard (ADR-006)"
  );
  assert.equal(
    indexSource.includes("isExpectedWorkflowError"),
    true,
    "src/index.ts must catch only expected workflow errors and let Defects propagate (ADR-006)"
  );
});

test("Fitness 5 (Composable Bundle Isolation): packages/*/src are self-contained, flat, <= 800 LOC, pure core.ts, zero root coupling", () => {
  if (!fs.existsSync(PACKAGES_ROOT)) return;
  const pkgDirs = fs
    .readdirSync(PACKAGES_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(pkgDirs, ["dsh-software-engineer", "dsh-software-engineer-ui"]);

  const forbidden = /\b(?:TODO|FIXME|HACK)\b|@ts-ignore|@ts-expect-error|eslint-disable/;
  const forbiddenPureIo = new Set(["node:fs", "fs", "node:child_process", "child_process", "node:os", "os"]);

  for (const pkg of pkgDirs) {
    const pkgSrc = path.join(PACKAGES_ROOT, pkg, "src");
    const subdirs = fs
      .readdirSync(pkgSrc, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    assert.deepEqual(subdirs, [], `packages/${pkg}/src must stay flat`);

    for (const file of collectTsFiles(pkgSrc)) {
      const rel = toPosixRel(file);
      const source = fs.readFileSync(file, "utf8");
      assert.equal(source.split("\n").length <= MAX_FILE_LOC, true, `LOC cap exceeded in ${rel}`);
      assert.equal(forbidden.test(source), false, `Forbidden marker in ${rel}`);
      for (const spec of extractImports(source)) {
        const resolved = resolveLocalImport(file, spec);
        if (resolved !== null) {
          assert.equal(
            resolved.startsWith(`packages/${pkg}/src/`),
            true,
            `Cross-package coupling forbidden in ${rel}: cannot import '${resolved}'`
          );
        }
        if (path.basename(file) === "core.ts") {
          assert.equal(forbiddenPureIo.has(spec), false, `Purity violation in ${rel}: '${spec}'`);
        }
      }
      if (path.basename(file) === "core.ts") {
        assert.equal(/\basync\s+(?:function|\()/.test(source), false, `Async forbidden in ${rel}`);
      }
    }
  }
});

test("Fitness 6 (Cordis Install Boundary): installed-in-Cordis manifest excludes dev-test-ci artifacts and resolves all exports", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
    main: string;
    exports: Record<string, string>;
    files: string[];
    dsh?: { bundle?: { patch?: string } };
    scripts?: Record<string, string>;
  };

  assert.equal(fs.existsSync(path.join(REPO_ROOT, "pnpm-lock.yaml")), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "package-lock.json")), false, "Duplicate package-lock.json must not coexist with pnpm-lock.yaml");
  assert.equal(Boolean(pkg.scripts?.prepublishOnly), true, "prepublishOnly gate must run verification before publish");

  const forbiddenInAllowlist = ["dev", "tests", "fitness", "benchmarks", "adr", "scripts", "dist-test", "tsconfig"];
  for (const entry of pkg.files) {
    for (const banned of forbiddenInAllowlist) {
      assert.equal(
        entry === banned || entry.startsWith(`${banned}/`),
        false,
        `Dev-test-ci path '${entry}' must not appear in package.json files allowlist`
      );
    }
  }

  // Every concrete entrypoint in main, exports, and dsh.bundle.patch must exist on disk
  const concreteTargets = [
    pkg.main,
    ...Object.values(pkg.exports).filter((v) => !v.includes("*")),
    ...(pkg.dsh?.bundle?.patch ? [pkg.dsh.bundle.patch] : []),
  ];
  for (const rel of concreteTargets) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), true, `Missing runtime entrypoint: ${rel}`);
    assert.equal(rel.endsWith(".ts"), false, `Runtime entrypoint must be compiled/asset, not .ts: ${rel}`);
  }
});
