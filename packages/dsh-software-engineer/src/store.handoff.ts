import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";
import {
  ALL_GATES,
  err,
  HANDOFF_FILE_PATTERN,
  ok,
  parseError,
  SLOT_SEGMENT_PATTERN,
  VALID_STRATEGIES,
  VALID_VARIANTS,
  WorkflowParseError,
  type GateName,
  type ParseError,
  type Result,
  type WorkflowStrategy,
  type WorkflowVariant,
} from "./core.types.js";
import { parseDocumentJson } from "./core.documents.js";
import { parseTrace, TRACE_FLOW_ID_PATTERN } from "./core.trace.js";

// ── Strict Handoff Codec & Filesystem Loader ────────────────────────────────

export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_UNIT_BYTES = 64 * 1024;
const MAX_UNITS = 128;
const MAX_ITEMS = 128;
const MAX_TEXT_BYTES = 4096;
const MAX_PATH_BYTES = 512;
const MAX_PATH_COMPONENTS = 32;

export interface HandoffRoleInputs {
  readonly code: {
    readonly writePaths: readonly string[];
    readonly requirements: readonly string[];
  };
  readonly tests: {
    readonly writePaths: readonly string[];
    readonly cases: readonly string[];
  };
  readonly gates: Readonly<Record<GateName, readonly string[]>>;
}

export interface ProtocolTraceFlow {
  /** Kebab-case flow id; the recorded test run writes `.dsh-traces/<id>.trace`. */
  readonly id: string;
  /** Tests-mode message-protocol trace (fake ports only), validated by parseTrace. */
  readonly trace: string;
}

/** Explicit presence: a unit either carries its call graph or states why it has none. */
export type ProtocolTraces =
  | { readonly tag: "Traces"; readonly flows: readonly ProtocolTraceFlow[] }
  | { readonly tag: "None"; readonly reason: string };

export const MAX_TRACE_FLOWS = 16;

export interface HandoffUnit {
  readonly id: string;
  readonly slug: string;
  readonly dependsOn: readonly string[];
  readonly requiredGates: readonly GateName[];
  readonly frIds: readonly string[];
  readonly invariantSlugs: readonly string[];
  readonly domainShapes: readonly string[];
  readonly errorTypes: readonly string[];
  readonly portDeps: readonly string[];
  readonly waveGroup?: number;
  readonly protocolTraces: ProtocolTraces;
  readonly roleInputs: HandoffRoleInputs;
}

export interface HandoffPlan {
  readonly metadata: {
    readonly sequence: number;
    readonly summary: string;
    readonly frCoverage: readonly string[];
    readonly verifiedInvariants: readonly string[];
    readonly deferredFrs: readonly string[];
    readonly variant?: WorkflowVariant;
    readonly strategies?: readonly WorkflowStrategy[];
  };
  readonly units: readonly HandoffUnit[];
}

class ParseFailure extends Error {
  constructor(message: string) {
    super(message);
  }
}

function fail(reason: string): never {
  throw new ParseFailure(reason);
}

const CONTROL_CHARACTERS =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff\u202a-\u202e\u2066-\u2069]/u;
const CONTROL_MARKER_PATTERNS: readonly RegExp[] = [
  /(?:^|[\r\n\u2028\u2029])[ \t]*(?:`{3,}|~{3,})/,
  /(?:^|[\r\n\u2028\u2029])[ \t]*(?:system|developer|assistant|user|tool|control[-_ ]policy|system[-_ ]prompt)\s*:/i,
  /(?:^|[\r\n\u2028\u2029])[ \t]*(?:ignore|override|disregard)\s+(?:(?:all|the)\s+)?(?:previous|prior|above|system|developer)\s+(?:instructions|policy|prompt)\b/i,
  /<\|[^<>\n]{1,80}\|>/,
  /\[\/?(?:INST|SYS)\]|<<\/?SYS>>/i,
  /<\/?(?:system|developer|assistant|user|tool|handoff(?:[_-]data)?|control[-_]?policy)(?:\s+[^<>]{0,80})?>/i,
];

function hasControlMarkers(text: string): boolean {
  return CONTROL_MARKER_PATTERNS.some((pattern) => pattern.test(text));
}
const WAVE_REFERENCE = /(^|[^a-zA-Z0-9_.-])\.wave(?=$|[^a-zA-Z0-9_.-])/i;
const INVALID_PATH_CHARS = /[\\:*?"<>|\[\]{}$`;&\s\u0000-\u001f\u007f]/u;
const BANNED_UNIT_TEST_PATH = /(?:^|\/)tests\/unit(?:\/|$)|(?:^|\/)[^/]+\.unit(?:\.[^/]+)+$/i;
const BANNED_CONFORMANCE_SUBDIR = /(?:^|\/)tests\/conformance(?:\/|$)/i;
const BANNED_CONTRACT_TEST_PATH = /(?:^|\/)tests\/contract(?:\/|$)|(?:^|\/)tests\/[^/]+\.contract(?:\.[^/]+)+$/i;
const BANNED_PERMANENT_EPHEMERAL_SUBDIR = /(?:^|\/)tests\/(?:pbt|fuzz|fv)(?:\/|$)/i;
const BANNED_MISCLASSIFIED_CONFORMANCE =
  /(?:^|\/)tests\/[^/]*?(?:pbt|fuzz|proptest|hypothesis|kani|lean|fv)[^/]*\.conformance(?:\.[^/]+)+$/i;

function parseStrictJson(source: Uint8Array): unknown {
  let text: string;
  const invalid = "source must be valid UTF-8 JSON without a BOM";
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source);
  } catch {
    fail(invalid);
  }
  const decoded = parseDocumentJson(text);
  if (!decoded.ok) fail(decoded.error === "invalid JSON" ? invalid : decoded.error);
  return decoded.value;
}

function decodeRecord(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  ) {
    fail(`${field} must have exactly these keys: ${keys.join(", ")}`);
  }
  return value as Record<string, unknown>;
}

function decodeArray<T>(
  value: unknown,
  field: string,
  decode: (item: unknown, itemField: string, index: number) => T,
  maximum = MAX_ITEMS,
  minimum = 0
): T[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) {
    fail(`${field} must be an array with ${minimum}–${maximum} items`);
  }
  return value.map((item, index) => decode(item, `${field}[${index}]`, index));
}

function decodeText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || Buffer.byteLength(value) > MAX_TEXT_BYTES) {
    fail(`${field} must be non-blank text of at most ${MAX_TEXT_BYTES} UTF-8 bytes`);
  }
  if (CONTROL_CHARACTERS.test(value) || hasControlMarkers(value)) {
    fail(`${field} contains a control character or policy marker`);
  }
  return value;
}

function decodeUnitText(value: unknown, field: string): string {
  const result = decodeText(value, field);
  if (WAVE_REFERENCE.test(result)) fail(`${field} cannot refer to .wave`);
  return result;
}

function assertUnique<T>(values: T[], field: string): T[] {
  if (new Set(values).size !== values.length) fail(`${field} must not contain duplicates`);
  return values;
}

function decodeWritePathSyntax(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value) > MAX_PATH_BYTES ||
    INVALID_PATH_CHARS.test(value.replaceAll(" ", "")) ||
    CONTROL_CHARACTERS.test(value) ||
    path.posix.isAbsolute(value) ||
    value.startsWith("-")
  ) {
    fail(`${field} must be a canonical repo-relative path`);
  }
  const components = value.split("/");
  if (
    components.length > MAX_PATH_COMPONENTS ||
    components.some(
      (part) =>
        !part ||
        Buffer.byteLength(part) > 255 ||
        part.trim() !== part ||
        part.endsWith(".") ||
        part.toLowerCase() === ".git" ||
        part.toLowerCase() === ".wave"
    )
  ) {
    fail(`${field} must be a canonical repo-relative path outside .git and .wave`);
  }
  if (BANNED_UNIT_TEST_PATH.test(value)) {
    fail(`${field} targets banned unit-test path (ADR-014)`);
  }
  if (BANNED_CONTRACT_TEST_PATH.test(value)) {
    fail(
      `${field} targets banned contract-test path; express interface/schema checks in tests/<domain>.conformance.test.<ext>`
    );
  }
  if (BANNED_CONFORMANCE_SUBDIR.test(value)) {
    fail(`${field} must use flat dot-separated tests/<name>.conformance.test.<ext> instead of tests/conformance/`);
  }
  if (BANNED_PERMANENT_EPHEMERAL_SUBDIR.test(value)) {
    fail(`${field} targets banned ephemeral test directory (tests/pbt, tests/fuzz, tests/fv)`);
  }
  if (BANNED_MISCLASSIFIED_CONFORMANCE.test(value)) {
    fail(`${field} must not mix PBT, fuzz, or FV into a *.conformance.* test file`);
  }
  return value;
}

const UNIT_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function decodeUnit(
  value: unknown,
  field: string,
  index: number,
  earlier: Set<string>,
  maxBytes: number,
  flowIds: Set<string>
): HandoffUnit {
  const requiredKeys = [
    "id",
    "slug",
    "dependsOn",
    "requiredGates",
    "frIds",
    "invariantSlugs",
    "domainShapes",
    "errorTypes",
    "portDeps",
    "roleInputs",
    "protocolTraces",
  ];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${field} must be a JSON object`);
  }
  const unit = value as Record<string, unknown>;
  const allowedKeys = [...requiredKeys, "waveGroup"];
  for (const key of Object.keys(unit)) {
    if (!allowedKeys.includes(key)) fail(`${field} contains unknown field '${key}'`);
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(unit, key)) fail(`${field} is missing required field '${key}'`);
  }
  if (Buffer.byteLength(JSON.stringify(unit)) > maxBytes) {
    fail(`${field} exceeds ${maxBytes} serialized bytes`);
  }
  const id = `U${index + 1}`;
  if (unit.id !== id) fail(`${field}.id must be ${id}`);
  const dependsOn = assertUnique(
    decodeArray(unit.dependsOn, `${field}.dependsOn`, (dep, depField) => {
      if (typeof dep !== "string" || !earlier.has(dep)) fail(`${depField} must name an earlier unit`);
      return dep;
    }),
    `${field}.dependsOn`
  );
  const requiredGates = assertUnique(
    decodeArray(
      unit.requiredGates,
      `${field}.requiredGates`,
      (gate, gateField) => {
        const known = ALL_GATES.find((name) => name === gate);
        if (!known) fail(`${gateField} must name a known gate`);
        return known;
      },
      ALL_GATES.length,
      1
    ),
    `${field}.requiredGates`
  );
  const inputField = `${field}.roleInputs`;
  const inputs = decodeRecord(unit.roleInputs, inputField, ["code", "tests", "gates"]);
  const code = decodeRecord(inputs.code, `${inputField}.code`, ["writePaths", "requirements"]);
  const tests = decodeRecord(inputs.tests, `${inputField}.tests`, ["writePaths", "cases"]);
  const gates = decodeRecord(inputs.gates, `${inputField}.gates`, ALL_GATES);
  const decodePaths = (raw: unknown, fieldName: string) =>
    assertUnique(
      decodeArray(raw, fieldName, (item, itemField) => decodeWritePathSyntax(item, itemField)),
      fieldName
    );

  const roleInputs: HandoffRoleInputs = {
    code: {
      writePaths: decodePaths(code.writePaths, `${inputField}.code.writePaths`),
      requirements: decodeArray(code.requirements, `${inputField}.code.requirements`, decodeUnitText),
    },
    tests: {
      writePaths: decodePaths(tests.writePaths, `${inputField}.tests.writePaths`),
      cases: decodeArray(tests.cases, `${inputField}.tests.cases`, decodeUnitText),
    },
    gates: {
      GATE_BEH: decodeArray(gates.GATE_BEH, `${inputField}.gates.GATE_BEH`, decodeUnitText),
      GATE_PERF: decodeArray(gates.GATE_PERF, `${inputField}.gates.GATE_PERF`, decodeUnitText),
      GATE_RUN: decodeArray(gates.GATE_RUN, `${inputField}.gates.GATE_RUN`, decodeUnitText),
      GATE_SEC: decodeArray(gates.GATE_SEC, `${inputField}.gates.GATE_SEC`, decodeUnitText),
      GATE_DOCS: decodeArray(gates.GATE_DOCS, `${inputField}.gates.GATE_DOCS`, decodeUnitText),
    },
  };
  for (const a of roleInputs.code.writePaths) {
    for (const b of roleInputs.tests.writePaths) {
      if (pathsOverlap(a, b)) {
        fail(`${inputField}.code.writePaths ('${a}') overlaps ${inputField}.tests.writePaths ('${b}')`);
      }
    }
  }
  earlier.add(id);
  const slug = decodeUnitText(unit.slug, `${field}.slug`);
  if (!UNIT_SLUG_PATTERN.test(slug) || slug.length > 64) {
    fail(`${field}.slug must be a 1-64 char kebab-case identifier`);
  }
  const frIds = assertUnique(decodeArray(unit.frIds, `${field}.frIds`, decodeUnitText), `${field}.frIds`);
  const invariantSlugs = assertUnique(
    decodeArray(unit.invariantSlugs, `${field}.invariantSlugs`, decodeUnitText),
    `${field}.invariantSlugs`
  );
  const domainShapes = assertUnique(
    decodeArray(unit.domainShapes, `${field}.domainShapes`, decodeUnitText),
    `${field}.domainShapes`
  );
  const errorTypes = assertUnique(
    decodeArray(unit.errorTypes, `${field}.errorTypes`, decodeUnitText),
    `${field}.errorTypes`
  );
  const portDeps = assertUnique(decodeArray(unit.portDeps, `${field}.portDeps`, decodeUnitText), `${field}.portDeps`);
  let waveGroup: number | undefined;
  if (unit.waveGroup !== undefined) {
    if (
      typeof unit.waveGroup !== "number" ||
      !Number.isSafeInteger(unit.waveGroup) ||
      unit.waveGroup < 1 ||
      unit.waveGroup > MAX_UNITS
    ) {
      fail(`${field}.waveGroup must be an integer in 1..${MAX_UNITS}`);
    }
    waveGroup = unit.waveGroup;
  }
  const protocolTraces = decodeProtocolTraces(unit.protocolTraces, `${field}.protocolTraces`, flowIds);
  if (
    protocolTraces.tag === "Traces" &&
    !roleInputs.tests.writePaths.some((p) => /(?:^|\/)[^/]+\.conformance\.test\.[^/]+$/.test(p) || p === "tests")
  ) {
    fail(
      `${field}.roleInputs.tests.writePaths must include a *.conformance.test.<ext> path when protocolTraces.tag is 'Traces'`
    );
  }
  return {
    id,
    slug,
    dependsOn,
    requiredGates,
    frIds,
    invariantSlugs,
    domainShapes,
    errorTypes,
    portDeps,
    ...(waveGroup !== undefined ? { waveGroup } : {}),
    protocolTraces,
    roleInputs,
  };
}

function decodeProtocolTraces(value: unknown, field: string, flowIds: Set<string>): ProtocolTraces {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${field} must be a JSON object`);
  const record = value as Record<string, unknown>;
  if (record.tag === "None") {
    for (const key of Object.keys(record))
      if (key !== "tag" && key !== "reason") fail(`${field} contains unknown field '${key}'`);
    return { tag: "None", reason: decodeUnitText(record.reason, `${field}.reason`) };
  }
  if (record.tag !== "Traces") fail(`${field}.tag must be 'Traces' or 'None'`);
  for (const key of Object.keys(record))
    if (key !== "tag" && key !== "flows") fail(`${field} contains unknown field '${key}'`);
  const flows = decodeArray(
    record.flows,
    `${field}.flows`,
    (item, itemField) => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) fail(`${itemField} must be a JSON object`);
      const flow = item as Record<string, unknown>;
      for (const key of Object.keys(flow))
        if (key !== "id" && key !== "trace") fail(`${itemField} contains unknown field '${key}'`);
      if (typeof flow.id !== "string" || flow.id.length > 64 || !TRACE_FLOW_ID_PATTERN.test(flow.id)) {
        fail(`${itemField}.id must be a 1-64 char kebab-case identifier`);
      }
      if (flowIds.has(flow.id)) fail(`${itemField}.id '${flow.id}' is not unique in the plan`);
      flowIds.add(flow.id);
      if (
        typeof flow.trace !== "string" ||
        CONTROL_CHARACTERS.test(flow.trace.replaceAll("\n", "")) ||
        hasControlMarkers(flow.trace) ||
        WAVE_REFERENCE.test(flow.trace)
      ) {
        fail(
          `${itemField}.trace must be plain trace text without control characters, policy markers or slot references`
        );
      }
      const parsed = parseTrace(flow.trace, "tests");
      if (!parsed.ok) fail(`${itemField}.trace line ${parsed.error.line}: ${parsed.error.reason}`);
      return { id: flow.id, trace: flow.trace };
    },
    MAX_TRACE_FLOWS,
    1
  );
  return { tag: "Traces", flows };
}

function validateWaveGroups(units: readonly HandoffUnit[]): void {
  const byGroup = new Map<number, HandoffUnit[]>();
  for (const unit of units) {
    if (unit.waveGroup === undefined) continue;
    const list = byGroup.get(unit.waveGroup) ?? [];
    for (const peer of list) {
      if (unit.dependsOn.includes(peer.id) || peer.dependsOn.includes(unit.id)) {
        fail(`waveGroup ${unit.waveGroup} cannot contain mutually dependent units (${peer.id}, ${unit.id})`);
      }
      const unitPaths = [...unit.roleInputs.code.writePaths, ...unit.roleInputs.tests.writePaths];
      const peerPaths = [...peer.roleInputs.code.writePaths, ...peer.roleInputs.tests.writePaths];
      for (const a of unitPaths) {
        for (const b of peerPaths) {
          if (pathsOverlap(a, b)) {
            fail(
              `waveGroup ${unit.waveGroup} units ${peer.id} and ${unit.id} have overlapping writePaths ('${a}' vs '${b}')`
            );
          }
        }
      }
    }
    list.push(unit);
    byGroup.set(unit.waveGroup, list);
  }
}

/** Pure zero-I/O JSON handoff decoder. */
export function parseHandoffBytes(
  source: Uint8Array,
  expectedSequence: number,
  maxUnitBytes = MAX_UNIT_BYTES
): Result<HandoffPlan, ParseError> {
  if (!Number.isSafeInteger(expectedSequence) || expectedSequence < 0) {
    return err(parseError("expectedSequence must be a non-negative safe integer", "INVALID_HANDOFF"));
  }
  if (!Number.isSafeInteger(maxUnitBytes) || maxUnitBytes <= 0) {
    return err(parseError("maxUnitBytes must be a positive safe integer", "INVALID_HANDOFF"));
  }
  if (source.byteLength > MAX_FILE_BYTES) {
    return err(parseError(`source exceeds ${MAX_FILE_BYTES} bytes`, "INVALID_HANDOFF"));
  }
  try {
    const parsed = decodeRecord(parseStrictJson(source), "plan", ["metadata", "units"]);
    if (typeof parsed.metadata !== "object" || parsed.metadata === null || Array.isArray(parsed.metadata)) {
      fail("metadata must be a JSON object");
    }
    const meta = parsed.metadata as Record<string, unknown>;
    const requiredMetaKeys = ["sequence", "summary", "frCoverage", "verifiedInvariants", "deferredFrs"];
    const allowedMetaKeys = [...requiredMetaKeys, "variant", "strategies"];
    for (const key of Object.keys(meta)) {
      if (!allowedMetaKeys.includes(key)) fail(`metadata contains unknown field '${key}'`);
    }
    for (const key of requiredMetaKeys) {
      if (!Object.hasOwn(meta, key)) fail(`metadata is missing required field '${key}'`);
    }
    if (meta.sequence !== expectedSequence) {
      fail("metadata.sequence must be the integer matching .NN.impl");
    }
    let variant: WorkflowVariant | undefined;
    if (meta.variant !== undefined) {
      if (typeof meta.variant !== "string" || !VALID_VARIANTS.has(meta.variant)) {
        fail("metadata.variant must be in VARIANT_REGISTRY");
      }
      variant = meta.variant as WorkflowVariant;
    }
    let strategies: WorkflowStrategy[] | undefined;
    if (meta.strategies !== undefined) {
      strategies = assertUnique(
        decodeArray(meta.strategies, "metadata.strategies", (item, itemField) => {
          if (typeof item !== "string" || !VALID_STRATEGIES.has(item)) {
            fail(`${itemField} must be in STRATEGY_REGISTRY`);
          }
          return item as WorkflowStrategy;
        }),
        "metadata.strategies"
      );
    }
    const metadata: HandoffPlan["metadata"] = {
      sequence: expectedSequence,
      summary: decodeText(meta.summary, "metadata.summary"),
      frCoverage: decodeArray(meta.frCoverage, "metadata.frCoverage", decodeText),
      verifiedInvariants: decodeArray(meta.verifiedInvariants, "metadata.verifiedInvariants", decodeText),
      deferredFrs: decodeArray(meta.deferredFrs, "metadata.deferredFrs", decodeText),
      ...(variant !== undefined ? { variant } : {}),
      ...(strategies !== undefined ? { strategies } : {}),
    };
    const earlier = new Set<string>();
    const flowIds = new Set<string>();
    const unitByteLimit = Math.min(maxUnitBytes, MAX_UNIT_BYTES);
    const units = decodeArray(
      parsed.units,
      "units",
      (value, field, index) => decodeUnit(value, field, index, earlier, unitByteLimit, flowIds),
      MAX_UNITS,
      1
    );
    validateWaveGroups(units);
    return ok({ metadata, units });
  } catch (error) {
    if (error instanceof ParseFailure) {
      return err(parseError(error.message, "INVALID_HANDOFF"));
    }
    throw error;
  }
}

class InvalidHandoff extends WorkflowParseError {
  constructor(message: string) {
    super(parseError(message, "INVALID_HANDOFF"));
    this.name = "InvalidHandoff";
  }
}

function invalid(reason: string): never {
  throw new InvalidHandoff(`Invalid handoff: ${reason}`);
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

function descriptorChild(parent: number, component: string): string {
  return `/proc/self/fd/${parent}/${component}`;
}

function withDirectory<T>(name: string, run: (fd: number) => T): T {
  const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    return run(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function withWorkspace<T>(workspace: string, run: (fd: number) => T): T {
  if (process.platform !== "linux" || !fs.constants.O_NOFOLLOW || !fs.constants.O_DIRECTORY) {
    invalid("safe directory-relative reads are unavailable on this platform");
  }
  const components = fs.realpathSync(workspace).split("/").filter(Boolean);
  function descend(parent: number, index: number): T {
    const component = components[index];
    return component === undefined
      ? run(parent)
      : withDirectory(descriptorChild(parent, component), (fd) => descend(fd, index + 1));
  }
  return withDirectory("/", (fd) => descend(fd, 0));
}

function readSource(slot: number, fileName: string): Buffer {
  const target = descriptorChild(slot, fileName);
  const initial = fs.lstatSync(target, { bigint: true });
  if (!initial.isFile() || initial.nlink !== 1n) invalid("source must be a regular, non-linked file");
  if (initial.size > MAX_FILE_BYTES) invalid(`source exceeds ${MAX_FILE_BYTES} bytes`);
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.dev !== initial.dev || before.ino !== initial.ino) {
      invalid("source changed while opening");
    }
    if (before.size > MAX_FILE_BYTES) invalid(`source exceeds ${MAX_FILE_BYTES} bytes`);
    const source = Buffer.allocUnsafe(Number(before.size) + 1);
    let length = 0;
    while (length < source.length) {
      const count = fs.readSync(fd, source, length, source.length - length, null);
      if (count === 0) break;
      length += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (
      BigInt(length) !== before.size ||
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs ||
      after.nlink !== 1n
    ) {
      invalid("source changed while reading");
    }
    return source.subarray(0, length);
  } finally {
    fs.closeSync(fd);
  }
}

function verifyWritePath(parent: number, components: string[], field: string, index = 0): void {
  const target = descriptorChild(parent, components[index]!);
  const info = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!info) return;
  if (info.isSymbolicLink()) invalid(`${field} traverses a symbolic link`);
  if (index + 1 === components.length) {
    if (!info.isFile() && !info.isDirectory()) invalid(`${field} is not a file or directory path`);
  } else {
    if (!info.isDirectory()) invalid(`${field} has a non-directory ancestor`);
    withDirectory(target, (fd) => verifyWritePath(fd, components, field, index + 1));
  }
}

function verifyPlanWritePaths(workspaceFd: number, plan: HandoffPlan): void {
  for (let i = 0; i < plan.units.length; i++) {
    const unit = plan.units[i]!;
    const base = `units[${i}].roleInputs`;
    for (let j = 0; j < unit.roleInputs.code.writePaths.length; j++) {
      const p = unit.roleInputs.code.writePaths[j]!;
      verifyWritePath(workspaceFd, p.split("/"), `${base}.code.writePaths[${j}]`);
    }
    for (let j = 0; j < unit.roleInputs.tests.writePaths.length; j++) {
      const p = unit.roleInputs.tests.writePaths[j]!;
      verifyWritePath(workspaceFd, p.split("/"), `${base}.tests.writePaths[${j}]`);
    }
  }
}

function freezeParsed(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeParsed(child);
  Object.freeze(value);
}

interface ParsedHandoff {
  readonly plan: HandoffPlan;
  readonly digest: string;
}

export type HandoffReader = (workspace: string, slot: string, file: string) => ParsedHandoff;

export interface HandoffIndexEntry {
  readonly id: string;
  readonly slug?: string;
  readonly waveGroup?: number;
  readonly dependsOn: readonly string[];
  readonly requiredGates: readonly GateName[];
}

/** Compact, unescaped plain-text projection of a validated handoff unit for low-token LLM reading. */
export function formatHandoffUnitText(fileName: string, unit: HandoffUnit): string {
  const lines: string[] = [];
  const wg = unit.waveGroup !== undefined ? ` [waveGroup: ${unit.waveGroup}]` : "";
  lines.push(`HANDOFF: ${fileName} | UNIT: ${unit.id} (${unit.slug})${wg}`);
  lines.push(`DEPENDS_ON: ${unit.dependsOn.length > 0 ? unit.dependsOn.join(", ") : "none"}`);
  lines.push(`REQUIRED_GATES: ${unit.requiredGates.join(", ")}`);
  if (unit.frIds.length > 0) lines.push(`FR_IDS: ${unit.frIds.join(", ")}`);
  if (unit.invariantSlugs.length > 0) lines.push(`INVARIANTS: ${unit.invariantSlugs.join(", ")}`);
  if (unit.domainShapes.length > 0) lines.push(`DOMAIN_SHAPES: ${unit.domainShapes.join(", ")}`);
  if (unit.errorTypes.length > 0) lines.push(`ERROR_TYPES: ${unit.errorTypes.join(", ")}`);
  if (unit.portDeps.length > 0) lines.push(`PORT_DEPS: ${unit.portDeps.join(", ")}`);

  lines.push("");
  lines.push(`## Code (writePaths: ${unit.roleInputs.code.writePaths.join(", ") || "none"})`);
  for (const req of unit.roleInputs.code.requirements) lines.push(`- ${req}`);

  lines.push("");
  lines.push(`## Tests (writePaths: ${unit.roleInputs.tests.writePaths.join(", ") || "none"})`);
  for (const tc of unit.roleInputs.tests.cases) lines.push(`- ${tc}`);

  const gateEntries = Object.entries(unit.roleInputs.gates).filter(([, checks]) => checks.length > 0);
  if (gateEntries.length > 0) {
    lines.push("");
    lines.push("## Gates");
    for (const [gate, checks] of gateEntries) lines.push(`- ${gate}: ${checks.join("; ")}`);
  }

  lines.push("");
  if (unit.protocolTraces.tag === "None") {
    lines.push(`## Protocol Traces: none (${unit.protocolTraces.reason})`);
  } else {
    lines.push("## Protocol Traces");
    for (const flow of unit.protocolTraces.flows) {
      lines.push(`### ${flow.id}`);
      lines.push(flow.trace);
    }
  }
  return lines.join("\n");
}

/** Compact plain-text projection of a paginated handoff index for low-token LLM reading. */
export function formatHandoffIndexText(
  fileName: string,
  metadata: { readonly sequence: number; readonly summary: string },
  totalUnits: number,
  offset: number,
  units: readonly HandoffIndexEntry[]
): string {
  const start = totalUnits === 0 ? 0 : offset + 1;
  const end = Math.min(totalUnits, offset + units.length);
  const lines: string[] = [
    `HANDOFF INDEX: ${fileName} (seq ${metadata.sequence}, showing ${start}-${end} of ${totalUnits})`,
    `SUMMARY: ${metadata.summary}`,
  ];
  for (const u of units) {
    const slug = u.slug ? ` (${u.slug})` : "";
    const wg = u.waveGroup !== undefined ? ` [wg:${u.waveGroup}]` : "";
    const deps = u.dependsOn.length > 0 ? u.dependsOn.join(", ") : "none";
    lines.push(`- ${u.id}${slug}${wg} | deps: ${deps} | gates: ${u.requiredGates.join(", ")}`);
  }
  return lines.join("\n");
}

/** One parsed plan per owner. File identity, content and write paths are checked on every use. */
export function createHandoffReader(): HandoffReader {
  let previous: ParsedHandoff | undefined;
  return (workspace: string, slot: string, file: string): ParsedHandoff => {
    const next = loadHandoff(workspace, slot, file, MAX_UNIT_BYTES, previous);
    if (next !== previous) freezeParsed(next);
    previous = next;
    return next;
  };
}

function loadHandoff(
  workspace: string,
  slotDir: string,
  fileName: string,
  maxUnitBytes: number,
  previous?: ParsedHandoff
): ParsedHandoff {
  const slotParts = slotDir.split("/");
  const slotName =
    slotParts.length === 2 && slotParts[0] === ".wave" && slotParts[1] && SLOT_SEGMENT_PATTERN.test(slotParts[1])
      ? slotParts[1]
      : undefined;
  if (!slotName) invalid("slotDir must be a canonical .wave/<slot> path");
  if (!HANDOFF_FILE_PATTERN.test(fileName)) invalid("fileName must be .NN.impl");
  if (!Number.isSafeInteger(maxUnitBytes) || maxUnitBytes <= 0) {
    invalid("maxUnitBytes must be a positive safe integer");
  }
  const sequence = Number(fileName.slice(1, 3));
  try {
    return withWorkspace(workspace, (root) => {
      const source = withDirectory(descriptorChild(root, ".wave"), (wave) =>
        withDirectory(descriptorChild(wave, slotName), (slot) => readSource(slot, fileName))
      );
      const digest = createHash("sha256").update(source).digest("hex");
      if (previous?.digest === digest && previous.plan.metadata.sequence === sequence) {
        verifyPlanWritePaths(root, previous.plan);
        return previous;
      }
      const parsed = parseHandoffBytes(source, sequence, maxUnitBytes);
      if (!parsed.ok) invalid(parsed.error.message);
      verifyPlanWritePaths(root, parsed.value);
      return { plan: parsed.value, digest };
    });
  } catch (error) {
    if (error instanceof InvalidHandoff) throw error;
    const code = errorCode(error);
    if (code === "ELOOP" || code === "ENOTDIR") {
      invalid("directory components must be real directories, not symlinks");
    }
    return invalid(`could not safely read the source or inspect write paths${code ? ` (${code})` : ""}`);
  }
}
