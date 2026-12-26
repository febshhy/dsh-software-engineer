import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = process.cwd();
const SRC_ROOT = path.join(REPO_ROOT, "packages/dsh-software-engineer/src");
const UI_SRC_ROOT = path.join(REPO_ROOT, "packages/dsh-software-engineer-ui/src");
const ALL_SRC_ROOTS = [SRC_ROOT, UI_SRC_ROOT] as const;
const PACKAGES_ROOT = path.join(REPO_ROOT, "packages");
const DEV_ROOTS = [
  path.join(REPO_ROOT, "dev/tests"),
  path.join(REPO_ROOT, "dev/fitness"),
  path.join(REPO_ROOT, "dev/scripts"),
] as const;

const PURE_UI_BASENAMES = new Set([
  "context.ts",
  "context.render.ts",
  "extract.ts",
  "core.ts",
  "core.snapshot.ts",
  "core.types.ts",
  "viewmodel.ts",
  "messages.ts",
  "layout.ts",
  "graph.ts",
  "diagrams.insights.ts",
  "diagrams.ts",
  "protocol.ts",
  "protocol.svg.ts",
  "protocol.fsm.ts",
  "protocol.lint.ts",
  "protocol.evaluate.ts",
  "protocol.syntax.ts",
  "protocol.views.ts",
  "view.ts",
  "view.phases.ts",
  "view.phases.sections.ts",
]);

const MAX_FILE_LOC = 800;

function collectTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function extractImports(source: string): string[] {
  const imports: string[] = [];
  const regex = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  for (const match of source.matchAll(regex)) {
    if (match[1]) {
      imports.push(match[1]);
    }
  }
  return imports;
}

function toPosixRel(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).replace(/\\/g, "/");
}

function resolveLocalImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith(".")) {
    return null;
  }
  const base = path.resolve(path.dirname(fromFile), spec.replace(/\.js$/, ".ts"));
  if (fs.existsSync(base)) {
    return toPosixRel(base);
  }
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
      if (s === undefined) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, "visited");
  }

  for (const node of graph.keys()) {
    if (!state.has(node)) {
      dfs(node);
    }
  }
});

test("Fitness 2 (Flat Cordis Ratchet): src/ is flat (zero subfolders, <= 800 LOC/file) and pure modules have zero I/O or async", () => {
  for (const root of ALL_SRC_ROOTS) {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const subdirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    assert.deepEqual(
      subdirs,
      [],
      `${toPosixRel(root)} must remain flat with zero subdirectories, found: ${subdirs.join(", ")}`,
    );
  }

  const files = ALL_SRC_ROOTS.flatMap((root) => collectTsFiles(root));
  const allCheckedFiles = [...files, ...DEV_ROOTS.flatMap((root) => collectTsFiles(root))];
  for (const file of allCheckedFiles) {
    const rel = toPosixRel(file);
    const lineCount = fs.readFileSync(file, "utf8").split("\n").length;
    assert.equal(
      lineCount <= MAX_FILE_LOC,
      true,
      `LOC cap exceeded in ${rel}: ${lineCount} lines (max ${MAX_FILE_LOC})`,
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
    .filter(
      (rel) =>
        rel.startsWith("packages/dsh-software-engineer-ui/src/")
        && PURE_UI_BASENAMES.has(path.basename(rel)),
    );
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
    let allowedTargets = allowedGuardTargets;
    if (isCore) {
      allowedTargets = allowedCoreTargets;
    } else if (isUiPure) {
      allowedTargets = allowedUiTargets;
    }
    const abs = path.join(REPO_ROOT, rel);
    const source = fs.readFileSync(abs, "utf8");
    const imports = extractImports(source);
    for (const spec of imports) {
      assert.equal(
        forbiddenNodeModules.has(spec),
        false,
        `Purity violation in ${rel}: forbidden I/O import '${spec}'`,
      );
      if (isCore || isUiPure) {
        assert.equal(
          spec.startsWith("node:") || spec === "path",
          false,
          `Runtime-agnostic purity violation in ${rel}: forbidden Node import '${spec}'`,
        );
      }
      const local = resolveLocalImport(abs, spec);
      if (local !== null) {
        assert.equal(
          allowedTargets.has(local),
          true,
          `Layering violation in ${rel}: pure module cannot import '${local}'`,
        );
      }
    }
    assert.equal(
      /\basync\s+(?:function|\()/.test(source),
      false,
      `Purity violation in ${rel}: async functions are forbidden in pure modules`,
    );
    if (isCore || isUiPure) {
      const strippedAssertNever = source.replace(
        /export function assertNever\([^)]*\): never \{[\s\S]*?\n\}/g,
        "",
      );
      assert.equal(
        /\bthrow\s+/.test(strippedAssertNever),
        false,
        `Purity violation in ${rel}: throwing exceptions is forbidden in pure core modules (outside assertNever)`,
      );
      assert.equal(
        /\bBuffer\b/.test(source),
        false,
        `Runtime-agnostic purity violation in ${rel}: Node global 'Buffer' is forbidden in pure modules (use TextEncoder)`,
      );
    }
  }

  const coreProtocolPath = path.join(SRC_ROOT, "core.protocol.ts");
  const uiProtocolSyntaxPath = path.join(UI_SRC_ROOT, "protocol.syntax.ts");
  assert.equal(
    fs.readFileSync(uiProtocolSyntaxPath, "utf8"),
    fs.readFileSync(coreProtocolPath, "utf8"),
    "ADR-029 sync violation: packages/dsh-software-engineer-ui/src/protocol.syntax.ts must stay byte-identical to core.protocol.ts",
  );

  for (const pkg of ["dsh-software-engineer", "dsh-software-engineer-ui"] as const) {
    const pkgRoot = path.join(PACKAGES_ROOT, pkg);
    const walkPkg = [pkgRoot];
    while (walkPkg.length > 0) {
      const dir = walkPkg.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist") {
          continue;
        }
        const full = path.join(dir, entry.name);
        const rel = toPosixRel(full);
        if (entry.isDirectory()) {
          assert.equal(
            entry.name === "tests" || entry.name === "__tests__",
            false,
            `Test directory forbidden under packages/: ${rel}`,
          );
          walkPkg.push(full);
        } else {
          assert.equal(
            /\.(?:test|spec)\.[a-z]+$/i.test(entry.name),
            false,
            `Test file forbidden under packages/: ${rel}`,
          );
        }
      }
    }
    const pkgSrc = path.join(PACKAGES_ROOT, pkg, "src");
    for (const file of collectTsFiles(pkgSrc)) {
      const rel = toPosixRel(file);
      const source = fs.readFileSync(file, "utf8");
      for (const spec of extractImports(source)) {
        const resolved = resolveLocalImport(file, spec);
        if (resolved !== null) {
          assert.equal(
            resolved.startsWith(`packages/${pkg}/src/`),
            true,
            `Cross-package coupling forbidden in ${rel}: cannot import '${resolved}'`,
          );
        }
      }
    }
  }

  // Diagramming fitness ratchet: all interactive graph SVGs in protocol.svg.ts, graph.ts, and diagrams.ts MUST use ELK (no legacy layout layer).
  for (const diagFile of ["protocol.svg.ts", "graph.ts", "diagrams.ts"] as const) {
    const abs = path.join(UI_SRC_ROOT, diagFile);
    const source = fs.readFileSync(abs, "utf8");
    for (const match of source.matchAll(/<svg\b[^>]*data-interactive-graph[^>]*>/g)) {
      assert.equal(
        /data-layout-engine="elk"/.test(match[0]),
        true,
        `Legacy non-ELK graph layout forbidden in ${toPosixRel(abs)}: ${match[0]}`,
      );
    }
  }
});
