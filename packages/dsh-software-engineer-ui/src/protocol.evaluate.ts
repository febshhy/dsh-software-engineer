// Pure diagram self-evaluation & self-improvement analyzer (Zero DOM, Zero I/O, Zero Async).

import { extractContextDiagrams } from "./context.render.js";
import type { WorkflowUiSnapshot } from "./core.js";
import { protocolTextLimit } from "./layout.js";
import { mergeParsedProtocols, type ParsedProtocol, parseMessageProtocol } from "./protocol.fsm.js";
import {
  computeUncoveredTransitions,
  lintParsedProtocol,
  type ProtocolDiagnostic,
  type ProtocolDiagnosticCode,
  summarizeDiagnosticsHealth,
} from "./protocol.lint.js";

export type DiagramHealthStatus = "healthy" | "warnings" | "errors";

export type DiagramImprovementCode =
  ProtocolDiagnosticCode | "uncovered-transition" | "diagram-overflow";

export interface DiagramImprovementSuggestion {
  readonly code: DiagramImprovementCode;
  readonly severity: "warn" | "error";
  readonly scope: string;
  readonly target: string;
  readonly issue: string;
  readonly action: string;
}

export interface DiagramCoverageSummary {
  readonly matchedTransitions: number;
  readonly totalTransitions: number;
  readonly visitedStates: number;
  readonly totalStates: number;
  readonly uncoveredCount: number;
}

export interface DiagramEvaluationReport {
  readonly schemaVersion: 1;
  readonly evaluatedAtSequence: number;
  readonly slotDir?: string;
  readonly status: DiagramHealthStatus;
  readonly hasWarnings: boolean;
  readonly hasErrors: boolean;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly elkLayoutCount: number;
  readonly coverage?: DiagramCoverageSummary;
  readonly diagnostics: readonly ProtocolDiagnostic[];
  readonly improvements: readonly DiagramImprovementSuggestion[];
}

const MAX_REPORT_DIAGNOSTICS = 64;
const MAX_REPORT_IMPROVEMENTS = 32;

function remediationForDiagnostic(d: ProtocolDiagnostic): string {
  switch (d.code) {
    case "dead-end-state":
      return `Add an outgoing transition from state '${d.state ?? d.node}' in '[${d.node}]', or rename it to a terminal state if intentionally final.`;
    case "unreachable-state":
      return `Add a transition path from the initial state to '${d.state ?? d.node}' in '[${d.node}]', or remove the unused state.`;
    case "livelock-trap":
      return `Add an exit transition from the trap cycle in '[${d.node}]' toward a terminal state.`;
    case "non-deterministic-transition":
      return `Disambiguate duplicate (state, input) transitions in '[${d.node}]' using distinct input names or explicit guards.`;
    case "unspecified-reception":
      return `Add a matching '→ In:' (or 'Query:') handler on '[${d.node}]' for the effect sent by '${d.fromNode ?? "upstream"}'.`;
    case "dangling-effect":
      return `Route the dangling Fx in '[${d.node}]' to '-> [<Domain>.<Object>] In: <Msg>' or an explicit port.`;
    case "indentation-error":
      return `Fix offside-rule indentation in the message-protocol block at ${d.node}.`;
    case "fact-rejected":
      return `External Facts cannot be rejected with Err; model the Fact in '[${d.node}]' as a state transition or idempotent no-op.`;
    case "error-atomicity-violation":
      return `Ensure Err transitions in '[${d.node}]' keep state unchanged (S unchanged) and emit no side effects (Fx = []).`;
    case "idempotency-violation":
      return `Ensure duplicate inputs in '[${d.node}]' keep state unchanged and emit no side effects.`;
    case "live-port-in-test":
      return `Replace the .live port with a .fake port in test protocol traces for '[${d.node}]'.`;
    case "direct-cross-node-call":
      return `Route the cross-node interaction from '[${d.node}]' through an explicit '→ Fx:' or 'Query:' boundary.`;
  }
}

function collectProtocolBlockDiagnostics(
  protocols: NonNullable<WorkflowUiSnapshot["protocols"]>,
  scopePrefix: string,
  pushDiag: (d: ProtocolDiagnostic) => void,
  parsedOut: ParsedProtocol[],
): void {
  const validParsed: ParsedProtocol[] = [];
  for (const block of protocols) {
    if (block.text.length > protocolTextLimit(block.sourcePath)) {
      continue;
    }
    const parsed = parseMessageProtocol(block.text);
    if (parsed.machines.length > 0 && parsed.steps.length <= 2_048) {
      validParsed.push(parsed);
      parsedOut.push(parsed);
    }
    const diags = lintParsedProtocol(parsed, { isTestTrace: block.sourcePath.endsWith(".impl") });
    for (const d of diags) {
      pushDiag({ ...d, scope: `${scopePrefix}${block.label}` });
    }
  }
  if (validParsed.length > 1) {
    const merged = mergeParsedProtocols(validParsed);
    for (const d of lintParsedProtocol(merged)) {
      pushDiag({ ...d, scope: `${scopePrefix}system` });
    }
  }
}

function evaluateProtocolCoverage(
  expectedProtocols: readonly ParsedProtocol[],
  observedTraces: WorkflowUiSnapshot["observedTraces"],
  improvements: DiagramImprovementSuggestion[],
): DiagramCoverageSummary | undefined {
  if (expectedProtocols.length === 0 || !observedTraces?.length) {
    return undefined;
  }
  const observed = observedTraces
    .map((t) => parseMessageProtocol(t.trace))
    .filter((p) => p.machines.length > 0);
  if (observed.length === 0) {
    return undefined;
  }
  const report = computeUncoveredTransitions(expectedProtocols, observed);
  if (report.totalTransitions === 0) {
    return undefined;
  }
  for (const u of report.uncovered) {
    if (improvements.length >= MAX_REPORT_IMPROVEMENTS) {
      break;
    }
    improvements.push({
      code: "uncovered-transition",
      severity: "warn",
      scope: "coverage",
      target: u.machine,
      issue: `Uncovered transition: ${u.from} --(${u.trigger || "ε"})--> ${u.to}`,
      action: `Add or update a test trace covering '${u.from} -> ${u.to}' on '${u.trigger || "ε"}' in '[${u.machine}]'.`,
    });
  }
  return {
    matchedTransitions: report.matchedTransitions,
    totalTransitions: report.totalTransitions,
    visitedStates: report.visitedStates,
    totalStates: report.totalStates,
    uncoveredCount: report.uncovered.length,
  };
}

/** Pure self-evaluation over a WorkflowUiSnapshot: collects all diagram diagnostics, coverage, and self-improvement actions. */
export function evaluateSnapshotDiagrams(snapshot: WorkflowUiSnapshot): DiagramEvaluationReport {
  const diagnostics: ProtocolDiagnostic[] = [];
  const seen = new Set<string>();

  function pushDiag(d: ProtocolDiagnostic): void {
    if (diagnostics.length >= MAX_REPORT_DIAGNOSTICS) {
      return;
    }
    const key = `${d.scope ?? ""}|${d.code}|${d.node}|${d.state ?? ""}|${d.message}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    diagnostics.push(d);
  }

  const improvements: DiagramImprovementSuggestion[] = [];

  function pushOverflow(scope: string, target: string, issue: string): void {
    if (improvements.length >= MAX_REPORT_IMPROVEMENTS) {
      return;
    }
    improvements.push({
      code: "diagram-overflow",
      severity: "warn",
      scope,
      target,
      issue,
      action:
        "Split oversized protocol blocks into smaller per-domain or per-object message-protocol blocks so ELK can lay them out cleanly.",
    });
  }

  if (snapshot.contextSummary?.domainObjects.length) {
    const extracted = extractContextDiagrams(snapshot.contextSummary.domainObjects);
    if (extracted.overflow) {
      pushOverflow(
        "context",
        "context",
        "Context domain protocol exceeds step budget for diagram rendering.",
      );
    }
    for (const d of extracted.diagnostics) {
      pushDiag(d);
    }
  }

  const expectedProtocols: ParsedProtocol[] = [];
  if (snapshot.protocols?.length) {
    for (const block of snapshot.protocols) {
      if (block.text.length > protocolTextLimit(block.sourcePath)) {
        pushOverflow(
          block.label,
          block.sourcePath,
          `Protocol block '${block.label}' exceeds maximum character limit (${protocolTextLimit(block.sourcePath)}).`,
        );
      }
    }
    collectProtocolBlockDiagnostics(snapshot.protocols, "", pushDiag, expectedProtocols);
  }

  if (snapshot.stateTag === "Idle" && snapshot.tasks?.length) {
    for (const task of snapshot.tasks) {
      if (task.domainObjects?.length) {
        const extracted = extractContextDiagrams(task.domainObjects);
        if (extracted.overflow) {
          pushOverflow(
            `task:${task.slug}:context`,
            task.slotDir,
            `Task '${task.slug}' context exceeds step budget for diagram rendering.`,
          );
        }
        for (const d of extracted.diagnostics) {
          pushDiag({ ...d, scope: `task:${task.slug}:context` });
        }
      }
      if (task.protocols?.length) {
        collectProtocolBlockDiagnostics(
          task.protocols,
          `task:${task.slug}:`,
          pushDiag,
          expectedProtocols,
        );
      }
    }
  }

  for (const d of diagnostics) {
    if (improvements.length >= MAX_REPORT_IMPROVEMENTS) {
      break;
    }
    improvements.push({
      code: d.code,
      severity: d.severity,
      scope: d.scope ?? "protocol",
      target: d.state ? `${d.node}.${d.state}` : d.node,
      issue: d.message,
      action: remediationForDiagnostic(d),
    });
  }

  const coverage = evaluateProtocolCoverage(
    expectedProtocols,
    snapshot.observedTraces,
    improvements,
  );

  const health = summarizeDiagnosticsHealth(diagnostics);
  const uncoveredWarn = coverage && coverage.uncoveredCount > 0 ? coverage.uncoveredCount : 0;
  const overflowWarn = improvements.filter((i) => i.code === "diagram-overflow").length;
  const warningCount = health.warnings + uncoveredWarn + overflowWarn;
  const errorCount = health.errors;
  let status: DiagramHealthStatus = "healthy";
  if (errorCount > 0) {
    status = "errors";
  } else if (warningCount > 0) {
    status = "warnings";
  }

  return {
    schemaVersion: 1,
    evaluatedAtSequence: snapshot.sequence,
    ...(snapshot.slotDir ? { slotDir: snapshot.slotDir } : {}),
    status,
    hasWarnings: warningCount > 0,
    hasErrors: errorCount > 0,
    errorCount,
    warningCount,
    elkLayoutCount: Object.keys(snapshot.precomputedLayouts ?? {}).length,
    ...(coverage ? { coverage } : {}),
    diagnostics,
    improvements,
  };
}
