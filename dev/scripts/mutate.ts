import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";

interface Mutant {
  readonly id: number;
  readonly relPath: string;
  readonly line: number;
  readonly op: string;
  readonly start: number;
  readonly end: number;
  readonly original: string;
  readonly replacement: string;
}

interface MutantOutcome {
  readonly mutant: Mutant;
  readonly status: "killed" | "survived" | "timeout";
  readonly durationMs: number;
}

const args = process.argv.slice(2);
let distTestRoot = path.resolve(process.cwd(), "dist-test");
let targets: string[] = [];
let suite = "fast";
let explicitFiles: string[] | null = null;
let maxPerFile = 40;
let concurrency = Math.max(1, Math.min(6, os.cpus().length));
let timeoutMs = 6_000;

const ARG_HANDLERS: ReadonlyArray<readonly [string, (val: string) => void]> = [
  [
    "--root=",
    (v) => {
      distTestRoot = path.resolve(v);
    },
  ],
  [
    "--target=",
    (v) => {
      targets = v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    },
  ],
  [
    "--suite=",
    (v) => {
      suite = v;
    },
  ],
  [
    "--files=",
    (v) => {
      explicitFiles = v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    },
  ],
  [
    "--max-per-file=",
    (v) => {
      maxPerFile = Math.max(1, Number(v) || 40);
    },
  ],
  [
    "--concurrency=",
    (v) => {
      concurrency = Math.max(1, Number(v) || 4);
    },
  ],
  [
    "--timeout-ms=",
    (v) => {
      timeoutMs = Math.max(1000, Number(v) || 6_000);
    },
  ],
];

for (const a of args) {
  for (const [prefix, apply] of ARG_HANDLERS) {
    if (a.startsWith(prefix)) {
      apply(a.slice(prefix.length));
      break;
    }
  }
}

const PKG_SRC_DIRS = [
  "packages/dsh-software-engineer/src",
  "packages/dsh-software-engineer-ui/src",
] as const;

function listTargetFiles(): string[] {
  const out: string[] = [];
  for (const relDir of PKG_SRC_DIRS) {
    const absDir = path.join(distTestRoot, relDir);
    if (!fs.existsSync(absDir)) {
      continue;
    }
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".js")) {
        continue;
      }
      const rel = `${relDir}/${entry.name}`;
      if (targets.length === 0 || targets.some((t) => rel.includes(t))) {
        out.push(rel);
      }
    }
  }
  return out.sort();
}

const BINARY_MUTATIONS = new Map<
  ts.SyntaxKind,
  { readonly op: string; readonly replacement: string }
>([
  [ts.SyntaxKind.EqualsEqualsEqualsToken, { op: "CMP", replacement: "!==" }],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, { op: "CMP", replacement: "===" }],
  [ts.SyntaxKind.LessThanToken, { op: "CMP", replacement: "<=" }],
  [ts.SyntaxKind.LessThanEqualsToken, { op: "CMP", replacement: "<" }],
  [ts.SyntaxKind.GreaterThanToken, { op: "CMP", replacement: ">=" }],
  [ts.SyntaxKind.GreaterThanEqualsToken, { op: "CMP", replacement: ">" }],
  [ts.SyntaxKind.AmpersandAmpersandToken, { op: "LOGIC", replacement: "||" }],
  [ts.SyntaxKind.BarBarToken, { op: "LOGIC", replacement: "&&" }],
]);

const LITERAL_MUTATIONS: Readonly<Record<string, string>> = {
  deny: '"allow"',
  allow: '"deny"',
  PASS: '"FAIL"',
  FAIL: '"PASS"',
};

function collectMutantsForFile(relPath: string, source: string, nextId: () => number): Mutant[] {
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.ES2023, true, ts.ScriptKind.JS);
  const all: Mutant[] = [];

  function add(node: ts.Node, op: string, replacement: string): void {
    const start = node.getStart(sf);
    const end = node.getEnd();
    const original = source.slice(start, end);
    if (original === replacement) {
      return;
    }
    const { line } = sf.getLineAndCharacterOfPosition(start);
    all.push({ id: nextId(), relPath, line: line + 1, op, start, end, original, replacement });
  }

  function mutateNode(node: ts.Node): void {
    if (ts.isBinaryExpression(node)) {
      const m = BINARY_MUTATIONS.get(node.operatorToken.kind);
      if (m) {
        add(node.operatorToken, m.op, m.replacement);
        return;
      }
      if (
        (node.operatorToken.kind === ts.SyntaxKind.PlusToken
          || node.operatorToken.kind === ts.SyntaxKind.MinusToken)
        && ts.isNumericLiteral(node.right)
        && node.right.text === "1"
      ) {
        add(
          node.operatorToken,
          "ARITH",
          node.operatorToken.kind === ts.SyntaxKind.PlusToken ? "-" : "+",
        );
      }
      return;
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
      if (!ts.isPropertyAssignment(node.parent) || node.parent.name.getText(sf) !== "enumerable") {
        add(node, "BOOL", node.kind === ts.SyntaxKind.TrueKeyword ? "false" : "true");
      }
      return;
    }
    if (ts.isStringLiteral(node)) {
      const replacement = LITERAL_MUTATIONS[node.text];
      if (replacement) {
        add(node, "GUARD", replacement);
      }
      return;
    }
    if (ts.isIfStatement(node)) {
      const expr = node.expression;
      if (
        ts.isIdentifier(expr)
        || ts.isCallExpression(expr)
        || ts.isPropertyAccessExpression(expr)
      ) {
        add(expr, "NEG", `!(${source.slice(expr.getStart(sf), expr.getEnd())})`);
      }
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      return;
    }
    mutateNode(node);
    ts.forEachChild(node, visit);
  }

  visit(sf);

  if (all.length <= maxPerFile) {
    return all;
  }
  // Deterministic even stride sampling across the file so every region is covered
  const sampled: Mutant[] = [];
  const step = all.length / maxPerFile;
  for (let i = 0; i < maxPerFile; i++) {
    sampled.push(all[Math.floor(i * step)]!);
  }
  return sampled;
}

const NAMED_SUITES = new Set([
  "unit",
  "conformance",
  "integration",
  "fuzz",
  "pbt",
  "mbt",
  "smoke",
  "golden",
  "regression",
]);

function resolveSuiteFiles(root: string): string[] {
  if (explicitFiles && explicitFiles.length > 0) {
    return explicitFiles;
  }
  const testsDir = path.join(root, "dev", "tests");

  function list(suffix: string): string[] {
    if (!fs.existsSync(testsDir)) {
      return [];
    }
    return fs
      .readdirSync(testsDir)
      .filter((f) => f.endsWith(suffix))
      .sort()
      .map((f) => `dev/tests/${f}`);
  }

  if (suite === "fast") {
    return [
      ...list(".unit.test.js"),
      ...list(".conformance.test.js"),
      ...list(".pbt.test.js"),
      ...list(".mbt.test.js"),
      ...list(".fuzz.test.js"),
      ...list(".integration.test.js"),
    ];
  }
  if (NAMED_SUITES.has(suite)) {
    return list(`.${suite}.test.js`);
  }
  return list(".test.js").filter((f) => !f.endsWith(".smoke.test.js"));
}

function runSuiteInWorker(
  workerRoot: string,
  testFiles: readonly string[],
): Promise<"killed" | "survived" | "timeout"> {
  return new Promise((resolve) => {
    const absFiles = testFiles.map((rel) => path.join(workerRoot, rel));
    const child = spawn(process.execPath, ["--test", ...absFiles], { stdio: "ignore" });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      child.kill("SIGKILL");
      resolve("timeout");
    }, timeoutMs);
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(code === 0 ? "survived" : "killed");
    });
    child.on("error", () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve("killed");
    });
  });
}

async function main(): Promise<void> {
  if (!fs.existsSync(distTestRoot)) {
    console.error(
      `Compiled dist-test not found at ${distTestRoot}. Run \`npm run build:test\` first.`,
    );
    process.exit(1);
  }
  const files = listTargetFiles();
  if (files.length === 0) {
    console.error(
      `No matching production JS files found under ${distTestRoot} for targets=${targets.join(",")}`,
    );
    process.exit(1);
  }

  let nextIdCounter = 1;
  const originals = new Map<string, string>();
  const mutants: Mutant[] = [];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(distTestRoot, rel), "utf8");
    originals.set(rel, src);
    mutants.push(
      ...collectMutantsForFile(rel, src, () => {
        const id = nextIdCounter;
        nextIdCounter += 1;
        return id;
      }),
    );
  }

  const testFiles = resolveSuiteFiles(distTestRoot);
  if (testFiles.length === 0) {
    console.error(`No compiled test files found for suite="${suite}"`);
    process.exit(1);
  }

  // Verify baseline is green before injecting faults
  const baseWorkDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mutate-")));
  const workerRoots: string[] = [];
  try {
    fs.symlinkSync(
      path.join(process.cwd(), "node_modules"),
      path.join(baseWorkDir, "node_modules"),
      "dir",
    );
    fs.writeFileSync(path.join(baseWorkDir, "package.json"), '{"type":"module"}\n', "utf8");
    const workerCount = Math.min(concurrency, Math.max(1, mutants.length));
    for (let i = 0; i < workerCount; i++) {
      const wRoot = path.join(baseWorkDir, `w-${i}`);
      fs.cpSync(distTestRoot, wRoot, { recursive: true });
      workerRoots.push(wRoot);
    }

    const baseline = await runSuiteInWorker(workerRoots[0]!, testFiles);
    if (baseline !== "survived") {
      console.error(`Baseline test suite failed (${baseline}) before mutation testing; aborting.`);
      process.exit(1);
    }

    console.log(
      `Mutation testing ${mutants.length} mutant(s) across ${files.length} file(s) using suite="${suite}" (${testFiles.length} test files, ${workerCount} workers)...`,
    );

    const outcomes: MutantOutcome[] = [];
    let cursor = 0;

    async function workerLoop(workerRoot: string): Promise<void> {
      for (;;) {
        const idx = cursor;
        cursor += 1;
        if (idx >= mutants.length) {
          return;
        }
        const m = mutants[idx]!;
        const orig = originals.get(m.relPath)!;
        const mutated = orig.slice(0, m.start) + m.replacement + orig.slice(m.end);
        const absTarget = path.join(workerRoot, m.relPath);
        const t0 = Date.now();
        fs.writeFileSync(absTarget, mutated, "utf8");
        let status: "killed" | "survived" | "timeout";
        try {
          status = await runSuiteInWorker(workerRoot, testFiles);
        } finally {
          fs.writeFileSync(absTarget, orig, "utf8");
        }
        outcomes.push({ mutant: m, status, durationMs: Date.now() - t0 });
      }
    }

    await Promise.all(workerRoots.map((w) => workerLoop(w)));

    // Report summary per file
    const byFile = new Map<string, MutantOutcome[]>();
    for (const o of outcomes) {
      const list = byFile.get(o.mutant.relPath) ?? [];
      list.push(o);
      byFile.set(o.mutant.relPath, list);
    }

    let totalKilled = 0;
    let totalSurvived = 0;
    let totalTimeout = 0;
    console.log("\n=== Mutation Report ===");
    for (const rel of files) {
      const list = byFile.get(rel) ?? [];
      const killed = list.filter((o) => o.status === "killed" || o.status === "timeout").length;
      const timeouts = list.filter((o) => o.status === "timeout").length;
      const survived = list.length - killed;
      totalKilled += killed - timeouts;
      totalTimeout += timeouts;
      totalSurvived += survived;
      const pct = list.length === 0 ? 100 : Math.round((killed / list.length) * 1000) / 10;
      console.log(
        `  ${rel}: ${killed}/${list.length} killed (${pct}%)${timeouts > 0 ? ` [${timeouts} timeout]` : ""}`,
      );
    }

    const total = outcomes.length;
    const score =
      total === 0 ? 100 : Math.round(((totalKilled + totalTimeout) / total) * 1000) / 10;
    console.log(
      `\nTotal: ${totalKilled + totalTimeout}/${total} killed (${score}%) | killed=${totalKilled} timeout=${totalTimeout} survived=${totalSurvived}`,
    );

    const survivors = outcomes
      .filter((o) => o.status === "survived")
      .sort(
        (a, b) => a.mutant.relPath.localeCompare(b.mutant.relPath) || a.mutant.line - b.mutant.line,
      );
    if (survivors.length > 0) {
      console.log("\n=== Surviving Mutants ===");
      for (const s of survivors) {
        const m = s.mutant;
        const lineText = originals.get(m.relPath)!.split("\n")[m.line - 1]?.trim() ?? "";
        console.log(
          `  ${m.relPath}:${m.line} [${m.op}] ${m.original} => ${m.replacement}  |  ${lineText.slice(0, 100)}`,
        );
      }
    }
  } finally {
    fs.rmSync(baseWorkDir, { recursive: true, force: true });
  }
}

await main();
