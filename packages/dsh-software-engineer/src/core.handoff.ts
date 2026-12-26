import { parseDocumentJson } from "./core.documents.js";
import { parseTrace, TRACE_FLOW_ID_PATTERN } from "./core.trace.js";
import {
  ALL_GATES,
  err,
  type GateName,
  ok,
  type ParseError,
  parseError,
  type Result,
  VALID_STRATEGIES,
  VALID_VARIANTS,
  type WorkflowStrategy,
  type WorkflowVariant,
} from "./core.types.js";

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

export interface HandoffIndexEntry {
  readonly id: string;
  readonly slug?: string;
  readonly waveGroup?: number;
  readonly dependsOn: readonly string[];
  readonly requiredGates: readonly GateName[];
}

const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function handoffErr<T = never>(reason: string): Result<T, ParseError> {
  return err(parseError(reason, "INVALID_HANDOFF"));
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
const BANNED_CONTRACT_TEST_PATH =
  /(?:^|\/)tests\/contract(?:\/|$)|(?:^|\/)tests\/[^/]+\.contract(?:\.[^/]+)+$/i;
const BANNED_PERMANENT_EPHEMERAL_SUBDIR = /(?:^|\/)tests\/(?:pbt|fuzz|fv)(?:\/|$)/i;
const BANNED_MISCLASSIFIED_CONFORMANCE =
  /(?:^|\/)tests\/[^/]*?(?:pbt|fuzz|proptest|hypothesis|kani|lean|fv)[^/]*\.conformance(?:\.[^/]+)+$/i;
const UNIT_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function parseStrictJson(source: Uint8Array): Result<unknown, ParseError> {
  const invalid = "source must be valid UTF-8 JSON without a BOM";
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source);
  } catch {
    return handoffErr(invalid);
  }
  const decoded = parseDocumentJson(text);
  if (!decoded.ok) return handoffErr(decoded.error === "invalid JSON" ? invalid : decoded.error);
  return ok(decoded.value);
}

function decodeRecord(
  value: unknown,
  field: string,
  keys: readonly string[],
): Result<Record<string, unknown>, ParseError> {
  const isPlainObj = typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isPlainObj) {
    return handoffErr(`${field} must have exactly these keys: ${keys.join(", ")}`);
  }
  const hasExactKeys =
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
  if (!hasExactKeys) {
    return handoffErr(`${field} must have exactly these keys: ${keys.join(", ")}`);
  }
  return ok(value as Record<string, unknown>);
}

function decodeArray<T>(
  value: unknown,
  field: string,
  decode: (item: unknown, itemField: string, index: number) => Result<T, ParseError>,
  maximum = MAX_ITEMS,
  minimum = 0,
): Result<T[], ParseError> {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) {
    return handoffErr(`${field} must be an array with ${minimum}–${maximum} items`);
  }
  const out: T[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = decode(value[index], `${field}[${index}]`, index);
    if (!item.ok) return item;
    out.push(item.value);
  }
  return ok(out);
}

function decodeText(value: unknown, field: string): Result<string, ParseError> {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || utf8ByteLength(value) > MAX_TEXT_BYTES
  ) {
    return handoffErr(`${field} must be non-blank text of at most ${MAX_TEXT_BYTES} UTF-8 bytes`);
  }
  if (CONTROL_CHARACTERS.test(value) || hasControlMarkers(value)) {
    return handoffErr(`${field} contains a control character or policy marker`);
  }
  return ok(value);
}

function decodeUnitText(value: unknown, field: string): Result<string, ParseError> {
  const result = decodeText(value, field);
  if (!result.ok) return result;
  if (WAVE_REFERENCE.test(result.value)) return handoffErr(`${field} cannot refer to .wave`);
  return result;
}

function assertUnique<T>(values: T[], field: string): Result<T[], ParseError> {
  if (new Set(values).size !== values.length) {
    return handoffErr(`${field} must not contain duplicates`);
  }
  return ok(values);
}

function decodeUniqueArray<T>(
  value: unknown,
  field: string,
  decode: (item: unknown, itemField: string, index: number) => Result<T, ParseError>,
  maximum = MAX_ITEMS,
  minimum = 0,
): Result<T[], ParseError> {
  const arr = decodeArray(value, field, decode, maximum, minimum);
  if (!arr.ok) return arr;
  return assertUnique(arr.value, field);
}

function decodeWritePathSyntax(value: unknown, field: string): Result<string, ParseError> {
  if (typeof value !== "string" || utf8ByteLength(value) > MAX_PATH_BYTES) {
    return handoffErr(`${field} must be a canonical repo-relative path`);
  }
  const hasIllegalChars =
    INVALID_PATH_CHARS.test(value.replaceAll(" ", "")) || CONTROL_CHARACTERS.test(value);
  if (hasIllegalChars || value.startsWith("/") || value.startsWith("-")) {
    return handoffErr(`${field} must be a canonical repo-relative path`);
  }
  const components = value.split("/");
  if (
    components.length > MAX_PATH_COMPONENTS
    || components.some(
      (part) =>
        !part
        || utf8ByteLength(part) > 255
        || part.trim() !== part
        || part.endsWith(".")
        || part.toLowerCase() === ".git"
        || part.toLowerCase() === ".wave",
    )
  ) {
    return handoffErr(`${field} must be a canonical repo-relative path outside .git and .wave`);
  }
  if (BANNED_UNIT_TEST_PATH.test(value)) {
    return handoffErr(`${field} targets banned unit-test path (ADR-014)`);
  }
  if (BANNED_CONTRACT_TEST_PATH.test(value)) {
    return handoffErr(
      `${field} targets banned contract-test path; express interface/schema checks in tests/<domain>.conformance.test.<ext>`,
    );
  }
  if (BANNED_CONFORMANCE_SUBDIR.test(value)) {
    return handoffErr(
      `${field} must use flat dot-separated tests/<name>.conformance.test.<ext> instead of tests/conformance/`,
    );
  }
  if (BANNED_PERMANENT_EPHEMERAL_SUBDIR.test(value)) {
    return handoffErr(
      `${field} targets banned ephemeral test directory (tests/pbt, tests/fuzz, tests/fv)`,
    );
  }
  if (BANNED_MISCLASSIFIED_CONFORMANCE.test(value)) {
    return handoffErr(`${field} must not mix PBT, fuzz, or FV into a *.conformance.* test file`);
  }
  return ok(value);
}

interface PathTrieNode {
  readonly children: Map<string, PathTrieNode>;
  owner?: { readonly id: string; readonly path: string };
}

function createPathPrefixTrie(): PathTrieNode {
  return { children: new Map() };
}

function splitPathSegments(p: string): readonly string[] {
  const trimmed = p.replace(/\/+$/, "");
  return trimmed === "" ? [] : trimmed.split("/");
}

function findPathTrieOverlap(
  root: PathTrieNode,
  rawPath: string,
): { readonly id: string; readonly path: string } | undefined {
  let node: PathTrieNode | undefined = root;
  if (node.owner) return node.owner;
  for (const seg of splitPathSegments(rawPath)) {
    node = node.children.get(seg);
    if (!node) return undefined;
    if (node.owner) return node.owner;
  }
  const stack: PathTrieNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.owner) return cur.owner;
    for (const child of cur.children.values()) stack.push(child);
  }
  return undefined;
}

function insertPathTrie(root: PathTrieNode, rawPath: string, ownerId: string): void {
  let node = root;
  for (const seg of splitPathSegments(rawPath)) {
    let child = node.children.get(seg);
    if (!child) {
      child = { children: new Map() };
      node.children.set(seg, child);
    }
    node = child;
  }
  if (!node.owner) node.owner = { id: ownerId, path: rawPath };
}

function decodeProtocolTraces(
  value: unknown,
  field: string,
  flowIds: Set<string>,
): Result<ProtocolTraces, ParseError> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return handoffErr(`${field} must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  if (record.tag === "None") {
    for (const key of Object.keys(record)) {
      if (key !== "tag" && key !== "reason") {
        return handoffErr(`${field} contains unknown field '${key}'`);
      }
    }
    const reason = decodeUnitText(record.reason, `${field}.reason`);
    if (!reason.ok) return reason;
    return ok({ tag: "None", reason: reason.value });
  }
  if (record.tag !== "Traces") return handoffErr(`${field}.tag must be 'Traces' or 'None'`);
  for (const key of Object.keys(record)) {
    if (key !== "tag" && key !== "flows") {
      return handoffErr(`${field} contains unknown field '${key}'`);
    }
  }

  function decodeTraceFlow(
    item: unknown,
    itemField: string,
  ): Result<ProtocolTraceFlow, ParseError> {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return handoffErr(`${itemField} must be a JSON object`);
    }
    const flow = item as Record<string, unknown>;
    for (const key of Object.keys(flow)) {
      if (key !== "id" && key !== "trace") {
        return handoffErr(`${itemField} contains unknown field '${key}'`);
      }
    }
    if (
      typeof flow.id !== "string"
      || flow.id.length > 64
      || !TRACE_FLOW_ID_PATTERN.test(flow.id)
    ) {
      return handoffErr(`${itemField}.id must be a 1-64 char kebab-case identifier`);
    }
    if (flowIds.has(flow.id)) {
      return handoffErr(`${itemField}.id '${flow.id}' is not unique in the plan`);
    }
    flowIds.add(flow.id);
    if (
      typeof flow.trace !== "string"
      || CONTROL_CHARACTERS.test(flow.trace.replaceAll("\n", ""))
      || hasControlMarkers(flow.trace)
      || WAVE_REFERENCE.test(flow.trace)
    ) {
      return handoffErr(
        `${itemField}.trace must be plain trace text without control characters, policy markers or slot references`,
      );
    }
    const parsed = parseTrace(flow.trace, "tests");
    if (!parsed.ok) {
      return handoffErr(`${itemField}.trace line ${parsed.error.line}: ${parsed.error.reason}`);
    }
    return ok({ id: flow.id, trace: flow.trace });
  }

  const flows = decodeArray(record.flows, `${field}.flows`, decodeTraceFlow, MAX_TRACE_FLOWS, 1);
  if (!flows.ok) return flows;
  return ok({ tag: "Traces", flows: flows.value });
}

function decodeUnit(
  value: unknown,
  field: string,
  index: number,
  earlier: Set<string>,
  maxBytes: number,
  flowIds: Set<string>,
): Result<HandoffUnit, ParseError> {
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
    return handoffErr(`${field} must be a JSON object`);
  }
  const unit = value as Record<string, unknown>;
  const allowedKeys = [...requiredKeys, "waveGroup"];
  for (const key of Object.keys(unit)) {
    if (!allowedKeys.includes(key)) return handoffErr(`${field} contains unknown field '${key}'`);
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(unit, key)) return handoffErr(`${field} is missing required field '${key}'`);
  }
  if (utf8ByteLength(JSON.stringify(unit)) > maxBytes) {
    return handoffErr(`${field} exceeds ${maxBytes} serialized bytes`);
  }
  const id = `U${index + 1}`;
  if (unit.id !== id) return handoffErr(`${field}.id must be ${id}`);
  const dependsOn = decodeUniqueArray(unit.dependsOn, `${field}.dependsOn`, (dep, depField) => {
    if (typeof dep !== "string" || !earlier.has(dep)) {
      return handoffErr(`${depField} must name an earlier unit`);
    }
    return ok(dep);
  });
  if (!dependsOn.ok) return dependsOn;

  const requiredGates = decodeUniqueArray(
    unit.requiredGates,
    `${field}.requiredGates`,
    (gate, gateField): Result<GateName, ParseError> => {
      const known = ALL_GATES.find((name) => name === gate);
      if (!known) return handoffErr(`${gateField} must name a known gate`);
      return ok(known);
    },
    ALL_GATES.length,
    1,
  );
  if (!requiredGates.ok) return requiredGates;

  const inputField = `${field}.roleInputs`;
  const inputs = decodeRecord(unit.roleInputs, inputField, ["code", "tests", "gates"]);
  if (!inputs.ok) return inputs;
  const code = decodeRecord(inputs.value.code, `${inputField}.code`, [
    "writePaths",
    "requirements",
  ]);
  if (!code.ok) return code;
  const tests = decodeRecord(inputs.value.tests, `${inputField}.tests`, ["writePaths", "cases"]);
  if (!tests.ok) return tests;
  const gates = decodeRecord(inputs.value.gates, `${inputField}.gates`, ALL_GATES);
  if (!gates.ok) return gates;

  const codeWritePaths = decodeUniqueArray(
    code.value.writePaths,
    `${inputField}.code.writePaths`,
    decodeWritePathSyntax,
  );
  if (!codeWritePaths.ok) return codeWritePaths;
  const codeRequirements = decodeArray(
    code.value.requirements,
    `${inputField}.code.requirements`,
    decodeUnitText,
  );
  if (!codeRequirements.ok) return codeRequirements;
  const testWritePaths = decodeUniqueArray(
    tests.value.writePaths,
    `${inputField}.tests.writePaths`,
    decodeWritePathSyntax,
  );
  if (!testWritePaths.ok) return testWritePaths;
  const testCases = decodeArray(tests.value.cases, `${inputField}.tests.cases`, decodeUnitText);
  if (!testCases.ok) return testCases;

  const gateBeh = decodeArray(gates.value.GATE_BEH, `${inputField}.gates.GATE_BEH`, decodeUnitText);
  if (!gateBeh.ok) return gateBeh;
  const gatePerf = decodeArray(
    gates.value.GATE_PERF,
    `${inputField}.gates.GATE_PERF`,
    decodeUnitText,
  );
  if (!gatePerf.ok) return gatePerf;
  const gateRun = decodeArray(gates.value.GATE_RUN, `${inputField}.gates.GATE_RUN`, decodeUnitText);
  if (!gateRun.ok) return gateRun;
  const gateSec = decodeArray(gates.value.GATE_SEC, `${inputField}.gates.GATE_SEC`, decodeUnitText);
  if (!gateSec.ok) return gateSec;
  const gateDocs = decodeArray(
    gates.value.GATE_DOCS,
    `${inputField}.gates.GATE_DOCS`,
    decodeUnitText,
  );
  if (!gateDocs.ok) return gateDocs;

  const roleInputs: HandoffRoleInputs = {
    code: { writePaths: codeWritePaths.value, requirements: codeRequirements.value },
    tests: { writePaths: testWritePaths.value, cases: testCases.value },
    gates: {
      GATE_BEH: gateBeh.value,
      GATE_PERF: gatePerf.value,
      GATE_RUN: gateRun.value,
      GATE_SEC: gateSec.value,
      GATE_DOCS: gateDocs.value,
    },
  };
  const codeTrie = createPathPrefixTrie();
  for (const a of roleInputs.code.writePaths) {
    insertPathTrie(codeTrie, a, "code");
  }
  for (const b of roleInputs.tests.writePaths) {
    const conflict = findPathTrieOverlap(codeTrie, b);
    if (conflict !== undefined) {
      return handoffErr(
        `${inputField}.code.writePaths ('${conflict.path}') overlaps ${inputField}.tests.writePaths ('${b}')`,
      );
    }
  }
  earlier.add(id);

  const slug = decodeUnitText(unit.slug, `${field}.slug`);
  if (!slug.ok) return slug;
  if (!UNIT_SLUG_PATTERN.test(slug.value) || slug.value.length > 64) {
    return handoffErr(`${field}.slug must be a 1-64 char kebab-case identifier`);
  }
  const frIds = decodeUniqueArray(unit.frIds, `${field}.frIds`, decodeUnitText);
  if (!frIds.ok) return frIds;
  const invariantSlugs = decodeUniqueArray(
    unit.invariantSlugs,
    `${field}.invariantSlugs`,
    decodeUnitText,
  );
  if (!invariantSlugs.ok) return invariantSlugs;
  const domainShapes = decodeUniqueArray(
    unit.domainShapes,
    `${field}.domainShapes`,
    decodeUnitText,
  );
  if (!domainShapes.ok) return domainShapes;
  const errorTypes = decodeUniqueArray(unit.errorTypes, `${field}.errorTypes`, decodeUnitText);
  if (!errorTypes.ok) return errorTypes;
  const portDeps = decodeUniqueArray(unit.portDeps, `${field}.portDeps`, decodeUnitText);
  if (!portDeps.ok) return portDeps;

  let waveGroup: number | undefined;
  if (unit.waveGroup !== undefined) {
    if (
      typeof unit.waveGroup !== "number"
      || !Number.isSafeInteger(unit.waveGroup)
      || unit.waveGroup < 1
      || unit.waveGroup > MAX_UNITS
    ) {
      return handoffErr(`${field}.waveGroup must be an integer in 1..${MAX_UNITS}`);
    }
    waveGroup = unit.waveGroup;
  }

  const protocolTraces = decodeProtocolTraces(
    unit.protocolTraces,
    `${field}.protocolTraces`,
    flowIds,
  );
  if (!protocolTraces.ok) return protocolTraces;
  if (
    protocolTraces.value.tag === "Traces"
    && !roleInputs.tests.writePaths.some(
      (p) => /(?:^|\/)[^/]+\.conformance\.test\.[^/]+$/.test(p) || p === "tests",
    )
  ) {
    return handoffErr(
      `${field}.roleInputs.tests.writePaths must include a *.conformance.test.<ext> path when protocolTraces.tag is 'Traces'`,
    );
  }

  return ok({
    id,
    slug: slug.value,
    dependsOn: dependsOn.value,
    requiredGates: requiredGates.value,
    frIds: frIds.value,
    invariantSlugs: invariantSlugs.value,
    domainShapes: domainShapes.value,
    errorTypes: errorTypes.value,
    portDeps: portDeps.value,
    ...(waveGroup !== undefined ? { waveGroup } : {}),
    protocolTraces: protocolTraces.value,
    roleInputs,
  });
}

function validateWaveGroups(units: readonly HandoffUnit[]): Result<void, ParseError> {
  const byGroup = new Map<
    number,
    { readonly members: Set<string>; readonly deps: Set<string>; readonly trie: PathTrieNode }
  >();
  for (const unit of units) {
    if (unit.waveGroup === undefined) continue;
    let group = byGroup.get(unit.waveGroup);
    if (!group) {
      group = { members: new Set(), deps: new Set(), trie: createPathPrefixTrie() };
      byGroup.set(unit.waveGroup, group);
    }
    for (const dep of unit.dependsOn) {
      if (group.members.has(dep)) {
        return handoffErr(
          `waveGroup ${unit.waveGroup} cannot contain mutually dependent units (${dep}, ${unit.id})`,
        );
      }
    }
    if (group.deps.has(unit.id)) {
      return handoffErr(
        `waveGroup ${unit.waveGroup} cannot contain mutually dependent units (${unit.id})`,
      );
    }
    const unitPaths = [...unit.roleInputs.code.writePaths, ...unit.roleInputs.tests.writePaths];
    for (const a of unitPaths) {
      const conflict = findPathTrieOverlap(group.trie, a);
      if (conflict !== undefined) {
        return handoffErr(
          `waveGroup ${unit.waveGroup} units ${conflict.id} and ${unit.id} have overlapping writePaths ('${a}' vs '${conflict.path}')`,
        );
      }
    }
    for (const a of unitPaths) insertPathTrie(group.trie, a, unit.id);
    group.members.add(unit.id);
    for (const dep of unit.dependsOn) group.deps.add(dep);
  }
  return ok(undefined);
}

/** Pure zero-I/O JSON handoff decoder. */
export function parseHandoffBytes(
  source: Uint8Array,
  expectedSequence: number,
  maxUnitBytes = MAX_UNIT_BYTES,
): Result<HandoffPlan, ParseError> {
  if (!Number.isSafeInteger(expectedSequence) || expectedSequence < 0) {
    return handoffErr("expectedSequence must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(maxUnitBytes) || maxUnitBytes <= 0) {
    return handoffErr("maxUnitBytes must be a positive safe integer");
  }
  if (source.byteLength > MAX_FILE_BYTES) {
    return handoffErr(`source exceeds ${MAX_FILE_BYTES} bytes`);
  }
  const raw = parseStrictJson(source);
  if (!raw.ok) return raw;
  const parsed = decodeRecord(raw.value, "plan", ["metadata", "units"]);
  if (!parsed.ok) return parsed;
  if (
    typeof parsed.value.metadata !== "object"
    || parsed.value.metadata === null
    || Array.isArray(parsed.value.metadata)
  ) {
    return handoffErr("metadata must be a JSON object");
  }
  const meta = parsed.value.metadata as Record<string, unknown>;
  const requiredMetaKeys = [
    "sequence",
    "summary",
    "frCoverage",
    "verifiedInvariants",
    "deferredFrs",
  ];
  const allowedMetaKeys = [...requiredMetaKeys, "variant", "strategies"];
  for (const key of Object.keys(meta)) {
    if (!allowedMetaKeys.includes(key)) {
      return handoffErr(`metadata contains unknown field '${key}'`);
    }
  }
  for (const key of requiredMetaKeys) {
    if (!Object.hasOwn(meta, key)) return handoffErr(`metadata is missing required field '${key}'`);
  }
  if (meta.sequence !== expectedSequence) {
    return handoffErr("metadata.sequence must be the integer matching .NN.impl");
  }
  let variant: WorkflowVariant | undefined;
  if (meta.variant !== undefined) {
    if (typeof meta.variant !== "string" || !VALID_VARIANTS.has(meta.variant)) {
      return handoffErr("metadata.variant must be in VARIANT_REGISTRY");
    }
    variant = meta.variant as WorkflowVariant;
  }
  let strategies: WorkflowStrategy[] | undefined;
  if (meta.strategies !== undefined) {
    const decodedStrategies = decodeUniqueArray(
      meta.strategies,
      "metadata.strategies",
      (item, itemField): Result<WorkflowStrategy, ParseError> => {
        if (typeof item !== "string" || !VALID_STRATEGIES.has(item)) {
          return handoffErr(`${itemField} must be in STRATEGY_REGISTRY`);
        }
        return ok(item as WorkflowStrategy);
      },
    );
    if (!decodedStrategies.ok) return decodedStrategies;
    strategies = decodedStrategies.value;
  }
  const summary = decodeText(meta.summary, "metadata.summary");
  if (!summary.ok) return summary;
  const frCoverage = decodeArray(meta.frCoverage, "metadata.frCoverage", decodeText);
  if (!frCoverage.ok) return frCoverage;
  const verifiedInvariants = decodeArray(
    meta.verifiedInvariants,
    "metadata.verifiedInvariants",
    decodeText,
  );
  if (!verifiedInvariants.ok) return verifiedInvariants;
  const deferredFrs = decodeArray(meta.deferredFrs, "metadata.deferredFrs", decodeText);
  if (!deferredFrs.ok) return deferredFrs;

  const metadata: HandoffPlan["metadata"] = {
    sequence: expectedSequence,
    summary: summary.value,
    frCoverage: frCoverage.value,
    verifiedInvariants: verifiedInvariants.value,
    deferredFrs: deferredFrs.value,
    ...(variant !== undefined ? { variant } : {}),
    ...(strategies !== undefined ? { strategies } : {}),
  };

  const earlier = new Set<string>();
  const flowIds = new Set<string>();
  const unitByteLimit = Math.min(maxUnitBytes, MAX_UNIT_BYTES);
  const units = decodeArray(
    parsed.value.units,
    "units",
    (value, field, index) => decodeUnit(value, field, index, earlier, unitByteLimit, flowIds),
    MAX_UNITS,
    1,
  );
  if (!units.ok) return units;
  const waveCheck = validateWaveGroups(units.value);
  if (!waveCheck.ok) return waveCheck;
  return ok({ metadata, units: units.value });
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

  const gateEntries = Object.entries(unit.roleInputs.gates).filter(
    ([, checks]) => checks.length > 0,
  );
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
  units: readonly HandoffIndexEntry[],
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
