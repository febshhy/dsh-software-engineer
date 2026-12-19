import {
  ALL_WORKER_ROLES,
  asNonEmptyString,
  canonicalizeWorkspacePathPure,
  err,
  type GateAttemptIdentity,
  type GateName,
  type ImplContinuation,
  isNodeId,
  normalizeSlotDir,
  ok,
  type ParseError,
  type PluginInput,
  parseAttemptId,
  parseError,
  parsePositiveEpoch,
  parseSessionId,
  parseUnitId,
  type Result,
  VALID_GATES,
  VALID_ROLES,
  VALID_STRATEGIES,
  VALID_TIERS,
  VALID_VARIANTS,
  type VerificationTier,
  type WaveNumber,
  type WorkerRole,
  type WorkflowStrategy,
  type WorkflowVariant,
  type WriteScope,
} from "./core.types.js";

export { checkWorktreeStage, parseGuardConfig, parseWorktreeStage } from "./core.config.js";
export { ALL_WORKER_ROLES, normalizeSlotDir };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ── Deterministic Plugin State Machine ──────────────────────────────────────

function parseWaveNumber(v: unknown): WaveNumber | null {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 4) {
    return null;
  }
  return v as WaveNumber;
}

function parseVerificationTier(v: unknown): VerificationTier | null {
  if (v === undefined) return "pbt_fuzz";
  if (typeof v === "string" && VALID_TIERS.has(v)) {
    return v as VerificationTier;
  }
  return null;
}

function parseContinuation(raw: Record<string, unknown>): ImplContinuation | null {
  if (raw.continuation !== undefined) {
    if (raw.continuation === "NextUnit" || raw.continuation === "NextImplFile" || raw.continuation === "Final") {
      return raw.continuation;
    }
    return null;
  }
  if (typeof raw.hasNextImplFile !== "boolean") return null;
  if (raw.hasNextUnit !== undefined && typeof raw.hasNextUnit !== "boolean") return null;
  if (raw.hasNextUnit === true) return "NextUnit";
  return raw.hasNextImplFile ? "NextImplFile" : "Final";
}

function parseGateAttemptIdentity(raw: Record<string, unknown>): GateAttemptIdentity | null {
  const unitRes = parseUnitId(raw.unitId);
  const attemptRes = parseAttemptId(raw.attemptId);
  const epochRes = parsePositiveEpoch(raw.epoch);
  const { gate } = raw;
  if (!unitRes.ok || !attemptRes.ok || !epochRes.ok || typeof gate !== "string" || !VALID_GATES.has(gate)) {
    return null;
  }
  return { unitId: unitRes.value, gate: gate as GateName, epoch: epochRes.value, attemptId: attemptRes.value };
}

function parseGateArray(v: unknown): readonly GateName[] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const out: GateName[] = [];
  const seen = new Set<GateName>();
  for (const item of v) {
    if (typeof item !== "string" || !VALID_GATES.has(item)) return null;
    const gate = item as GateName;
    if (!seen.has(gate)) {
      seen.add(gate);
      out.push(gate);
    }
  }
  out.sort();
  return out;
}

function parsePrefixArray(v: unknown): readonly string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    const s = asNonEmptyString(item);
    if (s === null) return null;
    const norm = canonicalizeWorkspacePathPure(s);
    if (norm === null) return null;
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  out.sort();
  return out;
}

function parseWriteScope(v: unknown): WriteScope | null {
  if (!isRecord(v) || typeof v.tag !== "string") return null;
  if (v.tag === "ReadOnly") return { tag: "ReadOnly" };
  if (v.tag === "Prefixes") {
    const prefixes = parsePrefixArray(v.prefixes);
    if (prefixes === null || prefixes.length === 0) return null;
    return { tag: "Prefixes", prefixes };
  }
  return null;
}

export function parsePluginInput(raw: unknown): Result<PluginInput, ParseError> {
  if (!isRecord(raw) || typeof raw.tag !== "string") return err(parseError("Expected object with string 'tag'."));
  switch (raw.tag) {
    case "StartPipeline": {
      const slotDir = normalizeSlotDir(raw.slotDir);
      const verificationTier = parseVerificationTier(raw.verificationTier);
      if (!slotDir || !verificationTier) {
        return err(
          parseError(
            "StartPipeline requires slotDir matching '.wave/<name>' and optional verificationTier ('pbt_fuzz' | 'targeted_fv' | 'fv_fuzz').",
            "INVALID_SLOT_DIR"
          )
        );
      }
      return ok({ tag: "StartPipeline", slotDir, verificationTier });
    }
    case "AdvanceWave": {
      const wave = parseWaveNumber(raw.wave);
      return wave !== null
        ? ok({ tag: "AdvanceWave", wave })
        : err(parseError("AdvanceWave requires integer wave in 0..4."));
    }
    case "RewindPipeline": {
      const { wave, affectedNodeIds } = raw;
      const reason = asNonEmptyString(raw.reason);
      if (
        affectedNodeIds !== undefined &&
        (!Array.isArray(affectedNodeIds) ||
          affectedNodeIds.length < 1 ||
          affectedNodeIds.length > 128 ||
          !affectedNodeIds.every(isNodeId) ||
          new Set(affectedNodeIds).size !== affectedNodeIds.length)
      ) {
        return err(parseError("affectedNodeIds must name 1..128 distinct pipeline nodes."));
      }
      return (wave === 0 || wave === 2) && reason
        ? ok({ tag: "RewindPipeline", wave, reason, ...(affectedNodeIds !== undefined ? { affectedNodeIds } : {}) })
        : err(parseError("RewindPipeline requires wave 0 or 2 and non-empty reason."));
    }
    case "RecordPipelineFail": {
      const errorSig = asNonEmptyString(raw.errorSig);
      return errorSig
        ? ok({ tag: "RecordPipelineFail", errorSig })
        : err(parseError("RecordPipelineFail requires non-empty errorSig."));
    }
    case "EnterWaitingSignOff":
      return ok({ tag: "EnterWaitingSignOff" });
    case "StartImplUnit": {
      const slotDir = normalizeSlotDir(raw.slotDir);
      const unitRes = parseUnitId(raw.unitId);
      const requiredGates = parseGateArray(raw.requiredGates);
      const continuation = parseContinuation(raw);
      const verificationTier = parseVerificationTier(raw.verificationTier);
      const codeWritePaths = raw.codeWritePaths === undefined ? undefined : parsePrefixArray(raw.codeWritePaths);
      const testWritePaths = raw.testWritePaths === undefined ? undefined : parsePrefixArray(raw.testWritePaths);
      if (
        !slotDir ||
        !unitRes.ok ||
        !requiredGates ||
        !continuation ||
        !verificationTier ||
        codeWritePaths === null ||
        testWritePaths === null
      ) {
        return err(
          parseError(
            "StartImplUnit requires slotDir ('.wave/<name>'), unitId, non-empty requiredGates, continuation ('NextUnit' | 'NextImplFile' | 'Final') or hasNextImplFile/hasNextUnit booleans, and optional verificationTier."
          )
        );
      }
      return ok({
        tag: "StartImplUnit",
        slotDir,
        unitId: unitRes.value,
        requiredGates,
        continuation,
        verificationTier,
        ...(codeWritePaths ? { codeWritePaths } : {}),
        ...(testWritePaths ? { testWritePaths } : {}),
      });
    }
    case "RegisterWorkerScope": {
      const sessionRes = parseSessionId(raw.sessionId);
      const writeScope = parseWriteScope(raw.writeScope);
      if (!sessionRes.ok || typeof raw.role !== "string" || !VALID_ROLES.has(raw.role) || !writeScope) {
        return err(parseError("RegisterWorkerScope requires sessionId, valid WorkerRole, and valid WriteScope."));
      }
      return ok({
        tag: "RegisterWorkerScope",
        sessionId: sessionRes.value,
        role: raw.role as WorkerRole,
        writeScope,
      });
    }
    case "UnregisterWorkerScope": {
      const sessionRes = parseSessionId(raw.sessionId);
      return sessionRes.ok
        ? ok({ tag: "UnregisterWorkerScope", sessionId: sessionRes.value })
        : err(parseError("UnregisterWorkerScope requires non-empty sessionId."));
    }
    case "RegisterGateAttempt":
    case "RecordGatePass":
    case "RecordGateFail": {
      const identity = parseGateAttemptIdentity(raw);
      if (!identity) {
        return err(
          parseError(
            `${raw.tag} requires non-empty unitId and attemptId, a valid gate and a positive safe-integer epoch.`
          )
        );
      }
      if (raw.tag === "RecordGateFail") {
        const errorSig = asNonEmptyString(raw.errorSig);
        return errorSig
          ? ok({ tag: "RecordGateFail", ...identity, errorSig })
          : err(parseError("RecordGateFail requires non-empty errorSig."));
      }
      return ok({ tag: raw.tag, ...identity });
    }
    case "RecordCommit":
      return ok({ tag: "RecordCommit" });
    case "SkipCleanUnit": {
      const unitRes = parseUnitId(raw.unitId);
      return unitRes.ok
        ? ok({ tag: "SkipCleanUnit", unitId: unitRes.value })
        : err(parseError("SkipCleanUnit requires non-empty unitId."));
    }
    case "CleanupCompleted":
      return ok({ tag: "CleanupCompleted" });
    case "StartMigration": {
      const slotDir = normalizeSlotDir(raw.slotDir);
      const allowedTargets = parsePrefixArray(raw.allowedTargets);
      const targetsToDelete = parsePrefixArray(raw.targetsToDelete);
      if (!slotDir || !allowedTargets || !targetsToDelete) {
        return err(
          parseError(
            "StartMigration requires slotDir ('.wave/<name>'), allowedTargets, and targetsToDelete.",
            "INVALID_SLOT_DIR"
          )
        );
      }
      if (raw.variant !== undefined && (typeof raw.variant !== "string" || !VALID_VARIANTS.has(raw.variant))) {
        return err(parseError("StartMigration variant must be in VARIANT_REGISTRY."));
      }
      if (
        raw.strategies !== undefined &&
        (!Array.isArray(raw.strategies) ||
          raw.strategies.some((i) => typeof i !== "string" || !VALID_STRATEGIES.has(i)))
      ) {
        return err(parseError("StartMigration strategies must be in STRATEGY_REGISTRY."));
      }
      return ok({
        tag: "StartMigration",
        slotDir,
        allowedTargets,
        targetsToDelete,
        ...(raw.variant !== undefined ? { variant: raw.variant as WorkflowVariant } : {}),
        ...(raw.strategies !== undefined ? { strategies: [...new Set(raw.strategies as WorkflowStrategy[])] } : {}),
      });
    }
    case "Halt": {
      const reason = asNonEmptyString(raw.reason);
      return reason ? ok({ tag: "Halt", reason }) : err(parseError("Halt requires non-empty reason."));
    }
    case "Reset":
      return ok({ tag: "Reset" });
    default:
      return err(parseError(`Unknown PluginInput tag: '${raw.tag}'.`));
  }
}
