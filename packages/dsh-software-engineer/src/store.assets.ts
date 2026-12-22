import fs from "node:fs";
import path from "node:path";
import { readContractField } from "./core.documents.js";
import {
  ALL_GATES,
  ALL_WORKER_ROLES,
  err,
  infraError,
  ok,
  parseError,
  VALID_ROLES,
  WorkflowInfraError,
  WorkflowParseError,
  type ParseError,
  type Result,
  type WorkerRole,
  type WorktreeStage,
} from "./core.types.js";
import type { SkillRegistrationLike } from "./host.types.js";

export type { WorkerRole, WorktreeStage };

// ── Canonical Prompt Parser & Loader ────────────────────────────────────────

export interface CanonicalPrompt {
  readonly coordinator: string;
  idleForStage(stage: WorktreeStage): string;
  coordinatorForStage(stage: WorktreeStage, preserveDesignCache?: boolean): string;
  workerForRole(role: WorkerRole): string;
}

const ROUTE_MARKER = "<!-- ROLE_ROUTE_ROWS -->";
const MARKER_PATTERN =
  /^<!-- PROMPT:(IDLE|COORDINATOR|COMMON|POLICY:(?:CODE|TEST|GATE|WARM)|ROLE:([^:]+)):(BEGIN|END) -->$/;
const WORKER_POLICIES: Readonly<Record<string, readonly WorkerRole[]>> = {
  COMMON: ALL_WORKER_ROLES,
  "POLICY:CODE": ["W2.HARNESS", "Ui.code", "Ui.repair.code", "Ui.repair.sec", "GATE_BEH"],
  "POLICY:TEST": ["Ui.tests", "Ui.repair.code", "Ui.repair.sec", "GATE_BEH"],
  "POLICY:GATE": ALL_GATES,
  "POLICY:WARM": ["Ui.code", "Ui.repair.code"],
};

interface PromptSections {
  readonly preamble: string;
  readonly sections: readonly { readonly heading: string; readonly body: string }[];
}

function splitSections(source: string): PromptSections {
  const headings: { heading: string; start: number }[] = [];
  let fence: string | undefined;
  for (const marker of source.matchAll(/^(?:## (.*)| {0,3}(`{3,}|~{3,})(.*))$/gm)) {
    const [, heading, run, info] = marker;
    if (run) {
      if (!fence) fence = run;
      else if (run.startsWith(fence) && !info?.trim()) fence = undefined;
    } else if (!fence && heading !== undefined) {
      headings.push({ heading: heading.trim(), start: marker.index });
    }
  }
  return {
    preamble: source.slice(0, headings[0]?.start).trimEnd(),
    sections: headings.map(({ heading, start }, i) => ({
      heading,
      body: source.slice(start, headings[i + 1]?.start).trimEnd(),
    })),
  };
}

function renderIdle({ preamble, sections }: PromptSections, stage: WorktreeStage): string {
  const routes = sections.filter(({ heading }) => heading.split(" ").includes(stage));
  return [preamble, `Stage: ${stage}.`, ...routes.map(({ body }) => body.slice(body.indexOf("\n") + 1))].join("\n");
}

// Keep the wire contract, not the worker's procedure or worked examples.
type ContractSection = "inputs" | "task" | "outputs";

const CONTRACT_SECTION_HANDLERS: Readonly<
  Record<
    ContractSection,
    (acc: { inputs: string[]; outputs: string[] }, line: string, field: { key: string; value: string }) => void
  >
> = {
  inputs: (acc, line, field) => {
    if (field.key !== "ROLE" && !/^\s/.test(line)) acc.inputs.push(line);
  },
  task: () => {},
  outputs: (acc, _line, field) => {
    if (field.key !== "TASK_INPUTS") acc.outputs.push(field.key);
  },
};

function dispatchContract(role: string, lines: readonly string[]): string {
  const acc = { inputs: [] as string[], outputs: [] as string[] };
  let observe: string | undefined;
  let section: ContractSection = "inputs";
  for (const line of lines) {
    if (line.startsWith("EMIT OBSERVE:")) observe ??= line;
    if (/^TASK\b/.test(line)) {
      section = "task";
      continue;
    }
    if (/^RETURN\b/.test(line)) {
      section = "outputs";
      continue;
    }
    const field = readContractField(line);
    if (field) CONTRACT_SECTION_HANDLERS[section](acc, line, field);
  }
  return ["```text", `Dispatch: ${role}`, ...acc.inputs, `Result fields: ${acc.outputs.join(", ")}`, observe, "```"]
    .filter(Boolean)
    .join("\n");
}

function renderStageCoordinator({ preamble, sections }: PromptSections, stage: "trigger" | "impl"): string {
  if (stage === "trigger") {
    const drop = (heading: string): boolean =>
      heading.startsWith("W5 ") ||
      heading.startsWith("Migration Mode") ||
      heading.startsWith("Completion —") ||
      heading === "Implementation Dispatch Contracts";
    const banner = [
      "## Active Worktree Stage: `trigger`",
      "",
      "This worktree is scoped strictly to the **trigger** stage (W0–W4 design pipeline -> ADRs, harnesses, proofs, and `.wave/<CURRENT_NAME>/.NN.impl`).",
      "- W4 EnterWaitingSignOff releases the slot. Report artifact paths and stop; no managed W5, migration, commit or cleanup.",
    ].join("\n");
    const kept = sections.filter(({ heading }) => !drop(heading)).map((s) => s.body);
    return `${[preamble, banner, ...kept].filter(Boolean).join("\n\n")}\n`;
  }
  function drop(heading: string): boolean {
    return (
      heading === "Host-Configured Pipeline Bands" ||
      heading.startsWith("W0 ") ||
      heading.startsWith("W1 ") ||
      heading.startsWith("W2 ") ||
      heading.startsWith("W3 ") ||
      heading.startsWith("W4 ")
    );
  }
  const banner = [
    "## Active Worktree Stage: `impl`",
    "",
    "This worktree is scoped strictly to the **impl** stage (W5 direct implementation from `.wave/<CURRENT_NAME>/.NN.impl` or `MIGRATION_MAP:`).",
    "- Start directly from `Idle` via `StartImplUnit` (`U1` of `.01.impl`); the host admits copied W2/W4 permanent outputs (`benchmarks/`, `fitness/`, `provness/`, `adr/`) on `U1`.",
    "- Do **not** start W0–W4 (`StartPipeline`) here; the host enforces this boundary.",
  ].join("\n");
  const kept = sections.filter(({ heading }) => !drop(heading)).map((s) => s.body);
  return `${[preamble, banner, ...kept].filter(Boolean).join("\n\n")}\n`;
}

export function parseCanonicalPrompt(text: string, routeTable: string): Result<CanonicalPrompt, ParseError> {
  const sections = new Map<string, string[]>();
  const stack: string[] = [];
  const coordinatorLines: string[] = [];

  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const marker = MARKER_PATTERN.exec(line);
    if (marker) {
      const section = marker[1]!;
      if (marker[2] !== undefined && !VALID_ROLES.has(marker[2])) {
        return err(parseError(`Unknown canonical prompt role: ${marker[2]}`, "INVALID_PROMPT"));
      }
      if (marker[3] === "BEGIN") {
        if (sections.has(section)) {
          return err(parseError(`Duplicate canonical prompt section: ${section}`, "INVALID_PROMPT"));
        }
        if (section.startsWith("ROLE:")) {
          if (stack.length !== 1 || stack[0] !== "COORDINATOR") {
            return err(parseError(`Role template outside coordinator: ${section}`, "INVALID_PROMPT"));
          }
        } else if (stack.length !== 0) {
          return err(parseError(`Nested canonical prompt section: ${section}`, "INVALID_PROMPT"));
        }
        sections.set(section, []);
        stack.push(section);
      } else {
        if (stack.pop() !== section) {
          return err(parseError(`Mismatched canonical prompt marker: ${section}`, "INVALID_PROMPT"));
        }
        if (marker[2]) coordinatorLines.push(dispatchContract(marker[2], sections.get(section)!));
      }
      continue;
    }
    if (line.includes("<!-- PROMPT:")) {
      return err(parseError("Malformed canonical prompt marker", "INVALID_PROMPT"));
    }
    const current = stack.at(-1);
    if (current === undefined) {
      if (line.trim() !== "") {
        return err(parseError("Content outside canonical prompt sections", "INVALID_PROMPT"));
      }
      continue;
    }
    sections.get(current)!.push(line);
    if (current === "COORDINATOR") coordinatorLines.push(line);
  }

  if (stack.length !== 0) {
    return err(parseError(`Unclosed canonical prompt section: ${stack.at(-1)}`, "INVALID_PROMPT"));
  }

  const required = [
    "IDLE",
    "COORDINATOR",
    ...Object.keys(WORKER_POLICIES),
    ...ALL_WORKER_ROLES.map((role) => `ROLE:${role}`),
  ];
  for (const section of required) {
    if (!sections.get(section)?.join("\n").trim()) {
      return err(parseError(`Missing or empty canonical prompt section: ${section}`, "INVALID_PROMPT"));
    }
  }

  const coordinatorSource = coordinatorLines.join("\n").trim();
  if (coordinatorSource.split(ROUTE_MARKER).length !== 2) {
    return err(parseError("Canonical coordinator requires exactly one route table marker", "INVALID_PROMPT"));
  }

  const policies = Object.entries(WORKER_POLICIES).map(([section, roles]) => ({
    roles,
    text: sections.get(section)!.join("\n").trim(),
  }));
  if (policies.some(({ text }) => /^ROLE\s*:/m.test(text) || text.includes(ROUTE_MARKER))) {
    return err(parseError("Shared worker contract contains dispatch syntax", "INVALID_PROMPT"));
  }

  const workers = {} as Record<WorkerRole, string>;
  for (const role of ALL_WORKER_ROLES) {
    const template = sections.get(`ROLE:${role}`)!.join("\n").trim();
    if (!/^TASK\b/m.test(template) || !/^RETURN\b/m.test(template)) {
      return err(parseError(`Incomplete canonical role contract: ${role}`, "INVALID_PROMPT"));
    }
    const roleHeaders = [...template.matchAll(/^ROLE\s*:\s*(.+)$/gm)];
    if (roleHeaders.length > 1 || roleHeaders.some((header) => header[1]!.trim() !== role)) {
      return err(parseError(`Invalid canonical role header: ${role}`, "INVALID_PROMPT"));
    }
    const instructions = template.replace(/^ROLE\s*:\s*.+$/gm, `Assigned role: ${role}`);
    const prefix = policies.filter((policy) => policy.roles.includes(role)).map((policy) => policy.text);
    workers[role] = [...prefix, instructions].join("\n\n") + "\n";
  }

  const fullCoordinator = `${coordinatorSource.replace(ROUTE_MARKER, () => routeTable)}\n`;
  const coordinatorSections = splitSections(fullCoordinator);
  const idleSource = splitSections(sections.get("IDLE")!.join("\n"));
  const idle = {
    context: renderIdle(idleSource, "context"),
    trigger: renderIdle(idleSource, "trigger"),
    impl: renderIdle(idleSource, "impl"),
    all: renderIdle(idleSource, "all"),
  };
  const stagePrompts = {
    all: fullCoordinator,
    context: idle.context,
    trigger: renderStageCoordinator(coordinatorSections, "trigger"),
    impl: renderStageCoordinator(coordinatorSections, "impl"),
  };
  function coordinatorForStage(stage: WorktreeStage, preserveDesignCache = false): string {
    if (!Object.hasOwn(stagePrompts, stage))
      throw new WorkflowParseError(parseError(`Unknown worktree stage: ${stage}`));
    return stagePrompts[stage].replace(
      "<!-- CLEANUP_TARGET -->",
      preserveDesignCache
        ? "preserveDesignCache=true: remove ONLY '.wave/<active-slot>/scratchs'; never delete the slot or retained documents."
        : "preserveDesignCache=false: remove only '.wave/<active-slot>'."
    );
  }

  return ok(
    Object.freeze({
      coordinator: coordinatorForStage("all"),
      idleForStage(stage: WorktreeStage): string {
        if (!Object.hasOwn(idle, stage)) throw new WorkflowParseError(parseError(`Unknown worktree stage: ${stage}`));
        return idle[stage];
      },
      coordinatorForStage,
      workerForRole(role: WorkerRole): string {
        if (!Object.hasOwn(workers, role)) {
          throw new WorkflowParseError(parseError(`Unknown worker role: ${role}`));
        }
        return workers[role];
      },
    })
  );
}

export function loadCanonicalPrompt(text: string, routeTable: string): CanonicalPrompt {
  const result = parseCanonicalPrompt(text, routeTable);
  if (!result.ok) {
    throw new WorkflowParseError(result.error);
  }
  return result.value;
}

// ── Bundled Skills Parser & Loader ──────────────────────────────────────────

export interface ParsedSkillDocument {
  readonly name: string;
  readonly description: string;
  readonly content: string;
}

export function parseSkillDocument(raw: string): Result<ParsedSkillDocument, ParseError> {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return err(parseError("Skill document must start with YAML frontmatter delimiter '---'.", "INVALID_SKILL"));
  }
  const closing = normalized.indexOf("\n---\n", 4);
  if (closing === -1) {
    return err(parseError("Skill document is missing closing YAML frontmatter delimiter '---'.", "INVALID_SKILL"));
  }

  const header = normalized.slice(4, closing);
  const body = normalized.slice(closing + 5).trim();
  if (body.length === 0) {
    return err(parseError("Skill document body must be non-empty.", "INVALID_SKILL"));
  }

  let name = "";
  const descriptionLines: string[] = [];
  let readingDescription = false;

  for (const line of header.split("\n")) {
    if (readingDescription) {
      if (line.startsWith("  ") || line.startsWith("\t") || line.trim() === "") {
        descriptionLines.push(line.trim());
        continue;
      }
      readingDescription = false;
    }

    const nameMatch = /^name:\s*(.+)$/.exec(line);
    if (nameMatch && nameMatch[1]) {
      name = nameMatch[1].trim().replace(/^["']|["']$/g, "");
      continue;
    }

    const descMatch = /^description:\s*(.*)$/.exec(line);
    if (descMatch) {
      const rest = (descMatch[1] ?? "").trim();
      if (rest === ">" || rest === "|") {
        readingDescription = true;
      } else if (rest.length > 0) {
        descriptionLines.push(rest.replace(/^["']|["']$/g, ""));
      }
    }
  }

  const description = descriptionLines
    .filter((l) => l.length > 0)
    .join(" ")
    .trim();
  if (!name || !description) {
    return err(parseError("Skill frontmatter requires non-empty 'name' and 'description'.", "INVALID_SKILL"));
  }

  return ok({ name, description, content: body });
}

export function parseSkillFrontmatter(raw: string): ParsedSkillDocument | null {
  const result = parseSkillDocument(raw);
  return result.ok ? result.value : null;
}

export function loadBundledSkills(skillsDir: string, providerName: string): readonly SkillRegistrationLike[] {
  try {
    if (!fs.existsSync(skillsDir)) return [];

    const entries = fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    const skills: SkillRegistrationLike[] = [];
    for (const dirName of entries) {
      const skillDir = path.join(skillsDir, dirName);
      const skillFile = path.join(skillDir, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      const raw = fs.readFileSync(skillFile, "utf-8");
      const parsed = parseSkillFrontmatter(raw);
      if (!parsed) continue;
      skills.push({
        name: parsed.name,
        description: parsed.description,
        content: parsed.content,
        source: "bundled",
        provider: providerName,
        path: skillFile,
        resourceBase: { kind: "directory", path: skillDir },
        invocation: { modelInvocable: true, userInvocable: true },
      });
    }

    return skills;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WorkflowInfraError(infraError("IO_FAILED", `Failed to load bundled skills: ${message}`, error));
  }
}
