// Pure Wave 0..5 diagrams & structured insight renderers (Zero DOM, Zero I/O, Zero Async).

import { extractContextDiagrams } from "./context.render.js";
import type {
  UiArchitectureDigest,
  UiArtifactLink,
  UiAttemptView,
  UiContextSummary,
  UiGateMetric,
  UiHandoffUnit,
  UiInvariantView,
  UiOverviewDigest,
  UiResearchSummary,
  UiReviewDigest,
  UiSurfaceDigest,
  UiTimelineEvent,
  WorkflowUiSnapshot,
} from "./core.js";
import {
  arrowHeadPoints,
  diagramLabel,
  domainToneClass,
  round1,
  textWidth,
  wrapDiagramFrame,
} from "./layout.js";
import { escapeHtml, type VIEW_MESSAGES } from "./messages.js";

type MsgKey = keyof typeof VIEW_MESSAGES.en;
type MsgFn = (key: MsgKey, values?: Readonly<Record<string, string | number>>) => string;

interface TraceInput {
  readonly contextSummary?: UiContextSummary;
  readonly overview?: UiOverviewDigest;
  readonly architecture?: UiArchitectureDigest;
  readonly invariants?: readonly UiInvariantView[];
  readonly handoffUnits?: readonly UiHandoffUnit[];
  readonly passedGates?: readonly string[];
  readonly artifacts?: readonly UiArtifactLink[];
}

export function renderTraceabilityDiagram(
  input: TraceInput,
  msg: MsgFn,
  prefix: string,
  defaultOpen = true,
): string {
  interface ColItem {
    readonly id: string;
    readonly label: string;
    readonly sub?: string | undefined;
    readonly tone: string;
  }
  const cols: { readonly title: string; readonly items: ColItem[] }[] = [];

  const domItems: ColItem[] = (input.contextSummary?.domainObjects ?? []).slice(0, 32).map((d) => ({
    id: `dom:${d.domain}.${d.object}`,
    label: d.object,
    sub: d.domain,
    tone: domainToneClass(d.domain),
  }));
  if (domItems.length) cols.push({ title: "Domains", items: domItems });

  const frMap = new Map<string, ColItem>();
  for (const f of input.overview?.frs ?? []) {
    if (!frMap.has(f.id)) {
      frMap.set(f.id, {
        id: `fr:${f.id}`,
        label: f.id,
        sub: f.status,
        tone: f.status === "gap" ? "protocolTone-2" : "protocolTone-0",
      });
    }
  }
  for (const u of input.handoffUnits ?? []) {
    for (const id of u.frIds ?? []) {
      if (!frMap.has(id)) frMap.set(id, { id: `fr:${id}`, label: id, tone: "protocolTone-0" });
    }
  }
  const frItems = [...frMap.values()].slice(0, 32);
  if (frItems.length) cols.push({ title: "FRs", items: frItems });

  const invMap = new Map<string, ColItem>();
  const invToneByStatus: Record<string, string> = {
    PROVED: "protocolTone-1",
    FAILED: "protocolTone-2",
  };
  for (const inv of input.invariants ?? []) {
    invMap.set(inv.id, {
      id: `inv:${inv.id}`,
      label: inv.id,
      sub: [inv.version, inv.tool, inv.status].filter(Boolean).join(" · "),
      tone: (inv.status && invToneByStatus[inv.status]) || "protocolTone-3",
    });
  }
  for (const inv of input.overview?.invariants ?? []) {
    if (!invMap.has(inv.name)) {
      invMap.set(inv.name, {
        id: `inv:${inv.name}`,
        label: inv.name,
        sub: inv.sec ? "SEC" : inv.derivation,
        tone: "protocolTone-3",
      });
    }
  }
  for (const u of input.handoffUnits ?? []) {
    for (const slug of u.invariantSlugs ?? []) {
      if (!invMap.has(slug)) {
        invMap.set(slug, { id: `inv:${slug}`, label: slug, tone: "protocolTone-3" });
      }
    }
  }
  const invItems = [...invMap.values()].slice(0, 32);
  if (invItems.length) cols.push({ title: "Invariants", items: invItems });

  const modNames = [
    ...(input.architecture?.modules ?? []).map((m) => ({ name: m.name, sub: m.action })),
    ...(input.overview?.modules ?? []).map((m) => ({ name: m.name, sub: m.action })),
  ];
  const modSeen = new Set<string>();
  const modItems: ColItem[] = [];
  for (const m of modNames) {
    if (modSeen.has(m.name) || modItems.length >= 24) continue;
    modSeen.add(m.name);
    modItems.push({ id: `mod:${m.name}`, label: m.name, sub: m.sub, tone: "protocolTone-0" });
  }
  if (modItems.length) cols.push({ title: "Modules", items: modItems });

  const unitItems: ColItem[] = (input.handoffUnits ?? []).slice(0, 32).map((u) => ({
    id: `unit:${u.id}`,
    label: u.slug ? `${u.id} · ${u.slug}` : u.id,
    sub: u.waveGroup !== undefined ? `G${u.waveGroup}` : undefined,
    tone: "protocolTone-1",
  }));
  if (unitItems.length) cols.push({ title: "Units", items: unitItems });

  const gateSet = new Set<string>();
  for (const u of input.handoffUnits ?? []) for (const g of u.requiredGates) gateSet.add(g);
  const passedSet = new Set(input.passedGates ?? []);
  const gateItems: ColItem[] = [...gateSet].map((g) => ({
    id: `gate:${g}`,
    label: g.replace(/^GATE_/, ""),
    sub: passedSet.has(g) ? "PASS" : undefined,
    tone: passedSet.has(g) ? "protocolTone-1" : "protocolTone-3",
  }));
  if (gateItems.length) cols.push({ title: "Gates", items: gateItems });

  if (cols.length < 2) return "";

  const nodeIdx = new Map<string, number>();
  const pos = new Map<
    string,
    {
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly colIdx: number;
      readonly idx: number;
      readonly item: ColItem;
    }
  >();
  const nodeH = 36;
  const gapY = 12;
  const gapX = 56;
  const headerH = 26;
  const padX = 16;
  const padY = 14;
  const colWidths = cols.map((c) =>
    Math.max(112, Math.min(184, ...c.items.map((it) => textWidth(it.label, 22)))),
  );
  const maxRows = Math.max(...cols.map((c) => c.items.length));
  const bodyH = maxRows * nodeH + Math.max(0, maxRows - 1) * gapY;

  let cursorX = padX;
  const colHeaders: string[] = [];
  cols.forEach((col, ci) => {
    const cw = colWidths[ci]!;
    const cx = cursorX + cw / 2;
    colHeaders.push(
      `<text class="diagramColHeader" x="${round1(cx)}" y="${round1(padY + 13)}" text-anchor="middle">${escapeHtml(col.title)} (${col.items.length})</text>`,
    );
    const colH = col.items.length * nodeH + Math.max(0, col.items.length - 1) * gapY;
    const startY = padY + headerH + (bodyH - colH) / 2;
    col.items.forEach((item, ri) => {
      const idx = nodeIdx.size;
      nodeIdx.set(item.id, idx);
      pos.set(item.id, {
        x: cursorX,
        y: startY + ri * (nodeH + gapY),
        w: cw,
        h: nodeH,
        colIdx: ci,
        idx,
        item,
      });
    });
    cursorX += cw + (ci + 1 < cols.length ? gapX : 0);
  });

  const edges: [string, string][] = [];
  const edgeSeen = new Set<string>();
  function link(a: string, b: string) {
    if (!pos.has(a) || !pos.has(b)) return;
    const k = `${a}->${b}`;
    if (edgeSeen.has(k)) return;
    edgeSeen.add(k);
    edges.push([a, b]);
  }

  function tokensOf(text: string): string[] {
    return text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3);
  }

  for (const d of input.contextSummary?.domainObjects ?? []) {
    const domId = `dom:${d.domain}.${d.object}`;
    const dToks = tokensOf(`${d.domain} ${d.object}`);
    let linkedToFr = false;
    for (const f of input.overview?.frs ?? []) {
      if (dToks.some((t) => f.statement.toLowerCase().includes(t))) {
        link(domId, `fr:${f.id}`);
        linkedToFr = true;
      }
    }
    if (!linkedToFr) {
      for (const m of modItems) {
        const ml = m.label.toLowerCase();
        if (dToks.some((t) => ml.includes(t))) link(domId, m.id);
      }
    }
  }

  for (const u of input.handoffUnits ?? []) {
    const uid = `unit:${u.id}`;
    for (const fr of u.frIds ?? []) link(`fr:${fr}`, uid);
    for (const inv of u.invariantSlugs ?? []) link(`inv:${inv}`, uid);
    for (const g of u.requiredGates) link(uid, `gate:${g}`);
    for (const wp of u.writePaths) {
      for (const m of modItems) {
        const modName = m.label.toLowerCase();
        if (wp.toLowerCase().includes(modName)) link(m.id, uid);
      }
    }
  }
  // Pre-W4 links (when units do not yet exist): link FRs & Invariants to matching Modules by token overlap
  if ((input.handoffUnits?.length ?? 0) === 0 && modItems.length > 0) {
    for (const f of input.overview?.frs ?? []) {
      const toks = tokensOf(f.statement);
      for (const m of modItems) {
        const ml = m.label.toLowerCase();
        if (toks.some((t) => ml.includes(t))) link(`fr:${f.id}`, m.id);
      }
    }
    for (const inv of invItems) {
      const toks = tokensOf(inv.label);
      for (const m of modItems) {
        const ml = m.label.toLowerCase();
        if (toks.some((t) => ml.includes(t))) link(inv.id, m.id);
      }
    }
  }

  const width = Math.ceil(cursorX + padX);
  const baseBottom = padY + headerH + bodyH;
  let maxArcY = baseBottom;
  let skipIdx = 0;

  const edgeSvg = edges
    .map(([a, b]) => {
      const pa = pos.get(a)!;
      const pb = pos.get(b)!;
      const x1 = pa.x + pa.w;
      const y1 = pa.y + pa.h / 2;
      const x2 = pb.x;
      const y2 = pb.y + pb.h / 2;
      const colDelta = pb.colIdx - pa.colIdx;
      let d: string;
      let head: string;
      if (colDelta > 1) {
        const laneY = baseBottom + 16 + (skipIdx % 4) * 10;
        skipIdx += 1;
        maxArcY = Math.max(maxArcY, laneY + 8);
        d = `M ${round1(x1)} ${round1(y1)} C ${round1(x1 + 24)} ${round1(laneY)}, ${round1(x2 - 24)} ${round1(laneY)}, ${round1(x2 - 1)} ${round1(y2)}`;
        head = arrowHeadPoints(x2 - 1, y2, x2 - 24, laneY, 6);
      } else {
        const cx = (x1 + x2) / 2;
        d = `M ${round1(x1)} ${round1(y1)} C ${round1(cx)} ${round1(y1)}, ${round1(cx)} ${round1(y2)}, ${round1(x2 - 1)} ${round1(y2)}`;
        head = arrowHeadPoints(x2 - 1, y2, cx, y2, 6);
      }
      return `<g data-graph-edge data-edge-from="${pa.idx}" data-edge-to="${pb.idx}"><title>${escapeHtml(`${pa.item.label} → ${pb.item.label}`)}</title><path class="edgeHitTarget" d="${d}" fill="none" /><path class="protocolEdge" d="${d}" fill="none" /><polygon class="protocolEdgeHead" points="${head}" /></g>`;
    })
    .join("");
  const height = Math.ceil(maxArcY + padY);

  const existingArtifacts = (input.artifacts ?? [])
    .filter((a) => a.exists)
    .map((a) => ({ path: a.path, pathLow: a.path.toLowerCase(), labelLow: a.label.toLowerCase() }));
  function findArtifactFor(needle: string): string | undefined {
    const low = needle.toLowerCase();
    return existingArtifacts.find((a) => a.pathLow.includes(low) || a.labelLow.includes(low))?.path;
  }

  const nodeSvg = [...pos.values()]
    .map(({ x, y, w, h, idx, item }) => {
      const cx = round1(x + w / 2);
      const labelY = item.sub ? round1(y + h / 2 - 2) : round1(y + h / 2 + 4);
      const subSvg = item.sub
        ? `<text class="protocolNodeDomain" x="${cx}" y="${round1(y + h / 2 + 12)}" text-anchor="middle">${diagramLabel(item.sub, 20)}</text>`
        : "";
      const navAttrs: string[] = [];
      const colonIdx = item.id.indexOf(":");
      const itemKind = colonIdx > 0 ? item.id.slice(0, colonIdx) : "";
      const itemValue = colonIdx > 0 ? item.id.slice(colonIdx + 1) : "";
      switch (itemKind) {
        case "unit":
          navAttrs.push(`data-nav-unit="${escapeHtml(itemValue)}"`);
          break;
        case "dom":
          navAttrs.push(`data-protocol-symbol="${escapeHtml(itemValue)}"`);
          break;
        case "inv":
        case "mod": {
          const hit = findArtifactFor(itemValue);
          if (hit) navAttrs.push(`data-nav-artifact="${escapeHtml(hit)}"`);
          break;
        }
      }
      const navStr = navAttrs.length > 0 ? ` ${navAttrs.join(" ")}` : "";
      return `<g class="protocolSvgNode protocolRelationNode ${item.tone}" data-graph-node="${idx}"${navStr} tabindex="0"><title>${escapeHtml(item.label)}</title><rect x="${round1(x)}" y="${round1(y)}" width="${round1(w)}" height="${h}" rx="7" /><rect class="protocolNodeAccent" x="${round1(x)}" y="${round1(y)}" width="3.5" height="${h}" rx="2" /><text class="protocolNodeTitle" x="${cx}" y="${labelY}" text-anchor="middle">${diagramLabel(item.label, 22)}</text>${subSvg}</g>`;
    })
    .join("");

  const title = msg("traceabilityGraph");
  const svg = `<svg class="protocolSvg" data-interactive-graph viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${colHeaders.join("")}${edgeSvg}${nodeSvg}</svg>`;
  return `<details class="graphCard graphSpanFull"${defaultOpen ? " open" : ""} aria-labelledby="${prefix}-traceability-title"><summary class="graphHeader protocolSummary" data-focus-key="traceability:${prefix}"><h3 id="${prefix}-traceability-title" class="graphTitle">${escapeHtml(title)}</h3><span class="sectionMeta">${cols.length} stages · ${edges.length} links</span></summary><p class="graphHint">${escapeHtml(msg("traceabilityHint"))}</p>${wrapDiagramFrame(title, `traceability:${prefix}`, svg, `${pos.size} nodes`)}</details>`;
}

export function renderArchitectureDiagram(
  arch: UiArchitectureDigest,
  units: readonly UiHandoffUnit[],
  msg: MsgFn,
  prefix: string,
  defaultOpen = true,
  artifacts?: readonly UiArtifactLink[],
): string {
  const portSet = new Set<string>();
  for (const m of arch.modules) for (const p of m.ports) portSet.add(p);
  for (const u of units) for (const p of u.portDeps ?? []) portSet.add(p);
  const ports = [...portSet].slice(0, 24);
  const surfaces = arch.surfaces.slice(0, 24);
  const modules = arch.modules.slice(0, 24);

  const errTotal =
    arch.errorBuckets.ParseError
    + arch.errorBuckets.DomainError
    + arch.errorBuckets.InfraError
    + arch.errorBuckets.Defect;
  const errorBucketBadge: Record<"ParseError" | "DomainError" | "InfraError" | "Defect", string> = {
    Defect: "badgeDanger",
    DomainError: "badgeWarning",
    ParseError: "badge",
    InfraError: "badge",
  };
  const errBar =
    errTotal > 0
      ? `<div class="insightPillRow"><span class="sectionMeta">${escapeHtml(msg("errorTopology"))}:</span>${(["ParseError", "DomainError", "InfraError", "Defect"] as const).map((k) => (arch.errorBuckets[k] > 0 ? `<span class="badge ${errorBucketBadge[k]}">${k}: ${arch.errorBuckets[k]}</span>` : "")).join("")}</div>`
      : "";

  const cols: {
    readonly name: string;
    readonly tone: string;
    readonly items: { readonly id: string; readonly title: string; readonly sub?: string }[];
  }[] = [];
  if (surfaces.length) {
    cols.push({
      name: "Surfaces",
      tone: "protocolTone-2",
      items: surfaces.map((s) => ({ id: `s:${s.name}`, title: s.name, sub: s.type })),
    });
  }
  if (modules.length) {
    cols.push({
      name: "Core Modules",
      tone: "protocolTone-0",
      items: modules.map((m) => ({
        id: `m:${m.name}`,
        title: m.name,
        sub: `${m.action}${m.types.length ? ` · ${m.types.length} types` : ""}`,
      })),
    });
  }
  if (ports.length) {
    cols.push({
      name: "Ports / Adapters",
      tone: "protocolTone-1",
      items: ports.map((p) => ({ id: `p:${p}`, title: p, sub: "Port" })),
    });
  }
  if (cols.length === 0 && !errBar) return "";

  let diagramHtml = "";
  if (cols.length > 0) {
    const nodeH = 40;
    const gapY = 12;
    const gapX = 56;
    const padX = 18;
    const padY = 16;
    const clusterTop = 26;
    const colW = 164;
    const maxItems = Math.max(...cols.map((c) => c.items.length));
    const colBodyH = maxItems * nodeH + Math.max(0, maxItems - 1) * gapY;
    const width = padX * 2 + cols.length * colW + Math.max(0, cols.length - 1) * gapX;
    const height = padY * 2 + clusterTop + colBodyH + 14;

    const pos = new Map<string, { x: number; y: number; idx: number; title: string }>();
    const clusterSvg: string[] = [];
    const nodeSvg: string[] = [];
    cols.forEach((col, ci) => {
      const x = padX + ci * (colW + gapX);
      const ch =
        clusterTop + col.items.length * nodeH + Math.max(0, col.items.length - 1) * gapY + 12;
      const cy = padY + (colBodyH + clusterTop + 12 - ch) / 2;
      clusterSvg.push(
        `<g class="protocolCluster ${col.tone}"><rect x="${round1(x - 8)}" y="${round1(cy)}" width="${round1(colW + 16)}" height="${round1(ch)}" rx="10" /><text class="protocolClusterLabel" x="${round1(x + 2)}" y="${round1(cy + 15)}">${escapeHtml(col.name)}</text></g>`,
      );
      col.items.forEach((it, ri) => {
        const idx = pos.size;
        const ny = cy + clusterTop + ri * (nodeH + gapY);
        pos.set(it.id, { x, y: ny, idx, title: it.title });
        const cx = round1(x + colW / 2);
        const low = it.title.toLowerCase();
        const hitPath = (artifacts ?? []).find(
          (a) =>
            a.exists && (a.path.toLowerCase().includes(low) || a.label.toLowerCase().includes(low)),
        )?.path;
        const navAttr = hitPath ? ` data-nav-artifact="${escapeHtml(hitPath)}"` : "";
        nodeSvg.push(
          `<g class="protocolSvgNode protocolRelationNode ${col.tone}" data-graph-node="${idx}"${navAttr} tabindex="0"><title>${escapeHtml(it.title)}</title><rect x="${round1(x)}" y="${round1(ny)}" width="${colW}" height="${nodeH}" rx="7" /><rect class="protocolNodeAccent" x="${round1(x)}" y="${round1(ny)}" width="3.5" height="${nodeH}" rx="2" /><text class="protocolNodeTitle" x="${cx}" y="${round1(ny + 17)}" text-anchor="middle">${diagramLabel(it.title, 22)}</text>${it.sub ? `<text class="protocolNodeDomain" x="${cx}" y="${round1(ny + 31)}" text-anchor="middle">${diagramLabel(it.sub, 22)}</text>` : ""}</g>`,
        );
      });
    });

    const edgeSvg: string[] = [];
    function drawLink(fromId: string, toId: string) {
      const a = pos.get(fromId);
      const b = pos.get(toId);
      if (!a || !b) return;
      const x1 = a.x + colW;
      const y1 = a.y + nodeH / 2;
      const x2 = b.x;
      const y2 = b.y + nodeH / 2;
      const cx = (x1 + x2) / 2;
      const d = `M ${round1(x1)} ${round1(y1)} C ${round1(cx)} ${round1(y1)}, ${round1(cx)} ${round1(y2)}, ${round1(x2 - 1)} ${round1(y2)}`;
      edgeSvg.push(
        `<g data-graph-edge data-edge-from="${a.idx}" data-edge-to="${b.idx}"><title>${escapeHtml(`${a.title} → ${b.title}`)}</title><path class="edgeHitTarget" d="${d}" fill="none" /><path class="protocolEdge" d="${d}" fill="none" /><polygon class="protocolEdgeHead" points="${arrowHeadPoints(x2 - 1, y2, cx, y2, 6)}" /></g>`,
      );
    }
    for (const m of modules) {
      for (const p of m.ports) drawLink(`m:${m.name}`, `p:${p}`);
    }
    if (surfaces.length && modules.length) {
      const toks = (s: string) =>
        s
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((t) => t.length >= 3);
      function linkSurfaceToModules(s: (typeof surfaces)[number]): void {
        if (modules.length === 1) {
          drawLink(`s:${s.name}`, `m:${modules[0]!.name}`);
          return;
        }
        const sToks = toks(`${s.name} ${s.type}`);
        for (const m of modules) {
          const mText = `${m.name} ${m.types.join(" ")}`.toLowerCase();
          if (sToks.some((t) => mText.includes(t))) drawLink(`s:${s.name}`, `m:${m.name}`);
        }
      }
      for (const s of surfaces) linkSurfaceToModules(s);
    }

    const title = msg("architectureGraph");
    const svg = `<svg class="protocolSvg" data-interactive-graph viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${clusterSvg.join("")}${edgeSvg.join("")}${nodeSvg.join("")}</svg>`;
    diagramHtml = wrapDiagramFrame(
      title,
      `arch:${prefix}`,
      svg,
      `${modules.length} modules · ${ports.length} ports`,
    );
  }

  const secHtml =
    arch.securityFindings.length > 0
      ? `<div class="openQuestionsBox"><span class="badge badgeDanger">${escapeHtml(msg("securityFindings"))} (${arch.securityFindings.length})</span><ul class="contextTraces">${arch.securityFindings.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ul></div>`
      : "";

  return `<details class="graphCard graphSpanFull"${defaultOpen ? " open" : ""} aria-labelledby="${prefix}-arch-title"><summary class="graphHeader protocolSummary" data-focus-key="arch:${prefix}"><h3 id="${prefix}-arch-title" class="graphTitle">${escapeHtml(msg("architectureGraph"))}</h3><span class="sectionMeta">${modules.length} modules · ${ports.length} ports</span></summary>${diagramHtml}${errBar}${secHtml}</details>`;
}

export function renderTimelineAndTelemetry(
  timeline: readonly UiTimelineEvent[] | undefined,
  gateMetrics: readonly UiGateMetric[] | undefined,
  msg: MsgFn,
  prefix: string,
): string {
  const hasTimeline = Boolean(timeline && timeline.length > 1);
  const hasMetrics = Boolean(gateMetrics && gateMetrics.length > 0);
  if (!hasTimeline && !hasMetrics) return "";

  let timelineSvg = "";
  if (hasTimeline && timeline) {
    const items = timeline.slice(-24);
    const stepW = 92;
    const padX = 18;
    const width = padX * 2 + items.length * stepW;
    const height = 74;
    const timelineKindClass: Record<string, string> = {
      rewind: "timelineNodeRewind",
      gate: "timelineNodeGate",
      commit: "timelineNodeCommit",
    };
    function formatTimelineDuration(ms: number | undefined): string {
      if (ms === undefined || ms <= 0) return "";
      if (ms >= 60_000) return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
      if (ms >= 1_000) return `${Math.round(ms / 100) / 10}s`;
      return `${ms}ms`;
    }
    const nodes = items
      .map((ev, i) => {
        const cx = round1(padX + i * stepW + stepW / 2);
        const cy = 34;
        const cls = timelineKindClass[ev.kind] ?? "timelineNodeBase";
        const line =
          i > 0
            ? `<line class="protocolEdge" x1="${round1(cx - stepW + 8)}" y1="${cy}" x2="${round1(cx - 8)}" y2="${cy}" />`
            : "";
        const dur = formatTimelineDuration(ev.durationMs);
        const tag = [ev.wave !== undefined ? `W${ev.wave}` : "", ev.label, dur]
          .filter(Boolean)
          .join(" · ");
        const seqLabel = dur ? `#${ev.seq} · ${dur}` : `#${ev.seq}`;
        return `${line}<g class="${cls}"><title>${escapeHtml(`#${ev.seq} ${tag}`)}</title><circle cx="${cx}" cy="${cy}" r="7" /><text class="timelineLabel" x="${cx}" y="58" text-anchor="middle">${diagramLabel(ev.label, 12)}</text><text class="timelineSeq" x="${cx}" y="16" text-anchor="middle">${escapeHtml(seqLabel)}</text></g>`;
      })
      .join("");
    const title = msg("executionTimeline");
    timelineSvg = wrapDiagramFrame(
      title,
      `timeline:${prefix}`,
      `<svg class="protocolSvg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeHtml(title)}">${nodes}</svg>`,
      `${items.length} events`,
    );
  }

  let metricsHtml = "";
  if (hasMetrics && gateMetrics) {
    const verdictBadge: Record<string, string> = { PASS: "badgeSuccess", FAIL: "badgeDanger" };
    const cards = gateMetrics
      .map((g) => {
        const cls = (g.verdict && verdictBadge[g.verdict]) || "";
        const pills = Object.entries(g.metrics)
          .map(
            ([k, v]) => `<span class="routePill">${escapeHtml(k)}=${escapeHtml(String(v))}</span>`,
          )
          .join("");
        return `<div class="telemetryRow"><span class="badge ${cls}">${escapeHtml(g.gate)}${g.verdict ? ` ${escapeHtml(g.verdict)}` : ""}</span><div class="telemetryPills">${pills}</div></div>`;
      })
      .join("");
    metricsHtml = `<div class="telemetryList">${cards}</div>`;
  }

  return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-telemetry-title"><div class="sectionHeader"><h3 id="${prefix}-telemetry-title" class="sectionTitle">${escapeHtml(msg("executionTelemetry"))}</h3></div>${timelineSvg}${metricsHtml}</section>`;
}

export function renderWaveInsightsSection(
  data: {
    readonly contextSummary?: UiContextSummary;
    readonly research?: UiResearchSummary;
    readonly surfaces?: readonly UiSurfaceDigest[];
    readonly review?: UiReviewDigest;
  },
  msg: MsgFn,
  prefix: string,
): string {
  const blocks: string[] = [];

  if (data.contextSummary && data.contextSummary.domainObjects.length > 0) {
    const objs = data.contextSummary.domainObjects;
    const extracted = extractContextDiagrams(objs);
    const scopeByName = new Map(extracted.scopes.map((s) => [s.name, s]));
    const fxCountByNode = new Map<string, number>();
    for (const fx of extracted.effects) {
      fxCountByNode.set(fx.fromNode, (fxCountByNode.get(fx.fromNode) ?? 0) + 1);
    }
    const domainList = `<div class="insightBlock"><strong class="insightSubTitle">Domains (${objs.length})</strong><ul class="contextTraces">${objs
      .slice(0, 64)
      .map((d) => {
        const key = `${d.domain}.${d.object}`;
        const scope = scopeByName.get(key);
        const stateCount = scope?.states.length ?? 0;
        const txCount = scope?.transitions.length ?? 0;
        const fxCount = fxCountByNode.get(key) ?? 0;
        return `<li><strong>${escapeHtml(key)}</strong> — ${stateCount} states · ${txCount} transitions · ${fxCount} fx</li>`;
      })
      .join("")}</ul></div>`;
    blocks.push(
      `<details class="protocolBlock"><summary class="protocolSummary" data-focus-key="insight-context:${prefix}"><span>${escapeHtml(msg("contextScope"))}</span><span class="sectionMeta"><span class="stagePill">${objs.length} objects</span></span></summary><div class="protocolBody insightGrid">${domainList}</div></details>`,
    );
  }

  if (data.research) {
    const r = data.research;
    const badges = [
      r.knownCount ? `<span class="badge badgeSuccess">KNOWN ${r.knownCount}</span>` : "",
      r.unknownCount ? `<span class="badge badgeWarning">UNKNOWN ${r.unknownCount}</span>` : "",
      r.contestedCount
        ? `<span class="badge badgeDanger">CONTESTED ${r.contestedCount}</span>`
        : "",
      r.verifiedClaims
        ? `<span class="badge badgeSuccess">Verified ${r.verifiedClaims}</span>`
        : "",
      r.disputedClaims ? `<span class="badge badgeDanger">Disputed ${r.disputedClaims}</span>` : "",
      r.coverageGaps ? `<span class="badge badgeWarning">Gaps ${r.coverageGaps}</span>` : "",
      r.refCounts
        ? `<span class="routePill">Refs: ${r.refCounts.repo} repo · ${r.refCounts.ref} ref · ${r.refCounts.doc} doc</span>`
        : "",
    ]
      .filter(Boolean)
      .join("");
    const threads = r.threads.length
      ? `<ul class="contextTraces">${r.threads.map((t) => `<li><strong>${escapeHtml(t.slug)}</strong>${t.synopsis ? ` — ${escapeHtml(t.synopsis)}` : ""} (${t.gapCount} gaps, ${t.questionCount} Qs)</li>`).join("")}</ul>`
      : "";
    blocks.push(
      `<details class="protocolBlock"><summary class="protocolSummary" data-focus-key="insight-research:${prefix}"><span>${escapeHtml(msg("researchMatrix"))}</span><span class="sectionMeta">${r.threads.length} threads</span></summary><div class="protocolBody"><div class="insightPillRow">${badges}</div>${threads}</div></details>`,
    );
  }

  if (data.surfaces && data.surfaces.length > 0) {
    const rows = data.surfaces
      .map((s) => {
        const vBadge = (name: string, ok: boolean) =>
          `<span class="badge ${ok ? "badgeSuccess" : "badgeWarning"}">${ok ? "✓" : "○"} ${name}</span>`;
        return `<div class="surfaceRow"><div class="bandRow"><strong>${escapeHtml(s.file)}</strong><span class="stagePill">${escapeHtml(s.type)}</span></div>${s.job ? `<p class="alertDetail">${escapeHtml(s.job)}</p>` : ""}<div class="insightPillRow">${vBadge("loading", s.voidStates.loading)}${vBadge("empty", s.voidStates.empty)}${vBadge("error", s.voidStates.error)}${vBadge("denied", s.voidStates.denied)}</div></div>`;
      })
      .join("");
    blocks.push(
      `<details class="protocolBlock"><summary class="protocolSummary" data-focus-key="insight-surfaces:${prefix}"><span>${escapeHtml(msg("surfaceMatrix"))}</span><span class="sectionMeta">${data.surfaces.length}</span></summary><div class="protocolBody">${rows}</div></details>`,
    );
  }

  if (data.review) {
    const rv = data.review;
    const reviewVerdictBadge: Record<string, string> = {
      PASS: "badgeSuccess",
      FAIL: "badgeDanger",
    };
    const vCls = reviewVerdictBadge[rv.verdict] ?? "";
    const pills = [
      `<span class="badge ${vCls}">${escapeHtml(rv.verdict)}</span>`,
      `<span class="badge ${rv.blockers.length ? "badgeDanger" : ""}">Blockers: ${rv.blockers.length}</span>`,
      `<span class="badge ${rv.gaps.length ? "badgeWarning" : ""}">Gaps: ${rv.gaps.length}</span>`,
      rv.weakCount ? `<span class="badge">Weak: ${rv.weakCount}</span>` : "",
      rv.backArcTarget
        ? `<span class="routePill">Back-Arc: ${escapeHtml(rv.backArcTarget)}</span>`
        : "",
    ]
      .filter(Boolean)
      .join("");
    const passes = rv.passFindings.length
      ? `<ul class="contextTraces">${rv.passFindings.map((p) => `<li><strong>${escapeHtml(p.area)}</strong>: ${escapeHtml(p.verdict)} (${p.blockers} blockers, ${p.gaps} gaps)</li>`).join("")}</ul>`
      : "";
    blocks.push(
      `<details class="protocolBlock"><summary class="protocolSummary" data-focus-key="insight-review:${prefix}"><span>${escapeHtml(msg("reviewScorecard"))}</span><span class="sectionMeta">${escapeHtml(rv.verdict)}</span></summary><div class="protocolBody"><div class="insightPillRow">${pills}</div>${passes}</div></details>`,
    );
  }

  if (!blocks.length) return "";
  return `<section class="panelCard graphSpanFull" aria-labelledby="${prefix}-insights-title"><div class="sectionHeader"><h3 id="${prefix}-insights-title" class="sectionTitle">${escapeHtml(msg("waveInsights"))}</h3><span class="sectionMeta">${blocks.length}</span></div><div class="protocolList">${blocks.join("")}</div></section>`;
}

export interface RevisionDeltaRow {
  readonly nodeId: string;
  readonly role: string;
  readonly priorVerdict: string;
  readonly currentVerdict: string;
  readonly changed: boolean;
}

export interface RevisionDeltaSummary {
  readonly priorAttemptCount: number;
  readonly updatedFileCount: number;
  readonly rows: readonly RevisionDeltaRow[];
}

/** Pure projection: compare prior invalidated attempts against current active attempts after a rewind. */
export function computeRevisionDelta(snap: WorkflowUiSnapshot): RevisionDeltaSummary | null {
  const prior = snap.attempts.filter((a) => a.invalidated);
  if (prior.length === 0 && !snap.lastRewind) return null;
  const latestPriorByNode = new Map<string, UiAttemptView>();
  for (const a of prior) latestPriorByNode.set(a.nodeId, a);
  const latestCurrentByNode = new Map<string, UiAttemptView>();
  for (const a of snap.attempts) {
    if (!a.invalidated) latestCurrentByNode.set(a.nodeId, a);
  }
  const rows: RevisionDeltaRow[] = [];
  for (const [nodeId, prev] of latestPriorByNode) {
    const cur = latestCurrentByNode.get(nodeId);
    const priorVerdict = prev.verdict ?? prev.result ?? prev.status;
    const currentVerdict = cur ? (cur.verdict ?? cur.result ?? cur.status) : "pending";
    rows.push({
      nodeId,
      role: prev.role,
      priorVerdict,
      currentVerdict,
      changed: priorVerdict !== currentVerdict,
    });
  }
  const rewindAt = snap.lastSignOffRewindAtMs;
  const updatedFileCount =
    rewindAt === undefined
      ? 0
      : snap.artifacts.filter((a) => a.mtimeMs !== undefined && a.mtimeMs > rewindAt).length;
  return { priorAttemptCount: prior.length, updatedFileCount, rows };
}

export function renderRevisionDeltaCard(snap: WorkflowUiSnapshot, msg: MsgFn): string {
  const delta = computeRevisionDelta(snap);
  if (!delta) return "";
  const pills = [
    `<span class="badge">${delta.priorAttemptCount} prior attempts</span>`,
    delta.updatedFileCount > 0
      ? `<span class="badge badgeActive">${delta.updatedFileCount} updated files</span>`
      : "",
    snap.review
      ? `<span class="badge ${snap.review.verdict === "PASS" ? "badgeSuccess" : "badgeWarning"}">Review: ${escapeHtml(snap.review.verdict)} (${snap.review.blockers.length}B · ${snap.review.gaps.length}G)</span>`
      : "",
  ]
    .filter(Boolean)
    .join("");
  const rowsHtml =
    delta.rows.length > 0
      ? `<ul class="contextTraces">${delta.rows
          .slice(0, 16)
          .map(
            (r) =>
              `<li><strong>${escapeHtml(r.nodeId)}</strong> (${escapeHtml(r.role)}): ${escapeHtml(r.priorVerdict)} → <strong>${escapeHtml(r.currentVerdict)}</strong>${r.changed ? ' <span class="badge badgeSuccess">updated</span>' : ""}</li>`,
          )
          .join("")}</ul>`
      : "";
  return `<details class="panelCard graphSpanFull" open><summary class="protocolSummary" data-focus-key="revision-delta"><span>${escapeHtml(msg("revisionDeltaTitle"))}</span><span class="sectionMeta">${pills}</span></summary><div class="protocolBody">${rowsHtml}</div></details>`;
}
