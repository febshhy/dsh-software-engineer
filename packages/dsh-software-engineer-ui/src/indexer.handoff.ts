// Host-side read-only .NN.impl handoff JSON parser for Workflow UI indexing.

import fs from "node:fs";
import path from "node:path";
import {
  isGateName,
  isRecord,
  type UiHandoffSummary,
  type UiHandoffUnit,
  type UiProtocolBlock,
} from "./core.js";

const MAX_HANDOFF_READ_BYTES = 524_288;

function asStringArray(v: unknown): string[] {
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
}

function collectUnitTraceFlows(
  unitId: string,
  sourcePath: string,
  traces: unknown,
  out: UiProtocolBlock[],
): void {
  if (!isRecord(traces) || traces.tag !== "Traces" || !Array.isArray(traces.flows)) {
    return;
  }
  for (const flow of traces.flows.slice(0, 32)) {
    if (
      !isRecord(flow)
      || typeof flow.id !== "string"
      || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(flow.id)
    ) {
      continue;
    }
    if (typeof flow.trace !== "string" || !flow.trace.trim() || flow.trace.length > 32_768) {
      continue;
    }
    out.push({
      sourcePath,
      label: `Expected test · ${unitId} · ${flow.id}`,
      text: flow.trace,
    });
  }
}

function collectGateCriteria(gates: unknown): Record<string, readonly string[]> {
  const out: Record<string, readonly string[]> = {};
  if (!isRecord(gates)) {
    return out;
  }
  for (const [gk, gv] of Object.entries(gates)) {
    if (!isGateName(gk)) {
      continue;
    }
    const items = asStringArray(gv).slice(0, 8);
    if (items.length > 0) {
      out[gk] = items;
    }
  }
  return out;
}

export function parseHandoffJsonReadOnly(
  fullPath: string,
  sourcePath?: string,
): {
  readonly protocols?: readonly UiProtocolBlock[];
  readonly ok: boolean;
  readonly units: readonly UiHandoffUnit[];
  readonly summary?: UiHandoffSummary;
} {
  try {
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_HANDOFF_READ_BYTES) {
      return { ok: false, units: [] };
    }
    const text = fs.readFileSync(fullPath, "utf8").trim();
    if (!text.startsWith("{")) {
      return { ok: false, units: [] };
    }
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!Array.isArray(parsed.units)) {
      return { ok: false, units: [] };
    }
    const units: UiHandoffUnit[] = [];
    const protocols: UiProtocolBlock[] = [];
    for (const item of parsed.units) {
      if (!isRecord(item) || typeof item.id !== "string" || !item.id) {
        continue;
      }
      const traces = item.protocolTraces;
      if (sourcePath) {
        collectUnitTraceFlows(item.id, sourcePath, traces, protocols);
      }
      const dependsOn = asStringArray(item.dependsOn);
      const requiredGates = Array.isArray(item.requiredGates)
        ? item.requiredGates.filter(isGateName)
        : [];
      const ri = isRecord(item.roleInputs) ? item.roleInputs : undefined;
      const codeWp = isRecord(ri?.code) ? asStringArray(ri.code.writePaths) : [];
      const testWp = isRecord(ri?.tests) ? asStringArray(ri.tests.writePaths) : [];
      const writePaths = [...new Set([...codeWp, ...testWp])];
      const frIds = asStringArray(item.frIds);
      const invariantSlugs = asStringArray(item.invariantSlugs);
      const domainShapes = asStringArray(item.domainShapes);
      const errorTypes = asStringArray(item.errorTypes);
      const portDeps = asStringArray(item.portDeps);
      const requirements = isRecord(ri?.code)
        ? asStringArray(ri.code.requirements).slice(0, 12)
        : [];
      const testCases = isRecord(ri?.tests) ? asStringArray(ri.tests.cases).slice(0, 12) : [];
      const gateCriteria = collectGateCriteria(ri?.gates);
      const protocolReason =
        isRecord(traces)
        && traces.tag === "None"
        && typeof traces.reason === "string"
        && traces.reason.trim()
          ? traces.reason.trim().slice(0, 140)
          : undefined;
      units.push({
        id: item.id,
        ...(typeof item.slug === "string" && item.slug.trim() ? { slug: item.slug.trim() } : {}),
        ...(typeof item.waveGroup === "number" && Number.isInteger(item.waveGroup)
          ? { waveGroup: item.waveGroup }
          : {}),
        dependsOn,
        requiredGates,
        writePaths,
        ...(frIds.length > 0 ? { frIds } : {}),
        ...(invariantSlugs.length > 0 ? { invariantSlugs } : {}),
        ...(domainShapes.length > 0 ? { domainShapes } : {}),
        ...(errorTypes.length > 0 ? { errorTypes } : {}),
        ...(portDeps.length > 0 ? { portDeps } : {}),
        ...(codeWp.length > 0 ? { codePaths: codeWp } : {}),
        ...(testWp.length > 0 ? { testPaths: testWp } : {}),
        ...(requirements.length > 0 ? { requirements } : {}),
        ...(testCases.length > 0 ? { testCases } : {}),
        ...(Object.keys(gateCriteria).length > 0 ? { gateCriteria } : {}),
        ...(protocolReason ? { protocolReason } : {}),
        ...(sourcePath ? { handoffFile: path.basename(sourcePath) } : {}),
      });
    }
    const meta = isRecord(parsed.metadata) ? parsed.metadata : undefined;
    const frCoverage = meta ? asStringArray(meta.frCoverage) : [];
    const verifiedInvariants = meta ? asStringArray(meta.verifiedInvariants) : [];
    const deferredFrs = meta ? asStringArray(meta.deferredFrs) : [];
    const summaryText =
      meta && typeof meta.summary === "string" && meta.summary.trim().length > 0
        ? meta.summary.trim()
        : undefined;
    const variant =
      meta && typeof meta.variant === "string" && meta.variant.trim()
        ? meta.variant.trim()
        : undefined;
    const strategies = meta ? asStringArray(meta.strategies) : [];
    const sequence =
      meta && typeof meta.sequence === "number" && Number.isInteger(meta.sequence)
        ? meta.sequence
        : undefined;
    const summary: UiHandoffSummary | undefined =
      summaryText
      || frCoverage.length > 0
      || verifiedInvariants.length > 0
      || deferredFrs.length > 0
      || variant
        ? {
            ...(summaryText ? { summary: summaryText } : {}),
            frCoverage,
            verifiedInvariants,
            deferredFrs,
            ...(variant ? { variant } : {}),
            ...(strategies.length > 0 ? { strategies } : {}),
            ...(sequence !== undefined ? { sequence } : {}),
          }
        : undefined;
    return { ok: true, units, protocols, ...(summary ? { summary } : {}) };
  } catch {
    return { ok: false, units: [] };
  }
}
