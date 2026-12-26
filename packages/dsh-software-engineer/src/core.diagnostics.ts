// Pure parser & self-improvement notice formatter for Workflow UI diagram evaluations (Zero I/O, Zero Async).

import { err, ok, type Result } from "./core.ids.js";
import { isRecord } from "./core.types.js";

export type UiDiagramHealthStatus = "healthy" | "warnings" | "errors";

export interface UiDiagramDiagnostic {
  readonly code: string;
  readonly severity: "warn" | "error";
  readonly node: string;
  readonly message: string;
  readonly scope?: string;
  readonly fromNode?: string;
  readonly state?: string;
}

export interface UiDiagramImprovement {
  readonly code: string;
  readonly severity: "warn" | "error";
  readonly scope: string;
  readonly target: string;
  readonly issue: string;
  readonly action: string;
}

export interface UiDiagramCoverage {
  readonly matchedTransitions: number;
  readonly totalTransitions: number;
  readonly visitedStates: number;
  readonly totalStates: number;
  readonly uncoveredCount: number;
}

export interface UiDiagramEvaluation {
  readonly schemaVersion: 1;
  readonly evaluatedAtSequence: number;
  readonly slotDir?: string;
  readonly status: UiDiagramHealthStatus;
  readonly hasWarnings: boolean;
  readonly hasErrors: boolean;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly elkLayoutCount: number;
  readonly coverage?: UiDiagramCoverage;
  readonly diagnostics: readonly UiDiagramDiagnostic[];
  readonly improvements: readonly UiDiagramImprovement[];
}

function nonNegInt(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

function boundedStr(v: unknown, max = 256): string | null {
  if (typeof v !== "string") {
    return null;
  }
  const trimmed = v.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.length > max ? `${trimmed.slice(0, max - 3)}...` : trimmed;
}

function parseImprovementItem(item: unknown): UiDiagramImprovement | null {
  if (!isRecord(item)) {
    return null;
  }
  const code = boundedStr(item.code, 64);
  const scope = boundedStr(item.scope, 128);
  const target = boundedStr(item.target, 128);
  if (!code || !scope || !target) {
    return null;
  }
  const issue = boundedStr(item.issue, 320);
  const action = boundedStr(item.action, 320);
  const severity = item.severity === "error" || item.severity === "warn" ? item.severity : null;
  if (!issue || !action || !severity) {
    return null;
  }
  return { code, severity, scope, target, issue, action };
}

function parseCoverageRecord(raw: unknown): UiDiagramCoverage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const matchedTransitions = nonNegInt(raw.matchedTransitions);
  const totalTransitions = nonNegInt(raw.totalTransitions);
  const visitedStates = nonNegInt(raw.visitedStates);
  if (matchedTransitions === null || totalTransitions === null || visitedStates === null) {
    return undefined;
  }
  const totalStates = nonNegInt(raw.totalStates);
  const uncoveredCount = nonNegInt(raw.uncoveredCount);
  if (totalStates === null || uncoveredCount === null) {
    return undefined;
  }
  return { matchedTransitions, totalTransitions, visitedStates, totalStates, uncoveredCount };
}

/** Parse an untrusted Workflow UI diagram evaluation payload at the Cordis IPC boundary. */
export function parseUiDiagramEvaluation(raw: unknown): Result<UiDiagramEvaluation, string> {
  if (!isRecord(raw)) {
    return err("UI diagram evaluation must be an object.");
  }
  if (raw.schemaVersion !== 1) {
    return err("Unsupported UI diagram evaluation schemaVersion.");
  }
  const evaluatedAtSequence = nonNegInt(raw.evaluatedAtSequence);
  const errorCount = nonNegInt(raw.errorCount);
  const warningCount = nonNegInt(raw.warningCount);
  const elkLayoutCount = nonNegInt(raw.elkLayoutCount);
  const hasCounts =
    evaluatedAtSequence !== null
    && errorCount !== null
    && warningCount !== null
    && elkLayoutCount !== null;
  if (!hasCounts) {
    return err("UI diagram evaluation counts must be non-negative integers.");
  }
  const status = raw.status;
  if (status !== "healthy" && status !== "warnings" && status !== "errors") {
    return err("UI diagram evaluation status must be 'healthy', 'warnings', or 'errors'.");
  }
  if (typeof raw.hasWarnings !== "boolean" || typeof raw.hasErrors !== "boolean") {
    return err("UI diagram evaluation boolean flags are required.");
  }

  const diagnostics: UiDiagramDiagnostic[] = [];
  if (Array.isArray(raw.diagnostics)) {
    for (const item of raw.diagnostics.slice(0, 64)) {
      if (!isRecord(item)) {
        continue;
      }
      const code = boundedStr(item.code, 64);
      const node = boundedStr(item.node, 128);
      const message = boundedStr(item.message, 320);
      const severity = item.severity === "error" || item.severity === "warn" ? item.severity : null;
      if (!code || !node || !message || !severity) {
        continue;
      }
      const scope = boundedStr(item.scope, 128);
      const fromNode = boundedStr(item.fromNode, 128);
      const state = boundedStr(item.state, 128);
      diagnostics.push({
        code,
        severity,
        node,
        message,
        ...(scope ? { scope } : {}),
        ...(fromNode ? { fromNode } : {}),
        ...(state ? { state } : {}),
      });
    }
  }

  const improvements: UiDiagramImprovement[] = [];
  if (Array.isArray(raw.improvements)) {
    for (const item of raw.improvements.slice(0, 32)) {
      const parsed = parseImprovementItem(item);
      if (parsed) {
        improvements.push(parsed);
      }
    }
  }

  const coverage = parseCoverageRecord(raw.coverage);

  const slotDir = boundedStr(raw.slotDir, 160);
  return ok({
    schemaVersion: 1,
    evaluatedAtSequence,
    ...(slotDir ? { slotDir } : {}),
    status,
    hasWarnings: raw.hasWarnings,
    hasErrors: raw.hasErrors,
    errorCount,
    warningCount,
    elkLayoutCount,
    ...(coverage ? { coverage } : {}),
    diagnostics,
    improvements,
  });
}

/** Deterministic fingerprint of active diagram warnings/errors to deduplicate self-improvement notices. */
export function diagramReportFingerprint(report: UiDiagramEvaluation): string {
  const keys = report.improvements
    .map((imp) => `${imp.severity}:${imp.code}:${imp.target}:${imp.issue}`)
    .sort();
  return `${report.status}|${report.errorCount}|${report.warningCount}|${keys.join(";")}`;
}

/** Pure self-evaluation & self-improvement notice formatter for the root agent when warnings or errors exist. */
export function formatDiagramSelfImprovementNotice(report: UiDiagramEvaluation): string | null {
  if (!report.hasWarnings && !report.hasErrors) {
    return null;
  }
  const counts: string[] = [];
  if (report.errorCount > 0) {
    counts.push(`${report.errorCount} error(s)`);
  }
  if (report.warningCount > 0) {
    counts.push(`${report.warningCount} warning(s)`);
  }
  const top = report.improvements
    .slice(0, 6)
    .map(
      (imp, idx) =>
        `${idx + 1}. [${imp.severity.toUpperCase()} ${imp.code}] ${imp.target}: ${imp.issue} -> Improve: ${imp.action}`,
    );
  const more =
    report.improvements.length > top.length
      ? `\n(+${report.improvements.length - top.length} more — call workflow_transition({tag:"EvaluateDiagrams"}) for the full list.)`
      : "";
  return (
    [
      `Workflow UI diagram self-evaluation detected ${counts.join(" and ")}${report.slotDir ? ` in ${report.slotDir}` : ""}.`,
      "Self-evaluate and improve the affected protocol/context diagrams before proceeding:",
      ...top,
    ].join("\n") + more
  );
}
