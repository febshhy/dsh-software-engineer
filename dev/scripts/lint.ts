import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = process.cwd();
const SCAN_DIRS = [
  "packages/dsh-software-engineer/src",
  "packages/dsh-software-engineer-ui/src",
  "dev/tests",
  "dev/fitness",
  "dev/scripts",
  "packages/dsh-software-engineer-ui/scripts",
  "packages/dsh-software-engineer-ui/tests",
];

const FORBIDDEN_PURE_IMPORTS = new Set([
  "node:fs", "fs", "node:child_process", "child_process", "node:crypto", "crypto", "node:os", "os",
]);
const DOM_GLOBALS = new Set(["window", "document", "HTMLElement", "localStorage", "navigator"]);
const TIMER_OR_NET = new Set(["setTimeout", "setInterval", "requestAnimationFrame", "fetch"]);
const BOOLEAN_STATE_FLAG_NAMES = new Set([
  "isLoading", "isFetching", "isOpen", "hasError", "isStale", "isClosed", "isExpanded", "isVisible",
]);
const UI_MUTATING_SYMBOLS = new Set([
  "workflow_transition", "PrepareWorker", "RecordWorkerResult", "writeFile", "writeFileSync", "rmSync", "unlinkSync",
]);
const SECRET_PATTERN = /\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/;
const ALLOWED_TEST_FILE = /^[a-z0-9-]+\.(?:(?:conformance|integration|fuzz|regression|mbt|golden|smoke)\.test|harness|fixtures)\.ts$/;
const BANNED_TEST_FILE = /(?:^|\.)(?:unit|contract|pbt)(?:\.|$)/i;
const CONFORMANCE_FORBIDDEN_IMPORTS = new Set(["fast-check", "jsverify", "quickcheck"]);
const CONFORMANCE_FORBIDDEN_CALLS = new Set(["assertProperty", "checkProperty", "assertStateMachine", "fc"]);

const violations: string[] = [];

function collectTsFiles(dir: string): string[] {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const p = path.join(full, entry.name);
    if (entry.isDirectory()) continue;
    if (entry.name.endsWith(".ts")) out.push(p);
  }
  return out.sort();
}

function report(rel: string, line: number, col: number, rule: string, msg: string): void {
  violations.push(`${rel}:${line}:${col} [${rule}] ${msg}`);
}

function reportNode(rel: string, sf: ts.SourceFile, pos: number, rule: string, msg: string): void {
  const { line, character } = sf.getLineAndCharacterOfPosition(pos);
  report(rel, line + 1, character + 1, rule, msg);
}

const allFiles = SCAN_DIRS.flatMap(collectTsFiles);

for (const file of allFiles) {
  const rel = path.relative(ROOT, file).replace(/\\/g, "/");
  const base = path.basename(rel);
  const isProd = rel.startsWith("packages/") && rel.includes("/src/");
  const isFitness = rel.startsWith("dev/fitness/");
  const isPureCore =
    isProd && (base.startsWith("core.") || base.startsWith("guards.") || base === "core.ts");
  const isUiPkg = rel.startsWith("packages/dsh-software-engineer-ui/src/");
  const isUiCore = rel === "packages/dsh-software-engineer-ui/src/core.ts";
  const isUiView = rel === "packages/dsh-software-engineer-ui/src/view.ts";

  if (/(?:^|\/)tests\/unit(?:\/|$)|(?:^|\/)[^/]+\.unit(?:\.[^/]+)+$/i.test(rel)) {
    report(rel, 1, 1, "no-banned-test-paths", "Banned unit-test path per ADR-014.");
  }

  const src = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ES2023, true);

  // Comment & raw-source checks
  if (!isFitness) {
    const suppression = /\/\/\s*(?:@ts-ignore|@ts-nocheck|@ts-expect-error|eslint-disable)/g;
    let m: RegExpExecArray | null;
    while ((m = suppression.exec(src)) !== null) {
      reportNode(rel, sf, m.index, "no-suppression", `Disallowed lint/TS suppression: ${m[0]}`);
    }
    if (isProd) {
      const deadComment = /\/\/[^\n]*(?:\b(?:TODO|FIXME|HACK|NOTE)\b|---)/g;
      while ((m = deadComment.exec(src)) !== null) {
        reportNode(rel, sf, m.index, "no-dead-comments", `Dead comment marker or ASCII divider: ${m[0].trim()}`);
      }
    }
  }

  if (SECRET_PATTERN.test(src)) {
    const m = SECRET_PATTERN.exec(src);
    if (m) {
      reportNode(rel, sf, m.index, "no-secret-literals", "Potential hardcoded secret literal detected.");
    }
  }

  function visit(node: ts.Node, enclosingFnName = ""): void {
    let fnName = enclosingFnName;
    if (ts.isFunctionDeclaration(node) && node.name) {
      fnName = node.name.text;
    } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
      fnName = node.name.text;
    }

    // Hygiene (all TS files)
    if (ts.isDebuggerStatement(node)) {
      reportNode(rel, sf, node.getStart(sf), "no-debugger", "debugger statement is forbidden.");
    }
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      reportNode(rel, sf, node.getStart(sf), "no-explicit-any", "Explicit 'any' is forbidden; use 'unknown' and narrow.");
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "eval") {
      reportNode(rel, sf, node.getStart(sf), "no-eval", "eval() is forbidden.");
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Function") {
      reportNode(rel, sf, node.getStart(sf), "no-new-func", "new Function() is forbidden.");
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken) {
        reportNode(rel, sf, node.operatorToken.getStart(sf), "eqeqeq", "Use strict === / !== equality.");
      }
    }
    if (ts.isVariableDeclarationList(node) && (node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0) {
      reportNode(rel, sf, node.getStart(sf), "no-var", "Use const or let instead of var.");
    }

    // Production-wide Design Thinking & Meta Prompt rules
    if (isProd) {
      if (ts.isCatchClause(node) && node.block.statements.length === 0) {
        const blockText = src.slice(node.block.getStart(sf), node.block.getEnd());
        if (!/\/\/|\/\*/.test(blockText)) {
          reportNode(rel, sf, node.getStart(sf), "no-empty-catch", "Uncommented empty catch block silently swallows errors (ADR-006).");
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "console" &&
        (node.expression.name.text === "log" || node.expression.name.text === "debug")
      ) {
        reportNode(rel, sf, node.getStart(sf), "no-console-log", "console.log/debug is forbidden in production src/.");
      }
      if (
        ts.isCallExpression(node) &&
        ((ts.isIdentifier(node.expression) && (node.expression.text === "exec" || node.expression.text === "execSync")) ||
          (ts.isPropertyAccessExpression(node.expression) &&
            (node.expression.name.text === "exec" || node.expression.name.text === "execSync") &&
            ts.isIdentifier(node.expression.expression) &&
            (node.expression.expression.text === "cp" || node.expression.expression.text === "child_process")))
      ) {
        reportNode(rel, sf, node.getStart(sf), "no-shell-interpolation", "Use execFile/execFileSync with argv arrays instead of exec/execSync.");
      }
      if (ts.isStringLiteral(node)) {
        const v = node.text.trim();
        if (v === "TBD" || v === "SPEC_NEEDED" || /not implemented/i.test(v)) {
          reportNode(rel, sf, node.getStart(sf), "no-placeholders-or-stubs", `Forbidden placeholder/stub literal: "${v}".`);
        }
      }
    }

    // Pure Core & Guard rules
    if (isPureCore) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        if (FORBIDDEN_PURE_IMPORTS.has(node.moduleSpecifier.text)) {
          reportNode(rel, sf, node.getStart(sf), "no-io-timers-async", `Forbidden I/O import '${node.moduleSpecifier.text}' in pure module.`);
        }
      }
      if (
        (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) &&
        node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword)
      ) {
        reportNode(rel, sf, node.getStart(sf), "no-io-timers-async", "async functions are forbidden in pure core/guard modules.");
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === "Date") {
          reportNode(rel, sf, node.getStart(sf), "no-nondeterministic-globals", "new Date() is forbidden in pure core/guard modules.");
        }
        if (node.expression.text === "Promise") {
          reportNode(rel, sf, node.getStart(sf), "no-io-timers-async", "new Promise() is forbidden in pure core/guard modules.");
        }
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && TIMER_OR_NET.has(node.expression.text)) {
        reportNode(rel, sf, node.getStart(sf), "no-io-timers-async", `${node.expression.text}() is forbidden in pure core/guard modules.`);
      }
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const obj = node.expression.text;
        const prop = node.name.text;
        if (
          (obj === "Date" && prop === "now") ||
          (obj === "Math" && prop === "random") ||
          (obj === "performance" && prop === "now") ||
          (obj === "crypto" && prop === "randomUUID") ||
          (obj === "process" && (prop === "env" || prop === "hrtime"))
        ) {
          reportNode(rel, sf, node.getStart(sf), "no-nondeterministic-globals", `${obj}.${prop} is forbidden in pure core/guard modules.`);
        }
      }
      if (ts.isThrowStatement(node) && /^(?:parse|evaluate|step)/.test(fnName)) {
        reportNode(rel, sf, node.getStart(sf), "no-throw-in-total-parsers", `Total function '${fnName}' must return Result/GuardDecision instead of throwing.`);
      }
    }

    // GUI Design Graph rules (ADR-019)
    if (isUiPkg) {
      if (ts.isStringLiteral(node) && UI_MUTATING_SYMBOLS.has(node.text)) {
        reportNode(rel, sf, node.getStart(sf), "ui-readonly-seam", `UI package must remain read-only; forbidden mutating symbol '${node.text}'.`);
      }
      if (ts.isPropertyAccessExpression(node) && UI_MUTATING_SYMBOLS.has(node.name.text)) {
        reportNode(rel, sf, node.getStart(sf), "ui-readonly-seam", `UI package must remain read-only; forbidden mutating call '${node.name.text}'.`);
      }
    }

    if (isUiCore) {
      if (ts.isIdentifier(node) && DOM_GLOBALS.has(node.text)) {
        const parent = node.parent;
        const isPropName = (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isPropertySignature(parent) && parent.name === node);
        if (!isPropName) {
          reportNode(rel, sf, node.getStart(sf), "no-dom-in-ui-core", `DOM global '${node.text}' is forbidden in ui/src/core.ts.`);
        }
      }
      if (
        ts.isPropertySignature(node) &&
        ts.isIdentifier(node.name) &&
        BOOLEAN_STATE_FLAG_NAMES.has(node.name.text) &&
        node.type?.kind === ts.SyntaxKind.BooleanKeyword
      ) {
        reportNode(rel, sf, node.getStart(sf), "no-boolean-state-flags", `Boolean state flag '${node.name.text}' violates closed union state (ADR-019 §1-§2).`);
      }
    }

    if (isUiView) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && (node.expression.text === "stepUi" || TIMER_OR_NET.has(node.expression.text))) {
        reportNode(rel, sf, node.getStart(sf), "no-logic-or-effects-in-view", `Declarative view.ts must not invoke '${node.expression.text}()'.`);
      }
      if (
        ts.isVariableStatement(node) &&
        ts.isSourceFile(node.parent) &&
        (node.declarationList.flags & ts.NodeFlags.Let) !== 0
      ) {
        reportNode(rel, sf, node.getStart(sf), "no-logic-or-effects-in-view", "Module-level mutable 'let' is forbidden in declarative view.ts.");
      }
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && /style\s*=\s*["'][^"']*(?:#[0-9a-fA-F]{3,8}|rgb\(|hsl\()/i.test(node.text)) {
        reportNode(rel, sf, node.getStart(sf), "no-literal-colors", "Inline style with literal color is forbidden in view.ts.");
      }
    }

    ts.forEachChild(node, (child) => visit(child, fnName));
  }

  visit(sf, "");
}

// Flat tests/ layout & conformance purity checks
const testsDir = path.join(ROOT, "dev", "tests");
if (fs.existsSync(testsDir)) {
  for (const entry of fs.readdirSync(testsDir, { withFileTypes: true })) {
    const rel = `dev/tests/${entry.name}`;
    if (entry.isDirectory()) {
      report(rel, 1, 1, "flat-tests-dir", `Subdirectory '${entry.name}/' is forbidden under tests/; use flat dot-separated filenames.`);
      continue;
    }
    if (entry.name.endsWith(".md")) {
      if (entry.name !== "EXECUTION.md") {
        report(rel, 1, 1, "single-execution-doc", `Unexpected Markdown file '${entry.name}' in tests/; use single auto-generated tests/EXECUTION.md.`);
      }
      continue;
    }
    if (!entry.name.endsWith(".ts")) continue;
    if (BANNED_TEST_FILE.test(entry.name)) {
      report(rel, 1, 1, "banned-test-class", `Banned test filename '${entry.name}' (unit, contract, and pbt tests do not belong in tests/).`);
    } else if (!ALLOWED_TEST_FILE.test(entry.name)) {
      report(rel, 1, 1, "test-naming-convention", `Test file '${entry.name}' must match <domain>.(conformance|integration|fuzz|regression|mbt|golden|smoke).test.ts.`);
    }
  }
}

for (const file of allFiles) {
  const rel = path.relative(ROOT, file).replace(/\\/g, "/");
  if (!rel.startsWith("dev/tests/") || !rel.endsWith(".conformance.test.ts")) continue;
  const src = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TS);
  function checkConformancePurity(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const mod = node.moduleSpecifier.text;
      if (CONFORMANCE_FORBIDDEN_IMPORTS.has(mod) || /pbt|fuzz|proptest|hypothesis/i.test(mod)) {
        reportNode(rel, sf, node.getStart(sf), "conformance-purity", `Conformance test must not import PBT/fuzz/FV module '${mod}'.`);
      }
    }
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression) ? expr.expression.text : "";
      if (CONFORMANCE_FORBIDDEN_CALLS.has(name)) {
        reportNode(rel, sf, node.getStart(sf), "conformance-purity", `Conformance test must not invoke PBT/fuzz helper '${name}'.`);
      }
    }
    ts.forEachChild(node, checkConformancePurity);
  }
  checkConformancePurity(sf);
}

// CSS compliance checks for packages/dsh-software-engineer-ui/src/view.module.css
const cssRel = "packages/dsh-software-engineer-ui/src/view.module.css";
const cssPath = path.join(ROOT, cssRel);
if (fs.existsSync(cssPath)) {
  const css = fs.readFileSync(cssPath, "utf8");
  const lines = css.split("\n");
  lines.forEach((line, idx) => {
    const stripped = line.replace(/\/\*.*?\*\//g, "");
    if (/#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(|:\s*(?:white|black)\b/i.test(stripped)) {
      report(cssRel, idx + 1, 1, "no-literal-colors", `Literal color forbidden in view.module.css: ${line.trim()}`);
    }
  });
  for (const required of [
    "@container",
    "@media (pointer: coarse)",
    "@media (prefers-reduced-motion: reduce)",
    "@media (forced-colors: active)",
  ]) {
    if (!css.includes(required)) {
      report(cssRel, 1, 1, "require-a11y-css-guards", `Missing required DSH/WCAG CSS guard: ${required}`);
    }
  }
}

// Disallow .js/.mjs/.cjs source files in workspace source/dev/package trees (TypeScript-first)
for (const rootDir of ["dev", "packages"]) {
  const stack = [path.join(ROOT, rootDir)];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir || !fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) {
        report(path.relative(ROOT, full).replace(/\\/g, "/"), 1, 1, "ts-first-class", "Use .ts instead of .js/.mjs/.cjs for workspace source, scripts, and tests.");
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`Lint failed with ${violations.length} violation(s):`);
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}

console.log(`Lint passed (${allFiles.length} TypeScript files + 1 CSS module checked, 0 violations).`);
