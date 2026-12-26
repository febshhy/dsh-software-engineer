import ts from "typescript";
import type { ReportNodeFn } from "./lint.prod.ts";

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
const DERIVED_UI_STATE_PATTERN =
  /^(?:filtered[A-Z]|selectedCount$|canSubmit$|totalCount$|visible[A-Z])/;

export const UI_PURE_MODULES = new Set([
  "core.ts",
  "core.snapshot.ts",
  "core.types.ts",
  "viewmodel.ts",
  "layout.ts",
  "extract.ts",
  "protocol.fsm.ts",
  "protocol.lint.ts",
  "protocol.evaluate.ts",
  "protocol.syntax.ts",
  "context.ts",
  "messages.ts",
]);

export const UI_VIEW_MODULES = new Set([
  "view.ts",
  "view.phases.ts",
  "view.phases.sections.ts",
  "graph.ts",
  "diagrams.insights.ts",
  "diagrams.ts",
  "protocol.ts",
  "protocol.svg.ts",
  "protocol.views.ts",
  "context.render.ts",
]);

export interface UiLintContext {
  readonly rel: string;
  readonly src: string;
  readonly sf: ts.SourceFile;
  readonly isUiCore: boolean;
  readonly isUiView: boolean;
  readonly uiDispatchedActions: Map<string, string>;
  readonly uiHandledActions: Map<string, string>;
  readonly reportNode: ReportNodeFn;
}

export function checkUiNode(node: ts.Node, fnName: string, ctx: UiLintContext): void {
  const { rel, src, sf, isUiCore, isUiView, uiDispatchedActions, uiHandledActions, reportNode } =
    ctx;

  const isUncancelledTimer =
    ts.isExpressionStatement(node)
    && ts.isCallExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && (node.expression.expression.text === "setTimeout"
      || node.expression.expression.text === "setInterval");
  if (isUncancelledTimer) {
    const timerName = ((node as ts.ExpressionStatement).expression as ts.CallExpression)
      .expression as ts.Identifier;
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-uncancelled-timer-in-ui",
      `Uncancelled '${timerName.text}()' with discarded handle; track and cancel timer handles.`,
    );
  }
  const isHandleActionCall =
    ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === "handleAction"
    && node.arguments.length >= 1
    && ts.isStringLiteral(node.arguments[0]!);
  if (isHandleActionCall) {
    const actionName = ((node as ts.CallExpression).arguments[0] as ts.StringLiteral).text;
    if (!uiDispatchedActions.has(actionName)) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      uiDispatchedActions.set(actionName, `${rel}:${line + 1}`);
    }
  }
  if (
    isUiCore
    && fnName === "mapActionToInput"
    && ts.isCaseClause(node)
    && ts.isStringLiteral(node.expression)
  ) {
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
      `UI package must remain read-only; forbidden mutating symbol '${node.text}'.`,
    );
  }
  if (ts.isPropertyAccessExpression(node) && UI_MUTATING_SYMBOLS.has(node.name.text)) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "ui-readonly-seam",
      `UI package must remain read-only; forbidden mutating call '${node.name.text}'.`,
    );
  }

  if (isUiCore) {
    checkUiCoreNode(node, rel, sf, reportNode);
  }
  if (isUiView) {
    checkUiViewNode(node, rel, src, sf, uiDispatchedActions, reportNode);
  }
}

function checkUiCoreNode(
  node: ts.Node,
  rel: string,
  sf: ts.SourceFile,
  reportNode: ReportNodeFn,
): void {
  if (ts.isIdentifier(node) && DOM_GLOBALS.has(node.text)) {
    const parent = node.parent;
    const isPropName =
      (ts.isPropertyAccessExpression(parent) && parent.name === node)
      || (ts.isPropertyAssignment(parent) && parent.name === node)
      || (ts.isPropertySignature(parent) && parent.name === node);
    if (!isPropName) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "no-dom-in-ui-core",
        `DOM global '${node.text}' is forbidden in ui/src/core.ts.`,
      );
    }
  }
  if (
    ts.isPropertySignature(node)
    && ts.isIdentifier(node.name)
    && BOOLEAN_STATE_FLAG_NAMES.has(node.name.text)
    && node.type?.kind === ts.SyntaxKind.BooleanKeyword
  ) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-boolean-state-flags",
      `Boolean state flag '${node.name.text}' violates closed union state (ADR-019 §1-§2).`,
    );
  }
  if (ts.isInterfaceDeclaration(node) && node.name.text === "UiState") {
    for (const member of node.members) {
      if (
        ts.isPropertySignature(member)
        && ts.isIdentifier(member.name)
        && DERIVED_UI_STATE_PATTERN.test(member.name.text)
      ) {
        reportNode(
          rel,
          sf,
          member.name.getStart(sf),
          "no-stored-derived-ui-state",
          `Derived field '${member.name.text}' must be computed in viewmodel.ts, not stored on UiState.`,
        );
      }
    }
  }
}

function checkUiViewNode(
  node: ts.Node,
  rel: string,
  src: string,
  sf: ts.SourceFile,
  uiDispatchedActions: Map<string, string>,
  reportNode: ReportNodeFn,
): void {
  const isStringOrTemplateText =
    ts.isStringLiteral(node)
    || ts.isNoSubstitutionTemplateLiteral(node)
    || ts.isTemplateHead(node)
    || ts.isTemplateMiddle(node)
    || ts.isTemplateTail(node);
  if (isStringOrTemplateText) {
    const actionAttr = /data-action="([a-z0-9-]+)"/g;
    for (const match of (node as ts.LiteralLikeNode).text.matchAll(actionAttr)) {
      const actionName = match[1];
      if (actionName && !uiDispatchedActions.has(actionName)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        uiDispatchedActions.set(actionName, `${rel}:${line + 1}`);
      }
    }
  }
  const isRenderBannersSpan =
    rel === "packages/dsh-software-engineer-ui/src/view.ts"
    && ts.isCallExpression(node)
    && ts.isIdentifier(node.expression)
    && node.expression.text === "renderBanners"
    && ts.isTemplateSpan(node.parent)
    && ts.isTemplateExpression(node.parent.parent);
  if (isRenderBannersSpan) {
    const span = node.parent as ts.TemplateSpan;
    const spans = (span.parent as ts.TemplateExpression).templateSpans;
    const idx = spans.indexOf(span);
    const prevSpan = idx > 0 ? spans[idx - 1] : undefined;
    const precedingText = prevSpan
      ? prevSpan.literal.text
      : (span.parent as ts.TemplateExpression).head.text;
    const prevExprText = prevSpan
      ? src.slice(prevSpan.expression.getStart(sf), prevSpan.expression.getEnd())
      : "";
    const hasWrapperWithInert = precedingText.trim() === ">" && /\binert\b/.test(prevExprText);
    if (!hasWrapperWithInert && !/\binert\b/.test(precedingText)) {
      reportNode(
        rel,
        sf,
        node.getStart(sf),
        "require-inert-on-modal-siblings",
        "Top-level banner region rendered alongside modal must bind 'inert' when overlay is Foreground.",
      );
    }
  }
  if (
    ts.isCallExpression(node)
    && ts.isIdentifier(node.expression)
    && (node.expression.text === "stepUi" || TIMER_OR_NET.has(node.expression.text))
  ) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-logic-or-effects-in-view",
      `Declarative view.ts must not invoke '${node.expression.text}()'.`,
    );
  }
  if (
    ts.isVariableStatement(node)
    && ts.isSourceFile(node.parent)
    && (node.declarationList.flags & ts.NodeFlags.Let) !== 0
  ) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-logic-or-effects-in-view",
      "Module-level mutable 'let' is forbidden in declarative view.ts.",
    );
  }
  if (
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    && /style\s*=\s*["'][^"']*(?:#[0-9a-fA-F]{3,8}|rgb\(|hsl\()/i.test(node.text)
  ) {
    reportNode(
      rel,
      sf,
      node.getStart(sf),
      "no-literal-colors",
      "Inline style with literal color is forbidden in view.ts.",
    );
  }
}

export function checkUiActionContract(
  uiDispatchedActions: ReadonlyMap<string, string>,
  uiHandledActions: ReadonlyMap<string, string>,
  violations: string[],
): void {
  for (const [action, loc] of uiDispatchedActions) {
    if (!uiHandledActions.has(action)) {
      violations.push(
        `${loc} [ui-action-contract] Dispatched UI action '${action}' has no handler in core.ts:mapActionToInput.`,
      );
    }
  }
  for (const [action, loc] of uiHandledActions) {
    if (!uiDispatchedActions.has(action)) {
      violations.push(
        `${loc} [ui-action-contract] Handled UI action '${action}' in core.ts:mapActionToInput is never dispatched by any UI view or shell.`,
      );
    }
  }
}
