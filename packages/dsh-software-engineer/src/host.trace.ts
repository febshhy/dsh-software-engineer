import fs from "node:fs";
import path from "node:path";
import { err, ok, type Result } from "./core.ids.js";
import { diffTrace, MAX_TRACE_BYTES, parseTrace } from "./core.trace.js";
import type { ProtocolTraces } from "./store.handoff.js";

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
