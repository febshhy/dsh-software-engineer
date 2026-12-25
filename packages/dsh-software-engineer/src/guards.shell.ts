import { cleanupTarget } from "./core.config.js";
import { parseLiteralCommand } from "./guards.literal.js";
import {
  HANDOFF_FILE_PATTERN,
  MIGRATION_GATES,
  STRICT_KEBAB_SLOT_PATTERN,
  type GuardConfig,
  type GuardDecision,
  type PluginState,
  type ToolCallCheck,
  type WorkerRole,
  type WriteScope,
} from "./core.types.js";
import {
  ALLOWED_VERIFICATION_BINARIES,
  INLINE_EVAL_RUNTIMES,
  VERIFICATION_SUBCOMMANDS,
  isActive,
  isAllowedRole,
  NOOP_PATH_ORACLE,
  referencesWavePath,
  canonicalizeWorkspacePath,
  isCoordinator,
  isReservedWorkflowPath,
  matchesScope,
  PIPELINE_VERIFICATION_ROLES,
  READ_ONLY_GIT_VERBS,
  registeredWorker,
  terminalSlot,
  underPath,
  type ActiveState,
  type PathOraclePort,
} from "./guards.routes.js";

function shellLiteralText(text: string): string {
  return text.replace(/\\\r?\n/g, "").replace(/["'\\]/g, "");
}

function referencesReservedShellPath(command: string, workdir: string, oracle: PathOraclePort): boolean {
  const normalizedWorkdir = canonicalizeWorkspacePath(workdir || ".", oracle.workspaceRoot);
  const text = shellLiteralText(command);
  const realWorkdir = normalizedWorkdir === null ? null : oracle.resolvePhysical(normalizedWorkdir);
  if ([normalizedWorkdir, realWorkdir].some((dir) => dir !== null && isReservedWorkflowPath(dir))) {
    return true;
  }
  if (/(?:^|[^\w.-])\.wave\/+\.dsh-workflows(?:$|[^\w.-])/.test(text)) return true;
  if (/(?:^|[^\w.-])\.wave(?:\/[^\s|;&<>/]+)*\/\.(?:state\.graph|plugin-state\.json)(?:$|[^\w.-])/.test(text)) {
    return true;
  }
  if (/(?:^|[^\w.-])(?:\.wav[?*\[{]|\.wa\{|\.w\{|\.[?*\[{]ave)/.test(text)) {
    return true;
  }
  if (
    normalizedWorkdir &&
    underPath(normalizedWorkdir, ".wave") &&
    /(?:^|[^\w.-])\.(?:dsh-workflows|state\.graph|plugin-state\.json)(?:$|[^\w.-])/.test(text)
  ) {
    return true;
  }

  const mutates = /(?:^|[^\w.-])(?:rm|mv|cp|unlink|rmdir|truncate|tee|ln|chmod|chown)\b|(?:^|[\s\d&])>{1,2}(?!=)/.test(
    text
  );
  if (!mutates) return false;
  if (/(?:^|[^\w.-])\.wave\/?(?=$|[\s|;&<>])|(?:^|[^\w.-])\.wave\/[^\s|;&<>]*[?*\[{]/.test(text)) {
    return true;
  }
  return text.split(/[ \t\r\n|;&<>]+/).some((operand) => {
    if (!operand || operand.startsWith("-")) return false;
    const candidate = operand.startsWith("/") || !normalizedWorkdir ? operand : `${normalizedWorkdir}/${operand}`;
    const target = canonicalizeWorkspacePath(candidate, oracle.workspaceRoot);
    const real = target === null ? null : oracle.resolvePhysical(target);
    return [target, real].some((c) => c !== null && (c === ".wave" || isReservedWorkflowPath(c)));
  });
}

export function evaluateReservedToolMutationPure(
  call: ToolCallCheck,
  oracle: PathOraclePort = NOOP_PATH_ORACLE
): GuardDecision {
  let reserved = false;
  if (call.operation === "exec") {
    reserved = referencesReservedShellPath(call.command ?? "", call.targetPath, oracle);
  } else if (call.operation === "write" || call.operation === "delete") {
    const target = canonicalizeWorkspacePath(call.targetPath, oracle.workspaceRoot);
    const real = target === null ? null : oracle.resolvePhysical(target);
    reserved = [target, real].some(
      (candidate) =>
        candidate !== null &&
        (isReservedWorkflowPath(candidate) ||
          (call.operation === "delete" && (candidate === "" || candidate === ".wave")))
    );
  }
  return reserved
    ? { kind: "deny", reason: "Workflow metadata guard: the run journal is plugin-owned." }
    : { kind: "allow" };
}

export function exactShellPath(raw: string, oracle: PathOraclePort): string | null {
  const local = raw.startsWith("./") ? raw.slice(2) : raw;
  if (!local || local.startsWith("-") || /[\\:*?\[\]{}$`<>|;&\u0000-\u001f]/.test(local) || local.trim() !== local) {
    return null;
  }
  if (local.split("/").some((segment) => segment === "." || segment === ".." || segment.trim() !== segment)) {
    return null;
  }
  const target = canonicalizeWorkspacePath(local, oracle.workspaceRoot);
  if (!target || isReservedWorkflowPath(target) || underPath(target, ".git")) return null;
  if (oracle.hasSymlinkSegment(target)) return null;
  return target;
}

function withoutOptionSeparator(words: string[]): string[] {
  return words[0] === "--" ? words.slice(1) : words;
}

export function migrationAllows(
  state: Extract<ActiveState, { tag: "Migration" }>,
  target: string,
  operation: "write" | "delete"
): boolean {
  const prefixes = operation === "write" ? state.allowedTargets : state.targetsToDelete;
  return prefixes.some((value) => {
    const prefix = canonicalizeWorkspacePath(value);
    return !!prefix && underPath(target, prefix);
  });
}

function allowMigrationCommand(
  state: Extract<ActiveState, { tag: "Migration" }>,
  words: readonly string[],
  oracle: PathOraclePort
): boolean {
  const [program, ...args] = words;
  if (program === "cp" || program === "mv") {
    const noTargetDirectory = args[0] === "-T";
    const operands = withoutOptionSeparator(noTargetDirectory ? args.slice(1) : args);
    if (operands.length !== 2) return false;
    const source = exactShellPath(operands[0]!, oracle);
    const destination = exactShellPath(operands[1]!, oracle);
    if (
      !source ||
      !destination ||
      source === destination ||
      underPath(source, ".wave") ||
      underPath(destination, ".wave") ||
      !migrationAllows(state, destination, "write") ||
      (program === "mv" && !migrationAllows(state, source, "delete"))
    ) {
      return false;
    }
    if (oracle.workspaceRoot) {
      const stat = oracle.statTarget(destination);
      if (stat === "error") return false;
      if (stat !== "missing") {
        if (
          (!noTargetDirectory && stat.isDirectory) ||
          (!stat.isDirectory && stat.nlink > 1) ||
          /^adr\/ADR-.*\.md$/.test(destination)
        ) {
          return false;
        }
      }
    }
    return true;
  }
  if (program === "rm" || program === "mkdir") {
    const argsWithoutFlag =
      (program === "rm" && args[0] === "-f") || (program === "mkdir" && args[0] === "-p") ? args.slice(1) : args;
    const operands = withoutOptionSeparator(argsWithoutFlag);
    return (
      operands.length > 0 &&
      operands.every((raw) => {
        const target = exactShellPath(raw, oracle);
        return (
          !!target &&
          !underPath(target, ".wave") &&
          migrationAllows(state, target, program === "rm" ? "delete" : "write")
        );
      })
    );
  }
  return false;
}

function readOnlyCoordinatorCommand(words: readonly string[]): boolean {
  const [program, verb, ...args] = words;
  if (program === "git") {
    return (
      verb !== undefined &&
      READ_ONLY_GIT_VERBS.has(verb) &&
      args.every((arg) => !/^--(?:ext-diff|textconv|output|paginate|exec)(?:$|=)/.test(arg))
    );
  }
  return (program === "pwd" && !verb) || (program === "true" && !verb);
}

type MigrationProbeHandler = (verb: string | undefined, third: string | undefined, words: readonly string[]) => boolean;

const MIGRATION_PROBE_HANDLERS: Readonly<Record<string, MigrationProbeHandler>> = {
  cargo: (verb) => verb === "test" || verb === "audit" || verb === "clippy",
  go: (verb) => verb === "test" || verb === "vet",
  npm: (verb) => verb === "test" || verb === "audit",
  pnpm: (verb) => verb === "test" || verb === "audit",
  npx: (verb, _third, words) => verb === "tsc" && words.includes("--noEmit"),
  tsc: (_verb, _third, words) => words.includes("--noEmit"),
  python: (verb, third) => verb === "-m" && third === "pytest",
  python3: (verb, third) => verb === "-m" && third === "pytest",
  ruff: (verb) => verb === "check",
  pytest: () => true,
  "pip-audit": () => true,
  govulncheck: () => true,
  grep: () => true,
};

const MUTATING_GIT_SUBCOMMANDS = new Set([
  "add",
  "commit",
  "reset",
  "restore",
  "checkout",
  "switch",
  "merge",
  "rebase",
  "stash",
  "clean",
  "apply",
  "am",
  "cherry-pick",
  "revert",
  "update-index",
  "update-ref",
  "read-tree",
]);

function hasMutatingGitSubcommand(scrubbed: string, words: readonly string[] | null): boolean {
  if (words?.[0] === "git" && readOnlyCoordinatorCommand(words)) return false;
  for (const seg of scrubbed.split(/[\n;|&]+/)) {
    const tokens = seg.trim().split(/\s+/);
    const gitIdx = tokens.findIndex((t) => t === "git" || t.endsWith("/git"));
    if (gitIdx < 0) continue;
    for (let i = gitIdx + 1; i < tokens.length; i++) {
      if (MUTATING_GIT_SUBCOMMANDS.has(tokens[i]!)) return true;
    }
  }
  return false;
}

const STDERR_REDIRECT_PATTERN = /\b2>(?:&1|\/dev\/null)(?=$|[\s|;&])/g;
const GENERIC_SHELL_MUTATION_PATTERN =
  /(?:^|[^\w.-])(?:rm|mv|cp|touch|mkdir|rmdir|unlink|truncate|ln|tee|chmod|chown|dd|install|patch|rsync|tar|sed\s+-i|perl\s+-i)\b|>/;

function stripSafeStderrRedirects(scrubbed: string): string {
  return scrubbed.replace(STDERR_REDIRECT_PATTERN, "");
}

const IDLE_SHELL_MUTATION_PATTERNS: readonly RegExp[] = [
  GENERIC_SHELL_MUTATION_PATTERN,
  /(?:^|[^\w.-])make\b/,
  /(?:^|[^\w.-])(?:odin|cargo|go)\s+(?:build|run|test|install)\b/,
  /(?:^|[^\w.-])(?:npm|pnpm|yarn)\s+(?:install|add|build)\b/,
];

function hasIdleShellMutation(scrubbed: string): boolean {
  const withoutStdErrRedirect = stripSafeStderrRedirects(scrubbed);
  return IDLE_SHELL_MUTATION_PATTERNS.some((pattern) => pattern.test(withoutStdErrRedirect));
}

function evaluateIdleContextExec(rawCommand: string, scrubbed: string, oracle: PathOraclePort): GuardDecision {
  const idle = parseLiteralCommand(rawCommand);
  const idleWords = idle.ok && idle.value.stderr === "inherit" ? idle.value.words : null;
  if (idleWords?.[0] === "mkdir" && idleWords[1] === "-p") {
    const paths = withoutOptionSeparator(idleWords.slice(2));
    if (
      paths.length > 0 &&
      paths.every((raw) => {
        const target = exactShellPath(raw, oracle);
        return !!target && STRICT_KEBAB_SLOT_PATTERN.test(target);
      })
    ) {
      return { kind: "allow" };
    }
  }
  if (hasMutatingGitSubcommand(scrubbed, idleWords) || hasIdleShellMutation(scrubbed)) {
    return {
      kind: "deny",
      reason:
        "Worktree stage 'context' is read-only outside .wave/<slot>/.context; run W0-W4 in a 'trigger' worktree or W5 in an 'impl' worktree.",
    };
  }
  return { kind: "allow" };
}

function migrationProbe(words: readonly string[]): boolean {
  if (readOnlyCoordinatorCommand(words)) return true;
  const [program, verb, third] = words;
  const handler =
    program && Object.hasOwn(MIGRATION_PROBE_HANDLERS, program) ? MIGRATION_PROBE_HANDLERS[program] : undefined;
  return handler ? handler(verb, third, words) : false;
}

function extractRciIndex(writeScope?: WriteScope): string | null {
  if (!writeScope || writeScope.tag !== "Prefixes") return null;
  for (const prefix of writeScope.prefixes) {
    const match = /(?:^|\/)scratchs\/rc(\d+)_/.exec(prefix);
    if (match) return match[1]!;
  }
  return null;
}

export function evaluatePipelineReadFirewall(
  slotDir: string,
  role: WorkerRole,
  target: string,
  revisedModel = false,
  writeScope?: WriteScope
): GuardDecision {
  const slot = canonicalizeWorkspacePath(slotDir);
  if (slot && (target === "" || target === "." || slot === target || slot.startsWith(`${target}/`))) {
    return {
      kind: "deny",
      reason: `Context firewall (${role}): broad reads/searches must not include the workflow slot; select assigned files or a permitted subtree.`,
    };
  }
  const deny = (detail: string): GuardDecision => ({
    kind: "deny",
    reason: `Context firewall (${role}): reading '${target}' is forbidden (${detail}).`,
  });

  if (!slot || (target !== slot && !target.startsWith(`${slot}/`))) {
    switch (role) {
      case "W1.DESIGN_CORE":
        return deny("W1.DESIGN_CORE is forbidden from reading the raw codebase outside the workflow slot");
      case "W2.Si":
        return deny("W2.Si reads designs/02-app-architecture.md only, never provness/ or raw codebase");
      case "W2.FVi":
      case "W2.APP_DESIGN":
      case "W3.AFVi":
      case "W3.Pi":
      case "W3.REVIEW":
        return underPath(target, "provness")
          ? { kind: "allow" }
          : deny(`${role} may only read provness/ outside the workflow slot`);
      case "W4.ADR_WRITER":
        return underPath(target, "adr") || underPath(target, "provness")
          ? { kind: "allow" }
          : deny("W4.ADR_WRITER reads designs/*, adr/, and provness/ only");
      case "W4.IMPL_PROMPT":
        return underPath(target, "adr") ||
          underPath(target, "provness") ||
          underPath(target, "benchmarks") ||
          underPath(target, "fitness")
          ? { kind: "allow" }
          : deny("W4.IMPL_PROMPT may only read adr/, provness/, benchmarks/, and fitness/ outside the workflow slot");
      case "W2.HARNESS":
        return underPath(target, "ref") ? deny("global ref/ is restricted to W0 nodes") : { kind: "allow" };
      default:
        return { kind: "allow" };
    }
  }

  const rel = target === slot ? "" : target.slice(slot.length + 1);
  const isResearch = rel === "researchs" || rel.startsWith("researchs/");
  const isSystemOverview = rel === "designs/01-system-overview.md";
  const isAppArch = rel === "designs/02-app-architecture.md";
  const isSurface = /^designs\/[^/]+-surface\.md$/.test(rel);
  const isDesign = isSystemOverview || isAppArch || isSurface;
  const isReviewMd = rel === "REVIEW.md";

  const isPiReview = /^scratchs\/p\d+_review_/.test(rel);
  const isRcReview = /^scratchs\/rc\d+_review_/.test(rel);
  const isExploreScratch = /^scratchs\/c\d+_/.test(rel);
  const isRef = rel === "ref" || rel.startsWith("ref/");

  switch (role) {
    case "W0.RCi": {
      const idx = extractRciIndex(writeScope);
      if (idx !== null) {
        const assigned = rel.startsWith(`scratchs/c${idx}_`) || rel.startsWith(`scratchs/rc${idx}_`);
        return assigned
          ? { kind: "allow" }
          : deny(`W0.RCi reads only assigned scratchs/c${idx}_* and scratchs/rc${idx}_*`);
      }
      return isExploreScratch || isRcReview
        ? { kind: "allow" }
        : deny("W0.RCi reads assigned scratchs/c<i>_* and scratchs/rc<i>_* only");
    }
    case "W0.REFS":
      return isRcReview
        ? { kind: "allow" }
        : deny("W0.REFS reads scratchs/rc*_review_*.md inside the slot and global ref/INDEX.md only");
    case "W0.RSi":
      return isExploreScratch || isRcReview || isResearch
        ? { kind: "allow" }
        : deny("W0.RSi reads assigned c<i>, rc<i>, researchs/, and global ref/INDEX.md only");
    case "W1.DESIGN_CORE":
      return isResearch || rel === ".context" || isSystemOverview
        ? { kind: "allow" }
        : deny("W1 reads researchs/*.md, .context and its existing output only");
    case "W2.FVi":
      return isSystemOverview || (revisedModel && isAppArch)
        ? { kind: "allow" }
        : deny("FVi reads the assigned system overview; revised architecture is allowed only after a W2 rewind");
    case "W2.APP_DESIGN":
      return isSystemOverview || rel === ".context" || isAppArch
        ? { kind: "allow" }
        : deny("W2.APP_DESIGN reads designs/01-system-overview.md, .context, and its output only");
    case "W2.HARNESS":
      return isDesign
        ? { kind: "allow" }
        : deny("W2.HARNESS reads designs/* only, never scratchs/, researchs/, ref/, or REVIEW.md");
    case "W2.Si":
      return isAppArch || (writeScope !== undefined && matchesScope(target, writeScope))
        ? { kind: "allow" }
        : deny("W2.Si reads designs/02-app-architecture.md and its own surface output only");
    case "W3.AFVi":
      return isAppArch || isSurface
        ? { kind: "allow" }
        : deny("W3.AFVi reads designs/02-app-architecture.md and designs/*-surface.md only");
    case "W3.Pi":
      return isDesign || isPiReview
        ? { kind: "allow" }
        : deny("W3.Pi reads designs/* and provness/ only, never W0 scratchs/ or researchs/");
    case "W3.REVIEW":
      return isPiReview || isReviewMd
        ? { kind: "allow" }
        : deny("W3.REVIEW reads scratchs/p*_review_*.md and provness/*/result.md only");
    case "W4.ADR_WRITER":
      return isDesign
        ? { kind: "allow" }
        : deny("W4.ADR_WRITER reads designs/* and adr/ only, never scratchs/, researchs/, ref/, or REVIEW.md");
    case "W4.IMPL_PROMPT":
      return isDesign || HANDOFF_FILE_PATTERN.test(rel)
        ? { kind: "allow" }
        : deny(
            "W4.IMPL_PROMPT reads designs/*, adr/, and provness/ only, never scratchs/, researchs/, ref/, or REVIEW.md"
          );
    default:
      return isRef ? deny("ref/ is global at repo root, not inside .wave/<slot>/") : { kind: "allow" };
  }
}

function isSafeBinaryProbe(probe: readonly string[]): boolean {
  return probe.length === 3 && probe[0] === "command" && probe[1] === "-v" && /^[A-Za-z0-9_.-]+$/.test(probe[2]!);
}

const TIMEOUT_FLAG_ARITY: Readonly<Record<string, number>> = {
  "--preserve-status": 1,
  "--foreground": 1,
  "-k": 2,
  "-s": 2,
};

const WRAPPER_UNWRAPPERS: Readonly<Record<string, (words: readonly string[]) => string[] | null>> = {
  timeout: (words) => {
    let i = 1;
    while (i < words.length && words[i]!.startsWith("-")) {
      const flag = words[i]!;
      const arity = Object.hasOwn(TIMEOUT_FLAG_ARITY, flag) ? TIMEOUT_FLAG_ARITY[flag] : undefined;
      if (arity !== undefined) {
        i += arity;
      } else if (/^--(?:kill-after|signal)=[A-Za-z0-9._-]+$/.test(flag)) {
        i++;
      } else {
        return null;
      }
    }
    if (i >= words.length || !/^\d+(?:\.\d+)?(?:ms|s|m|h)?$/.test(words[i]!)) return null;
    const rest = words.slice(i + 1);
    return rest.length > 0 ? rest : null;
  },
  "/usr/bin/time": (words) => {
    let i = 1;
    while (i < words.length && (words[i] === "-v" || words[i] === "-p")) i++;
    const rest = words.slice(i);
    return rest.length > 0 ? rest : null;
  },
};

function unwrapVerificationWrapper(probe: readonly string[]): string[] | null {
  let words = [...probe];
  for (let depth = 0; depth < 2 && words.length > 0; depth++) {
    const bin = words[0]!;
    const unwrap = Object.hasOwn(WRAPPER_UNWRAPPERS, bin) ? WRAPPER_UNWRAPPERS[bin] : undefined;
    if (!unwrap) break;
    const next = unwrap(words);
    if (!next) return null;
    words = next;
  }
  return words.length > 0 ? words : null;
}

function isSleepPollingCommand(cmd: string): boolean {
  const segments = cmd.split(/\s*(?:&&|;)\s*/);
  if (segments.length > 0 && /^sleep\s+\S+$/i.test(segments[0]!)) {
    if (segments.slice(1).every((seg) => /^(?:true|echo(?:\s+[^|&]*)?|date(?:\s+[^|&]*)?)$/i.test(seg))) {
      return true;
    }
  }
  const tokens = cmd.toLowerCase().split(/[\s;|&()]+/);
  let stage = 0;
  for (const tok of tokens) {
    if (stage === 0 && (tok === "while" || tok === "until")) stage = 1;
    else if (stage === 1 && tok === "do") stage = 2;
    else if (stage === 2 && tok === "sleep") return true;
  }
  return /(^|[\s;|&])watch\b/.test(cmd);
}

export function evaluateExecCommand(
  state: PluginState,
  call: Extract<ToolCallCheck, { readonly operation: "exec" }>,
  oracle: PathOraclePort,
  config?: GuardConfig
): GuardDecision {
  const cmd = (call.command ?? "").trim();
  if (isSleepPollingCommand(cmd)) {
    return {
      kind: "deny",
      reason:
        "Quick-poll guard: bash sleep/watch polling loops are forbidden; end your turn and wait for completion notifications.",
    };
  }

  const scrubbed = shellLiteralText(cmd);
  if (/(?:^|[^\w.-])(?:rm|mv|unlink)\b[^\n]*adr\/ADR-/.test(scrubbed)) {
    return { kind: "deny", reason: "ADR immutability: shell commands cannot delete or move adr/ADR-*.md." };
  }
  if (/(?:>|\btee\b|\bsed\s+-i)[^\n]*adr\/ADR-/.test(scrubbed)) {
    return { kind: "deny", reason: "ADR immutability: shell commands cannot overwrite adr/ADR-*.md." };
  }
  if (!isActive(state)) {
    if (state.tag === "Idle" && config?.worktreeStage === "context") {
      return evaluateIdleContextExec(call.command ?? "", scrubbed, oracle);
    }
    return { kind: "allow" };
  }

  const coordinator = isCoordinator(state, call);
  const worker = registeredWorker(state, call.sessionId);
  const atRoot =
    call.targetPath === "" ||
    call.targetPath === "." ||
    call.targetPath === "./" ||
    (oracle.workspaceRoot !== undefined &&
      call.targetPath.replace(/\/+$/, "") === oracle.workspaceRoot.replace(/\/+$/, ""));
  const parsed = parseLiteralCommand(call.command ?? "");
  const words = parsed.ok && parsed.value.stderr === "inherit" ? parsed.value.words : null;
  const slot = state.tag === "Impl" || state.tag === "Migration" ? terminalSlot(state) : null;
  if (coordinator && atRoot && slot && words?.[0] === "rm" && words[1] === "-rf") {
    const operands = withoutOptionSeparator(words.slice(2));
    const exactTarget = operands.length === 1 ? exactShellPath(operands[0]!, oracle) : null;
    const requiredTarget = cleanupTarget(slot, config?.preserveDesignCache);
    if (exactTarget === requiredTarget) return { kind: "allow" };
    return { kind: "deny", reason: `Terminal cleanup must target only '${requiredTarget}'.` };
  }
  if (state.tag === "Impl") {
    const cwd = canonicalizeWorkspacePath(call.targetPath || ".", oracle.workspaceRoot);
    function resolvesIntoWave(operand: string): boolean {
      const raw = cwd && !operand.startsWith("/") ? `${cwd}/${operand}` : operand;
      const target = canonicalizeWorkspacePath(raw, oracle.workspaceRoot);
      const real = target === null ? null : oracle.resolvePhysical(target);
      return real !== null && underPath(real, ".wave");
    }
    const realCwd = cwd === null ? null : oracle.resolvePhysical(cwd);
    if (
      referencesWavePath(scrubbed) ||
      referencesWavePath(call.targetPath) ||
      (realCwd !== null && underPath(realCwd, ".wave")) ||
      (words ?? scrubbed.split(/[ \t\r\n|;&<>]+/)).some(resolvesIntoWave)
    ) {
      return {
        kind: "deny",
        reason:
          "Context firewall: shell commands cannot access .wave/ during W5 Impl Mode (except exact coordinator terminal cleanup).",
      };
    }
    if (worker && (worker.role === "Ui.tests" || worker.role === "Ui.code")) {
      const forbiddenPrefixes = worker.role === "Ui.tests" ? state.codeWritePaths : state.testWritePaths;
      if (forbiddenPrefixes && forbiddenPrefixes.length > 0) {
        const prefixes = forbiddenPrefixes;
        function referencesForbidden(operand: string): boolean {
          if (!operand || operand.startsWith("-")) return false;
          const raw = cwd && !operand.startsWith("/") ? `${cwd}/${operand}` : operand;
          const target = canonicalizeWorkspacePath(raw, oracle.workspaceRoot);
          const real = target === null ? null : oracle.resolvePhysical(target);
          return prefixes.some(
            (prefix) =>
              (target !== null && (underPath(target, prefix) || prefix.startsWith(`${target}/`))) ||
              (real !== null && (underPath(real, prefix) || prefix.startsWith(`${real}/`)))
          );
        }
        if ((words ?? scrubbed.split(/[ \t\r\n|;&<>]+/)).some(referencesForbidden)) {
          return {
            kind: "deny",
            reason:
              worker.role === "Ui.tests"
                ? "Clean-room firewall (Ui.tests): shell commands cannot access implementation code paths."
                : "Clean-room firewall (Ui.code): shell commands cannot access unit test paths.",
          };
        }
      }
    }
  }

  const gitMutation = hasMutatingGitSubcommand(scrubbed, words);
  if (gitMutation) {
    if (!coordinator || !atRoot || !words || words[0] !== "git" || state.tag === "Pipeline") {
      return {
        kind: "deny",
        reason: "Commit guard: only the active coordinator can stage or commit with a standalone approved Git command.",
      };
    }
    const complete = state.tag === "Impl" ? state.unitOutcome.tag !== "Active" : state.commitStatus === "Committed";
    const required = state.tag === "Impl" ? state.requiredGates : MIGRATION_GATES;
    if (
      complete ||
      Object.keys(state.workerScopes).length > 0 ||
      !required.every((gate) => state.passedGates.includes(gate))
    ) {
      return {
        kind: "deny",
        reason:
          "Commit guard: staging and committing require all gates, drained worker scopes, and an unfinished unit or migration.",
      };
    }
    if (words[1] === "commit" && words[2] === "-m" && words.length === 4 && words[3]?.trim()) {
      return { kind: "allow" };
    }
    if (words[1] === "add") {
      const paths = withoutOptionSeparator(words.slice(2));
      if (
        paths.length > 0 &&
        paths.every((raw) => {
          const target = exactShellPath(raw, oracle);
          return (
            !!target &&
            !underPath(target, ".wave") &&
            (state.tag !== "Migration" ||
              migrationAllows(state, target, "write") ||
              migrationAllows(state, target, "delete"))
          );
        })
      ) {
        return { kind: "allow" };
      }
    }
    return { kind: "deny", reason: "Commit guard: use git add -- <literal paths> or git commit -m <message> only." };
  }

  if (coordinator && atRoot && words) {
    if (readOnlyCoordinatorCommand(words)) return { kind: "allow" };
    if (
      state.tag === "Migration" &&
      state.commitStatus === "Pending" &&
      Object.keys(state.gateAttempts).length === 0 &&
      allowMigrationCommand(state, words, oracle)
    ) {
      return { kind: "allow" };
    }
    if (state.tag === "Pipeline" && words[0] === "mkdir" && words[1] === "-p") {
      const slotDir = canonicalizeWorkspacePath(state.slotDir);
      const paths = withoutOptionSeparator(words.slice(2));
      if (
        slotDir &&
        paths.length > 0 &&
        paths.every((raw) => {
          const target = exactShellPath(raw, oracle);
          return !!target && underPath(target, slotDir);
        })
      ) {
        return { kind: "allow" };
      }
    }
  }
  if (coordinator || !worker || !isAllowedRole(state, worker.role)) {
    return {
      kind: "deny",
      reason: "Shell guard: active workflow requires a registered worker or an exact coordinator operation.",
    };
  }

  const probe = parsed.ok ? parsed.value.words : null;
  if (state.tag === "Migration" && (!atRoot || !probe || !migrationProbe(probe))) {
    return {
      kind: "deny",
      reason:
        "Migration gate workers can run standalone verification commands only; the coordinator applies mapped changes.",
    };
  }
  if (/(?:^|[\s/;|&])git(?=$|\s)/.test(scrubbed) && (!probe || !readOnlyCoordinatorCommand(probe))) {
    return { kind: "deny", reason: "Commit guard: workers may only use standalone Git inspection commands." };
  }
  if (
    atRoot &&
    state.tag !== "Migration" &&
    !worker.role.startsWith("GATE_") &&
    words?.[0] === "mkdir" &&
    words[1] === "-p"
  ) {
    const paths = withoutOptionSeparator(words.slice(2));
    if (
      paths.length > 0 &&
      paths.every((raw) => {
        const target = exactShellPath(raw, oracle);
        return !!target && matchesScope(target, worker.writeScope);
      })
    ) {
      return { kind: "allow" };
    }
  }
  if (state.tag === "Pipeline") {
    if (probe && atRoot && isSafeBinaryProbe(probe)) return { kind: "allow" };
    if (worker.role === "W0.Ci" && probe && readOnlyCoordinatorCommand(probe)) return { kind: "allow" };
    const effectiveProbe = probe ? unwrapVerificationWrapper(probe) : null;
    const isReadOnlyAstGrep =
      !!effectiveProbe &&
      atRoot &&
      (effectiveProbe[0] === "ast-grep" || effectiveProbe[0] === "sg") &&
      !["new", "lsp", "completions"].includes(effectiveProbe[1] ?? "") &&
      !effectiveProbe
        .slice(1)
        .some(
          (arg, idx, rest) =>
            arg === "-U" ||
            arg === "--update-all" ||
            arg === "-i" ||
            arg === "--interactive" ||
            arg === "--update-snapshots" ||
            arg === "--follow" ||
            arg === "--custom-languages=trust" ||
            arg === "--custom-languages=revoke" ||
            (arg === "--custom-languages" && (rest[idx + 1] === "trust" || rest[idx + 1] === "revoke"))
        );
    if (
      !isReadOnlyAstGrep &&
      (!PIPELINE_VERIFICATION_ROLES.has(worker.role) ||
        !effectiveProbe ||
        !atRoot ||
        !ALLOWED_VERIFICATION_BINARIES.has(effectiveProbe[0] ?? "") ||
        (INLINE_EVAL_RUNTIMES.has(effectiveProbe[0] ?? "") &&
          effectiveProbe.some((arg) => /^(?:-e|--eval|--print|-c)$/.test(arg))))
    ) {
      return {
        kind: "deny",
        reason:
          "Context firewall: pipeline workers use bounded file/search tools; only proof and harness workers may run standalone verification commands.",
      };
    }
    for (const [idx, arg] of effectiveProbe!.slice(1).entries()) {
      if (idx === 0 && VERIFICATION_SUBCOMMANDS.has(arg)) continue;
      if (/^\d+(?:ms|s|m|h)?$/.test(arg)) continue;
      let pathCandidate = arg;
      if (arg.startsWith("-")) {
        const eq = arg.indexOf("=");
        if (eq === -1) continue;
        const val = arg.slice(eq + 1);
        if (!val || /^[A-Za-z0-9_-]+$/.test(val)) continue;
        pathCandidate = val;
      }
      const target = canonicalizeWorkspacePath(pathCandidate, oracle.workspaceRoot);
      if (
        target !== null &&
        evaluatePipelineReadFirewall(
          state.slotDir,
          worker.role,
          target,
          state.lastRewind?.wave === 2,
          worker.writeScope
        ).kind === "deny"
      ) {
        return {
          kind: "deny",
          reason: "Context firewall: verification command references forbidden pipeline evidence.",
        };
      }
    }
  }
  if (GENERIC_SHELL_MUTATION_PATTERN.test(stripSafeStderrRedirects(scrubbed))) {
    return {
      kind: "deny",
      reason: `WRITE_SCOPE violation for ${worker.role}: use file tools rather than generic shell mutations.`,
    };
  }
  return { kind: "allow" };
}
