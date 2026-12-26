import fs from "node:fs";
import path from "node:path";
import {
  type ParsedSkillDocument,
  parseCanonicalPromptData,
  parseSkillDocument,
  parseSkillFrontmatter,
} from "./core.assets.js";
import {
  infraError,
  ok,
  type ParseError,
  parseError,
  type Result,
  type WorkerRole,
  WorkflowInfraError,
  WorkflowParseError,
  type WorktreeStage,
} from "./core.types.js";
import type { SkillRegistrationLike } from "./host.types.js";

export {
  type ParsedSkillDocument,
  parseSkillDocument,
  parseSkillFrontmatter,
  type WorkerRole,
  type WorktreeStage,
};

export interface CanonicalPrompt {
  readonly coordinator: string;
  idleForStage(stage: WorktreeStage): string;
  coordinatorForStage(stage: WorktreeStage, preserveDesignCache?: boolean): string;
  workerForRole(role: WorkerRole): string;
}

export function parseCanonicalPrompt(
  text: string,
  routeTable: string,
): Result<CanonicalPrompt, ParseError> {
  const parsed = parseCanonicalPromptData(text, routeTable);
  if (!parsed.ok) {
    return parsed;
  }
  const { idle, stagePrompts, workers } = parsed.value;

  function coordinatorForStage(stage: WorktreeStage, preserveDesignCache = false): string {
    if (!Object.hasOwn(stagePrompts, stage)) {
      throw new WorkflowParseError(parseError(`Unknown worktree stage: ${stage}`));
    }
    return stagePrompts[stage].replace(
      "<!-- CLEANUP_TARGET -->",
      preserveDesignCache
        ? "preserveDesignCache=true: remove ONLY '.wave/<active-slot>/scratchs'; never delete the slot or retained documents."
        : "preserveDesignCache=false: remove only '.wave/<active-slot>'.",
    );
  }

  return ok(
    Object.freeze({
      coordinator: coordinatorForStage("all"),
      idleForStage(stage: WorktreeStage): string {
        if (!Object.hasOwn(idle, stage)) {
          throw new WorkflowParseError(parseError(`Unknown worktree stage: ${stage}`));
        }
        return idle[stage];
      },
      coordinatorForStage,
      workerForRole(role: WorkerRole): string {
        if (!Object.hasOwn(workers, role)) {
          throw new WorkflowParseError(parseError(`Unknown worker role: ${role}`));
        }
        return workers[role];
      },
    }),
  );
}

export function loadCanonicalPrompt(text: string, routeTable: string): CanonicalPrompt {
  const result = parseCanonicalPrompt(text, routeTable);
  if (!result.ok) {
    throw new WorkflowParseError(result.error);
  }
  return result.value;
}

export function loadBundledSkills(
  skillsDir: string,
  providerName: string,
): readonly SkillRegistrationLike[] {
  try {
    if (!fs.existsSync(skillsDir)) {
      return [];
    }

    const entries = fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    const skills: SkillRegistrationLike[] = [];
    for (const dirName of entries) {
      const skillDir = path.join(skillsDir, dirName);
      const skillFile = path.join(skillDir, "SKILL.md");
      if (!fs.existsSync(skillFile)) {
        continue;
      }
      const raw = fs.readFileSync(skillFile, "utf-8");
      const parsed = parseSkillFrontmatter(raw);
      if (!parsed) {
        continue;
      }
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
    throw new WorkflowInfraError(
      infraError("IO_FAILED", `Failed to load bundled skills: ${message}`, error),
    );
  }
}
