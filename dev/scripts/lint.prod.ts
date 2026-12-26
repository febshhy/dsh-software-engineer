import ts from "typescript";

export type ReportNodeFn = (
  rel: string,
  sf: ts.SourceFile,
  pos: number,
  rule: string,
  msg: string,
) => void;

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
const TIMER_OR_NET = new Set(["setTimeout", "setInterval", "requestAnimationFrame", "fetch"]);
const BRANDED_ID_TYPES = new Set([
  "SessionId",
  "RunId",
  "SlotDir",
  "NodeId",
  "WorkerRole",
  "GateName",
]);
const IO_CALLEE_OBJECTS = new Set(["fs", "gitPort"]);
const IO_CALLEE_NAMES = new Set(["loadRunJournal", "appendRunJournal", "readRunJournalEvents"]);

function containsAstNode(root: ts.Node, predicate: (node: ts.Node) => boolean): boolean {
  let found = false;

  function walk(node: ts.Node): void {
    if (found) {
      return;
    }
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
  if (!ts.isCallExpression(node)) {
    return false;
  }
  if (ts.isIdentifier(node.expression) && IO_CALLEE_NAMES.has(node.expression.text)) {
    return true;
  }
  if (
    ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && IO_CALLEE_OBJECTS.has(node.expression.expression.text)
  ) {
    return true;
  }
  return false;
}

function isDomainThrowNode(node: ts.Node): boolean {
  if (
    ts.isCallExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === "deny"
  ) {
    return true;
  }
  if (
    ts.isNewExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === "WorkflowDomainError"
  ) {
    return true;
  }
  return false;
}

export interface ProdFileContext {
  readonly rel: string;
  readonly base: string;
  readonly src: string;
  readonly sf: ts.SourceFile;
  readonly isPureCore: boolean;
  readonly isShell: boolean;
  readonly moduleCollections: ReadonlyMap<string, number>;
  readonly mutatedModuleCollections: Set<string>;
  readonly shellCollections: Map<string, number>;
  readonly shellMutated: Set<string>;
  readonly shellBounded: Set<string>;
  readonly reportNode: ReportNodeFn;
}

function isCollectionNewExpr(expr: ts.Expression | undefined): boolean {
  return (
    Boolean(expr)
    && ts.isNewExpression(expr!)
    && ts.isIdentifier(expr!.expression)
    && (expr!.expression.text === "Map" || expr!.expression.text === "Set")
  );
}

export function collectModuleCollections(sf: ts.SourceFile): Map<string, number> {
  const out = new Map<string, number>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) {
      continue;
    }
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && isCollectionNewExpr(decl.initializer)) {
        out.set(decl.name.text, decl.name.getStart(sf));
      }
    }
  }
  return out;
}

const RAW_ERROR_CLASSES = new Set(["Error", "RangeError", "TypeError"]);
const COLLECTION_MUTATORS = new Set(["set", "add", "delete", "clear"]);
const SHELL_EXEC_NAMES = new Set(["exec", "execSync"]);
const SHELL_EXEC_OBJECTS = new Set(["cp", "child_process"]);

function isConsoleLogCall(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && node.expression.expression.text === "console"
    && (node.expression.name.text === "log" || node.expression.name.text === "debug")
  );
}

function isShellExecCall(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) {
    return false;
  }
  if (ts.isIdentifier(node.expression) && SHELL_EXEC_NAMES.has(node.expression.text)) {
    return true;
  }
  return (
    ts.isPropertyAccessExpression(node.expression)
    && SHELL_EXEC_NAMES.has(node.expression.name.text)
    && ts.isIdentifier(node.expression.expression)
    && SHELL_EXEC_OBJECTS.has(node.expression.expression.text)
  );
}

export function checkProdNode(node: ts.Node, fnName: string, ctx: ProdFileContext): void {
  const { rel, base, src, sf, isShell, reportNode } = ctx;

  if (isConsoleLogCall(node)) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-console-log",
      "console.log/debug is forbidden in production src/.",
    );
  }

  if (isShellExecCall(node)) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-shell-interpolation",
      "Use execFile/execFileSync with argv arrays instead of exec/execSync.",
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
        `Forbidden placeholder/stub literal: "${v}".`,
      );
    }
  }

  const isRawErrorThrow =
    ts.isThrowStatement(node)
    && fnName !== "assertNever"
    && Boolean(node.expression)
    && ts.isNewExpression(node.expression!)
    && ts.isIdentifier(node.expression!.expression)
    && RAW_ERROR_CLASSES.has(node.expression!.expression.text);
  if (isRawErrorThrow) {
    const throwExpr = (node as ts.ThrowStatement).expression as ts.NewExpression;
    const errName = (throwExpr.expression as ts.Identifier).text;
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-raw-error-throw-in-prod",
      `Untyped 'throw new ${errName}(...)' collapses error buckets; use WorkflowParseError, WorkflowDomainError, or WorkflowInfraError.`,
    );
  }

  const isModuleCollectionMutation =
    ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && ctx.moduleCollections.has(node.expression.expression.text)
    && COLLECTION_MUTATORS.has(node.expression.name.text);
  if (isModuleCollectionMutation) {
    const call = node as ts.CallExpression;
    const target = (call.expression as ts.PropertyAccessExpression).expression as ts.Identifier;
    ctx.mutatedModuleCollections.add(target.text);
  }

  const isUnsafeBrandedCast =
    isShell
    && ts.isAsExpression(node)
    && ts.isTypeReferenceNode(node.type)
    && ts.isIdentifier(node.type.typeName)
    && BRANDED_ID_TYPES.has(node.type.typeName.text);
  if (isUnsafeBrandedCast) {
    const typeName = ((node as ts.AsExpression).type as ts.TypeReferenceNode)
      .typeName as ts.Identifier;
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-unsafe-branded-cast-in-shell",
      `Unchecked 'as ${typeName.text}' bypasses boundary smart constructors.`,
    );
  }

  if (ts.isTryStatement(node) && node.catchClause) {
    if (
      containsAstNode(node.tryBlock, isIoCallNode)
      && containsAstNode(node.catchClause.block, isDomainThrowNode)
    ) {
      reportNode(
        rel,
        sf,
        node.catchClause.getStart(sf),
        "no-io-catch-to-domain-error",
        "I/O catch block must not collapse infrastructure failure into WorkflowDomainError/deny(); use WorkflowInfraError.",
      );
    }
  }

  if (base.startsWith("host") || base.startsWith("indexer")) {
    trackShellCollections(node, fnName, ctx);
  }

  const isDynamicRegExp =
    ts.isNewExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === "RegExp"
    && Boolean(node.arguments)
    && node.arguments!.length > 0
    && !ts.isStringLiteral(node.arguments![0]!);
  if (isDynamicRegExp) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-regex-soup",
      "Dynamic `new RegExp(...)` is forbidden in production src/ (shotgun parsing / injection risk); parse once into a Map/Set or use a static pattern.",
    );
  }

  if (ctx.isPureCore) {
    checkPureCoreNode(node, fnName, rel, src, sf, reportNode);
  }
}

function trackShellCollections(node: ts.Node, fnName: string, ctx: ProdFileContext): void {
  const { sf, shellCollections, shellMutated, shellBounded } = ctx;
  if (
    ts.isVariableDeclaration(node)
    && ts.isIdentifier(node.name)
    && isCollectionNewExpr(node.initializer)
  ) {
    const varStmt = node.parent?.parent;
    const isTopOrFactory =
      (varStmt && ts.isSourceFile(varStmt.parent)) || /^(?:create|apply)/.test(fnName);
    if (isTopOrFactory && !shellCollections.has(node.name.text)) {
      shellCollections.set(node.name.text, node.name.getStart(sf));
    }
  }
  if (
    ts.isPropertyAccessExpression(node)
    && ts.isIdentifier(node.expression)
    && shellCollections.has(node.expression.text)
  ) {
    const prop = node.name.text;
    if (prop === "set" || prop === "add") {
      shellMutated.add(node.expression.text);
    }
    if (prop === "size" || prop === "delete" || prop === "clear") {
      shellBounded.add(node.expression.text);
    }
  }
  if (
    ts.isCallExpression(node)
    && ts.isIdentifier(node.expression)
    && /evict/i.test(node.expression.text)
  ) {
    for (const arg of node.arguments) {
      if (ts.isIdentifier(arg) && shellCollections.has(arg.text)) {
        shellBounded.add(arg.text);
      }
    }
  }
}

function checkPureCoreNode(
  node: ts.Node,
  fnName: string,
  rel: string,
  src: string,
  sf: ts.SourceFile,
  reportNode: ReportNodeFn,
): void {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    if (FORBIDDEN_PURE_IMPORTS.has(node.moduleSpecifier.text)) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-io-timers-async",
        `Forbidden I/O import '${node.moduleSpecifier.text}' in pure module.`,
      );
    }
  }
  const isFnLike =
    ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node);
  if (isFnLike && node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword)) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-io-timers-async",
      "async functions are forbidden in pure core/guard modules.",
    );
  }
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
    if (node.expression.text === "Date") {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-nondeterministic-globals",
        "new Date() is forbidden in pure core/guard modules.",
      );
    }
    if (node.expression.text === "Promise") {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-io-timers-async",
        "new Promise() is forbidden in pure core/guard modules.",
      );
    }
  }
  if (
    ts.isCallExpression(node)
    && ts.isIdentifier(node.expression)
    && TIMER_OR_NET.has(node.expression.text)
  ) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-io-timers-async",
      `${node.expression.text}() is forbidden in pure core/guard modules.`,
    );
  }
  const NONDETERMINISTIC_MEMBERS = new Set([
    "Date.now",
    "Math.random",
    "performance.now",
    "crypto.randomUUID",
    "process.env",
    "process.hrtime",
  ]);
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const obj = node.expression.text;
    const prop = node.name.text;
    if (NONDETERMINISTIC_MEMBERS.has(`${obj}.${prop}`)) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-nondeterministic-globals",
        `${obj}.${prop} is forbidden in pure core/guard modules.`,
      );
    }
  }
  if (ts.isThrowStatement(node) && /^(?:parse|evaluate|step)/.test(fnName)) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-throw-in-total-parsers",
      `Total function '${fnName}' must return Result/GuardDecision instead of throwing.`,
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
        "Pure core/guard modules must return Result values instead of using try/catch control flow (JSON.parse/TextDecoder excepted).",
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
        `Catch-all 'default:' in '${fnName}' must exhaustively call assertNever().`,
      );
    }
  }
}

export function reportCollectionViolations(ctx: ProdFileContext): void {
  const { rel, sf, reportNode } = ctx;
  for (const name of ctx.mutatedModuleCollections) {
    const pos = ctx.moduleCollections.get(name)!;
    reportNode(
      rel,
      sf,
      pos,
      "no-module-level-mutable-collection",
      `Module-level mutable collection '${name}' leaks state across plugin instances/tests; scope it inside a factory or host instance.`,
    );
  }
  for (const name of ctx.shellMutated) {
    if (ctx.shellBounded.has(name)) {
      continue;
    }
    const pos = ctx.shellCollections.get(name)!;
    reportNode(
      rel,
      sf,
      pos,
      "no-unbounded-cache-in-shell",
      `Shell collection '${name}' grows via .set()/.add() without a visible size bound or eviction.`,
    );
  }
}
