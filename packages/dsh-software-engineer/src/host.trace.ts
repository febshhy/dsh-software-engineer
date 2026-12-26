import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { err, ok, type Result } from "./core.ids.js";
import { importLanguage, importSpecifiers, type Language } from "./core.imports.js";
import { diffTrace, MAX_TRACE_BYTES, parseTrace } from "./core.trace.js";
import type { HandoffUnit, ProtocolTraces } from "./store.handoff.js";

//
// The recording harness of a unit's conformance tests writes one canonical
// trace per flow to `.dsh-traces/<flowId>.trace` while GATE_BEH runs the test
// suite. The host (never an LLM) parses and diffs those files against the
// handoff's protocolTraces. The directory is cleared when GATE_BEH is prepared,
// so only traces produced by that gate's own test run can satisfy the check.

export const OBSERVED_TRACE_DIR = ".dsh-traces";

export type TraceVerdict =
  | { readonly tag: "Verified"; readonly flows: number }
  | { readonly tag: "NotRequired"; readonly reason: string };

function traceDir(workspace: string): string {
  return path.join(workspace, OBSERVED_TRACE_DIR);
}

/** Removes stale observed traces; refuses to follow a symlinked directory. */
export function resetObservedTraces(workspace: string): void {
  const dir = traceDir(workspace);
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!info) {
    return;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    fs.rmSync(dir, { force: true });
    return;
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

function readObserved(workspace: string, flowId: string): Result<string, string> {
  const dir = traceDir(workspace);
  const file = path.join(dir, `${flowId}.trace`);
  const dirInfo = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!dirInfo) {
    return err(
      `TRACE_UNCOVERED:${flowId} (no ${OBSERVED_TRACE_DIR}/ directory was produced by the test run)`,
    );
  }
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
    return err(`TRACE_INVALID:${flowId} (${OBSERVED_TRACE_DIR} is not a real directory)`);
  }
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") {
      return err(`TRACE_UNCOVERED:${flowId} (no observed ${OBSERVED_TRACE_DIR}/${flowId}.trace)`);
    }
    return err(`TRACE_INVALID:${flowId} (observed trace is not a regular file)`);
  }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) {
      return err(`TRACE_INVALID:${flowId} (observed trace is not a regular file)`);
    }
    if (info.size > MAX_TRACE_BYTES) {
      return err(`TRACE_INVALID:${flowId} (observed trace exceeds ${MAX_TRACE_BYTES} bytes)`);
    }
    return ok(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

function clip(text: string | null): string {
  if (text === null) {
    return "<absent>";
  }
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/** Deterministic Fact: Ok when every expected flow has a matching observed trace. */
export function verifyObservedTraces(
  workspace: string,
  traces: ProtocolTraces,
): Result<TraceVerdict, string> {
  if (traces.tag === "None") {
    return ok({ tag: "NotRequired", reason: traces.reason });
  }
  for (const flow of traces.flows) {
    const expected = parseTrace(flow.trace, "tests");
    if (!expected.ok) {
      return err(
        `TRACE_INVALID:${flow.id} (expected trace line ${expected.error.line}: ${expected.error.reason})`,
      );
    }
    const source = readObserved(workspace, flow.id);
    if (!source.ok) {
      return source;
    }
    const observed = parseTrace(source.value, "tests");
    if (!observed.ok) {
      return err(
        `TRACE_INVALID:${flow.id} (observed trace line ${observed.error.line}: ${observed.error.reason})`,
      );
    }
    const diff = diffTrace(expected.value, observed.value);
    if (!diff.ok) {
      const { path: at, expected: e, observed: o } = diff.error;
      return err(`TRACE_MISMATCH:${flow.id}@${at} expected '${clip(e)}' observed '${clip(o)}'`);
    }
  }
  return ok({ tag: "Verified", flows: traces.flows.length });
}

const CORE_FILE_PATTERN = /(?:^|\/)core(?:[._/-]|$)/i;
const JS_FORBIDDEN_NODE =
  /^(?:node:)?(?:fs(?:\/promises)?|child_process|http|https|http2|net|dgram|tls|dns|os|process|worker_threads|cluster)$/;
const JS_FORBIDDEN_LAYER =
  /^(?:\.\.?\/)+(?:.*\/)?(?:host|shell|adapter|adapters|store|io|view|browser)(?:[./_-]|$)/i;
const RUST_FORBIDDEN =
  /\b(?:std::(?:fs|net|process|env)|tokio::(?:fs|net|process)|crate::(?:host|shell|adapter|adapters|store|io))\b/;
const GO_FORBIDDEN =
  /^(?:os|os\/exec|net|net\/http|io\/fs|database\/sql)$|\/(?:host|shell|adapter|adapters|store|io)(?:\/|$)/;
const PY_FORBIDDEN =
  /^(?:os|subprocess|socket|http|urllib|requests|httpx|aiohttp|pathlib|shutil|sqlite3)(?:\.|$)|(?:^|\.)(?:host|shell|adapter|adapters|store|io)(?:\.|$)/;

function collectRegularFiles(root: string): string[] {
  const info = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink()) {
    return [];
  }
  if (info.isFile()) {
    return [root];
  }
  if (!info.isDirectory()) {
    return [];
  }
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectRegularFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

const forbidden: Record<Language, readonly RegExp[]> = {
  js: [JS_FORBIDDEN_NODE, JS_FORBIDDEN_LAYER],
  rs: [RUST_FORBIDDEN],
  go: [GO_FORBIDDEN],
  py: [PY_FORBIDDEN],
};

function forbiddenImport(language: Language, bytes: Buffer): string | null {
  for (const spec of importSpecifiers(language, bytes.toString("utf8"))) {
    if (forbidden[language].some((pattern) => pattern.test(spec))) {
      return spec;
    }
  }
  return null;
}

const MAX_CORE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_CACHE_ENTRIES = 1024;

function createImportMemoCache(maxEntries: number): {
  readonly get: (key: string) => string | null | undefined;
  readonly set: (key: string, forbidden: string | null) => void;
} {
  const cache = new Map<string, string | null>();
  return {
    get(key) {
      if (!cache.has(key)) {
        return undefined;
      }
      const hit = cache.get(key) ?? null;
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    },
    set(key, violation) {
      if (cache.has(key)) {
        cache.delete(key);
      } else if (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) {
          cache.delete(oldest);
        }
      }
      cache.set(key, violation);
    },
  };
}

const defaultImportMemo = createImportMemoCache(MAX_IMPORT_CACHE_ENTRIES);

function checkFileImports(abs: string, language: Language): Result<string | null, string> {
  let fd: number;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return ok(null);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return ok(null);
    }
    if (st.size > MAX_CORE_FILE_BYTES) {
      return err("FILE_TOO_LARGE");
    }
    const bytes = fs.readFileSync(fd);
    const cacheKey = `${language}\0${createHash("sha256").update(bytes).digest("hex")}`;
    const cached = defaultImportMemo.get(cacheKey);
    if (cached !== undefined) {
      return ok(cached);
    }
    const spec = forbiddenImport(language, bytes);
    defaultImportMemo.set(cacheKey, spec);
    return ok(spec);
  } finally {
    fs.closeSync(fd);
  }
}

/** Deterministic Fact: Core files in codeWritePaths must not import I/O or shell/adapter modules. */
export function verifyCoreImportBoundary(
  workspace: string,
  codeWritePaths: readonly string[],
): Result<void, string> {
  const visited = new Set<string>();
  for (const rel of new Set(codeWritePaths)) {
    for (const abs of collectRegularFiles(path.join(workspace, rel))) {
      const relPosix = path.relative(workspace, abs).replace(/\\/g, "/");
      if (visited.has(abs) || !CORE_FILE_PATTERN.test(relPosix)) {
        continue;
      }
      const language = importLanguage(relPosix);
      if (!language) {
        continue;
      }
      visited.add(abs);
      const checked = checkFileImports(abs, language);
      if (!checked.ok) {
        return err(`CORE_BOUNDARY_VIOLATION:${relPosix}:${checked.error}`);
      }
      if (checked.value !== null) {
        return err(`CORE_BOUNDARY_VIOLATION:${relPosix}:${checked.value}`);
      }
    }
  }
  return ok(undefined);
}

/** Combined host-computed GATE_BEH checks: core-import boundary + observed trace diff. */
export function verifyGateBehHostChecks(
  workspace: string,
  unit: HandoffUnit | undefined,
): Result<TraceVerdict, string> {
  const boundary = verifyCoreImportBoundary(workspace, unit?.roleInputs.code.writePaths ?? []);
  if (!boundary.ok) {
    return err(
      `Host core-import boundary check failed; record RecordGateFail with errorSig '${boundary.error}'.`,
    );
  }
  if (!unit) {
    return ok({ tag: "NotRequired", reason: "no handoff unit" });
  }
  const verdict = verifyObservedTraces(workspace, unit.protocolTraces);
  if (!verdict.ok) {
    return err(
      `Host trace check failed; record RecordGateFail with errorSig '${verdict.error}'. Route: code wrong -> Ui.repair.code (trace unchanged); design wrong -> RewindPipeline(wave 2).`,
    );
  }
  return verdict;
}
