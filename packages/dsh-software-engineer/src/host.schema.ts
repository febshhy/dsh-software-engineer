// Tool parameter/output JSON schemas and output renderer for workflow_transition.

import { BAND_ORDER } from "./core.pipeline.js";
import { ALL_GATES, ALL_WORKER_ROLES, STRATEGY_REGISTRY, VARIANT_REGISTRY } from "./core.types.js";
import type { JsonSchemaNode } from "./host.types.js";
import {
  formatHandoffIndexText,
  formatHandoffUnitText,
  type HandoffIndexEntry,
  type HandoffUnit,
} from "./store.handoff.js";

const TRANSITION_TAGS = [
  "GetRun",
  "ReadGraph",
  "ReadHandoff",
  "EvaluateDiagrams",
  "StartPipeline",
  "AdvanceWave",
  "RewindPipeline",
  "EnterWaitingSignOff",
  "StartImplUnit",
  "PrepareWorker",
  "PrepareRepair",
  "CancelWorker",
  "RecordWorkerResult",
  "RecordGatePass",
  "RecordGateFail",
  "SkipCleanUnit",
  "RecordCommit",
  "CleanupCompleted",
  "StartMigration",
  "ResumeRun",
  "Halt",
  "Reset",
  "ConfigureBand",
  "CompleteBand",
  "RetryRejectedResearch",
];

function stringNode(description: string): JsonSchemaNode {
  return { type: "string", description };
}

export const WORKFLOW_TRANSITION_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    tag: { type: "string", enum: TRANSITION_TAGS },
    runId: stringNode(
      "Exact active run ID from GetRun. Omit for Idle starts and previews, GetRun and ReadGraph.",
    ),
    slotDir: stringNode(
      "Owned workspace-relative .wave/<slug> slot. Required when starting a run.",
    ),
    fileName: stringNode("Exact numbered implementation handoff, e.g. .01.impl."),
    unitId: stringNode("Unit ID from the validated handoff (migration for migration gates)."),
    nodeId: stringNode(
      "Stable logical node ID. In implementation, prefix it with the current unit ID and a dot.",
    ),
    attemptId: stringNode("Exact attempt returned by PrepareWorker or PrepareRepair."),
    rejectionAttemptId: stringNode(
      "Recorded rejected RCi attempt authorizing the matching upstream research retry.",
    ),
    wave: { type: "integer", description: "Pipeline wave target for AdvanceWave/RewindPipeline." },
    affectedNodeIds: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      maxItems: 128,
      uniqueItems: true,
      description:
        "RewindPipeline only: changed nodes in the target wave for unchanged topology. Omit for a full rewind.",
    },
    band: { type: "string", enum: [...BAND_ORDER] },
    nodes: {
      type: "array",
      items: {
        type: "object",
        required: ["nodeId", "role", "dependsOn"],
        additionalProperties: false,
        properties: {
          nodeId: stringNode("Stable node ID declared before its band starts."),
          role: { type: "string", enum: [...ALL_WORKER_ROLES] },
          dependsOn: { type: "array", items: { type: "string" } },
          writeScope: {
            type: "object",
            required: ["tag"],
            additionalProperties: false,
            properties: {
              tag: { type: "string", enum: ["ReadOnly", "Prefixes"] },
              prefixes: { type: "array", items: { type: "string" } },
            },
          },
        },
      },
    },
    epoch: { type: "integer", description: "Exact current gate epoch from GetRun." },
    gate: { type: "string", enum: [...ALL_GATES] },
    role: { type: "string", enum: [...ALL_WORKER_ROLES] },
    writeScope: {
      type: "object",
      required: ["tag"],
      additionalProperties: false,
      properties: {
        tag: { type: "string", enum: ["ReadOnly", "Prefixes"] },
        prefixes: { type: "array", items: { type: "string" } },
      },
    },
    skipReason: stringNode(
      "Required evidence-based reason for an explicitly empty optional FVi, Si, HARNESS, or AFVi band.",
    ),
    status: { type: "string", enum: ["done", "evolved", "failed"] },
    verificationTier: { type: "string", enum: ["pbt_fuzz", "targeted_fv", "fv_fuzz"] },
    reason: stringNode(
      "Short explanation for rewind, cancellation, failed worker result, or halt.",
    ),
    errorSig: stringNode("Canonical, stable gate failure signature."),
    limit: { type: "integer", description: "Maximum event or handoff index rows, 1–30." },
    offset: { type: "integer", description: "Zero-based start position for a handoff index page." },
    allowedTargets: { type: "array", items: { type: "string" } },
    targetsToDelete: { type: "array", items: { type: "string" } },
    variant: { type: "string", enum: [...VARIANT_REGISTRY] },
    strategies: { type: "array", items: { type: "string", enum: [...STRATEGY_REGISTRY] } },
  },
  required: ["tag"],
  additionalProperties: false,
};

export const WORKFLOW_TRANSITION_OUTPUT_SCHEMA: JsonSchemaNode = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    summary: { type: "string" },
    data: { type: "object", additionalProperties: true },
  },
  required: ["ok", "summary"],
  additionalProperties: false,
};

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function renderTransitionOutput(
  args: unknown,
  value: unknown,
): [{ type: "text"; text: string }] {
  if (fields(args).tag === "ReadHandoff") {
    const res = fields(value);
    const data = fields(res.data);
    if (res.ok === true && typeof data.fileName === "string") {
      if (data.unit !== undefined && typeof data.unit === "object" && data.unit !== null) {
        return [
          { type: "text", text: formatHandoffUnitText(data.fileName, data.unit as HandoffUnit) },
        ];
      }
      if (
        Array.isArray(data.units)
        && typeof data.totalUnits === "number"
        && typeof data.metadata === "object"
        && data.metadata !== null
      ) {
        const meta = data.metadata as { sequence: number; summary: string };
        const offset =
          typeof fields(args).offset === "number" ? (fields(args).offset as number) : 0;
        return [
          {
            type: "text",
            text: formatHandoffIndexText(
              data.fileName,
              meta,
              data.totalUnits,
              offset,
              data.units as readonly HandoffIndexEntry[],
            ),
          },
        ];
      }
    }
  }
  return [{ type: "text", text: JSON.stringify(value) }];
}
