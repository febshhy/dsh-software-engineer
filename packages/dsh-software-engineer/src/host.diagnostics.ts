// Host-side Cordis IPC bridge for bidirectional Workflow UI diagram diagnostics & self-evaluation.

import {
  formatDiagramSelfImprovementNotice,
  parseUiDiagramEvaluation,
  type UiDiagramEvaluation,
} from "./core.diagnostics.js";
import { isRecord } from "./core.types.js";
import type { CordisContext } from "./host.types.js";

const MAX_DIAGNOSTIC_CACHE = 128;

export interface UiDiagnosticsBridge {
  onUiDiagnostics(payload: unknown): void;
  latest(sessionId: string): UiDiagramEvaluation | undefined;
  refresh(sessionId: string, workspace: string): UiDiagramEvaluation | undefined;
  evaluate(sessionId: string, workspace: string): Promise<Record<string, unknown>>;
  summary(sessionId: string, workspace: string): Record<string, unknown> | undefined;
}

export function createUiDiagnosticsBridge(ctx: CordisContext): UiDiagnosticsBridge {
  const bySession = new Map<string, UiDiagramEvaluation>();

  function store(sessionId: string, report: UiDiagramEvaluation): void {
    if (bySession.has(sessionId)) {
      bySession.delete(sessionId);
    } else if (bySession.size >= MAX_DIAGNOSTIC_CACHE) {
      const oldest = bySession.keys().next().value;
      if (oldest !== undefined) {
        bySession.delete(oldest);
      }
    }
    bySession.set(sessionId, report);
  }

  function onUiDiagnostics(payload: unknown): void {
    if (!isRecord(payload) || typeof payload.sessionId !== "string" || !payload.sessionId) {
      return;
    }
    const parsed = parseUiDiagramEvaluation(payload.report);
    if (parsed.ok) {
      store(payload.sessionId, parsed.value);
    }
  }

  function latest(sessionId: string): UiDiagramEvaluation | undefined {
    return bySession.get(sessionId);
  }

  function refreshSync(sessionId: string, workspace: string): UiDiagramEvaluation | undefined {
    const observer = ctx.get("workflowUiObserver");
    if (observer?.evaluateDiagrams) {
      try {
        const raw = observer.evaluateDiagrams(sessionId, workspace);
        const parsed = parseUiDiagramEvaluation(raw);
        if (parsed.ok) {
          store(sessionId, parsed.value);
          return parsed.value;
        }
      } catch {
        // Read-only UI evaluation must never fail host queries.
      }
    }
    return bySession.get(sessionId);
  }

  async function evaluate(sessionId: string, workspace: string): Promise<Record<string, unknown>> {
    const observer = ctx.get("workflowUiObserver");
    let report: UiDiagramEvaluation | undefined;
    if (observer?.evaluateDiagramsAsync) {
      try {
        const raw = await observer.evaluateDiagramsAsync(sessionId, workspace);
        const parsed = parseUiDiagramEvaluation(raw);
        if (parsed.ok) {
          store(sessionId, parsed.value);
          report = parsed.value;
        }
      } catch {
        // Fall back to synchronous or event-cached report below.
      }
    }
    if (!report) {
      report = refreshSync(sessionId, workspace);
    }
    if (!report && ctx.emit) {
      try {
        ctx.emit("workflow/evaluate-request", { sessionId, workspace });
      } catch {
        // Ignore listener errors.
      }
      report = bySession.get(sessionId);
    }
    if (!report) {
      return {
        available: false,
        status: "unavailable",
        hasWarnings: false,
        hasErrors: false,
        errorCount: 0,
        warningCount: 0,
        diagnostics: [],
        improvements: [],
      };
    }
    const selfImprovementNotice = formatDiagramSelfImprovementNotice(report);
    return {
      available: true,
      ...report,
      ...(selfImprovementNotice ? { selfImprovementNotice } : {}),
    };
  }

  function summary(sessionId: string, workspace: string): Record<string, unknown> | undefined {
    const report = refreshSync(sessionId, workspace);
    if (!report) {
      return undefined;
    }
    const selfImprovementNotice = formatDiagramSelfImprovementNotice(report);
    return {
      status: report.status,
      hasWarnings: report.hasWarnings,
      hasErrors: report.hasErrors,
      errorCount: report.errorCount,
      warningCount: report.warningCount,
      elkLayoutCount: report.elkLayoutCount,
      ...(report.coverage ? { coverage: report.coverage } : {}),
      ...(report.improvements.length > 0 ? { improvements: report.improvements.slice(0, 8) } : {}),
      ...(selfImprovementNotice ? { selfImprovementNotice } : {}),
    };
  }

  return { onUiDiagnostics, latest, refresh: refreshSync, evaluate, summary };
}
