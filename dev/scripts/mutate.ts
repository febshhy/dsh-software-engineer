/**
 * Production AST Mutation Testing Engine (O(N) Linear Mutant Schemata + Per-Test Coverage + Bail)
 *
 * Architecture (StrykerJS / Untch et al. Mutant Schemata):
 *  1. Auto-discovers compiled target modules under dist-test/packages/ (with --file / --since filters).
 *  2. Single-pass bottom-up TypeScript AST rewriter injects ALL mutants simultaneously behind
 *     O(N) linear runtime helpers on globalThis.__DSH_MUT__ (every child AST node is emitted at most
 *     once -> zero exponential blowup on deeply nested expressions, zero disk writes per mutant).
 *  3. Validates every instrumented file's syntax via TypeScript parser diagnostics before running.
 *  4. Phase 1 (Coverage Matrix): runs each test file once unmutated to record exact per-test-file
 *     mutant coverage and baseline duration (for adaptive timeouts). Uncovered mutants -> NoCoverage (0ms).
 *  5. Phase 2 (Parallel Worker Pool): runs each covered mutant ONLY against its covering test files,
 *     ordered fastest-first, bailing on the first killing test (unless --no-bail).
 *  6. Emits an industry-standard mutation-testing-report-schema v2 JSON report + terminal summary
 *     with optional CI --threshold quality gate.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import ts from "typescript";

interface MutationSpec {
  op: string;
  orig: string;
  mut: string;
}

interface CliOptions {
  maxPerFile: number;
  fileFilter: string | null;
  sinceRef: string | null;
  threshold: number | null;
  workers: number;
  bail: boolean;
  timeoutFactor: number;
  jsonOut: string;
}

interface Position {
  line: number;
  column: number;
}

interface Location {
  start: Position;
  end: Position;
}

interface Mutant {
  id: string;
  numericId: number;
  file: string;
  mutatorName: string;
  original: string;
  replacement: string;
  location: Location;
}

type MutantStatus = "Killed" | "Timeout" | "Survived" | "NoCoverage";

interface MutantResult extends Mutant {
  status: MutantStatus;
  coveredBy: string[];
  killedBy: string[];
}

interface TestRunResult {
  status: "Passed" | "Failed" | "Timeout";
  durationMs: number;
  output: string;
}

interface ReportMutant {
  id: string;
  mutatorName: string;
  replacement: string;
  location: Location;
  status: MutantStatus;
  coveredBy: string[];
  killedBy: string[];
}

interface ReportFile {
  language: string;
  source: string;
  mutants: ReportMutant[];
}

interface SourceFileWithDiagnostics extends ts.SourceFile {
  parseDiagnostics?: readonly ts.Diagnostic[];
}

const ROOT = process.cwd();
const DIST_TEST = path.join(ROOT, "dist-test");
const DEFAULT_JSON_REPORT = path.join(ROOT, "dev", "tests", "mutation-report.json");

const EAGER_BINARY_MUTATIONS = new Map<ts.SyntaxKind, MutationSpec[]>([
  [ts.SyntaxKind.EqualsEqualsEqualsToken, [{ op: "EqualityOperator", orig: "===", mut: "!==" }]],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, [{ op: "EqualityOperator", orig: "!==", mut: "===" }]],
  [ts.SyntaxKind.EqualsEqualsToken, [{ op: "EqualityOperator", orig: "==", mut: "!=" }]],
  [ts.SyntaxKind.ExclamationEqualsToken, [{ op: "EqualityOperator", orig: "!=", mut: "==" }]],
  [ts.SyntaxKind.LessThanToken, [{ op: "RelationalOperator", orig: "<", mut: "<=" }, { op: "RelationalOperator", orig: "<", mut: ">=" }]],
  [ts.SyntaxKind.LessThanEqualsToken, [{ op: "RelationalOperator", orig: "<=", mut: "<" }, { op: "RelationalOperator", orig: "<=", mut: ">" }]],
  [ts.SyntaxKind.GreaterThanToken, [{ op: "RelationalOperator", orig: ">", mut: ">=" }, { op: "RelationalOperator", orig: ">", mut: "<=" }]],
  [ts.SyntaxKind.GreaterThanEqualsToken, [{ op: "RelationalOperator", orig: ">=", mut: ">" }, { op: "RelationalOperator", orig: ">=", mut: "<" }]],
  [ts.SyntaxKind.PlusToken, [{ op: "ArithmeticOperator", orig: "+", mut: "-" }]],
  [ts.SyntaxKind.MinusToken, [{ op: "ArithmeticOperator", orig: "-", mut: "+" }]],
  [ts.SyntaxKind.AsteriskToken, [{ op: "ArithmeticOperator", orig: "*", mut: "/" }]],
  [ts.SyntaxKind.SlashToken, [{ op: "ArithmeticOperator", orig: "/", mut: "*" }]],
  [ts.SyntaxKind.PercentToken, [{ op: "ArithmeticOperator", orig: "%", mut: "*" }]],
]);

const LOGICAL_MUTATIONS = new Map<ts.SyntaxKind, MutationSpec>([
  [ts.SyntaxKind.AmpersandAmpersandToken, { op: "LogicalOperator", orig: "&&", mut: "||" }],
  [ts.SyntaxKind.BarBarToken, { op: "LogicalOperator", orig: "||", mut: "&&" }],
  [ts.SyntaxKind.QuestionQuestionToken, { op: "LogicalOperator", orig: "??", mut: "&&" }],
]);

const METHOD_SWAPS = new Map<string, string>([
  ["some", "every"],
  ["every", "some"],
  ["startsWith", "endsWith"],
  ["endsWith", "startsWith"],
  ["toLowerCase", "toUpperCase"],
  ["toUpperCase", "toLowerCase"],
]);

const RUNTIME_HELPERS_CODE = `
function __applyBin(op, a, b) {
  switch (op) {
    case "===": return a === b;
    case "!==": return a !== b;
    case "==": return a == b;
    case "!=": return a != b;
    case "<": return a < b;
    case "<=": return a <= b;
    case ">": return a > b;
    case ">=": return a >= b;
    case "+": return a + b;
    case "-": return a - b;
    case "*": return a * b;
    case "/": return a / b;
    case "%": return a % b;
    default: return a === b;
  }
}
function __makeRuntime(active, hits) {
  const rt = {
    active,
    hits,
    hit(id) {
      if (hits) hits.add(id);
      return active === id;
    },
    bin(id, orig, mut, a, b) {
      return __applyBin(rt.hit(id) ? mut : orig, a, b);
    },
    bin2(id1, id2, orig, mut1, mut2, a, b) {
      const h1 = rt.hit(id1);
      const h2 = rt.hit(id2);
      return __applyBin(h1 ? mut1 : h2 ? mut2 : orig, a, b);
    },
    log(id, orig, mut, lf, rf) {
      const op = rt.hit(id) ? mut : orig;
      const a = lf();
      if (op === "&&") return a && rf();
      if (op === "||") return a || rf();
      return a ?? rf();
    },
    not(id, v) {
      return rt.hit(id) ? v : !v;
    },
    neg(id, v) {
      return rt.hit(id) ? +v : -v;
    },
    call(id, recv, orig, mut, args) {
      return recv[rt.hit(id) ? mut : orig](...args);
    },
  };
  return rt;
}
`;

const FILE_PRELUDE = `const __M = globalThis.__DSH_MUT__;\n`;

function parseArgs(): CliOptions {
  const args = process.argv.slice(2);
  let maxPerFile: number | null = null;
  let fileFilter: string | null = null;
  let sinceRef: string | null = null;
  let threshold: number | null = null;
  let workers = Math.max(2, Math.min(6, os.cpus().length));
  let bail = true;
  let timeoutFactor = 4;
  let jsonOut = DEFAULT_JSON_REPORT;

  for (const a of args) {
    if (a === "--all") maxPerFile = Infinity;
    else if (a === "--no-bail") bail = false;
    else if (a.startsWith("--max-per-file=")) maxPerFile = Math.max(1, Number(a.slice("--max-per-file=".length)));
    else if (a.startsWith("--file=")) fileFilter = a.slice("--file=".length);
    else if (a.startsWith("--since=")) sinceRef = a.slice("--since=".length);
    else if (a.startsWith("--threshold=")) threshold = Number(a.slice("--threshold=".length));
    else if (a.startsWith("--workers=")) workers = Math.max(1, Number(a.slice("--workers=".length)));
    else if (a.startsWith("--timeout-factor=")) timeoutFactor = Math.max(2, Number(a.slice("--timeout-factor=".length)));
    else if (a.startsWith("--json=")) jsonOut = path.resolve(a.slice("--json=".length));
  }

  if (maxPerFile === null) {
    maxPerFile = fileFilter || sinceRef ? Infinity : 25;
  }
  return { maxPerFile, fileFilter, sinceRef, threshold, workers, bail, timeoutFactor, jsonOut };
}

function walkJsFiles(dir: string, baseDir: string = DIST_TEST): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsFiles(full, baseDir));
    else if (entry.isFile() && entry.name.endsWith(".js")) {
      out.push(path.relative(baseDir, full).replace(/\\/g, "/"));
    }
  }
  return out.sort();
}

function discoverTargets(fileFilter: string | null, sinceRef: string | null): string[] {
  const all = walkJsFiles(path.join(DIST_TEST, "packages")).filter((rel) => {
    if (!rel.includes("/src/")) return false;
    // Skip browser-only DOM entrypoints that require a browser runtime
    if (rel.endsWith("/client.js") || rel.endsWith("/view.js")) return false;
    return true;
  });

  let changedSet: Set<string> | null = null;
  if (sinceRef) {
    const diff = spawnSync("git", ["diff", "--name-only", sinceRef], { cwd: ROOT, encoding: "utf8" });
    if (diff.status === 0) {
      changedSet = new Set(
        diff.stdout
          .split(/\r?\n/)
          .map((s) => s.trim().replace(/\.ts$/, ".js"))
          .filter(Boolean)
      );
    }
  }

  return all.filter((rel) => {
    if (fileFilter && !rel.includes(fileFilter)) return false;
    if (changedSet && !changedSet.has(rel)) return false;
    return true;
  });
}

function discoverTestFiles(): string[] {
  const files = walkJsFiles(path.join(DIST_TEST, "dev", "tests")).filter(
    (rel) => rel.endsWith(".test.js") && !rel.endsWith(".smoke.test.js")
  );
  const uiControllerTest = path.join(DIST_TEST, "packages/dsh-software-engineer-ui/tests/controller.test.js");
  if (fs.existsSync(uiControllerTest)) {
    files.push("dist-test/packages/dsh-software-engineer-ui/tests/controller.test.js");
  }
  return files;
}

function isStringLike(node: ts.Node): boolean {
  return (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateExpression(node)
  );
}

function containsAwaitOrYield(node: ts.Node): boolean {
  let found = false;
  function walk(n: ts.Node): void {
    if (found) return;
    if (ts.isAwaitExpression(n) || ts.isYieldExpression(n)) {
      found = true;
      return;
    }
    if (ts.isFunctionLike(n)) return; // inner function creates its own boundary
    ts.forEachChild(n, walk);
  }
  walk(node);
  return found;
}

function isInsideAssertNever(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isCallExpression(cur) && ts.isIdentifier(cur.expression) && cur.expression.text === "assertNever") {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isSafeExpressionPosition(node: ts.Node): boolean {
  const p = node.parent;
  if (!p) return false;
  if (
    ts.isBinaryExpression(p) &&
    p.left === node &&
    p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return false;
  }
  if (ts.isPropertyAssignment(p) && p.name === node) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return false;
  if (ts.isDeleteExpression(p) || ts.isTypeOfExpression(p)) return false;
  if (ts.isForInStatement(p) && p.initializer === node) return false;
  if (ts.isForOfStatement(p) && p.initializer === node) return false;
  if (
    ts.isPostfixUnaryExpression(p) ||
    (ts.isPrefixUnaryExpression(p) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken))
  ) {
    return false;
  }
  return true;
}

function canEmptyBlock(block: ts.Block): boolean {
  if (block.statements.length === 0) return false;
  const p = block.parent;
  if (!p) return false;
  if (ts.isConstructorDeclaration(p) || ts.isTryStatement(p) || ts.isCatchClause(p)) return false;
  if (!ts.isIfStatement(p) && !ts.isFunctionDeclaration(p) && !ts.isFunctionExpression(p) && !ts.isArrowFunction(p) && !ts.isMethodDeclaration(p)) {
    return false;
  }
  for (const stmt of block.statements) {
    if (ts.isFunctionDeclaration(stmt)) return false;
    if (ts.isVariableStatement(stmt) && (stmt.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0) {
      return false;
    }
  }
  return true;
}

/**
 * Single-pass O(N) linear AST Mutant Schemata instrumentor.
 * Every child expression is emitted at most once, guaranteeing linear code growth even on
 * deeply nested boolean/arithmetic chains.
 */
function instrumentFile(
  relFile: string,
  src: string,
  nextIdRef: { value: number }
): { instrumented: string; mutants: Mutant[] } {
  const sf = ts.createSourceFile(relFile, src, ts.ScriptTarget.ES2023, true, ts.ScriptKind.JS);
  const mutants: Mutant[] = [];

  function register(node: ts.Node, mutatorName: string, replacement: string): number {
    const id = nextIdRef.value++;
    const startPos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const endPos = sf.getLineAndCharacterOfPosition(node.getEnd());
    const original = src.slice(node.getStart(sf), node.getEnd()).replace(/\s+/g, " ").slice(0, 60);
    mutants.push({
      id: String(id),
      numericId: id,
      file: relFile,
      mutatorName,
      original,
      replacement: replacement.replace(/\s+/g, " ").slice(0, 60),
      location: {
        start: { line: startPos.line + 1, column: startPos.character + 1 },
        end: { line: endPos.line + 1, column: endPos.character + 1 },
      },
    });
    return id;
  }

  function renderChildren(node: ts.Node): string {
    const children: ts.Node[] = [];
    ts.forEachChild(node, (child) => {
      children.push(child);
    });
    const nodeStart = node.getStart(sf);
    const nodeEnd = node.getEnd();
    if (children.length === 0) return src.slice(nodeStart, nodeEnd);

    let out = "";
    let cursor = nodeStart;
    for (const child of children) {
      const cStart = child.getStart(sf);
      const cEnd = child.getEnd();
      if (cStart < cursor || cEnd > nodeEnd) continue;
      out += src.slice(cursor, cStart);
      out += transform(child);
      cursor = cEnd;
    }
    out += src.slice(cursor, nodeEnd);
    return out;
  }

  function transform(node: ts.Node): string {
    if (isInsideAssertNever(node)) {
      return src.slice(node.getStart(sf), node.getEnd());
    }

    // 1. IfStatement: mutate condition to true and false (O(N): exprText emitted once)
    if (ts.isIfStatement(node)) {
      const expr = node.expression;
      const exprText = transform(expr);
      const thenText = transform(node.thenStatement);
      const elseText = node.elseStatement ? transform(node.elseStatement) : null;

      let condText = exprText;
      if (expr.kind !== ts.SyntaxKind.TrueKeyword && expr.kind !== ts.SyntaxKind.FalseKeyword) {
        const idTrue = register(expr, "ConditionalExpression", "true");
        const idFalse = register(expr, "ConditionalExpression", "false");
        condText = `(__M.hit(${idTrue}) ? true : (__M.hit(${idFalse}) ? false : (${exprText})))`;
      }

      const start = node.getStart(sf);
      const beforeExpr = src.slice(start, expr.getStart(sf));
      const betweenExprThen = src.slice(expr.getEnd(), node.thenStatement.getStart(sf));
      if (elseText !== null && node.elseStatement) {
        const betweenThenElse = src.slice(node.thenStatement.getEnd(), node.elseStatement.getStart(sf));
        return `${beforeExpr}${condText}${betweenExprThen}${thenText}${betweenThenElse}${elseText}`;
      }
      return `${beforeExpr}${condText}${betweenExprThen}${thenText}`;
    }

    // 2. BlockStatement emptying (O(N): inner statements emitted once)
    if (ts.isBlock(node) && canEmptyBlock(node)) {
      const inner = renderChildren(node);
      const body = inner.slice(1, -1);
      const id = register(node, "BlockStatement", "{}");
      return `{ if (!__M.hit(${id})) {${body}} }`;
    }

    // 3. BinaryExpression (O(N): leftText & rightText emitted once each)
    if (ts.isBinaryExpression(node) && isSafeExpressionPosition(node)) {
      const eagerSpecs = EAGER_BINARY_MUTATIONS.get(node.operatorToken.kind);
      const isStringConcat =
        node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
        (isStringLike(node.left) || isStringLike(node.right));

      if (eagerSpecs && !isStringConcat) {
        const leftText = transform(node.left);
        const rightText = transform(node.right);
        if (eagerSpecs.length === 1) {
          const s = eagerSpecs[0];
          if (s) {
            const id = register(node.operatorToken, s.op, s.mut);
            return `__M.bin(${id}, ${JSON.stringify(s.orig)}, ${JSON.stringify(s.mut)}, (${leftText}), (${rightText}))`;
          }
        }
        const s1 = eagerSpecs[0];
        const s2 = eagerSpecs[1];
        if (s1 && s2) {
          const id1 = register(node.operatorToken, s1.op, s1.mut);
          const id2 = register(node.operatorToken, s2.op, s2.mut);
          return `__M.bin2(${id1}, ${id2}, ${JSON.stringify(s1.orig)}, ${JSON.stringify(s1.mut)}, ${JSON.stringify(s2.mut)}, (${leftText}), (${rightText}))`;
        }
      }

      const logSpec = LOGICAL_MUTATIONS.get(node.operatorToken.kind);
      if (logSpec && !containsAwaitOrYield(node.left) && !containsAwaitOrYield(node.right)) {
        const leftText = transform(node.left);
        const rightText = transform(node.right);
        const id = register(node.operatorToken, logSpec.op, logSpec.mut);
        return `__M.log(${id}, ${JSON.stringify(logSpec.orig)}, ${JSON.stringify(logSpec.mut)}, () => (${leftText}), () => (${rightText}))`;
      }
    }

    // 4. PrefixUnaryExpression (!x -> x, -x -> +x) (O(N): operand emitted once)
    if (ts.isPrefixUnaryExpression(node) && isSafeExpressionPosition(node)) {
      if (node.operator === ts.SyntaxKind.ExclamationToken) {
        const operandText = transform(node.operand);
        const id = register(node, "UnaryOperator", src.slice(node.operand.getStart(sf), node.operand.getEnd()));
        return `__M.not(${id}, (${operandText}))`;
      }
      if (node.operator === ts.SyntaxKind.MinusToken) {
        const operandText = transform(node.operand);
        const id = register(node, "UnaryOperator", `+${src.slice(node.operand.getStart(sf), node.operand.getEnd())}`);
        return `__M.neg(${id}, (${operandText}))`;
      }
    }

    // 5. BooleanLiteral (true <-> false)
    if (
      (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) &&
      isSafeExpressionPosition(node)
    ) {
      const flip = node.kind === ts.SyntaxKind.TrueKeyword ? "false" : "true";
      const orig = node.kind === ts.SyntaxKind.TrueKeyword ? "true" : "false";
      const id = register(node, "BooleanLiteral", flip);
      return `(__M.hit(${id}) ? ${flip} : ${orig})`;
    }

    // 6. ArrayLiteralExpression (non-empty [a, b] -> [])
    if (ts.isArrayLiteralExpression(node) && node.elements.length > 0 && isSafeExpressionPosition(node)) {
      const baseText = renderChildren(node);
      const id = register(node, "ArrayDeclaration", "[]");
      return `(__M.hit(${id}) ? [] : (${baseText}))`;
    }

    // 7. MethodExpression swaps (.some <-> .every, .startsWith <-> .endsWith, etc.) preserving `this` in O(N)
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      !node.questionDotToken &&
      !node.expression.questionDotToken &&
      isSafeExpressionPosition(node)
    ) {
      const methodName = node.expression.name.text;
      const swapped = METHOD_SWAPS.get(methodName);
      if (swapped) {
        const recvText = transform(node.expression.expression);
        const argsText = node.arguments.map((arg) => transform(arg)).join(", ");
        const id = register(node.expression.name, "MethodExpression", swapped);
        return `__M.call(${id}, (${recvText}), ${JSON.stringify(methodName)}, ${JSON.stringify(swapped)}, [${argsText}])`;
      }
    }

    return renderChildren(node);
  }

  const stmts = sf.statements;
  let body = "";
  let cursor = 0;
  for (const stmt of stmts) {
    const sStart = stmt.getStart(sf);
    const sEnd = stmt.getEnd();
    body += src.slice(cursor, sStart);
    body += transform(stmt);
    cursor = sEnd;
  }
  body += src.slice(cursor);

  const instrumented = mutants.length > 0 ? FILE_PRELUDE + body : src;

  const checkSf = ts.createSourceFile(
    relFile,
    instrumented,
    ts.ScriptTarget.ES2023,
    false,
    ts.ScriptKind.JS
  ) as SourceFileWithDiagnostics;
  const diag = checkSf.parseDiagnostics?.[0];
  if (diag) {
    throw new Error(`Invalid instrumented JS in ${relFile}: ${ts.flattenDiagnosticMessageText(diag.messageText, "\n")}`);
  }

  return { instrumented, mutants };
}

function stratifiedSample(mutants: Mutant[], limit: number): Mutant[] {
  if (mutants.length <= limit) return mutants;
  const step = mutants.length / limit;
  const out: Mutant[] = [];
  for (let i = 0; i < limit; i++) {
    const m = mutants[Math.floor(i * step)];
    if (m) out.push(m);
  }
  return out;
}

function writePreloadScript(dir: string): string {
  const preloadPath = path.join(dir, "__dsh_mut_preload.js");
  const code = `import fs from "node:fs";
${RUNTIME_HELPERS_CODE}
const active = process.env.DSH_MUT_ACTIVE !== undefined ? Number(process.env.DSH_MUT_ACTIVE) : -1;
const collectFile = process.env.DSH_MUT_COLLECT || "";
const hits = collectFile ? new Set() : null;
globalThis.__DSH_MUT__ = __makeRuntime(active, hits);
if (collectFile) {
  process.on("exit", () => {
    try {
      fs.writeFileSync(collectFile, JSON.stringify([...hits]), "utf8");
    } catch {}
  });
}
`;
  fs.writeFileSync(preloadPath, code, "utf8");
  return preloadPath;
}

function runTestFile(
  sandboxDir: string,
  preloadPath: string,
  relTestFile: string,
  envExtra: Record<string, string>,
  timeoutMs: number,
  captureOutput: boolean = false
): Promise<TestRunResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      ["--import", preloadPath, "--test", path.join(sandboxDir, relTestFile)],
      {
        cwd: sandboxDir,
        env: { ...process.env, ...envExtra },
        stdio: captureOutput ? ["ignore", "pipe", "pipe"] : "ignore",
      }
    );
    let output = "";
    if (captureOutput) {
      child.stdout?.on("data", (d: Buffer | string) => { output += d.toString("utf8"); });
      child.stderr?.on("data", (d: Buffer | string) => { output += d.toString("utf8"); });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      if (timedOut) resolve({ status: "Timeout", durationMs, output });
      else resolve({ status: code === 0 ? "Passed" : "Failed", durationMs, output });
    });
  });
}

async function main(): Promise<void> {
  const opts = parseArgs();
  const targets = discoverTargets(opts.fileFilter, opts.sinceRef);
  const testFiles = discoverTestFiles();

  if (targets.length === 0) {
    console.error("No target modules matched filters under dist-test/packages/*/src/.");
    process.exit(1);
  }
  if (testFiles.length === 0) {
    console.error("No test files found under dist-test/dev/tests/.");
    process.exit(1);
  }

  const totalStart = Date.now();
  const schemaDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mut-schema-"));
  const covDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mut-cov-"));

  try {
    fs.cpSync(DIST_TEST, schemaDir, { recursive: true });
    fs.writeFileSync(path.join(schemaDir, "package.json"), '{"type":"module"}\n');
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(schemaDir, "node_modules"), "dir");
    for (const relAsset of [
      "packages/dsh-software-engineer/package.json",
      "packages/dsh-software-engineer/prompts",
      "packages/dsh-software-engineer/skills",
      "packages/dsh-software-engineer-ui/package.json",
      "packages/dsh-software-engineer-ui/tests",
      "packages/dsh-software-engineer-ui/dist",
      "packages/dsh-software-engineer-ui/dist/src/browser.js",
      "packages/dsh-software-engineer-ui/src/view.module.css",
    ]) {
      const srcAsset = path.join(ROOT, relAsset);
      const dstAsset = path.join(schemaDir, relAsset);
      if (fs.existsSync(srcAsset) && !fs.existsSync(dstAsset)) {
        fs.mkdirSync(path.dirname(dstAsset), { recursive: true });
        fs.cpSync(srcAsset, dstAsset, { recursive: true });
      }
    }
    // Point UI dist/src -> instrumented UI src/ so controller.test.ts executes Mutant Schemata directly
    const uiDistSrc = path.join(schemaDir, "packages/dsh-software-engineer-ui/dist/src");
    const uiInstrSrc = path.join(schemaDir, "packages/dsh-software-engineer-ui/src");
    if (fs.existsSync(uiInstrSrc)) {
      fs.rmSync(uiDistSrc, { recursive: true, force: true });
      fs.symlinkSync(uiInstrSrc, uiDistSrc, "dir");
    }
    const preloadPath = writePreloadScript(schemaDir);

    // 1. Single-pass O(N) AST Mutant Schemata instrumentation
    const nextIdRef = { value: 1 };
    const sourcesByFile = new Map<string, string>();
    const discoveredByFile = new Map<string, Mutant[]>();
    const selectedMutants: Mutant[] = [];

    for (const rel of targets) {
      const full = path.join(schemaDir, rel);
      const src = fs.readFileSync(full, "utf8");
      sourcesByFile.set(rel, src);
      const { instrumented, mutants } = instrumentFile(rel, src, nextIdRef);
      fs.writeFileSync(full, instrumented, "utf8");
      discoveredByFile.set(rel, mutants);
      selectedMutants.push(...stratifiedSample(mutants, opts.maxPerFile));
    }

    // 2. Phase 1: Baseline + Exact Per-Test-File Coverage Matrix
    const coveredBy = new Map<number, string[]>();
    const testDurationMs = new Map<string, number>();

    for (const tf of testFiles) {
      const covFile = path.join(covDir, `${path.basename(tf)}.json`);
      const res = await runTestFile(schemaDir, preloadPath, tf, { DSH_MUT_ACTIVE: "-1", DSH_MUT_COLLECT: covFile }, 30_000, true);
      if (res.status !== "Passed") {
        console.error(`Baseline test failed unmutated: ${tf} (${res.status}). Aborting mutation run.\n${res.output.slice(0, 1500)}`);
        process.exit(1);
      }
      testDurationMs.set(tf, res.durationMs);
      const parsed: unknown = fs.existsSync(covFile) ? JSON.parse(fs.readFileSync(covFile, "utf8")) : [];
      const hitIds = Array.isArray(parsed) ? parsed.filter((x): x is number => typeof x === "number") : [];
      for (const id of hitIds) {
        let list = coveredBy.get(id);
        if (!list) {
          list = [];
          coveredBy.set(id, list);
        }
        list.push(tf);
      }
    }

    for (const list of coveredBy.values()) {
      list.sort((a, b) => (testDurationMs.get(a) ?? 9999) - (testDurationMs.get(b) ?? 9999));
    }

    const resultsById = new Map<number, MutantResult>();
    const toRun: Array<{ mutant: Mutant; cov: string[] }> = [];
    for (const m of selectedMutants) {
      const cov = coveredBy.get(m.numericId) ?? [];
      if (cov.length === 0) {
        resultsById.set(m.numericId, { ...m, status: "NoCoverage", coveredBy: [], killedBy: [] });
      } else {
        toRun.push({ mutant: m, cov });
      }
    }

    // 3. Phase 2: Parallel Worker Pool (zero disk writes per mutant)
    let cursor = 0;
    const workerCount = Math.min(opts.workers, Math.max(1, toRun.length));

    async function workerLoop(): Promise<void> {
      while (true) {
        const idx = cursor++;
        const item = toRun[idx];
        if (!item) break;
        const { mutant, cov } = item;
        const killedBy: string[] = [];
        let timedOut = false;

        for (const tf of cov) {
          const timeoutMs = Math.max(2500, Math.ceil((testDurationMs.get(tf) ?? 1000) * opts.timeoutFactor));
          const res = await runTestFile(schemaDir, preloadPath, tf, { DSH_MUT_ACTIVE: String(mutant.numericId) }, timeoutMs);
          if (res.status === "Timeout") {
            timedOut = true;
            if (opts.bail) break;
          } else if (res.status === "Failed") {
            killedBy.push(tf);
            if (opts.bail) break;
          }
        }

        const status: MutantStatus = killedBy.length > 0 ? "Killed" : timedOut ? "Timeout" : "Survived";
        resultsById.set(mutant.numericId, { ...mutant, status, coveredBy: cov, killedBy });
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));

    // 4. Aggregate & Emit Standard mutation-testing-report-schema v2 JSON
    const elapsedSec = ((Date.now() - totalStart) / 1000).toFixed(2);
    let totKilled = 0;
    let totTimeout = 0;
    let totSurvived = 0;
    let totNoCov = 0;
    const survivors: MutantResult[] = [];
    const reportFiles: Record<string, ReportFile> = {};

    console.log(`\n=== AST MUTANT SCHEMATA REPORT (${elapsedSec}s, ${workerCount} workers, O(N) linear, coverage-guided) ===`);
    console.log(
      `  ${"Module".padEnd(50)} | ${"Sel/All".padStart(9)} | ${"Kill".padStart(4)} | ${"Time".padStart(4)} | ${"Surv".padStart(4)} | ${"NoCov".padStart(5)} | ${"Score".padStart(6)} | ${"Cov%".padStart(6)}`
    );
    console.log(`  ${"-".repeat(106)}`);

    for (const rel of targets) {
      const allInFile = discoveredByFile.get(rel) ?? [];
      if (allInFile.length === 0) continue;
      const testedInFile = selectedMutants
        .filter((m) => m.file === rel)
        .map((m) => resultsById.get(m.numericId))
        .filter((r): r is MutantResult => r !== undefined);
      const killed = testedInFile.filter((r) => r.status === "Killed").length;
      const timeout = testedInFile.filter((r) => r.status === "Timeout").length;
      const survived = testedInFile.filter((r) => r.status === "Survived").length;
      const noCov = testedInFile.filter((r) => r.status === "NoCoverage").length;
      totKilled += killed;
      totTimeout += timeout;
      totSurvived += survived;
      totNoCov += noCov;

      for (const r of testedInFile) {
        if (r.status === "Survived") survivors.push(r);
      }

      const detected = killed + timeout;
      const coveredCount = detected + survived;
      const totalScore = testedInFile.length > 0 ? ((detected / testedInFile.length) * 100).toFixed(1) : "100.0";
      const covScore = coveredCount > 0 ? ((detected / coveredCount) * 100).toFixed(1) : "n/a";

      console.log(
        `  ${rel.padEnd(50)} | ${(String(testedInFile.length) + "/" + String(allInFile.length)).padStart(9)} | ${String(killed).padStart(4)} | ${String(timeout).padStart(4)} | ${String(survived).padStart(4)} | ${String(noCov).padStart(5)} | ${(totalScore + "%").padStart(6)} | ${(covScore === "n/a" ? covScore : covScore + "%").padStart(6)}`
      );

      reportFiles[rel] = {
        language: "javascript",
        source: sourcesByFile.get(rel) ?? "",
        mutants: testedInFile.map((r) => ({
          id: r.id,
          mutatorName: r.mutatorName,
          replacement: r.replacement,
          location: r.location,
          status: r.status,
          coveredBy: r.coveredBy,
          killedBy: r.killedBy,
        })),
      };
    }

    const totalTested = totKilled + totTimeout + totSurvived + totNoCov;
    const totalDetected = totKilled + totTimeout;
    const totalCovered = totalDetected + totSurvived;
    const overallPct = totalTested > 0 ? (totalDetected / totalTested) * 100 : 100;
    const coveredPct = totalCovered > 0 ? (totalDetected / totalCovered) * 100 : 100;

    console.log(
      `\nTOTAL: ${totalDetected}/${totalTested} detected (${overallPct.toFixed(1)}% total | ${coveredPct.toFixed(1)}% of covered) [killed=${totKilled}, timeout=${totTimeout}, survived=${totSurvived}, noCoverage=${totNoCov}]`
    );

    if (survivors.length > 0) {
      console.log(`\nTop Surviving Mutants (${Math.min(25, survivors.length)} of ${survivors.length}):`);
      for (const s of survivors.slice(0, 25)) {
        console.log(
          `  ${s.file}:${s.location.start.line}:${s.location.start.column} [${s.mutatorName}] "${s.original}" -> "${s.replacement}" (covered by: ${s.coveredBy.map((f) => path.basename(f)).join(", ")})`
        );
      }
    }

    const jsonReport = {
      schemaVersion: "2",
      thresholds: { high: 80, low: 60 },
      projectRoot: ROOT,
      files: reportFiles,
      testFiles: Object.fromEntries(
        testFiles.map((tf) => [tf, { tests: [{ id: tf, name: path.basename(tf) }] }])
      ),
    };
    fs.mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
    fs.writeFileSync(opts.jsonOut, JSON.stringify(jsonReport, null, 2) + "\n", "utf8");
    console.log(`\nReport written to ${path.relative(ROOT, opts.jsonOut)}`);

    if (opts.threshold !== null && overallPct < opts.threshold) {
      console.error(`Mutation score ${overallPct.toFixed(1)}% is below threshold ${opts.threshold}%.`);
      process.exit(1);
    }
  } finally {
    fs.rmSync(schemaDir, { recursive: true, force: true });
    fs.rmSync(covDir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
