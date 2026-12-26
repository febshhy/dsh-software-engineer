import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { runRepoHygieneChecks } from "./lint.hygiene.ts";
import {
  checkProdNode,
  collectModuleCollections,
  reportCollectionViolations,
} from "./lint.prod.ts";
import { checkStyleAndHappyPath } from "./lint.style.ts";
import { checkUiActionContract, checkUiNode, UI_PURE_MODULES, UI_VIEW_MODULES } from "./lint.ui.ts";

const ROOT = process.cwd();
const MAX_FILE_LOC = 800;
const SCAN_DIRS = [
  "packages/dsh-software-engineer/src",
  "packages/dsh-software-engineer-ui/src",
  "dev/tests",
  "dev/fitness",
  "dev/scripts",
  "packages/dsh-software-engineer-ui/scripts",
];

const SECRET_PATTERN =
  /\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/;
const OOP_WRAPPER_NAME =
  /^[A-Z][A-Za-z0-9_]*(?:Service|Manager|Repository|Controller|Factory|DTO)$/;

const violations: string[] = [];

function collectTsFiles(dir: string): string[] {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const p = path.join(full, entry.name);
    if (entry.isDirectory()) {
      continue;
    }
    if (entry.name.endsWith(".ts")) {
      out.push(p);
    }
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

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function discriminantSubject(expr: ts.Expression, sf: ts.SourceFile): string | null {
  const cur = unwrapParens(expr);
  if (!ts.isBinaryExpression(cur)) {
    return null;
  }
  const op = cur.operatorToken.kind;
  if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) {
    if (ts.isStringLiteral(cur.right)) {
      return cur.left.getText(sf);
    }
    if (ts.isStringLiteral(cur.left)) {
      return cur.right.getText(sf);
    }
    return null;
  }
  if (op === ts.SyntaxKind.BarBarToken) {
    const left = discriminantSubject(cur.left, sf);
    const right = discriminantSubject(cur.right, sf);
    return left && left === right ? left : null;
  }
  return null;
}

function checkDiscriminantIfChains(
  node: ts.Block | ts.CaseClause | ts.DefaultClause,
  rel: string,
  sf: ts.SourceFile,
): void {
  let subject: string | null = null;
  let run = 0;
  let runStart: ts.IfStatement | null = null;

  function flush(): void {
    if (run >= 3 && runStart && subject) {
      reportNode(
        rel,
        sf,
        runStart.getStart(sf),
        "no-discriminant-if-chain",
        `${run} sequential \`if\` branches dispatch on \`${subject}\`; replace with a Handler map (Record<Discriminant, Handler>) or Type class.`,
      );
    }
    subject = null;
    run = 0;
    runStart = null;
  }

  for (const stmt of node.statements) {
    if (ts.isIfStatement(stmt)) {
      const nextSubject = discriminantSubject(stmt.expression, sf);
      if (nextSubject && nextSubject === subject) {
        run += 1;
      } else {
        flush();
        if (nextSubject) {
          subject = nextSubject;
          run = 1;
          runStart = stmt;
        }
      }
    } else {
      flush();
    }
  }
  flush();
}

function checkCommonNode(node: ts.Node, rel: string, src: string, sf: ts.SourceFile): void {
  if (ts.isDebuggerStatement(node)) {
    reportNode(rel, sf, node.getStart(sf), "no-debugger", "debugger statement is forbidden.");
  }
  if (node.kind === ts.SyntaxKind.AnyKeyword) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-explicit-any",
      "Explicit 'any' is forbidden; use 'unknown' and narrow.",
    );
  }
  if (
    ts.isCallExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === "eval"
  ) {
    reportNode(rel, sf, node.getStart(sf), "no-eval", "eval() is forbidden.");
  }
  if (
    ts.isNewExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === "Function"
  ) {
    reportNode(rel, sf, node.getStart(sf), "no-new-func", "new Function() is forbidden.");
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken) {
      reportNode(
        rel,
        sf,
        node.operatorToken.getStart(sf),
        "eqeqeq",
        "Use strict === / !== equality.",
      );
    }
    if (op === ts.SyntaxKind.CommaToken && !ts.isForStatement(node.parent)) {
      reportNode(
        rel,
        sf,
        node.operatorToken.getStart(sf),
        "no-comma-operator",
        "Avoid the JS comma operator; use separate statements.",
      );
    }
  }
  if (ts.isVariableDeclarationList(node)) {
    if ((node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0) {
      reportNode(rel, sf, node.getStart(sf), "no-var", "Use const or let instead of var.");
    }
    if (node.declarations.length > 1 && !ts.isForStatement(node.parent)) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-multi-var-declaration",
        "Declare one variable per statement instead of comma-chained declarations for cross-language readability.",
      );
    }
  }
  if (ts.isCatchClause(node) && node.block.statements.length === 0) {
    const blockText = src.slice(node.block.getStart(sf), node.block.getEnd());
    if (!/\/\/|\/\*/.test(blockText)) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-empty-catch",
        "Uncommented empty catch block silently swallows errors (ADR-006).",
      );
    }
  }
  if (
    ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === "catch"
    && node.arguments.length >= 1
  ) {
    const cb = node.arguments[0]!;
    if (
      (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))
      && ts.isBlock(cb.body)
      && cb.body.statements.length === 0
    ) {
      const bodyText = src.slice(cb.body.getStart(sf), cb.body.getEnd());
      if (!/\/\/|\/\*/.test(bodyText)) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-swallowed-promise-catch",
          "Empty .catch(() => {}) silently swallows async failures.",
        );
      }
    }
  }
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    const isAbstract =
      node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword) ?? false;
    const hasImplements =
      node.heritageClauses?.some((c) => c.token === ts.SyntaxKind.ImplementsKeyword) ?? false;
    if (isAbstract || hasImplements) {
      const name = node.name?.text ?? "<anonymous>";
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-enterprise-oop-hierarchy",
        `Class '${name}' uses abstract/implements inheritance ceremony; prefer plain functions, structural types, or standalone classes.`,
      );
    }
  }
  const isNamedDecl =
    ts.isInterfaceDeclaration(node)
    || ts.isTypeAliasDeclaration(node)
    || ts.isClassDeclaration(node);
  if (isNamedDecl && node.name && OOP_WRAPPER_NAME.test(node.name.text)) {
    reportNode(
      rel,
      sf,
      node.name.getStart(sf),
      "no-oop-wrapper-names",
      `Generic OOP wrapper name '${node.name.text}' violates domain naming principles (avoid *Service, *Manager, *Repository, *Controller, *Factory, *DTO).`,
    );
  }
  if (ts.isInterfaceDeclaration(node) && /(?:State|Persisted[A-Za-z0-9_]*)$/.test(node.name.text)) {
    const boolProps: string[] = [];
    for (const member of node.members) {
      if (
        ts.isPropertySignature(member)
        && ts.isIdentifier(member.name)
        && member.type?.kind === ts.SyntaxKind.BooleanKeyword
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
        `State '${node.name.text}' has ${boolProps.length} boolean flags (${boolProps.join(", ")}); model mutually exclusive modes as a closed union.`,
      );
    }
  }
  if (
    ts.isFunctionDeclaration(node)
    && node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    && node.body
    && !node.type
  ) {
    const name = node.name?.text ?? "<anonymous>";
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "require-explicit-export-return-types",
      `Exported function '${name}' must declare an explicit return type.`,
    );
  }
  const isElseIfBranch =
    Boolean(node.parent) && ts.isIfStatement(node.parent) && node.parent.elseStatement === node;
  if (ts.isIfStatement(node) && !isElseIfBranch) {
    let branches = 1;
    let cur: ts.Statement | undefined = node.elseStatement;
    while (cur && ts.isIfStatement(cur)) {
      branches += 1;
      cur = cur.elseStatement;
    }
    if (branches >= 3) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-if-else-dispatch-chain",
        `${branches}-branch if/else-if chain is forbidden; use switch, a trait/handler map (Record<Discriminant, Handler>), or early returns.`,
      );
    }
  }
  if (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
    checkDiscriminantIfChains(node, rel, sf);
  }
  if (ts.isInterfaceDeclaration(node) || ts.isClassDeclaration(node)) {
    checkCrudFacade(node, rel, sf);
  }
}

function checkCrudFacade(
  node: ts.InterfaceDeclaration | ts.ClassDeclaration,
  rel: string,
  sf: ts.SourceFile,
): void {
  const readMethods: string[] = [];
  const writeMethods: string[] = [];
  for (const member of node.members) {
    if (!member.name || !ts.isIdentifier(member.name)) {
      continue;
    }
    const isMethod =
      ts.isMethodSignature(member)
      || ts.isMethodDeclaration(member)
      || (ts.isPropertySignature(member)
        && member.type !== undefined
        && ts.isFunctionTypeNode(member.type));
    if (!isMethod) {
      continue;
    }
    const mName = member.name.text;
    if (/^(?:get|find|list|fetch|load)(?:[A-Z]|$)/.test(mName)) {
      readMethods.push(mName);
    }
    if (/^(?:save|create|update|upsert|delete|remove|insert|put)(?:[A-Z]|$)/.test(mName)) {
      writeMethods.push(mName);
    }
  }
  if (readMethods.length > 0 && writeMethods.length > 0) {
    const name = node.name?.text ?? "<anonymous>";
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-crud-facade",
      `'${name}' mixes CRUD read (${readMethods.join(", ")}) and write (${writeMethods.join(", ")}) methods on one facade; split read projections from versioned write capabilities (CQS).`,
    );
  }
}

const srcImportGraph = new Map<string, string[]>();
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
    isProd
    && (base.startsWith("core.")
      || base.startsWith("guards.")
      || (isUiPkg && UI_PURE_MODULES.has(base)));
  const isUiCore = rel === "packages/dsh-software-engineer-ui/src/core.ts";
  const isUiView = isUiPkg && UI_VIEW_MODULES.has(base);
  const isShell = isProd && (base.startsWith("host") || base === "index.ts");

  const src = fs.readFileSync(file, "utf8");
  const lineCount = src.split("\n").length;
  if (lineCount > MAX_FILE_LOC) {
    report(
      rel,
      1,
      1,
      "loc-cap-800",
      `File exceeds ${MAX_FILE_LOC}-LOC cap (${lineCount} lines); split along cohesive domain boundaries.`,
    );
  }

  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.ES2023, true);

  if (isProd) {
    const edges: string[] = [];
    for (const stmt of sf.statements) {
      let spec: string | undefined;
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        spec = stmt.moduleSpecifier.text;
      } else if (
        ts.isExportDeclaration(stmt)
        && stmt.moduleSpecifier
        && ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        spec = stmt.moduleSpecifier.text;
      }
      if (!spec || !spec.startsWith(".")) {
        continue;
      }
      const target = path.resolve(path.dirname(file), spec.replace(/\.js$/, ".ts"));
      if (fs.existsSync(target)) {
        edges.push(path.relative(ROOT, target).replace(/\\/g, "/"));
      }
    }
    srcImportGraph.set(rel, edges);
  }

  if (!isFitness) {
    const suppression = /\/\/\s*(?:@ts-ignore|@ts-nocheck|@ts-expect-error|eslint-disable)/g;
    for (const m of src.matchAll(suppression)) {
      reportNode(
        rel,
        sf,
        m.index ?? 0,
        "no-suppression",
        `Disallowed lint/TS suppression: ${m[0]}`,
      );
    }
    const deadComment = /\/\/[^\n]*(?:\b(?:TODO|FIXME|HACK|NOTE)\b|---|──|====+)/g;
    for (const m of src.matchAll(deadComment)) {
      if (rel.startsWith("dev/tests/") && /---(?:RESULT|END)---/.test(m[0])) {
        continue;
      }
      reportNode(
        rel,
        sf,
        m.index ?? 0,
        "no-dead-comments",
        `Dead comment marker or section divider: ${m[0].trim()}`,
      );
    }
  }

  if (SECRET_PATTERN.test(src)) {
    const m = SECRET_PATTERN.exec(src);
    if (m) {
      reportNode(
        rel,
        sf,
        m.index,
        "no-secret-literals",
        "Potential hardcoded secret literal detected.",
      );
    }
  }

  const prodCtx = isProd
    ? {
        rel,
        base,
        src,
        sf,
        isPureCore,
        isShell,
        moduleCollections: collectModuleCollections(sf),
        mutatedModuleCollections: new Set<string>(),
        shellCollections: new Map<string, number>(),
        shellMutated: new Set<string>(),
        shellBounded: new Set<string>(),
        reportNode,
      }
    : null;

  const uiCtx = isUiPkg
    ? { rel, src, sf, isUiCore, isUiView, uiDispatchedActions, uiHandledActions, reportNode }
    : null;

  function visit(node: ts.Node, enclosingFnName = ""): void {
    let fnName = enclosingFnName;
    if (ts.isFunctionDeclaration(node) && node.name) {
      fnName = node.name.text;
    } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
      fnName = node.name.text;
    }

    checkCommonNode(node, rel, src, sf);
    if (prodCtx) {
      checkProdNode(node, fnName, prodCtx);
    }
    if (uiCtx) {
      checkUiNode(node, fnName, uiCtx);
    }

    ts.forEachChild(node, (child) => visit(child, fnName));
  }

  visit(sf, "");
  checkStyleAndHappyPath(sf, rel, reportNode);
  if (prodCtx) {
    reportCollectionViolations(prodCtx);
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
    if (!visitState.has(node)) {
      dfs(node);
    }
  }
}

checkUiActionContract(uiDispatchedActions, uiHandledActions, violations);
runRepoHygieneChecks(ROOT, report);

if (violations.length > 0) {
  console.error(`Lint failed with ${violations.length} violation(s):`);
  for (const v of violations) {
    console.error(`  ${v}`);
  }
  process.exit(1);
}

console.log(
  `Lint passed (${allFiles.length} TypeScript files + 1 CSS module checked, 0 violations).`,
);
