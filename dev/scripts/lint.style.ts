import ts from "typescript";
import type { ReportNodeFn } from "./lint.prod.ts";

const MAX_CONTROL_FLOW_NESTING = 4;
const WRAPPED_GUARD_MIN_LINES = 5;
const MAX_CONDITION_BOOLEAN_OPS = 3;

function countConditionBooleanOps(expr: ts.Expression): number {
  let count = 0;

  function walk(n: ts.Node): void {
    if (ts.isFunctionLike(n)) return;
    if (
      ts.isBinaryExpression(n)
      && (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        || n.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      count += 1;
    }
    ts.forEachChild(n, walk);
  }

  walk(expr);
  return count;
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

function nodeLineSpan(sf: ts.SourceFile, n: ts.Node): number {
  return (
    sf.getLineAndCharacterOfPosition(n.getEnd()).line
    - sf.getLineAndCharacterOfPosition(n.getStart(sf)).line
    + 1
  );
}

function endsWithExit(stmt: ts.Statement | undefined): boolean {
  if (!stmt) return false;
  if (
    ts.isReturnStatement(stmt)
    || ts.isThrowStatement(stmt)
    || ts.isContinueStatement(stmt)
    || ts.isBreakStatement(stmt)
  ) {
    return true;
  }
  if (ts.isBlock(stmt)) {
    const last = stmt.statements[stmt.statements.length - 1];
    return endsWithExit(last);
  }
  if (ts.isIfStatement(stmt)) {
    return endsWithExit(stmt.thenStatement) && endsWithExit(stmt.elseStatement);
  }
  return false;
}

function isControlFlowNode(node: ts.Node): boolean {
  return (
    ts.isIfStatement(node)
    || ts.isForStatement(node)
    || ts.isForOfStatement(node)
    || ts.isForInStatement(node)
    || ts.isWhileStatement(node)
    || ts.isDoStatement(node)
    || ts.isSwitchStatement(node)
    || ts.isTryStatement(node)
  );
}

function isFunctionBoundary(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
  );
}

function isNegatedCondition(expr: ts.Expression): boolean {
  const cond = unwrapParens(expr);
  if (ts.isPrefixUnaryExpression(cond) && cond.operator === ts.SyntaxKind.ExclamationToken) {
    return true;
  }
  if (
    ts.isBinaryExpression(cond)
    && cond.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
  ) {
    return true;
  }
  return false;
}

function isMultilineOrNextLineBody(
  sf: ts.SourceFile,
  headerEndPos: number,
  body: ts.Statement,
): boolean {
  if (nodeLineSpan(sf, body) > 1) return true;
  const headerLine = sf.getLineAndCharacterOfPosition(headerEndPos).line;
  const bodyLine = sf.getLineAndCharacterOfPosition(body.getStart(sf)).line;
  return bodyLine !== headerLine;
}

function isTopLevelBlockDecl(stmt: ts.Statement): boolean {
  return (
    ts.isFunctionDeclaration(stmt)
    || ts.isInterfaceDeclaration(stmt)
    || ts.isTypeAliasDeclaration(stmt)
    || ts.isClassDeclaration(stmt)
  );
}

function firstLineWithLeadingComments(sf: ts.SourceFile, node: ts.Node): number {
  const src = sf.text;
  const ranges = ts.getLeadingCommentRanges(src, node.getFullStart());
  if (ranges && ranges.length > 0) {
    return sf.getLineAndCharacterOfPosition(ranges[0]!.pos).line;
  }
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
}

function checkBlockSpacing(
  stmts: ts.NodeArray<ts.Statement>,
  isTopLevel: boolean,
  rel: string,
  sf: ts.SourceFile,
  reportNode: ReportNodeFn,
): void {
  for (let i = 1; i < stmts.length; i++) {
    const prev = stmts[i - 1]!;
    const cur = stmts[i]!;
    let needsBlank = false;
    if (isTopLevel) {
      if (ts.isImportDeclaration(prev) && ts.isImportDeclaration(cur)) continue;
      if (ts.isVariableStatement(prev) && ts.isVariableStatement(cur)) continue;
      if (
        (isTopLevelBlockDecl(prev) && nodeLineSpan(sf, prev) >= 3)
        || (isTopLevelBlockDecl(cur) && nodeLineSpan(sf, cur) >= 3)
      ) {
        needsBlank = true;
      }
    } else if (ts.isFunctionDeclaration(prev) || ts.isFunctionDeclaration(cur)) {
      needsBlank = true;
    }
    if (!needsBlank) continue;
    const prevEndLine = sf.getLineAndCharacterOfPosition(prev.getEnd()).line;
    const curStartLine = firstLineWithLeadingComments(sf, cur);
    if (curStartLine - prevEndLine < 2) {
      reportNode(
        rel,
        sf,
        cur.getStart(sf),
        "blank-line-around-blocks",
        isTopLevel
          ? "Separate adjacent multi-line top-level declarations with a blank line (run `pnpm run format`)."
          : "Separate nested `function` scope declarations from adjacent statements with a blank line (run `pnpm run format`).",
      );
    }
  }
}

export function checkStyleAndHappyPath(
  sf: ts.SourceFile,
  rel: string,
  reportNode: ReportNodeFn,
): void {
  checkBlockSpacing(sf.statements, true, rel, sf, reportNode);

  function visit(node: ts.Node, depth: number): void {
    let nextDepth = depth;
    const isElseIf =
      ts.isIfStatement(node) && ts.isIfStatement(node.parent) && node.parent.elseStatement === node;

    if (ts.isBlock(node)) {
      checkBlockSpacing(node.statements, false, rel, sf, reportNode);
    }

    if (isFunctionBoundary(node)) {
      nextDepth = 0;
    } else if (isControlFlowNode(node) && !isElseIf) {
      nextDepth = depth + 1;
      if (nextDepth > MAX_CONTROL_FLOW_NESTING) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "max-nesting-depth",
          `Control-flow nesting depth ${nextDepth} exceeds ${MAX_CONTROL_FLOW_NESTING}; flatten with early return/continue guard clauses or extract a named helper.`,
        );
      }
    }

    checkReadabilityPrimitives(node, rel, sf, reportNode);
    checkHappyPathControlFlow(node, rel, sf, reportNode);

    ts.forEachChild(node, (child) => visit(child, nextDepth));
  }

  visit(sf, 0);
}

function checkHappyPathControlFlow(
  node: ts.Node,
  rel: string,
  sf: ts.SourceFile,
  reportNode: ReportNodeFn,
): void {
  if (ts.isIfStatement(node)) {
    if (node.elseStatement && endsWithExit(node.thenStatement)) {
      reportNode(
        rel,
        sf,
        node.elseStatement.getStart(sf),
        "no-else-after-exit",
        "Unnecessary `else` after early return/throw/continue/break; dedent the happy path to the left.",
      );
    }

    const isInvertedGuard =
      Boolean(node.elseStatement)
      && !ts.isIfStatement(node.elseStatement!)
      && endsWithExit(node.elseStatement)
      && !endsWithExit(node.thenStatement)
      && nodeLineSpan(sf, node.thenStatement) >= 4;
    if (isInvertedGuard) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-inverted-guard",
        "Happy path is indented inside `if` while `else` exits early; invert the condition and exit first.",
      );
    }

    if (
      node.elseStatement
      && !ts.isIfStatement(node.elseStatement)
      && isNegatedCondition(node.expression)
    ) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-negated-if-else",
        "Negated `if (!cond) ... else ...` puts the negative case first; swap branches so the positive condition comes first.",
      );
    }

    if (
      node.elseStatement
      && !ts.isIfStatement(node.elseStatement)
      && ts.isBlock(node.thenStatement) !== ts.isBlock(node.elseStatement)
    ) {
      reportNode(
        rel,
        sf,
        node.elseStatement.getStart(sf),
        "consistent-if-else-braces",
        "Asymmetric `if / else` braces; when either branch uses `{ ... }`, both branches must use `{ ... }`.",
      );
    }

    if (
      !ts.isBlock(node.thenStatement)
      && isMultilineOrNextLineBody(sf, node.expression.getEnd(), node.thenStatement)
    ) {
      reportNode(
        rel,
        sf,
        node.thenStatement.getStart(sf),
        "require-braces-multiline",
        "Multiline or next-line `if` body must use `{ ... }` braces for Go/Rust/Odin clarity.",
      );
    }

    if (
      node.elseStatement
      && !ts.isBlock(node.elseStatement)
      && !ts.isIfStatement(node.elseStatement)
      && isMultilineOrNextLineBody(sf, node.thenStatement.getEnd(), node.elseStatement)
    ) {
      reportNode(
        rel,
        sf,
        node.elseStatement.getStart(sf),
        "require-braces-multiline",
        "Multiline or next-line `else` body must use `{ ... }` braces for Go/Rust/Odin clarity.",
      );
    }

    const condOps = countConditionBooleanOps(node.expression);
    if (condOps > MAX_CONDITION_BOOLEAN_OPS) {
      reportNode(
        rel,
        sf,
        node.expression.getStart(sf),
        "max-condition-boolean-ops",
        `Condition has ${condOps} boolean operators (> ${MAX_CONDITION_BOOLEAN_OPS}); extract named boolean predicates or a helper function for readability.`,
      );
    }
  }

  if (ts.isWhileStatement(node)) {
    const condOps = countConditionBooleanOps(node.expression);
    if (condOps > MAX_CONDITION_BOOLEAN_OPS) {
      reportNode(
        rel,
        sf,
        node.expression.getStart(sf),
        "max-condition-boolean-ops",
        `While condition has ${condOps} boolean operators (> ${MAX_CONDITION_BOOLEAN_OPS}); extract a named predicate.`,
      );
    }
  }

  if (
    ts.isForStatement(node)
    || ts.isForOfStatement(node)
    || ts.isForInStatement(node)
    || ts.isWhileStatement(node)
  ) {
    if (
      !ts.isBlock(node.statement)
      && isMultilineOrNextLineBody(sf, node.statement.getStart(sf) - 1, node.statement)
    ) {
      reportNode(
        rel,
        sf,
        node.statement.getStart(sf),
        "require-braces-multiline",
        "Multiline loop body must use `{ ... }` braces.",
      );
    }
    if (ts.isBlock(node.statement) && node.statement.statements.length === 1) {
      const only = node.statement.statements[0];
      const isWrappedIf =
        Boolean(only)
        && ts.isIfStatement(only!)
        && !only!.elseStatement
        && ts.isBlock(only!.thenStatement)
        && only!.thenStatement.statements.length >= 2
        && nodeLineSpan(sf, only!.thenStatement) >= WRAPPED_GUARD_MIN_LINES;
      if (isWrappedIf) {
        reportNode(
          rel,
          sf,
          only!.getStart(sf),
          "no-wrapped-loop-body",
          "Entire loop body is wrapped in an `if`; use `if (!cond) continue;` so the happy path stays left-aligned.",
        );
      }
    }
  }

  if (isFunctionBoundary(node) && node.body && ts.isBlock(node.body)) {
    if (node.body.statements.length === 1) {
      const only = node.body.statements[0];
      const isWrappedIf =
        Boolean(only)
        && ts.isIfStatement(only!)
        && !only!.elseStatement
        && ts.isBlock(only!.thenStatement)
        && only!.thenStatement.statements.length >= 2
        && nodeLineSpan(sf, only!.thenStatement) >= WRAPPED_GUARD_MIN_LINES;
      if (isWrappedIf) {
        reportNode(
          rel,
          sf,
          only!.getStart(sf),
          "no-wrapped-function-body",
          "Entire function body is wrapped in an `if`; use an early `if (!cond) return;` guard clause so the happy path stays left-aligned.",
        );
      }
    }
  }
}

function checkReadabilityPrimitives(
  node: ts.Node,
  rel: string,
  sf: ts.SourceFile,
  reportNode: ReportNodeFn,
): void {
  if (ts.isCallExpression(node)) {
    let callee = unwrapParens(node.expression);
    if (
      ts.isPropertyAccessExpression(callee)
      && (callee.name.text === "call" || callee.name.text === "apply")
    ) {
      callee = unwrapParens(callee.expression);
    }
    if (
      (ts.isArrowFunction(callee) && ts.isBlock(callee.body))
      || (ts.isFunctionExpression(callee) && !callee.name)
    ) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "readable-iife",
        "Anonymous multi-statement IIFE hurts readability; name it with `function descriptiveName() { ... }` or extract a named helper function.",
      );
    }
  }

  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    const init = unwrapParens(node.initializer);
    const isLongArrow = ts.isArrowFunction(init) && nodeLineSpan(sf, init) > 5;
    const isAnonFnExpr = ts.isFunctionExpression(init) && !init.name;
    if (isLongArrow || isAnonFnExpr) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "prefer-named-function-for-blocks",
        `Use a \`function ${node.name.text}(...)\` declaration instead of assigning an anonymous function to \`${node.name.text}\`.`,
      );
    }
  }

  if (
    (ts.isArrowFunction(node) || (ts.isFunctionExpression(node) && !node.name))
    && nodeLineSpan(sf, node) > 35
  ) {
    let parent: ts.Node = node.parent;
    while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
    const isTestBlockCall =
      (rel.startsWith("dev/tests/") || rel.startsWith("dev/fitness/"))
      && ts.isCallExpression(parent)
      && ((ts.isIdentifier(parent.expression)
        && (parent.expression.text === "test"
          || parent.expression.text === "describe"
          || parent.expression.text === "it"
          || parent.expression.text === "withTempGitRepo"
          || parent.expression.text === "withStagedPackage"
          || parent.expression.text === "withEnv"
          || parent.expression.text === "runJournalContract"
          || parent.expression.text === "runPathOracleContract"))
        || (ts.isPropertyAccessExpression(parent.expression)
          && parent.expression.name.text === "test"));
    const isCallbackArg =
      !isTestBlockCall
      && ts.isCallExpression(parent)
      && parent.arguments.some((a) => unwrapParens(a) === node);
    const isPropHandler =
      ts.isPropertyAssignment(parent) && unwrapParens(parent.initializer) === node;
    if (isCallbackArg || isPropHandler) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "readable-anonymous-callback",
        `Long anonymous callback (${nodeLineSpan(sf, node)} lines); give it a descriptive \`function name(...)\` or extract a named helper function.`,
      );
    }
  }

  if (ts.isRegularExpressionLiteral(node)) {
    const len = node.getText(sf).length;
    if (len > 160) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-regex-soup",
        `Regex literal is ${len} chars (> 160); decompose into small named patterns, a Set lookup, or a proper lexer/parser.`,
      );
    }
  }

  if (ts.isConditionalExpression(node)) {
    let parent: ts.Node = node.parent;
    while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
    if (!ts.isConditionalExpression(parent)) {
      const depth = ternaryDepth(node);
      if (depth >= 2) {
        reportNode(
          rel,
          sf,
          node.getStart(sf),
          "no-nested-ternary",
          `Nested ${depth}-level ternary is hard to scan; use a lookup map, switch, or named helper function.`,
        );
      }
    }
  }

  if (ts.isExpressionStatement(node)) {
    const expr = unwrapParens(node.expression);
    if (
      ts.isBinaryExpression(expr)
      && (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        || expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-short-circuit-statement",
        "Avoid `cond && fn()` / `cond || fn()` as a statement; write an explicit `if (cond) { ... }`.",
      );
    }
    if (ts.isConditionalExpression(expr)) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-short-circuit-statement",
        "Avoid ternary `cond ? a() : b()` as a statement; write an explicit `if / else`.",
      );
    }
  }

  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
    && (node.operator === ts.SyntaxKind.PlusPlusToken
      || node.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    const parent = node.parent;
    const isStandaloneStmt = ts.isExpressionStatement(parent);
    const isForIncrementor = ts.isForStatement(parent) && parent.incrementor === node;
    if (!isStandaloneStmt && !isForIncrementor) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-update-in-expression",
        "Avoid `++`/`--` embedded inside an expression (Go/Rust/Odin/Python forbid it); increment on its own statement.",
      );
    }
  }

  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = unwrapParens(node.operand);
    if (
      ts.isBinaryExpression(inner)
      && (inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        || inner.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-negated-compound-boolean",
        "Avoid negated compound boolean `!(a && b)` / `!(a || b)`; apply De Morgan or extract a named boolean.",
      );
    }
    if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.ExclamationToken) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-double-negation",
        "Avoid `!!expr`; use explicit `Boolean(expr)` for cross-language readability.",
      );
    }
  }

  if (
    ts.isBinaryExpression(node)
    && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && ts.isBinaryExpression(node.right)
    && node.right.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-chained-assignment",
      "Avoid chained assignment `a = b = c`; assign one variable per statement.",
    );
  }
}
