import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { infraError, WorkflowInfraError } from "./core.types.js";
import { canonicalizeWorkspacePath, type PathOraclePort } from "./guards.js";

// ── Node Git, Clock, ID & Filesystem Ports ──────────────────────────────────

export interface ClockPort {
  now(): number;
}

export interface IdPort {
  nextId(): string;
}

export const DEFAULT_CLOCK_PORT: ClockPort = {
  now: () => Date.now(),
};

export const DEFAULT_ID_PORT: IdPort = {
  nextId: () => crypto.randomUUID(),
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
        if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") return false;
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
            return canonicalizeWorkspacePath(path.join(fs.realpathSync(cursor), ...suffix), realRoot);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || cursor === workspaceRoot) {
              return null;
            }
            const parent = path.dirname(cursor);
            if (cursor === parent) return null;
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
          if (fs.lstatSync(cursor).isSymbolicLink()) return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
          return true;
        }
      }
      return false;
    },
    statTarget(
      relativeTarget: string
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
