import path from "node:path";
import { stripBlankEdgeLines } from "./core.protocol.js";
import { parseTrace } from "./core.trace.js";
import {
  assertNever,
  DEFAULT_MAX_OPENAI_PAYLOAD_BYTES,
  DEFAULT_MIN_WAIT_TIMEOUT_MS,
  DEFAULT_POLL_COOLDOWN_MS,
  MIGRATION_GATES,
  VALID_ROLES,
  type EffortLevel,
  type GuardConfig,
  type GuardDecision,
  type PluginState,
  type PollCheckDetails,
  type RoleRoute,
  type SpawnCheckDetails,
  type ToolCallCheck,
  type WorkerRole,
  type WorkerScopeEntry,
  type WriteScope,
} from "./core.types.js";

// ── Request & Normal-Execution Policy ───────────────────────────────────────

const FORBIDDEN_ROUTE = /(?:^|[-_/:])(fast|ultrafast|priority)(?:$|[-_/:])/i;
const POLICY_CONTAINERS: ReadonlySet<string> = new Set([
  "providerOptions",
  "provider_options",
  "metadata",
  "config",
  "options",
  "extraBody",
  "extra_body",
]);
const NORMAL_TIERS: ReadonlySet<string> = new Set(["default", "standard", "normal"]);
const FORBIDDEN_SPEED_KEYS: ReadonlySet<string> = new Set([
  "fast",
  "fastmode",
  "ultrafast",
  "ultrafastmode",
  "priority",
]);
const TIER_KEYS: ReadonlySet<string> = new Set(["servicetier", "speed", "speedmode", "executionmode"]);

function inspectPolicyRecord(
  record: Readonly<Record<string, unknown>>,
  depth: number,
  nestedPolicy: boolean
): string | undefined {
  if (depth > 6) return "Cannot verify deeply nested execution-mode settings.";
  for (const [key, field] of Object.entries(record)) {
    const normalized = key.replace(/[_-]/g, "").toLowerCase();
    if (FORBIDDEN_SPEED_KEYS.has(normalized) && field !== false && field !== undefined) {
      return "Fast, ultrafast, and priority execution are forbidden.";
    }
    if (TIER_KEYS.has(normalized) && (typeof field !== "string" || !NORMAL_TIERS.has(field))) {
      return "Only explicit normal/default execution tiers are permitted.";
    }
    if (nestedPolicy && normalized === "mode" && typeof field === "string" && /fast|priority/i.test(field)) {
      return "Accelerated provider execution modes are forbidden.";
    }
    if ((POLICY_CONTAINERS.has(key) || (nestedPolicy && typeof field === "object")) && field !== undefined) {
      if (field === null || typeof field !== "object" || Array.isArray(field)) {
        return "Cannot verify provider execution settings.";
      }
      const violation = inspectPolicyRecord(field as Record<string, unknown>, depth + 1, true);
      if (violation) return violation;
    }
  }
  return undefined;
}

export function normalExecutionViolation(selection: unknown): string | undefined {
  if (selection === null || typeof selection !== "object" || Array.isArray(selection)) {
    return "Cannot verify the model execution settings.";
  }
  const value = selection as Readonly<Record<string, unknown>>;
  if (
    typeof value.provider !== "string" ||
    !value.provider ||
    FORBIDDEN_ROUTE.test(value.provider) ||
    typeof value.model !== "string" ||
    !value.model ||
    FORBIDDEN_ROUTE.test(value.model)
  ) {
    return "Normal execution requires an explicit non-fast provider and model route.";
  }
  return inspectPolicyRecord(value, 0, false);
}

export function evaluateRequestPolicy(selection: unknown): GuardDecision {
  const violation = normalExecutionViolation(selection);
  return violation === undefined ? { kind: "allow" } : { kind: "deny", reason: violation };
}

// ── Pure Guard Policy Engine ────────────────────────────────────────────────

export interface PathOraclePort {
  readonly workspaceRoot?: string;
  resolvePhysical(relativeTarget: string): string | null;
  hasSymlinkSegment(relativeTarget: string): boolean;
  statTarget(relativeTarget: string): { readonly isDirectory: boolean; readonly nlink: number } | "missing" | "error";
}

export const NOOP_PATH_ORACLE: PathOraclePort = Object.freeze({
  resolvePhysical(relativeTarget: string): string | null {
    return relativeTarget;
  },
  hasSymlinkSegment(): boolean {
    return false;
  },
  statTarget(): "missing" {
    return "missing";
  },
});

// Applies to raw rendered handoffs, not model tokens or the serialized inbox.
export const OPENAI_HANDOFF_MODELS: ReadonlySet<string> = new Set(["gpt-6.3-astra"]);
export const MAX_WARM_REPAIR_MESSAGE_BYTES = 16_384;

export const CONTEXT_FILE_PATTERN = /^\.wave\/[a-z0-9]+(?:-[a-z0-9]+)*\/\.context$/;

const ENTERPRISE_OOP_SUFFIX =
  /(?:Service|Repository|Controller|Manager|Factory|Helper|Utils?|DTO|DAO|ViewModel|Presenter|Handler|Adapter|Middleware)$/i;

const PROBLEM_HEADING = /^##[ \t]+Problem,[ \t]*Goals[ \t]*&[ \t]*Constraints[ \t]*$/i;
const DOMAINS_HEADING = /^##[ \t]+Domains[ \t]*$/i;
const DOMAIN_SUBHEADING = /^###[ \t]+Domain:[ \t]*(.+?)[ \t]*$/i;
const OBJECT_SUBHEADING = /^####[ \t]+Object:[ \t]*(.+?)[ \t]*$/i;
const FACET_BULLET = /^-[ \t]+(?:\*\*)?(State|States|Behaviou?r|Side[ \t-]?Effects?)(?:\*\*)?[ \t]*:[ \t]*(.*)$/i;

function dedentFenceLines(lines: readonly string[], fenceIndent: string): string {
  if (!fenceIndent) return lines.join("\n");
  return lines.map((line) => (line.startsWith(fenceIndent) ? line.slice(fenceIndent.length) : line)).join("\n");
}

function validateContextProtocolBlock(scopeLabel: string, facet: string, rawBlock: string): string | null {
  const preserved = stripBlankEdgeLines(rawBlock);
  if (!preserved) return null;
  if (/^\s*(?:→|\[)/.test(preserved) || /\[[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+\]/.test(preserved)) {
    const normalized =
      facet === "sideEffects"
        ? preserved.replace(/^(\[[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+\])[ \t]*$/gm, "$1 State: _")
        : preserved;
    const parsedTrace = parseTrace(normalized, "any");
    if (!parsedTrace.ok) {
      return `Invalid .context message-protocol in ${scopeLabel}.${facet} (line ${parsedTrace.error.line}): ${parsedTrace.error.reason}`;
    }
  }
  return null;
}

function validateDomainObjectsSection(lines: readonly string[]): string | null {
  let currentDomain: string | null = null;
  let currentObject: {
    domain: string;
    object: string;
    hasState: boolean;
    hasBehaviour: boolean;
    hasSideEffects: boolean;
  } | null = null;
  let activeFacet: "state" | "behaviour" | "sideEffects" | null = null;
  let inFence = false;
  let fenceIndent = "";
  let fenceLines: string[] = [];

  function finalizeObject(): string | null {
    if (!currentObject) return null;
    const missing: string[] = [];
    if (!currentObject.hasState) missing.push("State");
    if (!currentObject.hasBehaviour) missing.push("Behaviour");
    if (!currentObject.hasSideEffects) missing.push("Side Effects");
    if (missing.length > 0) {
      return `Invalid .context format: Object '${currentObject.domain}.${currentObject.object}' is missing facet(s): ${missing.join(", ")}.`;
    }
    return null;
  }

  for (const line of lines) {
    if (inFence) {
      if (/^[ \t]*```[ \t]*$/.test(line)) {
        if (currentObject && (activeFacet === "behaviour" || activeFacet === "sideEffects")) {
          const err = validateContextProtocolBlock(
            `${currentObject.domain}.${currentObject.object}`,
            activeFacet,
            dedentFenceLines(fenceLines, fenceIndent)
          );
          if (err) return err;
        }
        inFence = false;
        fenceIndent = "";
        fenceLines = [];
      } else {
        fenceLines.push(line);
      }
      continue;
    }

    const fenceOpen = /^([ \t]*)```([^\s`]*)[ \t]*$/.exec(line);
    if (fenceOpen) {
      const lang = (fenceOpen[2] ?? "").toLowerCase();
      if (lang === "mermaid") {
        return "Invalid .context format: forbidden 'mermaid' fence; use plain-text message-protocol (`text` fence).";
      }
      inFence = true;
      fenceIndent = fenceOpen[1] ?? "";
      fenceLines = [];
      continue;
    }

    const domainMatch = DOMAIN_SUBHEADING.exec(line);
    if (domainMatch) {
      const err = finalizeObject();
      if (err) return err;
      currentObject = null;
      activeFacet = null;
      const domainName = domainMatch[1]!.trim();
      if (!domainName) return "Invalid .context format: '### Domain:' must include a domain name.";
      currentDomain = domainName;
      continue;
    }

    const objectMatch = OBJECT_SUBHEADING.exec(line);
    if (objectMatch) {
      const err = finalizeObject();
      if (err) return err;
      if (!currentDomain) {
        return "Invalid .context format: '#### Object:' must appear under a '### Domain: <DomainName>' heading.";
      }
      const objectName = objectMatch[1]!.trim();
      if (!objectName) return "Invalid .context format: '#### Object:' must include an object name.";
      if (ENTERPRISE_OOP_SUFFIX.test(objectName)) {
        return `Invalid .context domain object '${currentDomain}.${objectName}': use real DDD domain concepts, not enterprise OOP/infra wrappers (*Service, *Repository, *Controller, *Manager, *Factory, *DTO).`;
      }
      currentObject = {
        domain: currentDomain,
        object: objectName,
        hasState: false,
        hasBehaviour: false,
        hasSideEffects: false,
      };
      activeFacet = null;
      continue;
    }

    if (currentObject) {
      const facetMatch = FACET_BULLET.exec(line);
      if (facetMatch) {
        const rawFacet = facetMatch[1]!.toLowerCase();
        const inlineValue = facetMatch[2]!.trim();
        if (rawFacet.startsWith("state")) {
          currentObject.hasState = true;
          activeFacet = "state";
          const tokens = inlineValue
            .replace(/`/g, "")
            .split(/[,|]/)
            .map((t) => t.trim());
          if (tokens.some((t) => t === "Before" || t === "After")) {
            return `Invalid .context format: '${currentObject.domain}.${currentObject.object}' State must use concrete domain state names, never generic 'Before' or 'After'.`;
          }
        } else if (rawFacet.startsWith("behav")) {
          currentObject.hasBehaviour = true;
          activeFacet = "behaviour";
          if (inlineValue) {
            const err = validateContextProtocolBlock(
              `${currentObject.domain}.${currentObject.object}`,
              "behaviour",
              inlineValue
            );
            if (err) return err;
          }
        } else {
          currentObject.hasSideEffects = true;
          activeFacet = "sideEffects";
          if (inlineValue) {
            const err = validateContextProtocolBlock(
              `${currentObject.domain}.${currentObject.object}`,
              "sideEffects",
              inlineValue
            );
            if (err) return err;
          }
        }
        continue;
      }

      if ((activeFacet === "behaviour" || activeFacet === "sideEffects") && line.trim()) {
        const itemText = line.trim().replace(/^-\s+/, "");
        const err = validateContextProtocolBlock(
          `${currentObject.domain}.${currentObject.object}`,
          activeFacet,
          itemText
        );
        if (err) return err;
      }
    }
  }

  if (inFence) {
    return "Invalid .context format: unclosed code fence in '## Domains'.";
  }
  return finalizeObject();
}

export function validateContextTemplate(content: string): string | null {
  if (/^[ \t]*```mermaid\b/im.test(content)) {
    return "Invalid .context format: forbidden 'mermaid' fence; use plain-text message-protocol (`text` fence).";
  }

  const lines = content.split(/\r?\n/);
  let section: "header" | "problem" | "domains" | null = "header";
  let seenProblem = false;
  let seenDomains = false;
  const problemLines: string[] = [];
  const domainLines: string[] = [];
  let inFence = false;

  for (const line of lines) {
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      if (section === "problem") problemLines.push(line);
      else if (section === "domains") domainLines.push(line);
      continue;
    }
    if (!inFence && /^##[ \t]+/.test(line)) {
      if (PROBLEM_HEADING.test(line)) {
        if (seenProblem) return "Invalid .context format: duplicate '## Problem, Goals & Constraints' section.";
        seenProblem = true;
        section = "problem";
        continue;
      }
      if (DOMAINS_HEADING.test(line)) {
        if (seenDomains) return "Invalid .context format: duplicate '## Domains' section.";
        seenDomains = true;
        section = "domains";
        continue;
      }
      return `Invalid .context format: unexpected top-level section '${line.trim()}'. Use only '## Problem, Goals & Constraints' and '## Domains'.`;
    }
    if (section === "problem") problemLines.push(line);
    else if (section === "domains") domainLines.push(line);
  }

  if (!seenProblem || !seenDomains) {
    const missing = [
      ...(!seenProblem ? ["## Problem, Goals & Constraints"] : []),
      ...(!seenDomains ? ["## Domains"] : []),
    ];
    return `Invalid .context format: missing required section(s): ${missing.join(", ")}.`;
  }
  if (!problemLines.some((l) => l.trim().length > 0)) {
    return "Invalid .context format: '## Problem, Goals & Constraints' cannot be empty.";
  }

  return validateDomainObjectsSection(domainLines);
}
export const PIPELINE_VERIFICATION_ROLES: ReadonlySet<WorkerRole> = new Set(["W2.FVi", "W2.HARNESS", "W3.AFVi"]);
export const ALLOWED_VERIFICATION_BINARIES: ReadonlySet<string> = new Set([
  "cargo",
  "go",
  "npm",
  "pnpm",
  "npx",
  "yarn",
  "bun",
  "node",
  "tsc",
  "python",
  "python3",
  "pytest",
  "ruff",
  "bend",
  "bend2",
  "bendt",
  "nix",
  "lean",
  "lake",
  "tlc",
  "z3",
  "kani",
  "cbmc",
  "quint",
  "hyperfine",
  "oha",
  "samply",
]);
export const INLINE_EVAL_RUNTIMES: ReadonlySet<string> = new Set(["node", "bun", "python", "python3"]);
export const VERIFICATION_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "run",
  "verify",
  "check",
  "test",
  "typecheck",
  "compile",
  "build",
  "parse",
  "record",
  "scan",
  "outline",
]);
export const READ_ONLY_GIT_VERBS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "diff-tree",
]);

interface ModelEffortBound {
  readonly denyHigh?: string;
  readonly denyLow?: string;
  readonly lockLow?: string;
}

export const MODEL_EFFORT_BOUNDS: Readonly<Record<string, ModelEffortBound>> = {
  "gemini-4-neon": {
    denyHigh: "Cost-per-task cap: never crank gemini-4-neon past 'medium'.",
  },
  "gemini-4-helium": {
    denyHigh: "Cost-per-task cap: never crank gemini-4-helium past 'medium'.",
  },
  "gpt-6-luna": {
    lockLow: "Luna cap: gpt-6-luna is strictly 'low' effort deterministic glue.",
  },
};

export type ActiveState = Extract<PluginState, { tag: "Pipeline" | "Impl" | "Migration" }>;

export function isActive(state: PluginState): state is ActiveState {
  return state.tag === "Pipeline" || state.tag === "Impl" || state.tag === "Migration";
}

export function registeredWorker(state: ActiveState, name: string): WorkerScopeEntry | undefined {
  return Object.hasOwn(state.workerScopes, name) ? state.workerScopes[name] : undefined;
}

export function isAllowedRole(state: ActiveState, role: WorkerRole): boolean {
  switch (state.tag) {
    case "Pipeline":
      return role.startsWith("W");
    case "Impl":
      return role.startsWith("Ui.") || role.startsWith("GATE_");
    case "Migration":
      return MIGRATION_GATES.some((gate) => gate === role);
  }
}

export function isCoordinator(state: ActiveState, call: ToolCallCheck): boolean {
  return call.isCoordinator === true && !registeredWorker(state, call.sessionId);
}

export function underPath(target: string, base: string): boolean {
  return target === base || target.startsWith(`${base}/`);
}

export const ROLE_ROUTE: Readonly<Record<WorkerRole, RoleRoute>> = {
  "W0.Ci": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  "W0.RCi": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  "W0.REFS": { provider: "openai-codex", model: "gpt-6-luna", minEffort: "low", maxEffort: "low" },
  "W0.RSi": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  "W1.DESIGN_CORE": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "medium", maxEffort: "medium" },
  "W2.APP_DESIGN": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "medium", maxEffort: "medium" },
  "W2.FVi": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  "W2.Si": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  "W2.HARNESS": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  "W3.AFVi": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  "W3.Pi": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  "W3.REVIEW": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "medium", maxEffort: "medium" },
  "W4.ADR_WRITER": { provider: "openai-codex", model: "gpt-6-luna", minEffort: "low", maxEffort: "low" },
  "W4.IMPL_PROMPT": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  "Ui.code": { provider: "openai-codex", model: "gpt-6.3-astra", minEffort: "low", maxEffort: "low" },
  "Ui.tests": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  "Ui.repair.code": { provider: "openai-codex", model: "gpt-6.3-astra", minEffort: "low", maxEffort: "high" },
  "Ui.repair.sec": { provider: "agy-acp", model: "gemini-4-helium", minEffort: "medium", maxEffort: "medium" },
  GATE_BEH: { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  GATE_PERF: { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  GATE_RUN: { provider: "openai-codex", model: "gpt-6-luna", minEffort: "low", maxEffort: "low" },
  GATE_SEC: { provider: "agy-acp", model: "gemini-4-helium", minEffort: "low", maxEffort: "low" },
  GATE_DOCS: { provider: "openai-codex", model: "gpt-6-luna", minEffort: "low", maxEffort: "low" },
};

export function routesForRole(role: WorkerRole): readonly [RoleRoute, RoleRoute] {
  const preferred = ROLE_ROUTE[role];
  const { minEffort, maxEffort } = preferred;
  const geminiMaxEffort: EffortLevel = maxEffort === "high" ? "medium" : maxEffort;
  const helium: RoleRoute = { provider: "agy-acp", model: "gemini-4-helium", minEffort, maxEffort: geminiMaxEffort };
  const astra: RoleRoute = { provider: "openai-codex", model: "gpt-6.3-astra", minEffort: "low", maxEffort };
  if (preferred.model === "gpt-6.3-astra" || preferred.model === "gpt-6-luna") {
    return [preferred, helium];
  }
  return [preferred, astra];
}

export function matchRoleRoute(role: WorkerRole, provider: string | undefined, model: string): RoleRoute | undefined {
  return routesForRole(role).find((route) => route.provider === provider && route.model === model);
}

export function denyRoleRoute(role: WorkerRole, provider: string | undefined, model: string): GuardDecision {
  const allowed = routesForRole(role)
    .map((route) => `${route.provider}/${route.model}`)
    .join(", ");
  return {
    kind: "deny",
    reason: `Model route mismatch for '${role}': got '${provider ?? "unknown"}/${model}'; allowed: ${allowed}.`,
  };
}

export function canonicalizeWorkspacePath(raw: string, workspaceRoot?: string): string | null {
  if (raw.includes("\0")) return null;
  const unified = raw.replace(/\\/g, "/").trim();
  if (unified === "") return null;

  if (unified.startsWith("/")) {
    if (!workspaceRoot) return null;
    const rootPosix = path.posix.normalize(workspaceRoot.replace(/\\/g, "/")).replace(/\/+$/, "");
    const targetPosix = path.posix.normalize(unified);
    if (targetPosix === rootPosix) return "";
    if (!targetPosix.startsWith(`${rootPosix}/`)) {
      return null;
    }
    const rel = targetPosix.slice(rootPosix.length + 1).replace(/\/+$/, "");
    if (rel === ".." || rel.startsWith("../")) return null;
    return rel;
  }

  const normalized = path.posix.normalize(unified);
  if (normalized === ".." || normalized.startsWith("../")) {
    return null;
  }
  const stripped = normalized.replace(/\/+$/, "");
  const result = stripped === "." ? "" : stripped;
  if (result.trim() !== result) {
    return null;
  }
  return result;
}

export function matchesScope(target: string, scope: WriteScope): boolean {
  switch (scope.tag) {
    case "ReadOnly":
      return false;
    case "Prefixes":
      return scope.prefixes.some((rawPrefix) => {
        const prefix = canonicalizeWorkspacePath(rawPrefix);
        return prefix !== null && (target === prefix || target.startsWith(`${prefix}/`));
      });
    default:
      return assertNever(scope);
  }
}

export function implUnitComplete(state: Extract<PluginState, { tag: "Impl" }>): boolean {
  return (
    state.unitOutcome.tag === "Skipped" ||
    (state.unitOutcome.tag === "Committed" && state.requiredGates.every((gate) => state.passedGates.includes(gate)))
  );
}

export function isReservedWorkflowPath(target: string): boolean {
  return underPath(target, ".wave/.dsh-workflows");
}

export function terminalSlot(state: Extract<PluginState, { tag: "Impl" | "Migration" }>): string | null {
  const complete =
    state.tag === "Impl"
      ? implUnitComplete(state) && state.continuation === "Final"
      : state.commitStatus === "Committed" && MIGRATION_GATES.every((gate) => state.passedGates.includes(gate));
  if (!complete || Object.keys(state.workerScopes).length > 0) return null;
  const slot = canonicalizeWorkspacePath(state.slotDir);
  return slot && /^\.wave\/[A-Za-z0-9_.-]+$/.test(slot) && !isReservedWorkflowPath(slot) ? slot : null;
}

export function mayEscalate(state: ActiveState, role: WorkerRole): boolean {
  if (state.tag === "Migration" || (state.consecutiveFailureCount ?? 0) < 2 || !state.lastErrorSig) {
    return false;
  }
  if (state.tag === "Pipeline") return state.lastErrorSig.startsWith(`${role}:`);
  if (!state.lastFailedGate) return false;
  if (role === "Ui.repair.sec") return state.lastFailedGate === "GATE_SEC";
  if (role === "Ui.repair.code") return state.lastFailedGate !== "GATE_SEC";
  return role === state.lastFailedGate;
}

export function extractRoleFromPrompt(prompt: string | undefined): WorkerRole | null {
  if (!prompt) return null;
  const candidates = prompt.split(/\r?\n/).filter((line) => /^[ \t]*ROLE\b/i.test(line));
  if (candidates.length !== 1) return null;
  const role = /^[ \t]*ROLE[ \t]*:[ \t]*([A-Za-z0-9_.]+)[ \t]*$/.exec(candidates[0] ?? "")?.[1];
  return role && VALID_ROLES.has(role) ? (role as WorkerRole) : null;
}

export function parseEffort(raw: string | undefined): EffortLevel | null {
  switch (raw) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return raw;
    default:
      return null;
  }
}

export function normalizeEffort(raw: string | undefined): EffortLevel {
  return parseEffort(raw) ?? "medium";
}

export function evaluateEffortForRoute(
  state: ActiveState,
  role: WorkerRole,
  route: RoleRoute,
  effort: EffortLevel
): GuardDecision {
  if (effort === "xhigh" || effort === "max") {
    return {
      kind: "deny",
      reason: `Effort cap: '${effort}' is banned in automated runs for '${role}'.`,
    };
  }
  if (route.minEffort === "medium" && effort === "low") {
    return {
      kind: "deny",
      reason: `Effort floor: '${role}' (${route.model}) cannot drop below 'medium'.`,
    };
  }
  if (route.maxEffort === "low" && effort !== "low") {
    return {
      kind: "deny",
      reason: `Effort ceiling: '${role}' (${route.model}) is locked to 'low'.`,
    };
  }
  if (route.maxEffort === "medium" && effort === "high") {
    return {
      kind: "deny",
      reason: `Effort ceiling: '${role}' (${route.model}) cannot exceed 'medium'.`,
    };
  }
  if (effort === "high" && !mayEscalate(state, role)) {
    return {
      kind: "deny",
      reason:
        "Escalation rule: start on 'medium'; escalate to 'high' only after 2 consecutive verification failures on the same signature.",
    };
  }
  return { kind: "allow" };
}

export function referencesWavePath(text: string): boolean {
  return /(^|[^A-Za-z0-9_.-])\.wave(?=$|[^A-Za-z0-9_.-])/.test(text);
}

export function evaluateSpawn(state: ActiveState, spawn: SpawnCheckDetails, config?: GuardConfig): GuardDecision {
  if (spawn.toolName === "subagent_fork") {
    return {
      kind: "deny",
      reason:
        "Delegation guard: subagent_fork is forbidden during active waves (inherits parent model/context); spawn a locked-model worker via subagent with explicit provider, model, and reasoning_effort.",
    };
  }

  if (!spawn.provider || !spawn.model || !spawn.reasoningEffort) {
    return {
      kind: "deny",
      reason:
        "Model enforcement: subagent calls during active waves MUST specify explicit provider, model, and reasoning_effort (prevents silent fallback to the main agent's model).",
    };
  }

  const role = spawn.subagentName ? registeredWorker(state, spawn.subagentName)?.role : undefined;
  if (!role || !isAllowedRole(state, role)) {
    return {
      kind: "deny",
      reason: `Role enforcement: subagent name must exactly match a registered ${state.tag} worker scope.`,
    };
  }
  const promptRole = extractRoleFromPrompt(spawn.prompt);
  if (promptRole !== role) {
    return {
      kind: "deny",
      reason: `Role enforcement: prompt must contain exactly one valid ROLE header matching '${role}' for '${spawn.subagentName}'.`,
    };
  }

  const route = matchRoleRoute(role, spawn.provider, spawn.model);
  if (!route) return denyRoleRoute(role, spawn.provider, spawn.model);

  const effort = parseEffort(spawn.reasoningEffort);
  if (effort === null) {
    return { kind: "deny", reason: `Unsupported reasoning_effort '${spawn.reasoningEffort}' for '${role}'.` };
  }
  const effortDecision = evaluateEffortForRoute(state, role, route, effort);
  if (effortDecision.kind === "deny") {
    return effortDecision;
  }

  const maxBytes = config?.maxOpenAiPayloadBytes ?? DEFAULT_MAX_OPENAI_PAYLOAD_BYTES;
  if (OPENAI_HANDOFF_MODELS.has(spawn.model) && spawn.prompt) {
    const bytes = Buffer.byteLength(spawn.prompt, "utf-8");
    if (bytes > maxBytes) {
      return {
        kind: "deny",
        reason: `Worker handoff (${bytes} UTF-8 bytes) exceeds ${maxBytes} bytes for ${spawn.model}; split scope.`,
      };
    }
  }

  if (state.tag === "Impl" && spawn.prompt && referencesWavePath(spawn.prompt)) {
    return {
      kind: "deny",
      reason: "Context firewall: subagent prompts in W5 Impl Mode cannot reference .wave/ paths.",
    };
  }

  return { kind: "allow" };
}

export function evaluatePoll(poll: PollCheckDetails, config?: GuardConfig): GuardDecision {
  const cooldownMs = config?.pollCooldownMs ?? DEFAULT_POLL_COOLDOWN_MS;
  const minWaitMs = config?.minWaitTimeoutMs ?? DEFAULT_MIN_WAIT_TIMEOUT_MS;

  if (poll.toolName === "wait_agent") {
    if (minWaitMs > 0 && poll.timeoutMs !== undefined && poll.timeoutMs < minWaitMs) {
      return {
        kind: "deny",
        reason: `Quick-poll guard: wait_agent timeout_ms (${poll.timeoutMs}ms) is below minimum ${minWaitMs}ms; end your turn or use a longer timeout instead of tight polling.`,
      };
    }
  }

  if (poll.toolName === "job_output") {
    if (minWaitMs > 0 && poll.wait === true && poll.timeoutMs !== undefined && poll.timeoutMs < minWaitMs) {
      return {
        kind: "deny",
        reason: `Quick-poll guard: job_output(wait=true) timeout_ms (${poll.timeoutMs}ms) is below minimum ${minWaitMs}ms; wait for the completion notification instead of tight polling.`,
      };
    }
  }

  if (cooldownMs > 0 && poll.elapsedSinceLastMs !== undefined && poll.elapsedSinceLastMs < cooldownMs) {
    return {
      kind: "deny",
      reason: `Quick-poll guard: repeated '${poll.toolName}' within ${cooldownMs}ms cooldown (${poll.elapsedSinceLastMs}ms elapsed); stop polling and end your turn to receive DSH completion notifications automatically.`,
    };
  }

  return { kind: "allow" };
}

const CONFORMANCE_SUBDIR_PATTERN = /(?:^|\/)tests\/conformance(?:\/|$)/i;
const CONTRACT_TEST_PATTERN = /(?:^|\/)tests\/contract(?:\/|$)|(?:^|\/)tests\/[^/]+\.contract(?:\.[^/]+)+$/i;
const CONFORMANCE_FILE_PATTERN = /(?:^|\/)tests\/[^/]+\.conformance(?:\.[^/]+)+$/i;
const CONFORMANCE_MISCLASSIFIED_NAME =
  /(?:^|\/)tests\/[^/]*?(?:pbt|fuzz|proptest|hypothesis|kani|lean|fv)[^/]*\.conformance(?:\.[^/]+)+$/i;
const CONFORMANCE_NON_SPEC_ENGINE =
  /\b(?:fast-check|fc\.(?:property|assert|sample)|assertProperty|checkProperty|assertStateMachine|proptest!|hypothesis\.given|libfuzzer|kani::)\b/;

export function evaluateConformanceWritePolicy(targetPath: string, content?: string): GuardDecision {
  const canonical = canonicalizeWorkspacePath(targetPath);
  if (!canonical) return { kind: "allow" };
  if (CONTRACT_TEST_PATTERN.test(canonical)) {
    return {
      kind: "deny",
      reason:
        "Contract-test anti-pattern guard: fold interface/schema checks into tests/<domain>.conformance.test.<ext> instead of *.contract.* or tests/contract/.",
    };
  }
  if (CONFORMANCE_SUBDIR_PATTERN.test(canonical)) {
    return {
      kind: "deny",
      reason:
        "Flat tests/ layout required: write dot-separated files like tests/<domain>.conformance.test.<ext> instead of tests/conformance/.",
    };
  }
  if (CONFORMANCE_MISCLASSIFIED_NAME.test(canonical)) {
    return {
      kind: "deny",
      reason:
        "Conformance purity guard: do not place PBT, fuzz, or FV suites inside *.conformance.* files; keep conformance strictly black-box spec/contract tests.",
    };
  }
  if (CONFORMANCE_FILE_PATTERN.test(canonical) && content && CONFORMANCE_NON_SPEC_ENGINE.test(content)) {
    return {
      kind: "deny",
      reason:
        "Conformance purity guard: *.conformance.* files must test deterministic black-box spec/contract behavior without PBT, fuzz, or FV engines.",
    };
  }
  return { kind: "allow" };
}
