import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { runRepoHygieneChecks } from "./lint.hygiene.ts";

const ROOT = process.cwd();
const SCAN_DIRS = [
  "packages/dsh-software-engineer/src",
  "packages/dsh-software-engineer-ui/src",
  "dev/tests",
  "dev/fitness",
  "dev/scripts",
  "packages/dsh-software-engineer-ui/scripts",
];

const FORBIDDEN_PURE_IMPORTS = new Set([
  "node:fs",
  "fs",
  "node:child_process",
  "child_process",
  "node:crypto",
  "crypto",
  "node:os",
  "os",
]);
const DOM_GLOBALS = new Set(["window", "document", "HTMLElement", "localStorage", "navigator"]);
const TIMER_OR_NET = new Set(["setTimeout", "setInterval", "requestAnimationFrame", "fetch"]);
const BOOLEAN_STATE_FLAG_NAMES = new Set([
  "isLoading",
  "isFetching",
  "isOpen",
  "hasError",
  "isStale",
  "isClosed",
  "isExpanded",
  "isVisible",
]);
const UI_MUTATING_SYMBOLS = new Set([
  "workflow_transition",
  "PrepareWorker",
  "RecordWorkerResult",
  "writeFile",
  "writeFileSync",
  "rmSync",
  "unlinkSync",
]);
const SECRET_PATTERN = /\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/;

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

const UI_PURE_MODULES = new Set([
  "core.ts",
  "core.snapshot.ts",
  "core.types.ts",
  "viewmodel.ts",
  "layout.ts",
  "extract.ts",
  "protocol.fsm.ts",
  "protocol.lint.ts",
  "protocol.syntax.ts",
  "context.ts",
  "messages.ts",
]);
const UI_VIEW_MODULES = new Set([
  "view.ts",
  "view.phases.ts",
  "graph.ts",
  "diagrams.ts",
  "protocol.ts",
  "protocol.views.ts",
  "context.render.ts",
]);
const BRANDED_ID_TYPES = new Set(["SessionId", "RunId", "SlotDir", "NodeId", "WorkerRole", "GateName"]);
const DERIVED_UI_STATE_PATTERN = /^(?:filtered[A-Z]|selectedCount$|canSubmit$|totalCount$|visible[A-Z])/;
const IO_CALLEE_OBJECTS = new Set(["fs", "gitPort"]);
const IO_CALLEE_NAMES = new Set(["loadRunJournal", "appendRunJournal", "readRunJournalEvents"]);
const srcImportGraph = new Map<string, string[]>();

function containsAstNode(root: ts.Node, predicate: (node: ts.Node) => boolean): boolean {
  let found = false;
  function walk(node: ts.Node): void {
    if (found) return;
    if (predicate(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, walk);
  }
  walk(root);
  return found;
}

function isIoCallNode(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  if (ts.isIdentifier(node.expression) && IO_CALLEE_NAMES.has(node.expression.text)) return true;
  if (
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    IO_CALLEE_OBJECTS.has(node.expression.expression.text)
  ) {
    return true;
  }
  return false;
}

function isDomainThrowNode(node: ts.Node): boolean {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "deny") {
    return true;
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "WorkflowDomainError") {
    return true;
  }
  return false;
}
const uiDispatchedActions = new Map<string, string>();
const uiHandledActions = new Map<string, string>();

const allFiles = SCAN_DIRS.flatMap(collectTsFiles);

for (const file of allFiles) {
  const rel = path.relative(ROOT, file).replace(/\\/g, "/");
  const base = path.basename(rel);
  const isProd = rel.startsWith("packages/") && rel.includes("/src/");
  const isFitness = rel.startsWith("dev/fitness/");
  const isUiPkg = rel.startsWith("packages/dsh-software-engineer-ui/src/");
  const isPureCore =
    isProd && (base.startsWith("core.") || base.startsWith("guards.") || (isUiPkg && UI_PURE_MODULES.has(base)));
  const isUiCore = rel === "packages/dsh-software-engineer-ui/src/core.ts";
  const isUiView = isUiPkg && UI_VIEW_MODULES.has(base);
  const isShell = isProd && (base.startsWith("host") || base === "index.ts");

  const src = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ES2023, true);

  // Collect module-level new Map()/new Set() declarations for mutation check
  const moduleCollections = new Map<string, number>();
  if (isProd) {
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          ts.isNewExpression(decl.initializer) &&
          ts.isIdentifier(decl.initializer.expression) &&
          (decl.initializer.expression.text === "Map" || decl.initializer.expression.text === "Set")
        ) {
          moduleCollections.set(decl.name.text, decl.name.getStart(sf));
        }
      }
    }
  }
  const mutatedModuleCollections = new Set<string>();
  const shellCollections = new Map<string, number>();
  const shellMutated = new Set<string>();
  const shellBounded = new Set<string>();

  if (isProd) {
    const edges: string[] = [];
    for (const stmt of sf.statements) {
      let spec: string | undefined;
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        spec = stmt.moduleSpecifier.text;
      } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        spec = stmt.moduleSpecifier.text;
      }
      if (!spec || !spec.startsWith(".")) continue;
      const target = path.resolve(path.dirname(file), spec.replace(/\.js$/, ".ts"));
      if (fs.existsSync(target)) {
        edges.push(path.relative(ROOT, target).replace(/\\/g, "/"));
      }
    }
    srcImportGraph.set(rel, edges);
  }

  // Comment & raw-source checks
  if (!isFitness) {
    const suppression = /\/\/\s*(?:@ts-ignore|@ts-nocheck|@ts-expect-error|eslint-disable)/g;
    for (const m of src.matchAll(suppression)) {
      reportNode(rel, sf, m.index ?? 0, "no-suppression", `Disallowed lint/TS suppression: ${m[0]}`);
    }
    if (isProd) {
      const deadComment = /\/\/[^\n]*(?:\b(?:TODO|FIXME|HACK|NOTE)\b|---)/g;
      for (const m of src.matchAll(deadComment)) {
        reportNode(rel, sf, m.index ?? 0, "no-dead-comments", `Dead comment marker or ASCII divider: ${m[0].trim()}`);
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
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-explicit-any",
        "Explicit 'any' is forbidden; use 'unknown' and narrow."
      );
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
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-empty-catch",
            "Uncommented empty catch block silently swallows errors (ADR-006)."
          );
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
        ((ts.isIdentifier(node.expression) &&
          (node.expression.text === "exec" || node.expression.text === "execSync")) ||
          (ts.isPropertyAccessExpression(node.expression) &&
            (node.expression.name.text === "exec" || node.expression.name.text === "execSync") &&
            ts.isIdentifier(node.expression.expression) &&
            (node.expression.expression.text === "cp" || node.expression.expression.text === "child_process")))
      ) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-shell-interpolation",
          "Use execFile/execFileSync with argv arrays instead of exec/execSync."
        );
      }
      if (ts.isStringLiteral(node)) {
        const v = node.text.trim();
        if (v === "TBD" || v === "SPEC_NEEDED" || /not implemented/i.test(v)) {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-placeholders-or-stubs",
            `Forbidden placeholder/stub literal: "${v}".`
          );
        }
      }
      if (
        ts.isThrowStatement(node) &&
        fnName !== "assertNever" &&
        node.expression &&
        ts.isNewExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        (node.expression.expression.text === "Error" ||
          node.expression.expression.text === "RangeError" ||
          node.expression.expression.text === "TypeError")
      ) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-raw-error-throw-in-prod",
          `Untyped 'throw new ${node.expression.expression.text}(...)' collapses error buckets; use WorkflowParseError, WorkflowDomainError, or WorkflowInfraError.`
        );
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "catch" &&
        node.arguments.length >= 1
      ) {
        const cb = node.arguments[0]!;
        if (
          (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
          ts.isBlock(cb.body) &&
          cb.body.statements.length === 0
        ) {
          const bodyText = src.slice(cb.body.getStart(sf), cb.body.getEnd());
          if (!/\/\/|\/\*/.test(bodyText)) {
            reportNode(
              rel,
              sf,
              node.getStart(sf),
              "no-swallowed-promise-catch",
              "Empty .catch(() => {}) silently swallows async failures."
            );
          }
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        moduleCollections.has(node.expression.expression.text) &&
        (node.expression.name.text === "set" ||
          node.expression.name.text === "add" ||
          node.expression.name.text === "delete" ||
          node.expression.name.text === "clear")
      ) {
        mutatedModuleCollections.add(node.expression.expression.text);
      }
      if (
        isShell &&
        ts.isAsExpression(node) &&
        ts.isTypeReferenceNode(node.type) &&
        ts.isIdentifier(node.type.typeName) &&
        BRANDED_ID_TYPES.has(node.type.typeName.text)
      ) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-unsafe-branded-cast-in-shell",
          `Unchecked 'as ${node.type.typeName.text}' bypasses boundary smart constructors.`
        );
      }
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        const isAbstract = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword) ?? false;
        const hasImplements = node.heritageClauses?.some((c) => c.token === ts.SyntaxKind.ImplementsKeyword) ?? false;
        if (isAbstract || hasImplements) {
          const name = node.name?.text ?? "<anonymous>";
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-enterprise-oop-hierarchy",
            `Class '${name}' uses abstract/implements inheritance ceremony; prefer plain functions, structural types, or standalone classes.`
          );
        }
      }
      if (ts.isInterfaceDeclaration(node) && /(?:State|Persisted[A-Za-z0-9_]*)$/.test(node.name.text)) {
        const boolProps: string[] = [];
        for (const member of node.members) {
          if (
            ts.isPropertySignature(member) &&
            ts.isIdentifier(member.name) &&
            member.type?.kind === ts.SyntaxKind.BooleanKeyword
          ) {
            boolProps.push(member.name.text);
          }
        }
        if (boolProps.length >= 2) {
          reportNode(
            rel,
            sf,
            node.name.getStart(sf),
            "no-boolean-soup-in-state",
            `State '${node.name.text}' has ${boolProps.length} boolean flags (${boolProps.join(", ")}); model mutually exclusive modes as a closed union.`
          );
        }
      }
      if (
        ts.isFunctionDeclaration(node) &&
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
        node.body &&
        !node.type
      ) {
        const name = node.name?.text ?? "<anonymous>";
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "require-explicit-export-return-types",
          `Exported function '${name}' must declare an explicit return type.`
        );
      }
      if (ts.isTryStatement(node) && node.catchClause) {
        if (
          containsAstNode(node.tryBlock, isIoCallNode) &&
          containsAstNode(node.catchClause.block, isDomainThrowNode)
        ) {
          reportNode(
            rel,
            sf,
            node.catchClause.getStart(sf),
            "no-io-catch-to-domain-error",
            "I/O catch block must not collapse infrastructure failure into WorkflowDomainError/deny(); use WorkflowInfraError."
          );
        }
      }
      if (
        (base.startsWith("host") || base.startsWith("indexer")) &&
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isNewExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        (node.initializer.expression.text === "Map" || node.initializer.expression.text === "Set")
      ) {
        const varStmt = node.parent?.parent;
        const isTopOrFactory = (varStmt && ts.isSourceFile(varStmt.parent)) || /^(?:create|apply)/.test(fnName);
        if (isTopOrFactory && !shellCollections.has(node.name.text)) {
          shellCollections.set(node.name.text, node.name.getStart(sf));
        }
      }
      if (
        (base.startsWith("host") || base.startsWith("indexer")) &&
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        shellCollections.has(node.expression.text)
      ) {
        const prop = node.name.text;
        if (prop === "set" || prop === "add") shellMutated.add(node.expression.text);
        if (prop === "size" || prop === "delete" || prop === "clear") shellBounded.add(node.expression.text);
      }
      if (
        (base.startsWith("host") || base.startsWith("indexer")) &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        /evict/i.test(node.expression.text)
      ) {
        for (const arg of node.arguments) {
          if (ts.isIdentifier(arg) && shellCollections.has(arg.text)) {
            shellBounded.add(arg.text);
          }
        }
      }
      if (
        ts.isIfStatement(node) &&
        !(node.parent && ts.isIfStatement(node.parent) && node.parent.elseStatement === node)
      ) {
        let branches = 1;
        let cur: ts.Statement | undefined = node.elseStatement;
        while (cur && ts.isIfStatement(cur)) {
          branches += 1;
          cur = cur.elseStatement;
        }
        if (branches >= 4) {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-if-else-dispatch-chain",
            `Long ${branches}-branch if/else-if chain is forbidden in production src/; use a Handler map (Record<Discriminant, Handler>) or Type class (generic trait interface with dictionary passing).`
          );
        }
      }
      if (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
        function discriminantSubject(expr: ts.Expression): string | null {
          let cur = expr;
          while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
          if (!ts.isBinaryExpression(cur)) return null;
          const op = cur.operatorToken.kind;
          if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) {
            if (ts.isStringLiteral(cur.right)) return cur.left.getText(sf);
            if (ts.isStringLiteral(cur.left)) return cur.right.getText(sf);
            return null;
          }
          if (op === ts.SyntaxKind.BarBarToken) {
            const left = discriminantSubject(cur.left);
            const right = discriminantSubject(cur.right);
            return left && left === right ? left : null;
          }
          return null;
        }
        let subject: string | null = null;
        let run = 0;
        let runStart: ts.IfStatement | null = null;
        function flushDiscriminantRun(): void {
          if (run >= 3 && runStart && subject) {
            reportNode(
              rel,
              sf,
              runStart.getStart(sf),
              "no-discriminant-if-chain",
              `${run} sequential \`if\` branches dispatch on \`${subject}\`; replace with a Handler map (Record<Discriminant, Handler>) or Type class (generic trait interface with dictionary passing).`
            );
          }
          subject = null;
          run = 0;
          runStart = null;
        }
        for (const stmt of node.statements) {
          if (ts.isIfStatement(stmt)) {
            const nextSubject = discriminantSubject(stmt.expression);
            if (nextSubject && nextSubject === subject) {
              run += 1;
            } else {
              flushDiscriminantRun();
              if (nextSubject) {
                subject = nextSubject;
                run = 1;
                runStart = stmt;
              }
            }
          } else {
            flushDiscriminantRun();
          }
        }
        flushDiscriminantRun();
      }
      if (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) {
        const members = node.members;
        const readMethods: string[] = [];
        const writeMethods: string[] = [];
        for (const member of members) {
          if (!member.name || !ts.isIdentifier(member.name)) continue;
          const isMethod =
            ts.isMethodSignature(member) ||
            ts.isMethodDeclaration(member) ||
            (ts.isPropertySignature(member) && member.type !== undefined && ts.isFunctionTypeNode(member.type));
          if (!isMethod) continue;
          const mName = member.name.text;
          if (/^(?:get|find|list|fetch|load)(?:[A-Z]|$)/.test(mName)) readMethods.push(mName);
          if (/^(?:save|create|update|upsert|delete|remove|insert|put)(?:[A-Z]|$)/.test(mName))
            writeMethods.push(mName);
        }
        if (readMethods.length > 0 && writeMethods.length > 0) {
          const name = node.name?.text ?? "<anonymous>";
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-crud-facade",
            `'${name}' mixes CRUD read (${readMethods.join(", ")}) and write (${writeMethods.join(", ")}) methods on one facade; split read projections from versioned write capabilities (CQS).`
          );
        }
      }
      // Language-agnostic readability rules (readable IIFEs, functions, callbacks, and expressions)
      function nodeLineSpan(n: ts.Node): number {
        return (
          sf.getLineAndCharacterOfPosition(n.getEnd()).line - sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
        );
      }
      function unwrapParens(expr: ts.Expression): ts.Expression {
        let cur = expr;
        while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
        return cur;
      }
      function ternaryDepth(expr: ts.Expression): number {
        const inner = unwrapParens(expr);
        if (!ts.isConditionalExpression(inner)) return 0;
        return 1 + Math.max(ternaryDepth(inner.whenTrue), ternaryDepth(inner.whenFalse));
      }
      if (ts.isCallExpression(node)) {
        let callee = unwrapParens(node.expression);
        if (ts.isPropertyAccessExpression(callee) && (callee.name.text === "call" || callee.name.text === "apply")) {
          callee = unwrapParens(callee.expression);
        }
        if (
          (ts.isArrowFunction(callee) && ts.isBlock(callee.body)) ||
          (ts.isFunctionExpression(callee) && !callee.name)
        ) {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "readable-iife",
            "Anonymous multi-statement IIFE hurts readability; name it with `function descriptiveName() { ... }` or extract a named helper function."
          );
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const init = unwrapParens(node.initializer);
        const isLongArrow = ts.isArrowFunction(init) && nodeLineSpan(init) > 5;
        const isAnonFnExpr = ts.isFunctionExpression(init) && !init.name;
        if (isLongArrow || isAnonFnExpr) {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "prefer-named-function-for-blocks",
            `Use a \`function ${node.name.text}(...)\` declaration instead of assigning an anonymous function to \`${node.name.text}\`.`
          );
        }
      }
      if ((ts.isArrowFunction(node) || (ts.isFunctionExpression(node) && !node.name)) && nodeLineSpan(node) > 35) {
        let parent: ts.Node = node.parent;
        while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
        const isCallbackArg = ts.isCallExpression(parent) && parent.arguments.some((a) => unwrapParens(a) === node);
        const isPropHandler = ts.isPropertyAssignment(parent) && unwrapParens(parent.initializer) === node;
        if (isCallbackArg || isPropHandler) {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "readable-anonymous-callback",
            `Long anonymous callback (${nodeLineSpan(node)} lines); give it a descriptive \`function name(...)\` or extract a named helper function.`
          );
        }
      }
      if (ts.isVariableDeclarationList(node) && node.declarations.length > 1 && !ts.isForStatement(node.parent)) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-multi-var-declaration",
          "Declare one variable per statement instead of comma-chained declarations for cross-language readability."
        );
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.CommaToken &&
        !ts.isForStatement(node.parent)
      ) {
        reportNode(
          rel,
          sf,
          node.operatorToken.getStart(sf),
          "no-comma-operator",
          "Avoid the JS comma operator; use separate statements."
        );
      }
      if (ts.isRegularExpressionLiteral(node)) {
        const len = node.getText(sf).length;
        if (len > 160) {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-regex-soup",
            `Regex literal is ${len} chars (> 160); decompose into small named patterns, a Set lookup, or a proper lexer/parser.`
          );
        }
      }
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "RegExp" &&
        node.arguments &&
        node.arguments.length > 0 &&
        !ts.isStringLiteral(node.arguments[0]!)
      ) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-regex-soup",
          "Dynamic `new RegExp(...)` is forbidden in production src/ (shotgun parsing / injection risk); parse once into a Map/Set or use a static pattern."
        );
      }
      if (ts.isConditionalExpression(node)) {
        let parent: ts.Node = node.parent;
        while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
        if (!ts.isConditionalExpression(parent)) {
          const depth = ternaryDepth(node);
          if (depth >= 4) {
            reportNode(
              rel,
              sf,
              node.getStart(sf),
              "no-deep-ternary-chain",
              `Chained ${depth}-level ternary is hard to scan; use a lookup map, switch, or named function.`
            );
          }
        }
      }
    }

    // Pure Core & Guard rules
    if (isPureCore) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        if (FORBIDDEN_PURE_IMPORTS.has(node.moduleSpecifier.text)) {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-io-timers-async",
            `Forbidden I/O import '${node.moduleSpecifier.text}' in pure module.`
          );
        }
      }
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node)) &&
        node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword)
      ) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-io-timers-async",
          "async functions are forbidden in pure core/guard modules."
        );
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === "Date") {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-nondeterministic-globals",
            "new Date() is forbidden in pure core/guard modules."
          );
        }
        if (node.expression.text === "Promise") {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-io-timers-async",
            "new Promise() is forbidden in pure core/guard modules."
          );
        }
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && TIMER_OR_NET.has(node.expression.text)) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-io-timers-async",
          `${node.expression.text}() is forbidden in pure core/guard modules.`
        );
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
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-nondeterministic-globals",
            `${obj}.${prop} is forbidden in pure core/guard modules.`
          );
        }
      }
      if (ts.isThrowStatement(node) && /^(?:parse|evaluate|step)/.test(fnName)) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-throw-in-total-parsers",
          `Total function '${fnName}' must return Result/GuardDecision instead of throwing.`
        );
      }
      if (ts.isTryStatement(node)) {
        const tryText = src.slice(node.tryBlock.getStart(sf), node.tryBlock.getEnd());
        if (!/\b(?:JSON\.parse|TextDecoder)\b/.test(tryText)) {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-try-catch-in-pure-core",
            "Pure core/guard modules must return Result values instead of using try/catch control flow (JSON.parse/TextDecoder excepted)."
          );
        }
      }
      if (/^step/.test(fnName) && ts.isDefaultClause(node)) {
        const text = src.slice(node.getStart(sf), node.getEnd());
        if (!text.includes("assertNever")) {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-catchall-step-default",
            `Catch-all 'default:' in '${fnName}' must exhaustively call assertNever().`
          );
        }
      }
    }

    // GUI Design Graph rules (ADR-019)
    if (isUiPkg) {
      if (
        ts.isExpressionStatement(node) &&
        ts.isCallExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        (node.expression.expression.text === "setTimeout" || node.expression.expression.text === "setInterval")
      ) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-uncancelled-timer-in-ui",
          `Uncancelled '${node.expression.expression.text}()' with discarded handle; track and cancel timer handles.`
        );
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "handleAction" &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        const actionName = node.arguments[0]?.text;
        if (!uiDispatchedActions.has(actionName)) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          uiDispatchedActions.set(actionName, `${rel}:${line + 1}`);
        }
      }
      if (isUiCore && fnName === "mapActionToInput" && ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) {
        const actionName = node.expression.text;
        if (!uiHandledActions.has(actionName)) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          uiHandledActions.set(actionName, `${rel}:${line + 1}`);
        }
      }
      if (ts.isStringLiteral(node) && UI_MUTATING_SYMBOLS.has(node.text)) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "ui-readonly-seam",
          `UI package must remain read-only; forbidden mutating symbol '${node.text}'.`
        );
      }
      if (ts.isPropertyAccessExpression(node) && UI_MUTATING_SYMBOLS.has(node.name.text)) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "ui-readonly-seam",
          `UI package must remain read-only; forbidden mutating call '${node.name.text}'.`
        );
      }
    }

    if (isUiCore) {
      if (ts.isIdentifier(node) && DOM_GLOBALS.has(node.text)) {
        const parent = node.parent;
        const isPropName =
          (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isPropertySignature(parent) && parent.name === node);
        if (!isPropName) {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "no-dom-in-ui-core",
            `DOM global '${node.text}' is forbidden in ui/src/core.ts.`
          );
        }
      }
      if (
        ts.isPropertySignature(node) &&
        ts.isIdentifier(node.name) &&
        BOOLEAN_STATE_FLAG_NAMES.has(node.name.text) &&
        node.type?.kind === ts.SyntaxKind.BooleanKeyword
      ) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-boolean-state-flags",
          `Boolean state flag '${node.name.text}' violates closed union state (ADR-019 §1-§2).`
        );
      }
      if (ts.isInterfaceDeclaration(node) && node.name.text === "UiState") {
        for (const member of node.members) {
          if (
            ts.isPropertySignature(member) &&
            ts.isIdentifier(member.name) &&
            DERIVED_UI_STATE_PATTERN.test(member.name.text)
          ) {
            reportNode(
              rel,
              sf,
              member.name.getStart(sf),
              "no-stored-derived-ui-state",
              `Derived field '${member.name.text}' must be computed in viewmodel.ts, not stored on UiState.`
            );
          }
        }
      }
    }

    if (isUiView) {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        const actionAttr = /data-action="([a-z0-9-]+)"/g;
        for (const match of node.text.matchAll(actionAttr)) {
          const actionName = match[1];
          if (actionName && !uiDispatchedActions.has(actionName)) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            uiDispatchedActions.set(actionName, `${rel}:${line + 1}`);
          }
        }
      }
      if (
        rel === "packages/dsh-software-engineer-ui/src/view.ts" &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "renderBanners" &&
        ts.isTemplateSpan(node.parent) &&
        ts.isTemplateExpression(node.parent.parent)
      ) {
        const spans = node.parent.parent.templateSpans;
        const idx = spans.indexOf(node.parent);
        const prevSpan = idx > 0 ? spans[idx - 1] : undefined;
        const precedingText = prevSpan ? prevSpan.literal.text : node.parent.parent.head.text;
        const prevExprText = prevSpan ? src.slice(prevSpan.expression.getStart(sf), prevSpan.expression.getEnd()) : "";
        const hasWrapperWithInert = precedingText.trim() === ">" && /\binert\b/.test(prevExprText);
        if (!hasWrapperWithInert && !/\binert\b/.test(precedingText)) {
          reportNode(
            rel,
            sf,
            node.getStart(sf),
            "require-inert-on-modal-siblings",
            "Top-level banner region rendered alongside modal must bind 'inert' when overlay is Foreground."
          );
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        (node.expression.text === "stepUi" || TIMER_OR_NET.has(node.expression.text))
      ) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-logic-or-effects-in-view",
          `Declarative view.ts must not invoke '${node.expression.text}()'.`
        );
      }
      if (
        ts.isVariableStatement(node) &&
        ts.isSourceFile(node.parent) &&
        (node.declarationList.flags & ts.NodeFlags.Let) !== 0
      ) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-logic-or-effects-in-view",
          "Module-level mutable 'let' is forbidden in declarative view.ts."
        );
      }
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        /style\s*=\s*["'][^"']*(?:#[0-9a-fA-F]{3,8}|rgb\(|hsl\()/i.test(node.text)
      ) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-literal-colors",
          "Inline style with literal color is forbidden in view.ts."
        );
      }
    }

    ts.forEachChild(node, (child) => visit(child, fnName));
  }

  visit(sf, "");

  for (const name of mutatedModuleCollections) {
    const pos = moduleCollections.get(name)!;
    reportNode(
      rel,
      sf,
      pos,
      "no-module-level-mutable-collection",
      `Module-level mutable collection '${name}' leaks state across plugin instances/tests; scope it inside a factory or host instance.`
    );
  }
  for (const name of shellMutated) {
    if (!shellBounded.has(name)) {
      const pos = shellCollections.get(name)!;
      reportNode(
        rel,
        sf,
        pos,
        "no-unbounded-cache-in-shell",
        `Shell collection '${name}' grows via .set()/.add() without a visible size bound or eviction.`
      );
    }
  }
}

// Fast acyclic import graph check across packages/*/src/
{
  const visitState = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];
  function dfs(node: string): void {
    visitState.set(node, "visiting");
    stack.push(node);
    for (const next of srcImportGraph.get(node) ?? []) {
      const st = visitState.get(next);
      if (st === "visiting") {
        const cycle = [...stack.slice(stack.indexOf(next)), next].join(" -> ");
        report(node, 1, 1, "fast-layer-and-cycle-check", `Cyclic import detected: ${cycle}`);
      } else if (st === undefined) {
        dfs(next);
      }
    }
    stack.pop();
    visitState.set(node, "visited");
  }
  for (const node of srcImportGraph.keys()) {
    if (!visitState.has(node)) dfs(node);
  }
}

// Cross-file UI action contract (gui-design-graph §4)
for (const [action, loc] of uiDispatchedActions) {
  if (!uiHandledActions.has(action)) {
    violations.push(
      `${loc} [ui-action-contract] Dispatched UI action '${action}' has no handler in core.ts:mapActionToInput.`
    );
  }
}
for (const [action, loc] of uiHandledActions) {
  if (!uiDispatchedActions.has(action)) {
    violations.push(
      `${loc} [ui-action-contract] Handled UI action '${action}' in core.ts:mapActionToInput is never dispatched by any UI view or shell.`
    );
  }
}

runRepoHygieneChecks(ROOT, report);

if (violations.length > 0) {
  console.error(`Lint failed with ${violations.length} violation(s):`);
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}

console.log(`Lint passed (${allFiles.length} TypeScript files + 1 CSS module checked, 0 violations).`);
