import { createHash } from "node:crypto";
import fs from "node:fs";
import { formatHandoffIndexText, formatHandoffUnitText } from "./core.handoff.format.js";
import {
  type HandoffIndexEntry,
  type HandoffPlan,
  type HandoffRoleInputs,
  type HandoffUnit,
  MAX_FILE_BYTES,
  MAX_TRACE_FLOWS,
  MAX_UNIT_BYTES,
  type ProtocolTraceFlow,
  type ProtocolTraces,
  parseHandoffBytes,
} from "./core.handoff.js";
import {
  HANDOFF_FILE_PATTERN,
  infraError,
  parseError,
  SLOT_SEGMENT_PATTERN,
  WorkflowInfraError,
  WorkflowParseError,
} from "./core.types.js";

export {
  formatHandoffIndexText,
  formatHandoffUnitText,
  type HandoffIndexEntry,
  type HandoffPlan,
  type HandoffRoleInputs,
  type HandoffUnit,
  MAX_FILE_BYTES,
  MAX_TRACE_FLOWS,
  MAX_UNIT_BYTES,
  type ProtocolTraceFlow,
  type ProtocolTraces,
  parseHandoffBytes,
};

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
  const fd = fs.openSync(
    name,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
  );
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
  if (!initial.isFile() || initial.nlink !== 1n) {
    invalid("source must be a regular, non-linked file");
  }
  if (initial.size > MAX_FILE_BYTES) {
    invalid(`source exceeds ${MAX_FILE_BYTES} bytes`);
  }
  const fd = fs.openSync(
    target,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (
      !before.isFile()
      || before.nlink !== 1n
      || before.dev !== initial.dev
      || before.ino !== initial.ino
    ) {
      invalid("source changed while opening");
    }
    if (before.size > MAX_FILE_BYTES) {
      invalid(`source exceeds ${MAX_FILE_BYTES} bytes`);
    }
    const source = Buffer.allocUnsafe(Number(before.size) + 1);
    let length = 0;
    while (length < source.length) {
      const count = fs.readSync(fd, source, length, source.length - length, null);
      if (count === 0) {
        break;
      }
      length += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const unchanged =
      BigInt(length) === before.size
      && after.size === before.size
      && after.mtimeNs === before.mtimeNs
      && after.ctimeNs === before.ctimeNs
      && after.nlink === 1n;
    if (!unchanged) {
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
  if (!info) {
    return;
  }
  if (info.isSymbolicLink()) {
    invalid(`${field} traverses a symbolic link`);
  }
  if (index + 1 === components.length) {
    if (!info.isFile() && !info.isDirectory()) {
      invalid(`${field} is not a file or directory path`);
    }
  } else {
    if (!info.isDirectory()) {
      invalid(`${field} has a non-directory ancestor`);
    }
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
  if (value === null || typeof value !== "object") {
    return;
  }
  for (const child of Object.values(value)) {
    freezeParsed(child);
  }
  Object.freeze(value);
}

interface ParsedHandoff {
  readonly plan: HandoffPlan;
  readonly digest: string;
}

export type HandoffReader = (workspace: string, slot: string, file: string) => ParsedHandoff;

/** One parsed plan per owner. File identity, content and write paths are checked on every use. */
export function createHandoffReader(): HandoffReader {
  let previous: ParsedHandoff | undefined;
  return (workspace: string, slot: string, file: string): ParsedHandoff => {
    const next = loadHandoff(workspace, slot, file, MAX_UNIT_BYTES, previous);
    if (next !== previous) {
      freezeParsed(next);
    }
    previous = next;
    return next;
  };
}

function loadHandoff(
  workspace: string,
  slotDir: string,
  fileName: string,
  maxUnitBytes: number,
  previous?: ParsedHandoff,
): ParsedHandoff {
  const slotParts = slotDir.split("/");
  const slotName =
    slotParts.length === 2
    && slotParts[0] === ".wave"
    && slotParts[1]
    && SLOT_SEGMENT_PATTERN.test(slotParts[1])
      ? slotParts[1]
      : undefined;
  if (!slotName) {
    invalid("slotDir must be a canonical .wave/<slot> path");
  }
  if (!HANDOFF_FILE_PATTERN.test(fileName)) {
    invalid("fileName must be .NN.impl");
  }
  if (!Number.isSafeInteger(maxUnitBytes) || maxUnitBytes <= 0) {
    invalid("maxUnitBytes must be a positive safe integer");
  }
  const sequence = Number(fileName.slice(1, 3));
  try {
    return withWorkspace(workspace, (root) => {
      const source = withDirectory(descriptorChild(root, ".wave"), (wave) =>
        withDirectory(descriptorChild(wave, slotName), (slot) => readSource(slot, fileName)),
      );
      const digest = createHash("sha256").update(source).digest("hex");
      if (previous?.digest === digest && previous.plan.metadata.sequence === sequence) {
        verifyPlanWritePaths(root, previous.plan);
        return previous;
      }
      const parsed = parseHandoffBytes(source, sequence, maxUnitBytes);
      if (!parsed.ok) {
        invalid(parsed.error.message);
      }
      verifyPlanWritePaths(root, parsed.value);
      return { plan: parsed.value, digest };
    });
  } catch (error) {
    if (error instanceof InvalidHandoff || error instanceof WorkflowInfraError) {
      throw error;
    }
    const code = errorCode(error);
    if (code === "ELOOP" || code === "ENOTDIR") {
      invalid("directory components must be real directories, not symlinks");
    }
    throw new WorkflowInfraError(
      infraError(
        "IO_FAILED",
        `Invalid handoff: could not safely read the source or inspect write paths${code ? ` (${code})` : ""}`,
        error,
      ),
    );
  }
}
