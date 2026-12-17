import fs from "node:fs";
import path from "node:path";
import { err, ok, type Result } from "./core.ids.js";
import { diffTrace, MAX_TRACE_BYTES, parseTrace } from "./core.trace.js";
import type { HandoffUnit, ProtocolTraces } from "./store.handoff.js";

// ── Observed-Trace Shell (host-computed call-graph conformance) ─────────────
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
  if (!info) return;
  if (info.isSymbolicLink() || !info.isDirectory()) {
    fs.rmSync(dir, { force: true });
    return;
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

function readObserved(workspace: string, flowId: string): Result<string, string> {
  const file = path.join(traceDir(workspace), `${flowId}.trace`);
  const dirInfo = fs.lstatSync(traceDir(workspace), { throwIfNoEntry: false });
  if (!dirInfo) return err(`TRACE_UNCOVERED:${flowId} (no ${OBSERVED_TRACE_DIR}/ directory was produced by the test run)`);
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return err(`TRACE_INVALID:${flowId} (${OBSERVED_TRACE_DIR} is not a real directory)`);
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return err(`TRACE_UNCOVERED:${flowId} (no observed ${OBSERVED_TRACE_DIR}/${flowId}.trace)`);
  if (!info.isFile() || info.isSymbolicLink()) return err(`TRACE_INVALID:${flowId} (observed trace is not a regular file)`);
  if (info.size > MAX_TRACE_BYTES) return err(`TRACE_INVALID:${flowId} (observed trace exceeds ${MAX_TRACE_BYTES} bytes)`);
  return ok(fs.readFileSync(file, "utf8"));
}

function clip(text: string | null): string {
  if (text === null) return "<absent>";
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/** Deterministic Fact: Ok when every expected flow has a matching observed trace. */
export function verifyObservedTraces(workspace: string, traces: ProtocolTraces | undefined): Result<TraceVerdict, string> {
  if (traces === undefined) return ok({ tag: "NotRequired", reason: "legacy v1/v2 handoff without protocolTraces" });
  if (traces.tag === "None") return ok({ tag: "NotRequired", reason: traces.reason });
  for (const flow of traces.flows) {
    const expected = parseTrace(flow.trace, "tests");
    if (!expected.ok) return err(`TRACE_INVALID:${flow.id} (expected trace line ${expected.error.line}: ${expected.error.reason})`);
    const source = readObserved(workspace, flow.id);
    if (!source.ok) return source;
    const observed = parseTrace(source.value, "tests");
    if (!observed.ok) return err(`TRACE_INVALID:${flow.id} (observed trace line ${observed.error.line}: ${observed.error.reason})`);
    const diff = diffTrace(expected.value, observed.value);
    if (!diff.ok) {
      const { path: at, expected: e, observed: o } = diff.error;
      return err(`TRACE_MISMATCH:${flow.id}@${at} expected '${clip(e)}' observed '${clip(o)}'`);
    }
  }
  return ok({ tag: "Verified", flows: traces.flows.length });
}

const CORE_FILE_PATTERN = /(?:^|\/)core(?:[._/-]|$)/i;
const JS_TS_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const JS_IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|(?:require|import)\(\s*["']([^"']+)["']\s*\)/g;
const JS_FORBIDDEN_NODE = /^(?:node:)?(?:fs(?:\/promises)?|child_process|http|https|http2|net|dgram|tls|dns|os|process|worker_threads|cluster)$/;
const JS_FORBIDDEN_LAYER = /^(?:\.\.?\/)+(?:.*\/)?(?:host|shell|adapter|adapters|store|io)(?:[./_-]|$)/i;
const RUST_USE_RE = /^\s*use\s+([^;]+);/gm;
const RUST_FORBIDDEN = /\b(?:std::(?:fs|net|process|env)|tokio::(?:fs|net|process)|crate::(?:host|shell|adapter|adapters|store|io))\b/;
const GO_IMPORT_RE = /"([^"]+)"/g;
const GO_FORBIDDEN = /^(?:os|os\/exec|net|net\/http|io\/fs|database\/sql)$|\/(?:host|shell|adapter|adapters|store|io)(?:\/|$)/;
const PY_IMPORT_RE = /^\s*(?:from\s+([A-Za-z0-9_.]+)\s+import|import\s+([A-Za-z0-9_.,\s]+))/gm;
const PY_FORBIDDEN = /^(?:os|subprocess|socket|http|urllib|requests|httpx|aiohttp|pathlib|shutil|sqlite3)(?:\.|$)|(?:^|\.)(?:host|shell|adapter|adapters|store|io)(?:\.|$)/;

function collectRegularFiles(root: string): string[] {
  const info = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink()) return [];
  if (info.isFile()) return [root];
  if (!info.isDirectory()) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...collectRegularFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

function firstForbiddenCoreImport(relPath: string, source: string): string | null {
  if (JS_TS_EXT.test(relPath)) {
    for (const match of source.matchAll(JS_IMPORT_RE)) {
      const spec = match[1] ?? match[2] ?? "";
      if (JS_FORBIDDEN_NODE.test(spec) || JS_FORBIDDEN_LAYER.test(spec)) return spec;
    }
  } else if (relPath.endsWith(".rs")) {
    for (const match of source.matchAll(RUST_USE_RE)) {
      const spec = match[1]?.trim() ?? "";
      if (RUST_FORBIDDEN.test(spec)) return spec;
    }
  } else if (relPath.endsWith(".go")) {
    const importBlocks = source.match(/import\s+(?:\([\s\S]*?\)|"[^"]+")/g) ?? [];
    for (const block of importBlocks) {
      for (const match of block.matchAll(GO_IMPORT_RE)) {
        const spec = match[1] ?? "";
        if (GO_FORBIDDEN.test(spec)) return spec;
      }
    }
  } else if (relPath.endsWith(".py")) {
    for (const match of source.matchAll(PY_IMPORT_RE)) {
      const targets = match[1] ? [match[1]] : (match[2] ?? "").split(",").map((s) => s.trim().split(/\s+/)[0] ?? "");
      for (const spec of targets) {
        if (spec && PY_FORBIDDEN.test(spec)) return spec;
      }
    }
  }
  return null;
}

/** Deterministic Fact: Core files in codeWritePaths must not import I/O or shell/adapter modules. */
export function verifyCoreImportBoundary(workspace: string, codeWritePaths: readonly string[]): Result<void, string> {
  for (const rel of codeWritePaths) {
    for (const abs of collectRegularFiles(path.join(workspace, rel))) {
      const relPosix = path.relative(workspace, abs).replace(/\\/g, "/");
      if (!CORE_FILE_PATTERN.test(relPosix)) continue;
      const source = fs.readFileSync(abs, "utf8");
      const forbidden = firstForbiddenCoreImport(relPosix, source);
      if (forbidden) return err(`CORE_BOUNDARY_VIOLATION:${relPosix}:${forbidden}`);
    }
  }
  return ok(undefined);
}

/** Combined host-computed GATE_BEH checks: core-import boundary + observed trace diff. */
export function verifyGateBehHostChecks(workspace: string, unit: HandoffUnit | undefined): Result<TraceVerdict, string> {
  const boundary = verifyCoreImportBoundary(workspace, unit?.roleInputs.code.writePaths ?? []);
  if (!boundary.ok) return err(`Host core-import boundary check failed; record RecordGateFail with errorSig '${boundary.error}'.`);
  const verdict = verifyObservedTraces(workspace, unit?.protocolTraces);
  if (!verdict.ok) {
    return err(`Host trace check failed; record RecordGateFail with errorSig '${verdict.error}'. Route: code wrong -> Ui.repair.code (trace unchanged); design wrong -> RewindPipeline(wave 2).`);
  }
  return verdict;
}
