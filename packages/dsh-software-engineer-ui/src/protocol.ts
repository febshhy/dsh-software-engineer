import {
  renderCausalEffectGraphSvg,
  renderRelationGraphSvg,
  renderStateDiagramSvg,
} from "./protocol.svg.js";

export {
  renderCausalEffectGraphSvg,
  renderRelationGraphSvg,
  renderStateDiagramSvg,
} from "./protocol.svg.js";

import type { UiObservedTrace, UiProtocolBlock } from "./core.js";
import type { PrecomputedGraphLayout } from "./extract.js";
import {
  cfsmLayoutKey,
  machineLayoutKey,
  mergedCfsmLayoutKey,
  protocolBlockKey,
  protocolTextLimit,
} from "./layout.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";
import {
  mergeParsedProtocols,
  type ParsedProtocol,
  type ProtocolEffectLink,
  type ProtocolMachine,
  type ProtocolQuery,
  type ProtocolState,
  type ProtocolStep,
  type ProtocolStepKind,
  type ProtocolTransition,
  parseMessageProtocol,
} from "./protocol.fsm.js";
import {
  computeProtocolCoverage,
  lintParsedProtocol,
  type ProtocolCoverage,
  type ProtocolDiagnostic,
} from "./protocol.lint.js";
import type { ProtocolFlag } from "./protocol.syntax.js";
import {
  formatEffectTargetHint,
  renderDomainDependencyGraphSvg,
  renderPerDomainGraphsSvg,
  renderSequenceDiagramSvg,
} from "./protocol.views.js";

export {
  computeProtocolCoverage,
  formatEffectTargetHint,
  lintParsedProtocol,
  mergeParsedProtocols,
  type ParsedProtocol,
  type ProtocolCoverage,
  type ProtocolDiagnostic,
  type ProtocolEffectLink,
  type ProtocolMachine,
  type ProtocolQuery,
  type ProtocolState,
  type ProtocolStep,
  type ProtocolStepKind,
  type ProtocolTransition,
  parseMessageProtocol,
  renderDomainDependencyGraphSvg,
  renderPerDomainGraphsSvg,
  renderSequenceDiagramSvg,
};

// Pure declarative Message Protocol state-machine & sequence renderer (Zero DOM, Zero I/O).

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

function transitionSignature(sub: string, tr: ProtocolTransition): string {
  return `${sub}|${tr.from}|${tr.to}|${tr.trigger ?? ""}`;
}

function annotateObservedMachines(
  machines: readonly ProtocolMachine[],
  observed: ParsedProtocol | undefined,
): {
  readonly machines: readonly ProtocolMachine[];
  readonly matched: number;
  readonly total: number;
} {
  if (!observed) {
    return { machines, matched: 0, total: 0 };
  }
  const obsSet = new Set<string>();
  for (const m of observed.machines) {
    for (const tr of m.transitions) {
      obsSet.add(transitionSignature(m.name, tr));
    }
  }
  let matched = 0;
  let total = 0;
  const annotated = machines.map((machine) => ({
    ...machine,
    transitions: machine.transitions.map((tr) => {
      total += 1;
      const hit = obsSet.has(transitionSignature(machine.name, tr));
      if (hit) {
        matched += 1;
      }
      return { ...tr, status: (hit ? "observed" : "expected") as "observed" | "expected" };
    }),
  }));
  return { machines: annotated, matched, total };
}

function renderMachineCard(
  machine: ProtocolMachine,
  key: string,
  observedMeta?: string,
  precomputed?: PrecomputedGraphLayout,
  diagnostics?: readonly ProtocolDiagnostic[],
): string {
  const mooreChips = machine.stateDetails.flatMap((s) => [
    ...s.views.map(
      (v) => `<span class="badge">${escapeHtml(s.name)} · View: ${escapeHtml(v)}</span>`,
    ),
    ...s.subs.map(
      (sub) => `<span class="badge">${escapeHtml(s.name)} · Sub: ${escapeHtml(sub)}</span>`,
    ),
  ]);
  const queryChips = machine.queries.map((q) => {
    const via = q.port ? ` → ${q.port}` : "";
    const ret = q.returns ? ` → ${q.returns}` : "";
    return `<span class="badge">Query: ${escapeHtml(q.query)}${escapeHtml(via)}${escapeHtml(ret)}</span>`;
  });
  const errorChips = machine.errors.map(
    (e) => `<span class="badge badgeDanger">Err: ${escapeHtml(e)}</span>`,
  );
  const allChips = [...mooreChips, ...queryChips, ...errorChips];
  const footerHtml =
    allChips.length > 0 ? `<div class="protocolErrors">${allChips.join("")}</div>` : "";
  const svg = renderStateDiagramSvg(
    machine,
    `${machine.name} state diagram`,
    observedMeta,
    precomputed,
    diagnostics,
  );
  if (!svg && !footerHtml) {
    return "";
  }
  return `<details open class="protocolMachine" data-machine-symbol="${escapeHtml(machine.name)}"><summary class="protocolMachineName" data-focus-key="machine:${escapeHtml(key)}:${escapeHtml(machine.name)}">${escapeHtml(machine.name)}</summary>${svg}${footerHtml}</details>`;
}

const PROTOCOL_FLAG_PILLS: Readonly<Partial<Record<ProtocolFlag, string>>> = {
  fact: "FACT",
  duplicate: "DUP",
  noFx: "NO-FX",
};

function renderProtocolStep(step: ProtocolStep): string {
  const indentPx = Math.min(6, step.depth) * 14;
  const pills: string[] = [];
  if (step.kind === "port") {
    if (/\.\blive\b/.test(step.label)) {
      pills.push(`<span class="stagePill">LIVE</span>`);
    } else if (/\.\bfake\b/.test(step.label)) {
      pills.push(`<span class="stagePill">FAKE</span>`);
    }
  }
  for (const f of step.flags ?? []) {
    const label = PROTOCOL_FLAG_PILLS[f];
    if (label) {
      pills.push(`<span class="stagePill">${label}</span>`);
    }
  }
  const sym = step.subsystem ? ` data-protocol-symbol="${escapeHtml(step.subsystem)}"` : "";
  return `<li class="protocolStep protocolStep-${step.kind}"${sym} style="padding-left:${indentPx}px"><span class="protocolStepText">${escapeHtml(step.label)}</span>${pills.join("")}</li>`;
}

export function renderDiagnosticsHtml(diags: readonly ProtocolDiagnostic[]): string {
  if (diags.length === 0) {
    return "";
  }
  return `<div class="protocolErrors">${diags
    .map((d) => {
      const loc = d.scope ? `${d.scope} · ${d.node}` : d.node;
      return `<span class="badge ${d.severity === "error" ? "badgeDanger" : "badgeWarning"}" title="${escapeHtml(d.code)}">${escapeHtml(loc)}: ${escapeHtml(d.message)}</span>`;
    })
    .join("")}</div>`;
}

export function renderProtocolVisualizer(
  protocols: readonly UiProtocolBlock[],
  msg: MsgFn,
  prefix: string,
  observedTraces?: readonly UiObservedTrace[],
  precomputedLayouts?: Readonly<Record<string, PrecomputedGraphLayout>>,
  layoutScope?: string,
): string {
  if (protocols.length === 0) {
    return "";
  }
  const observedByFlow = new Map<string, ParsedProtocol>();
  for (const ot of observedTraces ?? []) {
    const parsedObs = parseMessageProtocol(ot.trace);
    if (parsedObs.machines.length > 0) {
      observedByFlow.set(ot.flowId, parsedObs);
    }
  }
  const parsedBlocks: {
    readonly block: UiProtocolBlock;
    readonly parsed: ParsedProtocol | undefined;
  }[] = protocols.map((block) => {
    const parsed =
      block.text.length <= protocolTextLimit(block.sourcePath)
        ? parseMessageProtocol(block.text)
        : undefined;
    return { block, parsed };
  });

  const validParsed = parsedBlocks
    .map((b) => b.parsed)
    .filter((p): p is ParsedProtocol =>
      Boolean(p && p.machines.length > 0 && p.steps.length <= 2_048),
    );
  const mergedSystem = validParsed.length > 1 ? mergeParsedProtocols(validParsed) : undefined;
  const mergedDiags = mergedSystem ? lintParsedProtocol(mergedSystem) : undefined;
  const mergedDomainDepsHtml =
    mergedSystem && mergedSystem.effects.length > 0
      ? renderDomainDependencyGraphSvg(
          "merged",
          mergedSystem.effects,
          `System · ${msg("domainLinks")}`,
          renderRelationGraphSvg,
          precomputedLayouts,
          layoutScope,
          mergedDiags,
        )
      : "";
  const mergedGraphHtml =
    mergedSystem && mergedSystem.effects.length > 0
      ? renderCausalEffectGraphSvg(
          `merged:${escapeHtml(prefix)}`,
          mergedSystem.effects,
          `System CFSM · ${msg("objectLinks")}`,
          precomputedLayouts?.[mergedCfsmLayoutKey(layoutScope)],
          mergedDiags,
        )
      : "";

  const items = parsedBlocks
    .map(function renderProtocolBlockItem({ block, parsed }, index) {
      const key = protocolBlockKey(block.sourcePath, block.label);
      const limit = protocolTextLimit(block.sourcePath);
      if (!parsed?.machines.length || parsed.steps.length > 2_048) {
        const source = block.text.length > limit ? block.sourcePath : block.text;
        return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary" data-focus-key="protocol:${escapeHtml(key)}">${escapeHtml(block.label)}</summary><div class="protocolBody"><p>${escapeHtml(msg("protocolFallback"))}</p><pre class="protocolFlow">${escapeHtml(source)}</pre><button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div></details>`;
      }
      const flowId = block.label.split(" · ").at(-1)?.trim();
      const obsParsed = flowId ? observedByFlow.get(flowId) : undefined;
      const overlay = annotateObservedMachines(parsed.machines, obsParsed);
      const cov = obsParsed ? computeProtocolCoverage(parsed, obsParsed) : undefined;
      const observedBadge = cov
        ? `<span class="badge ${cov.matchedTransitions === cov.totalTransitions && cov.totalTransitions > 0 ? "badgeSuccess" : "badgeWarning"}">${escapeHtml(msg("observedMatch", { matched: cov.matchedTransitions, total: cov.totalTransitions }))} · ${cov.visitedStates}/${cov.totalStates}S</span>`
        : "";
      const observedMeta = cov
        ? `${cov.matchedTransitions}/${cov.totalTransitions} observed`
        : undefined;
      const transitionCount = overlay.machines.reduce((sum, s) => sum + s.transitions.length, 0);
      const machines = overlay.machines.filter(
        (s) => s.states.length || s.errors.length || s.queries.length,
      );
      const diags = lintParsedProtocol(parsed, { isTestTrace: block.sourcePath.endsWith(".impl") });
      const machinesHtml =
        machines.length > 0
          ? `<div class="protocolMachines">${machines.map((m) => renderMachineCard(m, key, observedMeta, precomputedLayouts?.[machineLayoutKey(key, m.name, layoutScope)], diags)).join("")}</div>`
          : "";
      const domainDepsHtml = renderDomainDependencyGraphSvg(
        key,
        parsed.effects,
        msg("domainLinks"),
        renderRelationGraphSvg,
        precomputedLayouts,
        layoutScope,
        diags,
      );
      const cfsmHtml = renderCausalEffectGraphSvg(
        key,
        parsed.effects,
        msg("objectLinks"),
        precomputedLayouts?.[cfsmLayoutKey(key, layoutScope)],
        diags,
      );
      const perDomainHtml = renderPerDomainGraphsSvg(
        key,
        parsed.effects,
        formatEffectTargetHint,
        renderRelationGraphSvg,
        precomputedLayouts,
        layoutScope,
        diags,
      );
      const seqHtml = renderSequenceDiagramSvg(
        key,
        parsed.effects,
        msg("sequenceDiagram"),
        parsed.machines,
      );
      const diagsHtml = renderDiagnosticsHtml(diags);
      const flowHtml =
        parsed.steps.length > 0
          ? `<details><summary data-focus-key="trace:${escapeHtml(key)}">${escapeHtml(msg("protocolTrace"))}</summary><ul class="protocolFlow">${parsed.steps.map(renderProtocolStep).join("")}</ul></details>`
          : "";
      const meta = msg("protocolMeta", {
        subsystems: overlay.machines.length,
        transitions: transitionCount,
      });
      return `<details class="protocolBlock"${index === 0 ? " open" : ""}><summary class="protocolSummary" data-focus-key="protocol:${escapeHtml(key)}"><span class="protocolTitle">${escapeHtml(block.label)}</span><span class="sectionMeta">${observedBadge}${escapeHtml(meta)}</span></summary><div class="protocolBody"><div class="protocolSourceRow"><code class="artifactPath" title="${escapeHtml(block.sourcePath)}">${escapeHtml(block.sourcePath)}</code><button type="button" class="commandChip" data-action="open-artifact" data-path="${escapeHtml(block.sourcePath)}">${escapeHtml(msg("open"))}</button></div>${diagsHtml}${domainDepsHtml}${cfsmHtml}${perDomainHtml}${seqHtml}${machinesHtml}${flowHtml}</div></details>`;
    })
    .join("");
  return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-protocol-title"><div class="sectionHeader"><h3 id="${prefix}-protocol-title" class="sectionTitle">${escapeHtml(msg("protocolVisualizer"))}</h3><span class="sectionMeta">${protocols.length}</span></div><p class="graphHint">${escapeHtml(msg("protocolHint"))}</p>${mergedDomainDepsHtml}${mergedGraphHtml}<div class="protocolList">${items}</div></section>`;
}
