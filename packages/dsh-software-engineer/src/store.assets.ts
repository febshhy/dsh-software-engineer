import fs from "node:fs";
import path from "node:path";
import {
  ALL_WORKER_ROLES,
  err,
  ok,
  parseError,
  VALID_ROLES,
  type ParseError,
  type Result,
  type SkillRegistrationLike,
  type WorkerRole,
  type WorktreeStage,
} from "./core.types.js";

export type { WorkerRole, WorktreeStage };

// ── Canonical Prompt Parser & Loader ────────────────────────────────────────

export interface CanonicalPrompt {
  readonly coordinator: string;
  coordinatorForStage(stage: WorktreeStage): string;
  workerForRole(role: WorkerRole): string;
}

const ROUTE_MARKER = "<!-- ROLE_ROUTE_ROWS -->";
const MARKER_PATTERN = /^<!-- PROMPT:(COORDINATOR|COMMON|ROLE:([^:]+)):(BEGIN|END) -->$/;

function splitSections(
  source: string
): { readonly preamble: string; readonly sections: readonly { readonly heading: string; readonly body: string }[] } {
  const lines = source.split("\n");
  const preambleLines: string[] = [];
  const parsed: { heading: string; lines: string[] }[] = [];
  for (const line of lines) {
    if (line.startsWith("## ")) {
      parsed.push({ heading: line.slice(3).trim(), lines: [line] });
    } else if (parsed.length === 0) {
      preambleLines.push(line);
    } else {
      parsed[parsed.length - 1]!.lines.push(line);
    }
  }
  return {
    preamble: preambleLines.join("\n").trimEnd(),
    sections: parsed.map((section) => ({ heading: section.heading, body: section.lines.join("\n").trimEnd() })),
  };
}

function renderStageCoordinator(fullCoordinator: string, stage: WorktreeStage): string {
  if (stage === "all") return fullCoordinator;
  const { preamble, sections } = splitSections(fullCoordinator);
  if (stage === "context") {
    const keep = sections.filter(
      ({ heading }) =>
        heading === "Identity" || heading.startsWith("Multi-Worktree Split") || heading === "File Layout"
    );
    const step0 = sections.find(({ heading }) => heading.startsWith("Step 0"));
    const subBlocks: string[] = [];
    if (step0) {
      for (const sub of step0.body.split(/\n(?=### )/)) {
        if (sub.startsWith("### 0b.") || sub.startsWith("### 0c.")) subBlocks.push(sub.trimEnd());
      }
    }
    const banner = [
      "## Active Worktree Stage: `context`",
      "",
      "This worktree is scoped strictly to the **context** stage (human-generated or AI-generated `.wave/<CURRENT_NAME>/.context`).",
      "- Inspect the repository (read-only) and author or validate `.wave/<CURRENT_NAME>/.context` using the Step 0c schema below.",
      "- Do **not** start W0–W4 (`StartPipeline`), W5 (`StartImplUnit`), or edit permanent repository files here; the host enforces this boundary.",
      "- Once `.wave/<CURRENT_NAME>/.context` is ready, instruct the user to copy it into their `trigger` worktree and run `EXECUTE`.",
    ].join("\n");
    const parts = [
      preamble,
      banner,
      ...keep.map((s) => s.body),
      ...(subBlocks.length > 0 ? ["## Step 0 — Context Preparation", ...subBlocks] : []),
    ].filter(Boolean);
    return `${parts.join("\n\n")}\n`;
  }
  if (stage === "trigger") {
    const drop = (heading: string): boolean =>
      heading.startsWith("W5 ") ||
      heading.startsWith("Migration Mode") ||
      heading === "Canonical Implementation Role Templates";
    const banner = [
      "## Active Worktree Stage: `trigger`",
      "",
      "This worktree is scoped strictly to the **trigger** stage (W0–W4 design pipeline -> ADRs, harnesses, proofs, and `.wave/<CURRENT_NAME>/.NN.impl`).",
      "- Reuse an existing human- or AI-generated `.wave/<CURRENT_NAME>/.context` if present; otherwise create it in Step 0c.",
      "- Stop at W4 after `EnterWaitingSignOff` (`READY_FOR_IMPL`). Do **not** start W5 (`StartImplUnit`) here; the host enforces this boundary.",
      "- After `READY_FOR_IMPL`, give the user the exact paths to copy into their `impl` worktree (`.wave/<CURRENT_NAME>/.NN.impl` plus any generated permanent `benchmarks/`, `fitness/`, `provness/`, `adr/`).",
    ].join("\n");
    const kept = sections.filter(({ heading }) => !drop(heading)).map((s) => s.body);
    return `${[preamble, banner, ...kept].filter(Boolean).join("\n\n")}\n`;
  }
  const drop = (heading: string): boolean =>
    heading === "Host-Configured Pipeline Bands" ||
    heading.startsWith("W0 ") ||
    heading.startsWith("W1 ") ||
    heading.startsWith("W2 ") ||
    heading.startsWith("W3 ") ||
    heading.startsWith("W4 ");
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

export function parseCanonicalPrompt(
  text: string,
  routeTable: string
): Result<CanonicalPrompt, ParseError> {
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
    if (stack[0] === "COORDINATOR") coordinatorLines.push(line);
  }

  if (stack.length !== 0) {
    return err(parseError(`Unclosed canonical prompt section: ${stack.at(-1)}`, "INVALID_PROMPT"));
  }

  const required = ["COORDINATOR", "COMMON", ...ALL_WORKER_ROLES.map((role) => `ROLE:${role}`)];
  for (const section of required) {
    if (!sections.get(section)?.join("\n").trim()) {
      return err(parseError(`Missing or empty canonical prompt section: ${section}`, "INVALID_PROMPT"));
    }
  }

  const coordinatorSource = coordinatorLines.join("\n").trim();
  if (coordinatorSource.split(ROUTE_MARKER).length !== 2) {
    return err(parseError("Canonical coordinator requires exactly one route table marker", "INVALID_PROMPT"));
  }

  const common = sections.get("COMMON")!.join("\n").trim();
  if (/^ROLE\s*:/m.test(common) || common.includes(ROUTE_MARKER)) {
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
    workers[role] = `${common}\n\n${instructions}\n`;
  }

  const fullCoordinator = `${coordinatorSource.replace(ROUTE_MARKER, () => routeTable)}\n`;
  const stagePrompts: Readonly<Record<WorktreeStage, string>> = {
    all: fullCoordinator,
    context: renderStageCoordinator(fullCoordinator, "context"),
    trigger: renderStageCoordinator(fullCoordinator, "trigger"),
    impl: renderStageCoordinator(fullCoordinator, "impl"),
  };

  return ok(
    Object.freeze({
      coordinator: fullCoordinator,
      coordinatorForStage(stage: WorktreeStage): string {
        if (!Object.hasOwn(stagePrompts, stage)) {
          throw new Error(`Unknown worktree stage: ${stage}`);
        }
        return stagePrompts[stage];
      },
      workerForRole(role: WorkerRole): string {
        if (!Object.hasOwn(workers, role)) {
          throw new Error(`Unknown worker role: ${role}`);
        }
        return workers[role];
      },
    })
  );
}

export function loadCanonicalPrompt(text: string, routeTable: string): CanonicalPrompt {
  const result = parseCanonicalPrompt(text, routeTable);
  if (!result.ok) {
    throw new Error(result.error.message);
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

  const description = descriptionLines.filter((l) => l.length > 0).join(" ").trim();
  if (!name || !description) {
    return err(parseError("Skill frontmatter requires non-empty 'name' and 'description'.", "INVALID_SKILL"));
  }

  return ok({ name, description, content: body });
}

export function parseSkillFrontmatter(raw: string): ParsedSkillDocument | null {
  const result = parseSkillDocument(raw);
  return result.ok ? result.value : null;
}

export function loadBundledSkills(
  skillsDir: string,
  providerName: string
): readonly SkillRegistrationLike[] {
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
}
