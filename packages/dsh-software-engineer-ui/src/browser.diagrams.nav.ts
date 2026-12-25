// Browser-side diagram navigation helpers: prefs persistence, minimap, search, warning stepper, domain filter, and inspector.

export interface DiagramViewPref {
  readonly compactLabels: boolean;
  readonly pathFilter: string;
}

export interface DiagramFrameSnapshot {
  readonly graphs: Map<string, { left: number; top: number }>;
  readonly zooms: Map<string, number>;
  readonly fitted: Map<string, boolean>;
  readonly inlineZooms: Map<string, number>;
  readonly diagramPrefs: Map<string, DiagramViewPref>;
  readonly expandedDiagramKey: string | null;
}

export function captureDiagramSnapshot(container: HTMLElement): DiagramFrameSnapshot {
  const graphs = new Map<string, { left: number; top: number }>();
  const zooms = new Map<string, number>();
  const fitted = new Map<string, boolean>();
  const inlineZooms = new Map<string, number>();
  let expandedDiagramKey: string | null = null;
  for (const el of container.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
    const key = el.dataset.scrollKey;
    if (key === undefined) continue;
    graphs.set(key, { left: el.scrollLeft, top: el.scrollTop });
    const frame = el.closest<HTMLElement>("[data-diagram-frame]");
    if (!frame) continue;
    const z = Number(frame.dataset.zoom);
    if (Number.isFinite(z) && z !== 1) zooms.set(key, z);
    if (frame.dataset.fitted === "true") fitted.set(key, true);
    const iz = Number(frame.dataset.inlineZoom);
    if (Number.isFinite(iz) && iz > 0) inlineZooms.set(key, iz);
    if (frame.classList.contains("diagramFrameExpanded")) expandedDiagramKey = key;
  }
  return { graphs, zooms, fitted, inlineZooms, diagramPrefs: captureDiagramViewPrefs(container), expandedDiagramKey };
}

export function getSvgBaseSize(svg: SVGSVGElement): { readonly width: number; readonly height: number } {
  const width = Number(svg.getAttribute("width")) || svg.viewBox.baseVal.width || 400;
  const height = Number(svg.getAttribute("height")) || svg.viewBox.baseVal.height || 200;
  return { width, height };
}

export function captureDiagramViewPrefs(container: HTMLElement): Map<string, DiagramViewPref> {
  const prefs = new Map<string, DiagramViewPref>();
  for (const el of container.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
    const key = el.dataset.scrollKey;
    const frame = el.closest<HTMLElement>("[data-diagram-frame]");
    if (!key || !frame) continue;
    const compactLabels = frame.classList.contains("diagramLabelsCompact");
    const pathFilter = frame.dataset.pathFilter ?? "all";
    if (compactLabels || pathFilter !== "all") prefs.set(key, { compactLabels, pathFilter });
  }
  return prefs;
}

export function restoreDiagramViewPrefs(container: HTMLElement, prefs?: ReadonlyMap<string, DiagramViewPref>): void {
  if (!prefs || prefs.size === 0) return;
  for (const el of container.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
    const key = el.dataset.scrollKey;
    const pref = key ? prefs.get(key) : undefined;
    const frame = el.closest<HTMLElement>("[data-diagram-frame]");
    if (!pref || !frame) continue;
    if (pref.compactLabels) {
      frame.classList.add("diagramLabelsCompact");
      const lblBtn = frame.querySelector<HTMLElement>('[data-diagram-action="toggle-labels"]');
      if (lblBtn) {
        lblBtn.setAttribute("aria-pressed", "false");
        lblBtn.textContent = "Hover";
      }
    }
    if (pref.pathFilter !== "all") {
      frame.dataset.pathFilter = pref.pathFilter;
      const fltBtn = frame.querySelector<HTMLElement>('[data-diagram-action="cycle-filter"]');
      if (fltBtn) {
        fltBtn.setAttribute("aria-pressed", "true");
        fltBtn.textContent = pref.pathFilter === "happy" ? "Happy" : "Errors";
      }
    }
  }
}

export function syncMinimap(frame: HTMLElement, wrap: HTMLElement, svg: SVGSVGElement): void {
  const mapEl = frame.querySelector<HTMLElement>("[data-diagram-minimap]");
  if (!mapEl) return;
  const isExpanded = frame.classList.contains("diagramFrameExpanded");
  const overflows = wrap.scrollWidth > wrap.clientWidth + 16 || wrap.scrollHeight > wrap.clientHeight + 16;
  if (!isExpanded || !overflows) {
    mapEl.hidden = true;
    return;
  }
  mapEl.hidden = false;
  const mapW = 148;
  const mapH = Math.max(48, Math.min(96, Math.round((wrap.scrollHeight / Math.max(1, wrap.scrollWidth)) * mapW)));
  mapEl.style.width = `${mapW}px`;
  mapEl.style.height = `${mapH}px`;
  let vp = mapEl.querySelector<HTMLElement>(".diagramMinimapViewport");
  if (!vp) {
    mapEl.replaceChildren();
    const { width: baseW, height: baseH } = getSvgBaseSize(svg);
    const vb = svg.viewBox.baseVal;
    const ox = vb.width > 0 ? vb.x : 0;
    const oy = vb.height > 0 ? vb.y : 0;
    const sx = mapW / Math.max(1, baseW);
    const sy = mapH / Math.max(1, baseH);
    for (const r of svg.querySelectorAll<SVGRectElement>("[data-graph-node] > rect:first-of-type")) {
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
  const leftPct = (wrap.scrollLeft / Math.max(1, wrap.scrollWidth)) * mapW;
  const topPct = (wrap.scrollTop / Math.max(1, wrap.scrollHeight)) * mapH;
  const wPct = Math.min(mapW, (wrap.clientWidth / Math.max(1, wrap.scrollWidth)) * mapW);
  const hPct = Math.min(mapH, (wrap.clientHeight / Math.max(1, wrap.scrollHeight)) * mapH);
  vp.style.left = `${Math.round(leftPct)}px`;
  vp.style.top = `${Math.round(topPct)}px`;
  vp.style.width = `${Math.max(12, Math.round(wPct))}px`;
  vp.style.height = `${Math.max(10, Math.round(hPct))}px`;
}

export function centerNodeInWrap(wrap: HTMLElement, nodeEl: Element): void {
  const wrapRect = wrap.getBoundingClientRect();
  const nodeRect = nodeEl.getBoundingClientRect();
  const targetLeft = wrap.scrollLeft + (nodeRect.left - wrapRect.left) + nodeRect.width / 2 - wrap.clientWidth / 2;
  const targetTop = wrap.scrollTop + (nodeRect.top - wrapRect.top) + nodeRect.height / 2 - wrap.clientHeight / 2;
  wrap.scrollLeft = Math.max(0, Math.round(targetLeft));
  wrap.scrollTop = Math.max(0, Math.round(targetTop));
}

export function populateDomainFilterBar(frame: HTMLElement, svg: SVGSVGElement): void {
  const bar = frame.querySelector<HTMLElement>("[data-diagram-domain-bar]");
  if (!bar) return;
  const domains = new Set<string>();
  for (const n of svg.querySelectorAll<Element>("[data-graph-node][data-protocol-symbol]")) {
    const sym = (n as HTMLElement).dataset.protocolSymbol ?? "";
    if (!sym || /^[a-z]/.test(sym)) continue;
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
  for (const dom of [...domains].sort()) bar.appendChild(makePill(dom, dom, false));
}

export function updateDiagramInspector(
  frame: HTMLElement,
  svg: SVGSVGElement,
  target: Element,
  container?: HTMLElement
): void {
  const inspector = frame.querySelector<HTMLElement>("[data-diagram-inspector]");
  if (!inspector) return;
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

  if (node && node.dataset.graphNode !== undefined) {
    const id = node.dataset.graphNode;
    const sym = node.dataset.protocolSymbol || node.querySelector("title")?.textContent?.split("\n")[0] || `Node ${id}`;
    let inCount = 0;
    let outCount = 0;
    for (const e of svg.querySelectorAll<SVGElement>("[data-graph-edge]")) {
      if (e.dataset.edgeTo === id) inCount += 1;
      if (e.dataset.edgeFrom === id) outCount += 1;
    }
    const diags = node.dataset.nodeDiagnostics;
    titleEl.textContent = sym;
    bodyEl.textContent = diags
      ? `${inCount} in · ${outCount} out · ⚠ ${diags}`
      : `${inCount} incoming · ${outCount} outgoing`;
    copyText = `${sym}: ${bodyEl.textContent}`;
    inspector.dataset.severity = diags ? "warn" : "info";
    if (container && sym.includes(".")) {
      const targetCard = [...container.querySelectorAll<HTMLElement>("[data-machine-symbol]")].find(
        (el) => el.dataset.machineSymbol === sym && !el.contains(frame)
      );
      if (targetCard) drillSymbol = sym;
    }
  } else if (edge) {
    const details = edge.dataset.edgeDetails || edge.parentElement?.querySelector("title")?.textContent || "";
    titleEl.textContent = "Transition / Fx";
    bodyEl.textContent = details.replace(/\n/g, " · ");
    copyText = bodyEl.textContent;
    inspector.dataset.severity = "info";
  }

  const actionsEl = document.createElement("span");
  actionsEl.className = "diagramInspectorActions";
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
      Number.isInteger(idx) && idx >= 0 && idx < nodes.length ? `⚠ ${idx + 1}/${nodes.length}` : `⚠ ${nodes.length}`;
  }
  return nodes;
}

export function jumpToWarning(
  frame: HTMLElement,
  wrap: HTMLElement,
  svg: SVGSVGElement,
  delta: number,
  container: HTMLElement
): void {
  const nodes = syncWarningStepper(frame, svg);
  if (nodes.length === 0) return;
  const prev = Number(frame.dataset.warnIndex);
  const next = Number.isInteger(prev) ? (prev + delta + nodes.length) % nodes.length : 0;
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
  container: HTMLElement
): void {
  const q = query.trim().toLowerCase();
  const matches: SVGGElement[] = [];
  for (const n of svg.querySelectorAll<SVGGElement>("[data-graph-node]")) {
    n.classList.remove("diagramSearchMatch");
    if (!q) continue;
    const text = `${n.dataset.protocolSymbol ?? ""} ${n.querySelector("title")?.textContent ?? ""}`.toLowerCase();
    if (text.includes(q)) {
      n.classList.add("diagramSearchMatch");
      matches.push(n);
    }
  }
  if (matches.length === 0) {
    delete frame.dataset.searchIndex;
    return;
  }
  const prev = Number(frame.dataset.searchIndex);
  const idx = advance && Number.isInteger(prev) ? (prev + 1) % matches.length : 0;
  frame.dataset.searchIndex = String(idx);
  const hit = matches[idx]!;
  centerNodeInWrap(wrap, hit);
  updateDiagramInspector(frame, svg, hit, container);
  syncMinimap(frame, wrap, svg);
}
