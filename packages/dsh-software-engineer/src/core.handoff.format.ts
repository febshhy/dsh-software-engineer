// Pure plain-text handoff unit & index formatters for low-token LLM reading (Zero I/O, Zero Async).

import type { HandoffIndexEntry, HandoffUnit } from "./core.handoff.js";

/** Compact, unescaped plain-text projection of a validated handoff unit for low-token LLM reading. */
export function formatHandoffUnitText(fileName: string, unit: HandoffUnit): string {
  const lines: string[] = [];
  const wg = unit.waveGroup !== undefined ? ` [waveGroup: ${unit.waveGroup}]` : "";
  lines.push(`HANDOFF: ${fileName} | UNIT: ${unit.id} (${unit.slug})${wg}`);
  lines.push(`DEPENDS_ON: ${unit.dependsOn.length > 0 ? unit.dependsOn.join(", ") : "none"}`);
  lines.push(`REQUIRED_GATES: ${unit.requiredGates.join(", ")}`);
  if (unit.frIds.length > 0) {
    lines.push(`FR_IDS: ${unit.frIds.join(", ")}`);
  }
  if (unit.invariantSlugs.length > 0) {
    lines.push(`INVARIANTS: ${unit.invariantSlugs.join(", ")}`);
  }
  if (unit.domainShapes.length > 0) {
    lines.push(`DOMAIN_SHAPES: ${unit.domainShapes.join(", ")}`);
  }
  if (unit.errorTypes.length > 0) {
    lines.push(`ERROR_TYPES: ${unit.errorTypes.join(", ")}`);
  }
  if (unit.portDeps.length > 0) {
    lines.push(`PORT_DEPS: ${unit.portDeps.join(", ")}`);
  }

  lines.push("");
  lines.push(`## Code (writePaths: ${unit.roleInputs.code.writePaths.join(", ") || "none"})`);
  for (const req of unit.roleInputs.code.requirements) {
    lines.push(`- ${req}`);
  }

  lines.push("");
  lines.push(`## Tests (writePaths: ${unit.roleInputs.tests.writePaths.join(", ") || "none"})`);
  for (const tc of unit.roleInputs.tests.cases) {
    lines.push(`- ${tc}`);
  }

  const gateEntries = Object.entries(unit.roleInputs.gates).filter(
    ([, checks]) => checks.length > 0,
  );
  if (gateEntries.length > 0) {
    lines.push("");
    lines.push("## Gates");
    for (const [gate, checks] of gateEntries) {
      lines.push(`- ${gate}: ${checks.join("; ")}`);
    }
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
