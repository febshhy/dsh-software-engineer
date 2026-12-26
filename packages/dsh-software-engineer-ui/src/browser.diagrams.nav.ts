// Browser-side diagram navigation helpers: prefs persistence, minimap, search, warning stepper, domain filter, and inspector.

export type DiagramPathFilter = "all" | "happy" | "errors";
export type DiagramFitMode = "fit" | "manual";
export type DiagramLabelMode = "always" | "hover";

export const MIN_DIAGRAM_ZOOM = 0.15;
export const MAX_DIAGRAM_ZOOM = 4;

export function parsePathFilter(raw: string | undefined): DiagramPathFilter {
  return raw === "happy" || raw === "errors" ? raw : "all";
}

const NEXT_PATH_FILTER: Record<DiagramPathFilter, DiagramPathFilter> = {
  all: "happy",
  happy: "errors",
  errors: "all",
};

export function nextPathFilter(cur: DiagramPathFilter): DiagramPathFilter {
  return NEXT_PATH_FILTER[cur];
}

export function clampDiagramZoom(z: number): number {
  return Math.max(MIN_DIAGRAM_ZOOM, Math.min(MAX_DIAGRAM_ZOOM, Math.round(z * 100) / 100));
}

export function calcFitZoom(
  base: { readonly width: number; readonly height: number },
  avail: { readonly width: number; readonly height: number },
  isExpanded: boolean,
): number {
  const pad = isExpanded ? 32 : 20;
  const availW = Math.max(180, avail.width - pad);
  const availH = Math.max(140, avail.height - pad);
  if (isExpanded) {
    return Math.max(
      MIN_DIAGRAM_ZOOM,
      Math.min(2.5, Math.min(availW / base.width, availH / base.height)),
    );
  }
  const inlineMaxH = Math.max(240, Math.min(600, availH));
  const fitW = availW / base.width;
  const fitH = base.height > inlineMaxH ? inlineMaxH / base.height : 1;
  return Math.max(MIN_DIAGRAM_ZOOM, Math.min(1, Math.min(fitW, fitH)));
}

export function calcAnchoredScroll(
  svgPoint: { readonly x: number; readonly y: number },
  relPoint: { readonly x: number; readonly y: number },
  prevZoom: number,
  nextZoom: number,
): { readonly scrollLeft: number; readonly scrollTop: number } {
  const ratio = nextZoom / prevZoom;
  return {
    scrollLeft: Math.max(0, Math.round(svgPoint.x * ratio - relPoint.x)),
    scrollTop: Math.max(0, Math.round(svgPoint.y * ratio - relPoint.y)),
  };
}

export function stepCyclicIndex(prev: number, delta: number, total: number): number {
  if (total <= 0) {
    return -1;
  }
  return Number.isInteger(prev) && prev >= 0 ? (prev + delta + total) % total : 0;
}

export interface MinimapLayout {
  readonly mapW: number;
  readonly mapH: number;
  readonly vpLeft: number;
  readonly vpTop: number;
  readonly vpW: number;
  readonly vpH: number;
}

export function calcMinimapLayout(
  scroll: {
    readonly width: number;
    readonly height: number;
    readonly left: number;
    readonly top: number;
  },
  client: { readonly width: number; readonly height: number },
): MinimapLayout | null {
  if (scroll.width <= client.width + 16 && scroll.height <= client.height + 16) {
    return null;
  }
  const mapW = 148;
  const mapH = Math.max(
    48,
    Math.min(96, Math.round((scroll.height / Math.max(1, scroll.width)) * mapW)),
  );
  const sw = Math.max(1, scroll.width);
  const sh = Math.max(1, scroll.height);
  return {
    mapW,
    mapH,
    vpLeft: Math.round((scroll.left / sw) * mapW),
    vpTop: Math.round((scroll.top / sh) * mapH),
    vpW: Math.max(12, Math.round(Math.min(mapW, (client.width / sw) * mapW))),
    vpH: Math.max(10, Math.round(Math.min(mapH, (client.height / sh) * mapH))),
  };
}

export interface DiagramFrameState {
  readonly scrollLeft: number;
  readonly scrollTop: number;
  readonly zoom: number;
  readonly fitMode: DiagramFitMode;
  readonly inlineZoom?: number;
  readonly labelMode: DiagramLabelMode;
  readonly pathFilter: DiagramPathFilter;
}

export interface DiagramFrameSnapshot {
  readonly frames: Map<string, DiagramFrameState>;
  readonly expandedDiagramKey: string | null;
}

export function captureDiagramSnapshot(container: HTMLElement): DiagramFrameSnapshot {
  const frames = new Map<string, DiagramFrameState>();
  let expandedDiagramKey: string | null = null;
  for (const el of container.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
    const key = el.dataset.scrollKey;
    if (key === undefined) {
      continue;
    }
    const frame = el.closest<HTMLElement>("[data-diagram-frame]");
    const z = frame ? Number(frame.dataset.zoom) : 1;
    const iz = frame ? Number(frame.dataset.inlineZoom) : Number.NaN;
    if (frame?.classList.contains("diagramFrameExpanded")) {
      expandedDiagramKey = key;
    }
    frames.set(key, {
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
      zoom: Number.isFinite(z) && z > 0 ? z : 1,
      fitMode: frame?.dataset.fitted === "true" ? "fit" : "manual",
      ...(Number.isFinite(iz) && iz > 0 ? { inlineZoom: iz } : {}),
      labelMode: frame?.classList.contains("diagramLabelsCompact") ? "hover" : "always",
      pathFilter: parsePathFilter(frame?.dataset.pathFilter),
    });
  }
  return { frames, expandedDiagramKey };
}

export function getSvgBaseSize(svg: SVGSVGElement): {
  readonly width: number;
  readonly height: number;
} {
  const width = Number(svg.getAttribute("width")) || svg.viewBox.baseVal.width || 400;
  const height = Number(svg.getAttribute("height")) || svg.viewBox.baseVal.height || 200;
  return { width, height };
}

export function applyDiagramFramePrefs(frame: HTMLElement, state: DiagramFrameState): void {
  if (state.labelMode === "hover") {
    frame.classList.add("diagramLabelsCompact");
    const lblBtn = frame.querySelector<HTMLElement>('[data-diagram-action="toggle-labels"]');
    if (lblBtn) {
      lblBtn.setAttribute("aria-pressed", "false");
      lblBtn.textContent = "Hover";
    }
  }
  if (state.pathFilter !== "all") {
    frame.dataset.pathFilter = state.pathFilter;
    const fltBtn = frame.querySelector<HTMLElement>('[data-diagram-action="cycle-filter"]');
    if (fltBtn) {
      fltBtn.setAttribute("aria-pressed", "true");
      fltBtn.textContent = state.pathFilter === "happy" ? "Happy" : "Errors";
    }
  }
}

export function syncMinimap(frame: HTMLElement, wrap: HTMLElement, svg: SVGSVGElement): void {
  const mapEl = frame.querySelector<HTMLElement>("[data-diagram-minimap]");
  if (!mapEl) {
    return;
  }
  const isExpanded = frame.classList.contains("diagramFrameExpanded");
  const layout = isExpanded
    ? calcMinimapLayout(
        {
          width: wrap.scrollWidth,
          height: wrap.scrollHeight,
          left: wrap.scrollLeft,
          top: wrap.scrollTop,
        },
        { width: wrap.clientWidth, height: wrap.clientHeight },
      )
    : null;
  if (!layout) {
    mapEl.hidden = true;
    return;
  }
  mapEl.hidden = false;
  mapEl.style.width = `${layout.mapW}px`;
  mapEl.style.height = `${layout.mapH}px`;
  let vp = mapEl.querySelector<HTMLElement>(".diagramMinimapViewport");
  if (!vp) {
    mapEl.replaceChildren();
    const { width: baseW, height: baseH } = getSvgBaseSize(svg);
    const vb = svg.viewBox.baseVal;
    const ox = vb.width > 0 ? vb.x : 0;
    const oy = vb.height > 0 ? vb.y : 0;
    const sx = layout.mapW / Math.max(1, baseW);
    const sy = layout.mapH / Math.max(1, baseH);
    for (const r of svg.querySelectorAll<SVGRectElement>(
      "[data-graph-node] > rect:first-of-type",
    )) {
      const dot = document.createElement("span");
      dot.className = "diagramMinimapNode";
      const rx = (Number(r.getAttribute("x")) - ox) * sx;
      const ry = (Number(r.getAttribute("y")) - oy) * sy;
      const rw = Math.max(3, Number(r.getAttribute("width")) * sx);
      const rh = Math.max(2, Number(r.getAttribute("height")) * sy);
      dot.style.left = `${Math.max(0, Math.round(rx))}px`;
      dot.style.top = `${Math.max(0, Math.round(ry))}px`;
      dot.style.width = `${Math.round(rw)}px`;
      dot.style.height = `${Math.round(rh)}px`;
      mapEl.appendChild(dot);
    }
    vp = document.createElement("span");
    vp.className = "diagramMinimapViewport";
    mapEl.appendChild(vp);
  }
  vp.style.transform = `translate3d(${layout.vpLeft}px, ${layout.vpTop}px, 0)`;
  vp.style.width = `${layout.vpW}px`;
  vp.style.height = `${layout.vpH}px`;
}

export function centerNodeInWrap(wrap: HTMLElement, nodeEl: Element): void {
  const wrapRect = wrap.getBoundingClientRect();
  const nodeRect = nodeEl.getBoundingClientRect();
  const targetLeft =
    wrap.scrollLeft + (nodeRect.left - wrapRect.left) + nodeRect.width / 2 - wrap.clientWidth / 2;
  const targetTop =
    wrap.scrollTop + (nodeRect.top - wrapRect.top) + nodeRect.height / 2 - wrap.clientHeight / 2;
  wrap.scrollLeft = Math.max(0, Math.round(targetLeft));
  wrap.scrollTop = Math.max(0, Math.round(targetTop));
}

export function populateDomainFilterBar(frame: HTMLElement, svg: SVGSVGElement): void {
  const bar = frame.querySelector<HTMLElement>("[data-diagram-domain-bar]");
  if (!bar) {
    return;
  }
  const domains = new Set<string>();
  for (const n of svg.querySelectorAll<Element>("[data-graph-node][data-protocol-symbol]")) {
    const sym = (n as HTMLElement).dataset.protocolSymbol ?? "";
    if (!sym || /^[a-z]/.test(sym)) {
      continue;
    }
    const dot = sym.indexOf(".");
    domains.add(dot > 0 ? sym.slice(0, dot) : sym);
  }
  if (domains.size < 2) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  bar.hidden = false;
  bar.replaceChildren();

  function makePill(label: string, domain: string, active: boolean): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "diagramBtn diagramDomainPill";
    b.dataset.diagramDomainFilter = domain;
    b.setAttribute("aria-pressed", active ? "true" : "false");
    b.textContent = label;
    return b;
  }

  bar.appendChild(makePill("All domains", "", true));
  for (const dom of [...domains].sort()) {
    bar.appendChild(makePill(dom, dom, false));
  }
}

export function updateDiagramInspector(
  frame: HTMLElement,
  svg: SVGSVGElement,
  target: Element,
  container?: HTMLElement,
): void {
  const inspector = frame.querySelector<HTMLElement>("[data-diagram-inspector]");
  if (!inspector) {
    return;
  }
  const node = target.closest<SVGGElement>("[data-graph-node]");
  const edge = target.closest<SVGElement>("[data-graph-edge]");
  if (!node && !edge) {
    inspector.hidden = true;
    inspector.replaceChildren();
    return;
  }
  inspector.replaceChildren();
  const titleEl = document.createElement("strong");
  titleEl.className = "diagramInspectorTitle";
  const bodyEl = document.createElement("span");
  bodyEl.className = "diagramInspectorBody";
  let copyText = "";
  let drillSymbol: string | null = null;
  let navUnitId: string | null = null;
  let navArtifactPath: string | null = null;

  if (node && node.dataset.graphNode !== undefined) {
    const id = node.dataset.graphNode;
    const sym =
      node.dataset.protocolSymbol
      || node.querySelector("title")?.textContent?.split("\n")[0]
      || `Node ${id}`;
    let inCount = node.dataset.inDeg !== undefined ? Number(node.dataset.inDeg) : -1;
    let outCount = node.dataset.outDeg !== undefined ? Number(node.dataset.outDeg) : -1;
    if (inCount < 0 || outCount < 0) {
      inCount = 0;
      outCount = 0;
      for (const e of svg.querySelectorAll<SVGElement>("[data-graph-edge]")) {
        if (e.dataset.edgeTo === id) {
          inCount += 1;
        }
        if (e.dataset.edgeFrom === id) {
          outCount += 1;
        }
      }
    }
    const diags = node.dataset.nodeDiagnostics;
    titleEl.textContent = sym;
    bodyEl.textContent = diags
      ? `${inCount} in · ${outCount} out · ⚠ ${diags}`
      : `${inCount} incoming · ${outCount} outgoing`;
    copyText = `${sym}: ${bodyEl.textContent}`;
    inspector.dataset.severity = diags ? "warn" : "info";
    if (node.dataset.navUnit) {
      navUnitId = node.dataset.navUnit;
    }
    if (node.dataset.navArtifact) {
      navArtifactPath = node.dataset.navArtifact;
    }
    if (container && sym.includes(".")) {
      const targetCard = [...container.querySelectorAll<HTMLElement>("[data-machine-symbol]")].find(
        (el) => el.dataset.machineSymbol === sym && !el.contains(frame),
      );
      if (targetCard) {
        drillSymbol = sym;
      }
    }
  } else if (edge) {
    const details =
      edge.dataset.edgeDetails || edge.parentElement?.querySelector("title")?.textContent || "";
    titleEl.textContent = "Transition / Fx";
    bodyEl.textContent = details.replace(/\n/g, " · ");
    copyText = bodyEl.textContent;
    inspector.dataset.severity = "info";
  }

  const actionsEl = document.createElement("span");
  actionsEl.className = "diagramInspectorActions";
  if (navUnitId) {
    const unitBtn = document.createElement("button");
    unitBtn.type = "button";
    unitBtn.className = "diagramBtn";
    unitBtn.dataset.inspectorUnit = navUnitId;
    unitBtn.textContent = "Open Unit →";
    actionsEl.appendChild(unitBtn);
  }
  if (navArtifactPath) {
    const fileBtn = document.createElement("button");
    fileBtn.type = "button";
    fileBtn.className = "diagramBtn";
    fileBtn.dataset.inspectorArtifact = navArtifactPath;
    fileBtn.textContent = "Open File →";
    actionsEl.appendChild(fileBtn);
  }
  if (drillSymbol) {
    const drillBtn = document.createElement("button");
    drillBtn.type = "button";
    drillBtn.className = "diagramBtn";
    drillBtn.dataset.inspectorDrill = drillSymbol;
    drillBtn.textContent = "Statechart →";
    actionsEl.appendChild(drillBtn);
  }
  if (copyText) {
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "diagramBtn";
    copyBtn.dataset.inspectorCopy = copyText;
    copyBtn.textContent = "Copy";
    actionsEl.appendChild(copyBtn);
  }
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "diagramBtn";
  closeBtn.dataset.inspectorClose = "true";
  closeBtn.setAttribute("aria-label", "Dismiss inspector");
  closeBtn.textContent = "✕";
  actionsEl.appendChild(closeBtn);

  inspector.appendChild(titleEl);
  inspector.appendChild(bodyEl);
  inspector.appendChild(actionsEl);
  inspector.hidden = false;
}

export function syncWarningStepper(frame: HTMLElement, svg: SVGSVGElement): SVGGElement[] {
  const nodes = [...svg.querySelectorAll<SVGGElement>(".protocolNodeWarn, .protocolNodeError")];
  const btn = frame.querySelector<HTMLElement>('[data-diagram-action="next-warning"]');
  if (btn) {
    btn.hidden = nodes.length === 0;
    const idx = Number(frame.dataset.warnIndex);
    btn.textContent =
      Number.isInteger(idx) && idx >= 0 && idx < nodes.length
        ? `⚠ ${idx + 1}/${nodes.length}`
        : `⚠ ${nodes.length}`;
  }
  return nodes;
}

export function jumpToWarning(
  frame: HTMLElement,
  wrap: HTMLElement,
  svg: SVGSVGElement,
  delta: number,
  container: HTMLElement,
): void {
  const nodes = syncWarningStepper(frame, svg);
  const next = stepCyclicIndex(Number(frame.dataset.warnIndex), delta, nodes.length);
  if (next < 0) {
    return;
  }
  frame.dataset.warnIndex = String(next);
  syncWarningStepper(frame, svg);
  const target = nodes[next]!;
  centerNodeInWrap(wrap, target);
  updateDiagramInspector(frame, svg, target, container);
  syncMinimap(frame, wrap, svg);
}

export function runDiagramSearch(
  frame: HTMLElement,
  wrap: HTMLElement,
  svg: SVGSVGElement,
  query: string,
  advance: boolean,
  container: HTMLElement,
): void {
  const q = query.trim().toLowerCase();
  const matches: SVGGElement[] = [];
  for (const n of svg.querySelectorAll<SVGGElement>("[data-graph-node]")) {
    n.classList.remove("diagramSearchMatch");
    if (!q) {
      continue;
    }
    const text =
      `${n.dataset.protocolSymbol ?? ""} ${n.querySelector("title")?.textContent ?? ""}`.toLowerCase();
    if (text.includes(q)) {
      n.classList.add("diagramSearchMatch");
      matches.push(n);
    }
  }
  let idx = matches.length > 0 ? 0 : -1;
  if (advance) {
    idx = stepCyclicIndex(Number(frame.dataset.searchIndex), 1, matches.length);
  }
  if (idx < 0) {
    delete frame.dataset.searchIndex;
    return;
  }
  frame.dataset.searchIndex = String(idx);
  const hit = matches[idx]!;
  centerNodeInWrap(wrap, hit);
  updateDiagramInspector(frame, svg, hit, container);
  syncMinimap(frame, wrap, svg);
}
