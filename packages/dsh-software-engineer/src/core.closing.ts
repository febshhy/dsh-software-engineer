import { parseDocumentJson, parseResultBlock } from "./core.documents.js";
import { validateMarkdownProtocolBlocks } from "./core.trace.js";
import {
  type ContentBlock,
  err,
  type GateName,
  isRecord,
  ok,
  type Result,
  VALID_GATES,
  type WorkerRole,
} from "./core.types.js";

export interface ClosingResult {
  readonly status?: "done" | "evolved" | "failed";
  readonly contentVerdict?: string;
  readonly outputFile?: string;
  readonly summary?: string;
  readonly verdict: "PASS" | "FAIL";
}

export const GATE_METRICS: Readonly<Record<GateName, readonly string[]>> = {
  GATE_BEH: [
    "TEST_PASSED",
    "TEST_FAILED",
    "TEST_IGNORED",
    "REGRESSIONS",
    "LINT_WARNS",
    "RACE_DETECTED",
    "DEAD_COMMENTS",
    "LINT_SUPPRESSIONS",
  ],
  GATE_PERF: [
    "SIZE_BEFORE",
    "SIZE_AFTER",
    "SIZE_DELTA",
    "PEAK_RSS",
    "COMPILE_TIME",
    "BENCH_PASS_FAIL",
  ],
  GATE_RUN: [
    "HELP_EXIT_CODE",
    "STARTUP_MS",
    "STARTUP_RSS_KB",
    "LOG_LINES_SAMPLE",
    "BAD_ARG_OUTPUT",
    "SHUTDOWN_EXIT",
    "UI_SMOKE",
  ],
  GATE_SEC: [
    "FUZZ_CRASHES",
    "AUDIT_VULNS",
    "UNSAFE_BLOCKS",
    "STUB_MARKERS",
    "NEW_DEPS",
    "SECRET_HITS",
  ],
  GATE_DOCS: ["DOCS_DIFF_STAT", "FILE_SIZES", "LEAKAGE_HITS"],
};

const ALLOWED_NON_GATE_VERDICTS: ReadonlySet<string> = new Set([
  "PASS",
  "PROVED",
  "UNVERIFIED",
  "COUNTEREXAMPLE",
]);

const NUMERIC_METRIC_KEYS: readonly string[] = [
  "TEST_PASSED",
  "TEST_FAILED",
  "TEST_IGNORED",
  "REGRESSIONS",
  "LINT_WARNS",
  "RACE_DETECTED",
  "DEAD_COMMENTS",
  "LINT_SUPPRESSIONS",
  "SIZE_BEFORE",
  "SIZE_AFTER",
  "SIZE_DELTA",
  "PEAK_RSS",
  "COMPILE_TIME",
  "HELP_EXIT_CODE",
  "STARTUP_MS",
  "STARTUP_RSS_KB",
  "SHUTDOWN_EXIT",
  "FUZZ_CRASHES",
  "AUDIT_VULNS",
  "UNSAFE_BLOCKS",
  "STUB_MARKERS",
  "SECRET_HITS",
  "LEAKAGE_HITS",
];

const ZERO_REQUIRED_METRIC_KEYS: readonly string[] = [
  "TEST_FAILED",
  "REGRESSIONS",
  "LINT_WARNS",
  "RACE_DETECTED",
  "DEAD_COMMENTS",
  "LINT_SUPPRESSIONS",
  "FUZZ_CRASHES",
  "AUDIT_VULNS",
  "STUB_MARKERS",
  "SECRET_HITS",
  "LEAKAGE_HITS",
  "HELP_EXIT_CODE",
  "SHUTDOWN_EXIT",
];

const MEASURED_TEXT_KEYS: readonly string[] = [
  "DOCS_DIFF_STAT",
  "BAD_ARG_OUTPUT",
  "BENCH_PASS_FAIL",
];

const MEASURED_LIST_KEYS: readonly string[] = ["LOG_LINES_SAMPLE", "NEW_DEPS"];

const PLACEHOLDER_PATTERN = /placeholder|<[^>]*>|^n\/?a$|not (?:run|measured)|unknown/i;

function isMeasuredText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0 && !PLACEHOLDER_PATTERN.test(value);
}

function isValidObservePayload(
  observe: unknown,
  requiredMetrics: readonly string[],
): observe is Record<string, unknown> {
  if (!isRecord(observe)) {
    return false;
  }
  if (observe.incomplete === true || observe.clipped === true) {
    return false;
  }
  const exits = observe.exitStatuses;
  if (!Array.isArray(exits) || exits.length === 0 || exits.length > 64) {
    return false;
  }
  if (exits.some((code) => code !== 0)) {
    return false;
  }
  if (requiredMetrics.some((key) => !Object.hasOwn(observe, key))) {
    return false;
  }
  if (observe.diagnostics !== undefined) {
    const diag = observe.diagnostics;
    if (!Array.isArray(diag) || diag.length > 20) {
      return false;
    }
    if (diag.some((line) => typeof line !== "string" || line.includes("\n"))) {
      return false;
    }
  }
  return true;
}

export function parseClosingResult(
  stopReason: string,
  lastAssistantMessage: readonly ContentBlock[] | undefined,
  role: WorkerRole,
): ClosingResult {
  const failed: ClosingResult = { verdict: "FAIL" };
  if (stopReason !== "completed") {
    return failed;
  }
  const closing = (lastAssistantMessage ?? [])
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n");
  const block = parseResultBlock(closing);
  if (!block) {
    return failed;
  }
  const { status, fields } = block;
  const contentVerdict = fields.VERDICT;
  const outputFile = fields.OUTPUT_FILE?.trim() || undefined;
  const rawSummary = (fields.SUMMARY?.trim() || fields.TRACE?.trim() || "").replace(/\s+/g, " ");
  const summary = rawSummary ? rawSummary.slice(0, 240) : undefined;
  const parsed: ClosingResult = {
    status,
    ...(contentVerdict ? { contentVerdict } : {}),
    ...(outputFile ? { outputFile } : {}),
    ...(summary ? { summary } : {}),
    verdict: "FAIL",
  };
  if (status === "failed") {
    return parsed;
  }

  if (Object.values(fields).some((val) => ARTIFACT_PLACEHOLDER_PATTERN.test(val))) {
    return parsed;
  }

  if (status === "evolved" && (role !== "W0.Ci" || !fields.EVOLVED_TOPIC?.trim())) {
    return parsed;
  }

  if (!VALID_GATES.has(role)) {
    if (role === "W1.DESIGN_CORE" && fields.INVARIANT_COUNT !== undefined) {
      const count = parseNonNegativeInt(fields.INVARIANT_COUNT);
      if (count === null || count < 3 || count > 12) {
        return parsed;
      }
    }
    if (role === "W2.APP_DESIGN") {
      if (!isEmptyJsonArray(fields.FR_UNCOVERED)) {
        return parsed;
      }
    }
    if (role === "W2.HARNESS" && fields.COMPILE_EXIT_STATUS?.trim() !== "0") {
      return parsed;
    }
    if (role === "W3.Pi" && contentVerdict === "PASS" && fields.BLOCKER_COUNT !== undefined) {
      if (parseNonNegativeInt(fields.BLOCKER_COUNT) !== 0) {
        return parsed;
      }
    }
    if (role === "W3.REVIEW" && contentVerdict === "PASS") {
      for (const key of ["COUNTEREXAMPLE_COUNT", "BLOCKER_COUNT", "GAP_COUNT"] as const) {
        if (fields[key] !== undefined && parseNonNegativeInt(fields[key]) !== 0) {
          return parsed;
        }
      }
    }
    if (role === "W4.IMPL_PROMPT") {
      if (fields.FR_UNCOVERED !== undefined && !isEmptyJsonArray(fields.FR_UNCOVERED)) {
        return parsed;
      }
      if (fields.UNIT_COUNT !== undefined) {
        const units = parseNonNegativeInt(fields.UNIT_COUNT);
        if (units === null || units < 1) {
          return parsed;
        }
      }
    }
    const verdictOk =
      contentVerdict === undefined
      || ALLOWED_NON_GATE_VERDICTS.has(contentVerdict)
      || (role === "W3.Pi" && contentVerdict === "FAIL");
    return {
      ...parsed,
      verdict: verdictOk ? "PASS" : "FAIL",
    };
  }

  if (
    status !== "done"
    || contentVerdict !== "PASS"
    || !fields.OBSERVE
    || !block.observeBeforeVerdict
  ) {
    return parsed;
  }
  const decoded = parseDocumentJson(fields.OBSERVE);
  if (!decoded.ok) {
    return parsed;
  }
  const observe = decoded.value;

  const requiredMetrics = GATE_METRICS[role as GateName];
  if (!isValidObservePayload(observe, requiredMetrics)) {
    return parsed;
  }

  if (
    NUMERIC_METRIC_KEYS.some(
      (key) =>
        Object.hasOwn(observe, key)
        && (typeof observe[key] !== "number"
          || !Number.isFinite(observe[key])
          || (key !== "SIZE_DELTA" && (observe[key] as number) < 0)),
    )
  ) {
    return parsed;
  }

  if (
    MEASURED_TEXT_KEYS.some((key) => Object.hasOwn(observe, key) && !isMeasuredText(observe[key]))
  ) {
    return parsed;
  }

  if (Object.hasOwn(observe, "BENCH_PASS_FAIL") && observe.BENCH_PASS_FAIL !== "PASS") {
    return parsed;
  }

  if (
    Object.hasOwn(observe, "UI_SMOKE")
    && observe.UI_SMOKE !== true
    && (!isMeasuredText(observe.UI_SMOKE) || /fail|skip|incomplete/i.test(String(observe.UI_SMOKE)))
  ) {
    return parsed;
  }

  for (const key of MEASURED_LIST_KEYS) {
    if (
      Object.hasOwn(observe, key)
      && (!Array.isArray(observe[key]) || !(observe[key] as unknown[]).every(isMeasuredText))
    ) {
      return parsed;
    }
  }

  if (
    Object.hasOwn(observe, "FILE_SIZES")
    && (!isRecord(observe.FILE_SIZES)
      || Object.keys(observe.FILE_SIZES).length === 0
      || Object.values(observe.FILE_SIZES).some(
        (size) => typeof size !== "number" || !Number.isFinite(size) || size < 0,
      ))
  ) {
    return parsed;
  }

  if (role === "GATE_BEH" && (observe.TEST_PASSED as number) < 1) {
    return parsed;
  }

  if (ZERO_REQUIRED_METRIC_KEYS.some((key) => Object.hasOwn(observe, key) && observe[key] !== 0)) {
    return parsed;
  }

  return { ...parsed, verdict: "PASS" };
}

const ARTIFACT_PLACEHOLDER_PATTERN = /\b(?:TBD|SPEC_NEEDED)\b/i;
const ARTIFACT_VERDICT_LINE = /^##\s+Verdict\s*:\s*([A-Z_]+)/m;

function parseNonNegativeInt(raw: string | undefined): number | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

function isEmptyJsonArray(raw: string | undefined): boolean {
  if (raw === undefined) {
    return false;
  }
  const parsed = parseDocumentJson(raw);
  return parsed.ok && Array.isArray(parsed.value) && parsed.value.length === 0;
}

export const ROLE_ARTIFACT_MARKERS: Readonly<Partial<Record<WorkerRole, readonly string[]>>> = {
  "W0.RCi": ["## Verdict:"],
  "W0.RSi": ["## Findings"],
  "W1.DESIGN_CORE": ["## Invariants"],
  "W2.APP_DESIGN": ["## §Domain Model", "## §Message Protocol", "## §Error Topology"],
  "W2.Si": ["## Job", "## Surfaces", "## Flow Graph"],
  "W2.FVi": ["## Verdict:"],
  "W3.AFVi": ["## Verdict:"],
  "W3.Pi": ["## Verdict:", "## Findings", "## Summary"],
  "W3.REVIEW": ["## Verdict:"],
};

const PROTOCOL_DESIGN_ROLES: ReadonlySet<WorkerRole> = new Set([
  "W1.DESIGN_CORE",
  "W2.APP_DESIGN",
  "W2.Si",
]);

function stripMarkdownCodeFences(content: string): string {
  const out: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  for (const line of content.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (fenceChar !== null) {
      const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const open = /^[ \t]*(`{3,}|~{3,})([^\n]*)$/.exec(line);
    if (open) {
      const marker = open[1]!;
      const char = marker[0] as "`" | "~";
      const info = open[2] ?? "";
      const isBacktickWithInfoTick = char === "`" && info.includes("`");
      if (!isBacktickWithInfoTick) {
        fenceChar = char;
        fenceLen = marker.length;
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

export function validateRoleArtifact(
  role: WorkerRole,
  content: string,
  expectedVerdict?: string,
): Result<void, string> {
  if (!content.trim()) {
    return err(`Artifact for '${role}' is empty.`);
  }
  if (ARTIFACT_PLACEHOLDER_PATTERN.test(content)) {
    return err(`Artifact for '${role}' contains forbidden placeholder token (TBD or SPEC_NEEDED).`);
  }
  const prose = stripMarkdownCodeFences(content);
  const required = ROLE_ARTIFACT_MARKERS[role];
  if (required) {
    for (const marker of required) {
      if (!prose.includes(marker)) {
        return err(`Artifact for '${role}' is missing required section heading '${marker}'.`);
      }
    }
  }
  if (PROTOCOL_DESIGN_ROLES.has(role)) {
    const protocolCheck = validateMarkdownProtocolBlocks(role, content);
    if (!protocolCheck.ok) {
      return protocolCheck;
    }
  }
  if (expectedVerdict) {
    const match = ARTIFACT_VERDICT_LINE.exec(prose);
    if (match && match[1] !== expectedVerdict) {
      return err(
        `Artifact verdict '${match[1]}' for '${role}' contradicts closing RESULT verdict '${expectedVerdict}'.`,
      );
    }
  }
  return ok(undefined);
}
