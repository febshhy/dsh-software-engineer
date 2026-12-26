import path from "node:path";
import {
  infraError,
  type PluginState,
  parseError,
  type SlotDir,
  WorkflowInfraError,
  WorkflowParseError,
} from "../../packages/dsh-software-engineer/src/core.types.js";
import {
  canonicalizeWorkspacePath,
  type PathOraclePort,
} from "../../packages/dsh-software-engineer/src/guards.js";
import type { GitPort, IdPort } from "../../packages/dsh-software-engineer/src/host.git.js";
import type {
  LoadedRunJournal,
  PersistedRun,
  ResumableSlotSummary,
  RunJournalEvent,
} from "../../packages/dsh-software-engineer/src/store.journal.js";

export type MemoryFsEntry =
  | { readonly kind: "file"; readonly nlink: number }
  | { readonly kind: "dir" }
  | { readonly kind: "symlink"; readonly target: string };

export interface MemoryPathOracle extends PathOraclePort {
  addFile(relPath: string, nlink?: number): void;
  addDir(relPath: string): void;
  addSymlink(relPath: string, target: string): void;
  remove(relPath: string): void;
}

/** Stateful in-memory fake of PathOraclePort matching POSIX symlink/hardlink/realpath semantics. */
export function createMemoryPathOracle(workspaceRoot = "/mem-ws"): MemoryPathOracle {
  const entries = new Map<string, MemoryFsEntry>([["", { kind: "dir" }]]);
  const rootPosix = path.posix.normalize(workspaceRoot.replace(/\\/g, "/")).replace(/\/+$/, "");

  function ensureParentDirs(rel: string): void {
    const parts = rel.split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!entries.has(dir)) {
        entries.set(dir, { kind: "dir" });
      }
    }
  }

  function resolvePosix(relInput: string): string | null {
    const absStart = path.posix.resolve(rootPosix, relInput);
    let current = rootPosix;
    const relFromRoot = path.posix.relative(rootPosix, absStart);
    if (relFromRoot === ".." || relFromRoot.startsWith("../")) {
      return canonicalizeWorkspacePath(absStart, rootPosix);
    }
    const queue = relFromRoot === "" ? [] : relFromRoot.split("/");
    let hops = 0;
    while (queue.length > 0) {
      const seg = queue.shift()!;
      if (!seg || seg === ".") {
        continue;
      }
      if (seg === "..") {
        current = path.posix.dirname(current);
        continue;
      }
      const nextAbs = path.posix.join(current, seg);
      if (!nextAbs.startsWith(`${rootPosix}/`) && nextAbs !== rootPosix) {
        current = nextAbs;
        continue;
      }
      const relKey = nextAbs === rootPosix ? "" : nextAbs.slice(rootPosix.length + 1);
      const entry = entries.get(relKey);
      if (!entry) {
        current = path.posix.join(nextAbs, ...queue);
        break;
      }
      if (entry.kind === "symlink") {
        hops += 1;
        if (hops > 20) {
          return null;
        }
        const linkTarget = entry.target.startsWith("/")
          ? path.posix.normalize(entry.target)
          : path.posix.resolve(path.posix.dirname(nextAbs), entry.target);
        if (!linkTarget.startsWith(`${rootPosix}/`) && linkTarget !== rootPosix) {
          return canonicalizeWorkspacePath(path.posix.join(linkTarget, ...queue), rootPosix);
        }
        const rem =
          linkTarget === rootPosix ? [] : linkTarget.slice(rootPosix.length + 1).split("/");
        current = rootPosix;
        queue.unshift(...rem);
        continue;
      }
      current = nextAbs;
    }
    return canonicalizeWorkspacePath(current, rootPosix);
  }

  return {
    workspaceRoot: rootPosix,
    addFile(relPath: string, nlink = 1) {
      const norm = relPath.replace(/^\/+|\/+$/g, "");
      ensureParentDirs(norm);
      entries.set(norm, { kind: "file", nlink });
    },
    addDir(relPath: string) {
      const norm = relPath.replace(/^\/+|\/+$/g, "");
      ensureParentDirs(norm);
      entries.set(norm, { kind: "dir" });
    },
    addSymlink(relPath: string, target: string) {
      const norm = relPath.replace(/^\/+|\/+$/g, "");
      ensureParentDirs(norm);
      entries.set(norm, { kind: "symlink", target });
    },
    remove(relPath: string) {
      entries.delete(relPath.replace(/^\/+|\/+$/g, ""));
    },
    resolvePhysical(relativeTarget: string): string | null {
      return resolvePosix(relativeTarget);
    },
    hasSymlinkSegment(relativeTarget: string): boolean {
      const parts = relativeTarget.split("/").filter(Boolean);
      let acc = "";
      for (const seg of parts) {
        acc = acc ? `${acc}/${seg}` : seg;
        const entry = entries.get(acc);
        if (!entry) {
          break;
        }
        if (entry.kind === "symlink") {
          return true;
        }
      }
      return false;
    },
    statTarget(relativeTarget: string) {
      const norm = relativeTarget.replace(/^\/+|\/+$/g, "");
      const entry = entries.get(norm);
      if (!entry) {
        return "missing";
      }
      if (entry.kind === "dir") {
        return { isDirectory: true, nlink: 2 };
      }
      if (entry.kind === "symlink") {
        return { isDirectory: false, nlink: 1 };
      }
      return { isDirectory: false, nlink: entry.nlink };
    },
  };
}

export interface MemoryGitRepoState {
  workspace: string;
  entries: Set<string>;
  ignoredPrefixes: Set<string>;
  dirtyFiles: string[];
  head: string | null;
}

/** Stateful in-memory fake implementing GitPort without spawning git processes. */
export function createMemoryGitPort(initial: Partial<MemoryGitRepoState> = {}): GitPort & {
  readonly state: MemoryGitRepoState;
} {
  const state: MemoryGitRepoState = {
    workspace: initial.workspace ?? "/mem-repo",
    entries: new Set(initial.entries ?? [".gitignore", "README.md"]),
    ignoredPrefixes: new Set(initial.ignoredPrefixes ?? [".wave/"]),
    dirtyFiles: [...(initial.dirtyFiles ?? [])],
    head: initial.head === undefined ? "a".repeat(40) : initial.head,
  };

  return {
    state,
    exec(workspace: string, ...args: string[]): string {
      if (workspace !== state.workspace) {
        throw new WorkflowInfraError(infraError("GIT_FAILED", `Unknown workspace: ${workspace}`));
      }
      const cmd = args[0];
      if (cmd === "rev-parse" && args.includes("--show-toplevel")) {
        return `${state.workspace}\n`;
      }
      if (cmd === "rev-parse" && args.includes("HEAD")) {
        if (!state.head) {
          throw new WorkflowInfraError(infraError("GIT_FAILED", "No HEAD commit"));
        }
        return `${state.head}\n`;
      }
      if (cmd === "status" && args.includes("--porcelain=v1")) {
        return state.dirtyFiles.map((f) => `?? ${f}\0`).join("");
      }
      if (cmd === "check-ignore") {
        const probe = args.at(-1) ?? "";
        const ignored = [...state.ignoredPrefixes].some((p) => probe.startsWith(p));
        if (!ignored) {
          throw new WorkflowInfraError(infraError("GIT_FAILED", `Not ignored: ${probe}`));
        }
        return "";
      }
      throw new WorkflowInfraError(
        infraError("GIT_FAILED", `Unsupported git command: ${args.join(" ")}`),
      );
    },
    realpath(target: string): string {
      if (target === state.workspace) {
        return state.workspace;
      }
      const rel = path.posix.relative(state.workspace, target);
      if (!rel.startsWith("..") && state.entries.has(rel)) {
        return target;
      }
      throw new WorkflowInfraError(infraError("IO_FAILED", `ENOENT: ${target}`));
    },
    entryExists(file: string): boolean {
      const rel = path.posix.relative(state.workspace, file);
      return rel === "" || state.entries.has(rel);
    },
  };
}

/** Deterministic RFC 9562 UUIDv7-compatible IdPort fake with strictly monotonic ordering. */
export function createMemoryIdPort(startMs = 1_700_000_000_000): IdPort {
  let ms = startMs;
  let seq = 0;
  return {
    nextId(): string {
      seq += 1;
      if (seq > 0xfff) {
        seq = 0;
        ms += 1;
      }
      const tsHex = ms.toString(16).padStart(12, "0");
      const seqHex = (0x7000 | seq).toString(16).padStart(4, "0");
      const varHex = (0x8000 | (seq & 0x3fff)).toString(16).padStart(4, "0");
      const randHex = seq.toString(16).padStart(12, "0");
      return `${tsHex.slice(0, 8)}-${tsHex.slice(8, 12)}-${seqHex}-${varHex}-${randHex}`;
    },
  };
}

export interface RunJournalContractAdapter {
  load(scope: string): LoadedRunJournal;
  append(
    scope: string,
    expectedSequence: number | undefined,
    record: PersistedRun,
    event: object,
  ): number;
  readEvents(scope: string, limit: number): readonly RunJournalEvent[];
  recordSlotLink(scope: string, slotDir: SlotDir, record: PersistedRun): void;
  findLatestForSlot(
    slotDir: SlotDir,
  ): { readonly record: PersistedRun; readonly sourceScope: string } | undefined;
  listResumableSlots(): readonly ResumableSlotSummary[];
}

function isTerminal(state: PluginState): boolean {
  return state.tag === "Idle" || state.tag === "Halted";
}

/** Stateful in-memory fake implementing the RunJournal persistence contract. */
export function createMemoryRunJournal(): RunJournalContractAdapter {
  const streams = new Map<
    string,
    Array<{ sequence: number; record: PersistedRun; event: object }>
  >();
  const slotPointers = new Map<
    string,
    { slotDir: SlotDir; scope: string; runId: string; active: boolean }
  >();

  return {
    load(scope: string): LoadedRunJournal {
      const frames = streams.get(scope);
      if (!frames || frames.length === 0) {
        return { record: undefined, sequence: 0 };
      }
      const last = frames[frames.length - 1]!;
      return { record: structuredClone(last.record), sequence: last.sequence };
    },
    append(
      scope: string,
      expectedSequence: number | undefined,
      record: PersistedRun,
      event: object,
    ): number {
      const frames = streams.get(scope) ?? [];
      if (expectedSequence !== undefined && frames.length !== expectedSequence) {
        throw new WorkflowInfraError(infraError("SLOT_CONFLICT", "Run journal changed since load"));
      }
      if (frames.length > 0) {
        const prev = frames[frames.length - 1]!.record;
        if (prev.runId !== record.runId && !isTerminal(prev.state)) {
          throw new WorkflowInfraError(
            infraError("SLOT_CONFLICT", "A different run is already active"),
          );
        }
      }
      const sequence = frames.length + 1;
      frames.push({ sequence, record: structuredClone(record), event: structuredClone(event) });
      streams.set(scope, frames);
      return sequence;
    },
    readEvents(scope: string, limit: number): readonly RunJournalEvent[] {
      if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new WorkflowParseError(
          parseError("Run journal event limit must be a nonnegative integer"),
        );
      }
      if (limit === 0) {
        return [];
      }
      const frames = streams.get(scope) ?? [];
      return frames.slice(Math.max(0, frames.length - limit)).map((f) => ({
        sequence: f.sequence,
        runId: f.record.runId,
        event: structuredClone(f.event),
      }));
    },
    recordSlotLink(scope: string, slotDir: SlotDir, record: PersistedRun): void {
      if (record.state.tag === "Idle") {
        const existing = slotPointers.get(slotDir);
        if (existing && existing.scope !== scope && existing.active) {
          return;
        }
      }
      slotPointers.set(slotDir, {
        slotDir,
        scope,
        runId: record.runId,
        active: record.state.tag !== "Idle",
      });
    },
    findLatestForSlot(slotDir: SlotDir) {
      const ptr = slotPointers.get(slotDir);
      if (!ptr || !ptr.active) {
        return undefined;
      }
      const loaded = this.load(ptr.scope);
      if (
        loaded.record
        && loaded.record.state.tag !== "Idle"
        && loaded.record.ownedSlot === slotDir
      ) {
        return { record: loaded.record, sourceScope: ptr.scope };
      }
      return undefined;
    },
    listResumableSlots(): readonly ResumableSlotSummary[] {
      const out: ResumableSlotSummary[] = [];
      for (const ptr of slotPointers.values()) {
        if (!ptr.active) {
          continue;
        }
        const loaded = this.load(ptr.scope);
        const record = loaded.record;
        if (!record || record.state.tag === "Idle" || record.ownedSlot !== ptr.slotDir) {
          continue;
        }
        const state = record.state;
        out.push({
          slotDir: ptr.slotDir,
          runId: record.runId,
          stateTag: state.tag,
          ...(state.tag === "Pipeline" ? { wave: state.wave } : {}),
          ...(state.tag === "WaitingSignOff" && state.afterWave !== undefined
            ? { afterWave: state.afterWave }
            : {}),
          ...(state.tag === "Impl" ? { unitId: state.activeUnit } : {}),
        });
      }
      return out.sort((a, b) => {
        if (a.slotDir < b.slotDir) {
          return -1;
        }
        return a.slotDir > b.slotDir ? 1 : 0;
      });
    },
  };
}
