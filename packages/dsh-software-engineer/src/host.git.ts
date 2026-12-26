import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { infraError, WorkflowDomainError, WorkflowInfraError } from "./core.types.js";
import { canonicalizeWorkspacePath, type PathOraclePort } from "./guards.js";

export interface IdPort {
  nextId(): string;
}

/** RFC 9562 monotonic UUIDv7 generator: 48-bit Unix ms + 12-bit monotonic seq + 62-bit CSPRNG. */
export function createUuidV7Generator(): () => string {
  let lastMs = -1;
  let seq = 0;
  return function nextUuidV7(): string {
    let ms = Date.now();
    if (ms < lastMs) {
      ms = lastMs;
    }
    if (ms === lastMs) {
      seq = (seq + 1) & 0xfff;
      if (seq === 0) {
        ms += 1;
      }
    } else {
      seq = crypto.randomInt(0, 0x1000);
    }
    lastMs = ms;
    const bytes = crypto.randomBytes(16);
    bytes[0] = Math.floor(ms / 0x10000000000) & 0xff;
    bytes[1] = Math.floor(ms / 0x100000000) & 0xff;
    bytes[2] = (ms >>> 24) & 0xff;
    bytes[3] = (ms >>> 16) & 0xff;
    bytes[4] = (ms >>> 8) & 0xff;
    bytes[5] = ms & 0xff;
    bytes[6] = 0x70 | ((seq >>> 8) & 0x0f);
    bytes[7] = seq & 0xff;
    bytes[8] = 0x80 | (bytes[8]! & 0x3f);
    const hex = bytes.toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
}

export const DEFAULT_ID_PORT: IdPort = {
  nextId: createUuidV7Generator(),
};

export interface GitPort {
  exec(workspace: string, ...args: string[]): string;
  realpath(target: string): string;
  entryExists(file: string): boolean;
}

export function createNodeGitPort(): GitPort {
  return {
    exec(workspace: string, ...args: string[]): string {
      try {
        return execFileSync("git", ["--no-optional-locks", "-C", workspace, ...args], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15_000,
          maxBuffer: 4_194_304,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new WorkflowInfraError(infraError("GIT_FAILED", message, error));
      }
    },
    realpath(target: string): string {
      try {
        return fs.realpathSync(target);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new WorkflowInfraError(infraError("IO_FAILED", message, error));
      }
    },
    entryExists(file: string): boolean {
      try {
        fs.lstatSync(file);
        return true;
      } catch (error) {
        if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") {
          return false;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new WorkflowInfraError(infraError("IO_FAILED", message, error));
      }
    },
  };
}

export const DEFAULT_GIT_PORT = createNodeGitPort();

export function createNodePathOracle(workspaceRoot: string): PathOraclePort {
  return {
    workspaceRoot,
    resolvePhysical(relativeTarget: string): string | null {
      let cursor = path.resolve(workspaceRoot, relativeTarget);
      const suffix: string[] = [];
      try {
        const realRoot = fs.realpathSync(workspaceRoot);
        for (;;) {
          try {
            return canonicalizeWorkspacePath(
              path.join(fs.realpathSync(cursor), ...suffix),
              realRoot,
            );
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || cursor === workspaceRoot) {
              return null;
            }
            const parent = path.dirname(cursor);
            if (cursor === parent) {
              return null;
            }
            suffix.unshift(path.basename(cursor));
            cursor = parent;
          }
        }
      } catch {
        return null;
      }
    },
    hasSymlinkSegment(relativeTarget: string): boolean {
      let cursor = workspaceRoot;
      for (const segment of relativeTarget.split("/")) {
        cursor = path.join(cursor, segment);
        try {
          if (fs.lstatSync(cursor).isSymbolicLink()) {
            return true;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            break;
          }
          return true;
        }
      }
      return false;
    },
    statTarget(
      relativeTarget: string,
    ): { readonly isDirectory: boolean; readonly nlink: number } | "missing" | "error" {
      try {
        const stat = fs.lstatSync(path.join(workspaceRoot, relativeTarget));
        return { isDirectory: stat.isDirectory(), nlink: stat.nlink };
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "error";
      }
    },
  };
}

function denyGit(message: string): never {
  throw new WorkflowDomainError(message);
}

export function gitHead(gitPort: GitPort, workspace: string): string | null {
  const root = gitPort.realpath(gitPort.exec(workspace, "rev-parse", "--show-toplevel").trim());
  if (root !== workspace) {
    denyGit("The workflow must run at the Git worktree root.");
  }
  const commits = gitPort
    .exec(workspace, "for-each-ref", "--format=%(refname)", "refs/heads/")
    .trim();
  try {
    return gitPort.exec(workspace, "rev-parse", "--verify", "HEAD").trim();
  } catch (error) {
    const symbolic = gitPort.exec(workspace, "symbolic-ref", "-q", "HEAD").trim();
    if (symbolic.startsWith("refs/heads/") && !commits.split("\n").includes(symbolic)) {
      return null;
    }
    throw error;
  }
}

export function assertCleanWorktree(gitPort: GitPort, workspace: string): void {
  if (
    gitPort.exec(
      workspace,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--ignore-submodules=none",
      "-z",
    ) !== ""
  ) {
    denyGit("The Git worktree and index are not clean (including untracked files).");
  }
}

export function verifyUnitCommit(
  gitPort: GitPort,
  workspace: string,
  baseline: string | null,
): string {
  const head = gitHead(gitPort, workspace);
  if (head === null || head === baseline) {
    denyGit("No Git commit was made for this unit.");
  }
  const parents = gitPort.exec(workspace, "show", "-s", "--format=%P", head).trim();
  if (parents !== (baseline ?? "")) {
    denyGit("Expected exactly one non-merge commit on the unit baseline.");
  }
  assertCleanWorktree(gitPort, workspace);
  return head;
}

export function expectWaveIgnored(gitPort: GitPort, workspace: string, slot: string): void {
  for (const probe of [".wave/.dsh-workflows/probe", `${slot}/.01.impl`]) {
    try {
      gitPort.exec(workspace, "check-ignore", "-q", "--", probe);
    } catch (error) {
      throw new WorkflowInfraError(
        infraError(
          "IO_FAILED",
          "Configure Git to ignore .wave/ before starting a workflow (e.g. add '.wave/' to .git/info/exclude or a committed .gitignore).",
          error,
        ),
      );
    }
  }
}

export function assertOnlyPipelineOutputs(gitPort: GitPort, workspace: string): void {
  const allowed = ["benchmarks/", "fitness/", "provness/", "adr/"];
  const entries = gitPort
    .exec(
      workspace,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--ignore-submodules=none",
      "--no-renames",
      "-z",
    )
    .split("\0")
    .filter(Boolean);
  if (
    entries.some(
      (entry) =>
        !allowed.some((prefix) => entry.slice(3).startsWith(prefix))
        || /[DU]/.test(entry.slice(0, 2)),
    )
  ) {
    denyGit(
      "Only generated harness, proof, and ADR files may be dirty at the first pipeline handoff.",
    );
  }
}
