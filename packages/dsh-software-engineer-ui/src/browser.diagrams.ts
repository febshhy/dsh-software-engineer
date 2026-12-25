// Browser-side diagram zoom, fit, fullscreen, drag-to-pan, shortcuts, and Ctrl/Cmd+wheel zoom helpers.

import {
  applyDiagramFramePrefs,
  calcAnchoredScroll,
  calcFitZoom,
  captureDiagramSnapshot,
  centerNodeInWrap,
  clampDiagramZoom,
  getSvgBaseSize,
  jumpToWarning,
  MAX_DIAGRAM_ZOOM,
  MIN_DIAGRAM_ZOOM,
  nextPathFilter,
  parsePathFilter,
  populateDomainFilterBar,
  runDiagramSearch,
  syncMinimap,
  syncWarningStepper,
  updateDiagramInspector,
  type DiagramFrameSnapshot,
  type DiagramFrameState,
  type DiagramPathFilter,
} from "./browser.diagrams.nav.js";

export {
  captureDiagramSnapshot,
  getSvgBaseSize,
  type DiagramFrameSnapshot,
  type DiagramFrameState,
  type DiagramPathFilter,
};

export function restoreDiagramSnapshot(container: HTMLElement, snap: DiagramFrameSnapshot): void {
  for (const el of container.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
    const key = el.dataset.scrollKey;
    const state = key !== undefined ? snap.frames.get(key) : undefined;
    if (!state) continue;
    const frame = el.closest<HTMLElement>("[data-diagram-frame]");
    const svg = el.querySelector<SVGSVGElement>("svg");
    if (frame && svg) {
      const isExpanded = snap.expandedDiagramKey === key;
      if (isExpanded) {
        frame.classList.add("diagramFrameExpanded");
        syncExpandButton(frame, true);
        populateDomainFilterBar(frame, svg);
        syncWarningStepper(frame, svg);
      }
      if (typeof state.inlineZoom === "number") frame.dataset.inlineZoom = String(state.inlineZoom);
      if (state.zoom !== 1) applyDiagramZoom(frame, svg, state.zoom, state.fitMode === "fit");
      else if (state.fitMode === "fit") frame.dataset.fitted = "true";
      applyDiagramFramePrefs(frame, state);
      el.scrollLeft = state.scrollLeft;
      el.scrollTop = state.scrollTop;
      if (isExpanded) syncMinimap(frame, el, svg);
    } else {
      el.scrollLeft = state.scrollLeft;
      el.scrollTop = state.scrollTop;
    }
  }
}

export function computeFitZoom(svg: SVGSVGElement, wrap: HTMLElement, isExpanded: boolean): number {
  return calcFitZoom(getSvgBaseSize(svg), { width: wrap.clientWidth, height: wrap.clientHeight }, isExpanded);
}

export interface ZoomAnchor {
  readonly wrap: HTMLElement;
  readonly clientX?: number;
  readonly clientY?: number;
}

export function applyDiagramZoom(
  frame: HTMLElement,
  svg: SVGSVGElement,
  z: number,
  fitted: boolean,
  anchor?: ZoomAnchor
): void {
  const prevZoom = Number(frame.dataset.zoom) || 1;
  const clamped = clampDiagramZoom(z);
  let scrollTarget: { wrap: HTMLElement; scrollLeft: number; scrollTop: number } | null = null;
  if (anchor && prevZoom > 0 && clamped !== prevZoom) {
    const wrapRect = anchor.wrap.getBoundingClientRect();
    const svgRect = svg.getBoundingClientRect();
    const pointerX = anchor.clientX ?? wrapRect.left + wrapRect.width / 2;
    const pointerY = anchor.clientY ?? wrapRect.top + wrapRect.height / 2;
    const nextScroll = calcAnchoredScroll(
      { x: pointerX - svgRect.left, y: pointerY - svgRect.top },
      { x: pointerX - wrapRect.left, y: pointerY - wrapRect.top },
      prevZoom,
      clamped
    );
    scrollTarget = { wrap: anchor.wrap, ...nextScroll };
  }
  const prevLod = frame.dataset.lodCompact === "true";
  const nextLod = clamped < 0.55;
  if (prevLod !== nextLod) frame.dataset.lodCompact = nextLod ? "true" : "false";
  frame.dataset.zoom = String(clamped);
  frame.dataset.fitted = fitted ? "true" : "false";
  const { width: baseW, height: baseH } = getSvgBaseSize(svg);
  svg.style.width = `${Math.round(baseW * clamped)}px`;
  svg.style.height = `${Math.round(baseH * clamped)}px`;
  const readout = frame.querySelector<HTMLElement>("[data-diagram-zoom-label]");
  if (readout) readout.textContent = `${Math.round(clamped * 100)}%`;
  const fitBtn = frame.querySelector<HTMLButtonElement>('[data-diagram-action="zoom-fit"]');
  if (fitBtn) fitBtn.setAttribute("aria-pressed", fitted ? "true" : "false");
  const outBtn = frame.querySelector<HTMLButtonElement>('[data-diagram-action="zoom-out"]');
  if (outBtn) outBtn.disabled = clamped <= MIN_DIAGRAM_ZOOM;
  const inBtn = frame.querySelector<HTMLButtonElement>('[data-diagram-action="zoom-in"]');
  if (inBtn) inBtn.disabled = clamped >= MAX_DIAGRAM_ZOOM;
  if (scrollTarget) {
    scrollTarget.wrap.scrollLeft = scrollTarget.scrollLeft;
    scrollTarget.wrap.scrollTop = scrollTarget.scrollTop;
  }
  const wrap = anchor?.wrap ?? frame.querySelector<HTMLElement>(".protocolSvgWrap");
  if (wrap) syncMinimap(frame, wrap, svg);
}

export function syncExpandButton(frame: HTMLElement, isExpanded: boolean): void {
  const btn = frame.querySelector<HTMLElement>('[data-diagram-action="expand"]');
  if (!btn) return;
  btn.setAttribute("aria-pressed", isExpanded ? "true" : "false");
  btn.setAttribute("aria-label", isExpanded ? "Exit fullscreen" : "Expand diagram");
  btn.setAttribute("title", isExpanded ? "Exit fullscreen (Esc)" : "Expand diagram");
  btn.textContent = isExpanded ? "✕" : "⤢";
}

export function autoFitInlineDiagrams(container: HTMLElement): void {
  const frames = [...container.querySelectorAll<HTMLElement>("[data-diagram-frame]")];
  const plans: {
    readonly frame: HTMLElement;
    readonly wrap: HTMLElement;
    readonly svg: SVGSVGElement;
    readonly fitZoom?: number;
    readonly clearAuto?: boolean;
  }[] = [];
  for (const frame of frames) {
    const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
    const svg = wrap?.querySelector<SVGSVGElement>("svg");
    if (!wrap || !svg) continue;
    if (frame.dataset.fitted !== "auto" || wrap.clientWidth <= 0) {
      plans.push({ frame, wrap, svg });
      continue;
    }
    const { width: baseW, height: baseH } = getSvgBaseSize(svg);
    if (baseW > wrap.clientWidth - 20 || baseH > 600) {
      plans.push({ frame, wrap, svg, fitZoom: computeFitZoom(svg, wrap, false) });
    } else {
      plans.push({ frame, wrap, svg, clearAuto: true });
    }
  }
  for (const p of plans) {
    syncWarningStepper(p.frame, p.svg);
    if (p.fitZoom !== undefined) applyDiagramZoom(p.frame, p.svg, p.fitZoom, true);
    else if (p.clearAuto) p.frame.dataset.fitted = "false";
  }
}

export function reframeFittedDiagrams(container: HTMLElement): void {
  autoFitInlineDiagrams(container);
  const fittedPlans: { readonly frame: HTMLElement; readonly svg: SVGSVGElement; readonly zoom: number }[] = [];
  for (const frame of container.querySelectorAll<HTMLElement>('[data-diagram-frame][data-fitted="true"]')) {
    const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
    const svg = wrap?.querySelector<SVGSVGElement>("svg");
    if (!wrap || !svg || wrap.clientWidth <= 0) continue;
    fittedPlans.push({
      frame,
      svg,
      zoom: computeFitZoom(svg, wrap, frame.classList.contains("diagramFrameExpanded")),
    });
  }
  for (const p of fittedPlans) applyDiagramZoom(p.frame, p.svg, p.zoom, true);
  for (const frame of container.querySelectorAll<HTMLElement>(".diagramFrameExpanded")) {
    const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
    const svg = wrap?.querySelector<SVGSVGElement>("svg");
    if (wrap && svg) syncMinimap(frame, wrap, svg);
  }
}

function setFullscreenBackdropInert(frame: HTMLElement, active: boolean): void {
  const root = frame.closest<HTMLElement>("[data-se-workflow]") ?? frame.parentElement;
  if (!root) return;
  for (const el of root.querySelectorAll<HTMLElement>(".stickyHeader, .phaseNav, .bannerSlot")) {
    if (active) {
      if (!el.hasAttribute("inert")) {
        el.setAttribute("inert", "");
        el.dataset.diagramInert = "true";
      }
    } else if (el.dataset.diagramInert === "true") {
      el.removeAttribute("inert");
      delete el.dataset.diagramInert;
    }
  }
}

export function collapseExpandedDiagram(frame: HTMLElement, restoreFocus = false): void {
  const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
  const svg = wrap?.querySelector<SVGSVGElement>("svg");
  frame.classList.remove("diagramFrameExpanded");
  setFullscreenBackdropInert(frame, false);
  const mapEl = frame.querySelector<HTMLElement>("[data-diagram-minimap]");
  if (mapEl) mapEl.hidden = true;
  const searchInput = frame.querySelector<HTMLInputElement>("[data-diagram-search]");
  if (searchInput) searchInput.value = "";
  delete frame.dataset.searchIndex;
  if (svg) {
    svg.classList.remove("graphHasFocus");
    delete svg.dataset.focusedTarget;
    for (const el of svg.querySelectorAll(".diagramSearchMatch, .graphFocused")) {
      el.classList.remove("diagramSearchMatch", "graphFocused");
    }
  }
  for (const pill of frame.querySelectorAll<HTMLElement>("[data-diagram-domain-filter]")) {
    pill.setAttribute("aria-pressed", pill.dataset.diagramDomainFilter === "" ? "true" : "false");
  }
  syncExpandButton(frame, false);
  const inlineZoom = Number(frame.dataset.inlineZoom);
  const inlineFitted = frame.dataset.inlineFitted === "true";
  delete frame.dataset.inlineZoom;
  delete frame.dataset.inlineFitted;
  if (svg) {
    const targetZoom = Number.isFinite(inlineZoom) && inlineZoom > 0 ? inlineZoom : 1;
    applyDiagramZoom(frame, svg, targetZoom, inlineFitted);
  }
  if (restoreFocus) {
    frame.querySelector<HTMLElement>('[data-diagram-action="expand"]')?.focus({ preventScroll: true });
  }
}

function toggleFitZoom(frame: HTMLElement, svg: SVGSVGElement, wrap: HTMLElement): void {
  const current = Number(frame.dataset.zoom) || 1;
  const isExpanded = frame.classList.contains("diagramFrameExpanded");
  const fit = computeFitZoom(svg, wrap, isExpanded);
  const toggleToOne = Math.abs(current - fit) < 0.04;
  applyDiagramZoom(frame, svg, toggleToOne ? 1 : fit, !toggleToOne);
}

type DiagramToolbarAction =
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | "zoom-fit"
  | "expand"
  | "copy-svg"
  | "toggle-labels"
  | "cycle-filter"
  | "next-warning";
type DiagramToolbarCtx = {
  readonly container: HTMLElement;
  readonly frame: HTMLElement;
  readonly wrap: HTMLElement;
  readonly svg: SVGSVGElement;
  readonly btn: HTMLElement;
  readonly current: number;
  readonly applyZoom: (z: number, fitted?: boolean, anchor?: ZoomAnchor) => void;
  readonly onCopySvg: (svgMarkup: string) => void;
};

const diagramToolbarTraits: Readonly<Record<DiagramToolbarAction, (ctx: DiagramToolbarCtx) => void>> = {
  "zoom-in": ({ current, wrap, applyZoom }) => applyZoom(current * 1.2, false, { wrap }),
  "zoom-out": ({ current, wrap, applyZoom }) => applyZoom(current / 1.2, false, { wrap }),
  "zoom-reset": ({ frame, svg, wrap, current, applyZoom }) => {
    if (Math.abs(current - 1) < 0.04) toggleFitZoom(frame, svg, wrap);
    else applyZoom(1, false, { wrap });
  },
  "zoom-fit": ({ frame, svg, wrap }) => toggleFitZoom(frame, svg, wrap),
  "toggle-labels": ({ frame, btn }) => {
    const compact = frame.classList.toggle("diagramLabelsCompact");
    btn.setAttribute("aria-pressed", compact ? "false" : "true");
    btn.textContent = compact ? "Hover" : "Labels";
  },
  "cycle-filter": ({ frame, btn }) => {
    const next = nextPathFilter(parsePathFilter(frame.dataset.pathFilter));
    frame.dataset.pathFilter = next;
    btn.setAttribute("aria-pressed", next !== "all" ? "true" : "false");
    btn.textContent = next === "all" ? "All" : next === "happy" ? "Happy" : "Errors";
  },
  "next-warning": ({ container, frame, wrap, svg }) => {
    jumpToWarning(frame, wrap, svg, 1, container);
  },
  expand: ({ frame, wrap, svg }) => {
    const willExpand = !frame.classList.contains("diagramFrameExpanded");
    if (willExpand) {
      frame.dataset.inlineZoom = frame.dataset.zoom || "1";
      frame.dataset.inlineFitted = frame.dataset.fitted || "false";
      frame.classList.add("diagramFrameExpanded");
      setFullscreenBackdropInert(frame, true);
      syncExpandButton(frame, true);
      populateDomainFilterBar(frame, svg);
      syncWarningStepper(frame, svg);
      requestAnimationFrame(() => {
        if (!frame.classList.contains("diagramFrameExpanded")) return;
        applyDiagramZoom(frame, svg, computeFitZoom(svg, wrap, true), true);
        wrap.scrollLeft = 0;
        wrap.scrollTop = 0;
        syncMinimap(frame, wrap, svg);
        wrap.focus({ preventScroll: true });
      });
    } else {
      collapseExpandedDiagram(frame, false);
    }
  },
  "copy-svg": ({ svg, onCopySvg }) => {
    onCopySvg(svg.outerHTML);
  },
};

export function handleDiagramToolbarAction(
  btn: HTMLElement,
  container: HTMLElement,
  onCopySvg: (svgMarkup: string) => void
): boolean {
  const action = btn.dataset.diagramAction;
  const trait =
    action && Object.hasOwn(diagramToolbarTraits, action)
      ? diagramToolbarTraits[action as DiagramToolbarAction]
      : undefined;
  if (!trait) return false;
  const frame = btn.closest<HTMLElement>("[data-diagram-frame]");
  const wrap = frame?.querySelector<HTMLElement>(".protocolSvgWrap");
  const svg = wrap?.querySelector<SVGSVGElement>("svg");
  if (!frame || !wrap || !svg) return false;
  const targetFrame = frame;
  const targetSvg = svg;
  function applyZoom(z: number, fitted = false, anchor?: ZoomAnchor) {
    applyDiagramZoom(targetFrame, targetSvg, z, fitted, anchor);
  }
  trait({ container, frame, wrap, svg, btn, current: Number(frame.dataset.zoom) || 1, applyZoom, onCopySvg });
  return true;
}

export type DiagramNavTarget =
  { readonly kind: "unit"; readonly unitId: string } | { readonly kind: "artifact"; readonly path: string };

export function bindDiagramPanAndWheelZoom(
  container: HTMLElement,
  onCopyText?: (label: string, text: string) => void,
  onNavigate?: (target: DiagramNavTarget) => void
): () => void {
  const lifetime = new AbortController();
  let suppressNextClick = false;
  let panState: {
    wrap: HTMLElement;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  } | null = null;
  let minimapDrag: HTMLElement | null = null;

  function scrubMinimapTo(mapEl: HTMLElement, clientX: number, clientY: number): void {
    const frame = mapEl.closest<HTMLElement>("[data-diagram-frame]");
    const wrap = frame?.querySelector<HTMLElement>(".protocolSvgWrap");
    const svg = wrap?.querySelector<SVGSVGElement>("svg");
    if (!frame || !wrap || !svg) return;
    const rect = mapEl.getBoundingClientRect();
    const rx = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const ry = Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(1, rect.height)));
    wrap.scrollLeft = Math.max(0, Math.round(rx * wrap.scrollWidth - wrap.clientWidth / 2));
    wrap.scrollTop = Math.max(0, Math.round(ry * wrap.scrollHeight - wrap.clientHeight / 2));
    syncMinimap(frame, wrap, svg);
  }

  container.addEventListener(
    "click",
    function handleDiagramClick(event) {
      if (suppressNextClick) {
        suppressNextClick = false;
        event.stopPropagation();
        event.preventDefault();
        return;
      }
      if (!(event.target instanceof Element)) return;
      const domPill = event.target.closest<HTMLElement>("[data-diagram-domain-filter]");
      if (domPill) {
        const frame = domPill.closest<HTMLElement>("[data-diagram-frame]");
        const svg = frame?.querySelector<SVGSVGElement>("svg[data-interactive-graph]");
        if (!frame || !svg) return;
        const domain = domPill.dataset.diagramDomainFilter ?? "";
        for (const p of frame.querySelectorAll<HTMLElement>("[data-diagram-domain-filter]")) {
          p.setAttribute("aria-pressed", p === domPill ? "true" : "false");
        }
        svg.classList.remove("graphHasFocus");
        delete svg.dataset.focusedTarget;
        for (const el of svg.querySelectorAll(".graphFocused")) el.classList.remove("graphFocused");
        if (!domain) return;
        svg.classList.add("graphHasFocus");
        const activeNodes = new Set<string>();
        for (const n of svg.querySelectorAll<SVGGElement>("[data-graph-node][data-protocol-symbol]")) {
          const sym = n.dataset.protocolSymbol ?? "";
          if (sym === domain || sym.startsWith(`${domain}.`)) {
            if (n.dataset.graphNode) activeNodes.add(n.dataset.graphNode);
          }
        }
        for (const e of svg.querySelectorAll<SVGElement>("[data-graph-edge],[data-graph-edge-label]")) {
          const f = e.dataset.edgeFrom ?? "";
          const t = e.dataset.edgeTo ?? "";
          if (activeNodes.has(f) || activeNodes.has(t)) {
            e.classList.add("graphFocused");
            if (e.tagName.toLowerCase() === "path" && e.parentElement) e.parentElement.classList.add("graphFocused");
            if (f) activeNodes.add(f);
            if (t) activeNodes.add(t);
          }
        }
        for (const n of svg.querySelectorAll<SVGGElement>("[data-graph-node]")) {
          if (n.dataset.graphNode && activeNodes.has(n.dataset.graphNode)) n.classList.add("graphFocused");
        }
        return;
      }
      const closeBtn = event.target.closest<HTMLElement>("[data-inspector-close]");
      if (closeBtn) {
        const inspector = closeBtn.closest<HTMLElement>("[data-diagram-inspector]");
        if (inspector) inspector.hidden = true;
        return;
      }
      const copyBtn = event.target.closest<HTMLElement>("[data-inspector-copy]");
      if (copyBtn) {
        const text = copyBtn.dataset.inspectorCopy ?? "";
        if (text && onCopyText) onCopyText("Details", text);
        return;
      }
      const healthBtn = event.target.closest<HTMLElement>("[data-diagram-jump-health]");
      if (healthBtn) {
        const scopeRoot =
          healthBtn.closest<HTMLElement>(".taskCard") ??
          healthBtn.closest<HTMLElement>('[role="tabpanel"]:not([hidden])') ??
          container;
        const warnNode = scopeRoot.querySelector<SVGGElement>(".protocolNodeWarn, .protocolNodeError");
        const frame = warnNode?.closest<HTMLElement>("[data-diagram-frame]");
        const wrap = frame?.querySelector<HTMLElement>(".protocolSvgWrap");
        const svg = wrap?.querySelector<SVGSVGElement>("svg");
        if (warnNode && frame && wrap && svg) {
          let p: HTMLElement | null = frame;
          while (p) {
            if (p.tagName === "DETAILS") p.setAttribute("open", "");
            p = p.parentElement;
          }
          const reduced = container.querySelector(".root")?.getAttribute("data-reduced-motion") === "true";
          frame.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
          jumpToWarning(frame, wrap, svg, 1, container);
        }
        return;
      }
      const unitBtn = event.target.closest<HTMLElement>("[data-inspector-unit]");
      if (unitBtn && onNavigate) {
        const unitId = unitBtn.dataset.inspectorUnit;
        const expanded = container.querySelector<HTMLElement>(".diagramFrameExpanded");
        if (expanded) collapseExpandedDiagram(expanded, false);
        if (unitId) onNavigate({ kind: "unit", unitId });
        return;
      }
      const artBtn = event.target.closest<HTMLElement>("[data-inspector-artifact]");
      if (artBtn && onNavigate) {
        const path = artBtn.dataset.inspectorArtifact;
        if (path) onNavigate({ kind: "artifact", path });
        return;
      }
      const drillBtn = event.target.closest<HTMLElement>("[data-inspector-drill]");
      if (drillBtn) {
        const sym = drillBtn.dataset.inspectorDrill;
        const expanded = container.querySelector<HTMLElement>(".diagramFrameExpanded");
        if (expanded) collapseExpandedDiagram(expanded, false);
        const card = sym
          ? [...container.querySelectorAll<HTMLElement>("[data-machine-symbol]")].find(
              (el) => el.dataset.machineSymbol === sym
            )
          : undefined;
        if (card) {
          let p: HTMLElement | null = card;
          while (p) {
            if (p.tagName === "DETAILS") p.setAttribute("open", "");
            p = p.parentElement;
          }
          const reduced = container.querySelector(".root")?.getAttribute("data-reduced-motion") === "true";
          card.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
        }
        return;
      }
      const mapEl = event.target.closest<HTMLElement>("[data-diagram-minimap]");
      if (mapEl) {
        scrubMinimapTo(mapEl, event.clientX, event.clientY);
        return;
      }
      const svg = event.target.closest<SVGSVGElement>("svg[data-interactive-graph]");
      const frame = svg?.closest<HTMLElement>("[data-diagram-frame]");
      if (frame && svg) {
        updateDiagramInspector(frame, svg, event.target, container);
      }
    },
    { capture: true, signal: lifetime.signal }
  );

  // Close fullscreen diagram when clicking anywhere on the dimmed backdrop outside the expanded frame.
  window.addEventListener(
    "pointerdown",
    (event) => {
      const expanded = container.querySelector<HTMLElement>(".diagramFrameExpanded");
      if (!expanded || !(event.target instanceof Element)) return;
      if (expanded.contains(event.target)) return;
      event.stopPropagation();
      event.preventDefault();
      collapseExpandedDiagram(expanded, true);
    },
    { capture: true, signal: lifetime.signal }
  );

  container.addEventListener(
    "pointerdown",
    (event) => {
      if (
        (event.pointerType !== "mouse" && event.pointerType !== "pen") ||
        event.button !== 0 ||
        !(event.target instanceof Element)
      )
        return;
      const mapEl = event.target.closest<HTMLElement>("[data-diagram-minimap]");
      if (mapEl) {
        minimapDrag = mapEl;
        mapEl.setPointerCapture?.(event.pointerId);
        scrubMinimapTo(mapEl, event.clientX, event.clientY);
        return;
      }
      if (event.target.closest("button, a, input, select, .diagramToolbar")) return;
      const wrap = event.target.closest<HTMLElement>(".protocolSvgWrap");
      if (!wrap) return;
      wrap.setPointerCapture?.(event.pointerId);
      panState = {
        wrap,
        startX: event.clientX,
        startY: event.clientY,
        scrollLeft: wrap.scrollLeft,
        scrollTop: wrap.scrollTop,
        moved: false,
      };
    },
    { signal: lifetime.signal }
  );

  window.addEventListener(
    "pointermove",
    (event) => {
      if (minimapDrag) {
        scrubMinimapTo(minimapDrag, event.clientX, event.clientY);
        return;
      }
      if (!panState) return;
      const dx = event.clientX - panState.startX;
      const dy = event.clientY - panState.startY;
      if (!panState.moved && Math.hypot(dx, dy) < 4) return;
      if (!panState.moved) {
        panState.moved = true;
        panState.wrap.classList.add("isPanning");
      }
      panState.wrap.scrollLeft = panState.scrollLeft - dx;
      panState.wrap.scrollTop = panState.scrollTop - dy;
    },
    { signal: lifetime.signal }
  );

  function endPan(): void {
    minimapDrag = null;
    if (!panState) return;
    if (panState.moved) {
      suppressNextClick = true;
      requestAnimationFrame(() => {
        suppressNextClick = false;
      });
    }
    panState.wrap.classList.remove("isPanning");
    panState = null;
  }
  window.addEventListener("pointerup", endPan, { signal: lifetime.signal });
  window.addEventListener("pointercancel", endPan, { signal: lifetime.signal });
  window.addEventListener("blur", endPan, { signal: lifetime.signal });

  container.addEventListener(
    "dblclick",
    (event) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest("button, a, input, select")) return;
      const dblNode = event.target.closest<SVGGElement>("[data-graph-node]");
      if (dblNode) {
        const wrap = dblNode.closest<HTMLElement>(".protocolSvgWrap");
        const frame = wrap?.closest<HTMLElement>("[data-diagram-frame]");
        const svg = wrap?.querySelector<SVGSVGElement>("svg");
        if (wrap && frame && svg) {
          const cur = Number(frame.dataset.zoom) || 1;
          applyDiagramZoom(frame, svg, Math.min(MAX_DIAGRAM_ZOOM, Math.max(1.35, cur * 1.25)), false);
          centerNodeInWrap(wrap, dblNode);
          syncMinimap(frame, wrap, svg);
        }
        return;
      }
      if (event.target.closest("[data-graph-edge]")) return;
      const toolbar = event.target.closest<HTMLElement>(".diagramToolbar");
      if (toolbar) {
        const expandBtn = toolbar.querySelector<HTMLElement>('[data-diagram-action="expand"]');
        if (expandBtn) handleDiagramToolbarAction(expandBtn, container, () => {});
        return;
      }
      const wrap = event.target.closest<HTMLElement>(".protocolSvgWrap");
      const frame = wrap?.closest<HTMLElement>("[data-diagram-frame]");
      const svg = wrap?.querySelector<SVGSVGElement>("svg");
      if (!wrap || !frame || !svg) return;
      toggleFitZoom(frame, svg, wrap);
    },
    { signal: lifetime.signal }
  );

  container.addEventListener(
    "input",
    (event) => {
      if (!(event.target instanceof HTMLInputElement) || !event.target.matches("[data-diagram-search]")) return;
      const frame = event.target.closest<HTMLElement>("[data-diagram-frame]");
      const wrap = frame?.querySelector<HTMLElement>(".protocolSvgWrap");
      const svg = wrap?.querySelector<SVGSVGElement>("svg");
      if (frame && wrap && svg) runDiagramSearch(frame, wrap, svg, event.target.value, false, container);
    },
    { signal: lifetime.signal }
  );

  container.addEventListener(
    "scroll",
    (event) => {
      if (!(event.target instanceof HTMLElement) || !event.target.classList.contains("protocolSvgWrap")) return;
      const frame = event.target.closest<HTMLElement>("[data-diagram-frame]");
      const svg = event.target.querySelector<SVGSVGElement>("svg");
      if (frame && svg && frame.classList.contains("diagramFrameExpanded")) syncMinimap(frame, event.target, svg);
    },
    { capture: true, passive: true, signal: lifetime.signal }
  );

  container.addEventListener(
    "keydown",
    function handleDiagramKeyDown(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
      if (!(event.target instanceof Element)) return;
      if (event.target instanceof HTMLInputElement && event.target.matches("[data-diagram-search]")) {
        const frame = event.target.closest<HTMLElement>("[data-diagram-frame]");
        const wrap = frame?.querySelector<HTMLElement>(".protocolSvgWrap");
        const svg = wrap?.querySelector<SVGSVGElement>("svg");
        if (event.key === "Enter" && frame && wrap && svg) {
          event.preventDefault();
          runDiagramSearch(frame, wrap, svg, event.target.value, true, container);
        } else if (event.key === "Escape" && frame && wrap && svg) {
          event.preventDefault();
          event.target.value = "";
          runDiagramSearch(frame, wrap, svg, "", false, container);
          wrap.focus({ preventScroll: true });
        }
        return;
      }
      if (event.target.closest("input,textarea,select")) return;
      const expanded = container.querySelector<HTMLElement>(".diagramFrameExpanded");
      if (expanded && event.key === "Tab") {
        const focusables = [
          ...expanded.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])'),
        ];
        if (focusables.length > 0) {
          const idx = focusables.indexOf(document.activeElement as HTMLElement);
          const next = event.shiftKey
            ? idx <= 0
              ? focusables.length - 1
              : idx - 1
            : idx < 0 || idx >= focusables.length - 1
              ? 0
              : idx + 1;
          event.preventDefault();
          focusables[next]?.focus();
        }
        return;
      }
      const frame = event.target.closest<HTMLElement>("[data-diagram-frame]") ?? expanded;
      if (!frame) return;
      const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
      const svg = wrap?.querySelector<SVGSVGElement>("svg");
      if (!wrap || !svg) return;
      const current = Number(frame.dataset.zoom) || 1;
      const ARROW_PAN: Readonly<Record<string, readonly [number, number]>> = {
        ArrowLeft: [-1, 0],
        ArrowRight: [1, 0],
        ArrowUp: [0, -1],
        ArrowDown: [0, 1],
      };
      const panDir = event.target === wrap ? ARROW_PAN[event.key] : undefined;
      if (panDir) {
        const step = event.shiftKey ? 160 : 48;
        wrap.scrollLeft += panDir[0] * step;
        wrap.scrollTop += panDir[1] * step;
        event.preventDefault();
        return;
      }
      const keyHandlers: Readonly<Record<string, () => void>> = {
        "+": () => applyDiagramZoom(frame, svg, current * 1.2, false, { wrap }),
        "=": () => applyDiagramZoom(frame, svg, current * 1.2, false, { wrap }),
        "-": () => applyDiagramZoom(frame, svg, current / 1.2, false, { wrap }),
        _: () => applyDiagramZoom(frame, svg, current / 1.2, false, { wrap }),
        "0": () => toggleFitZoom(frame, svg, wrap),
        "1": () => applyDiagramZoom(frame, svg, 1, false, { wrap }),
        f: () => {
          const expandBtn = frame.querySelector<HTMLElement>('[data-diagram-action="expand"]');
          if (expandBtn) handleDiagramToolbarAction(expandBtn, container, () => {});
        },
        F: () => {
          const expandBtn = frame.querySelector<HTMLElement>('[data-diagram-action="expand"]');
          if (expandBtn) handleDiagramToolbarAction(expandBtn, container, () => {});
        },
        "/": () => {
          const input = frame.querySelector<HTMLInputElement>("[data-diagram-search]");
          if (input && frame.classList.contains("diagramFrameExpanded")) input.focus();
        },
        "]": () => jumpToWarning(frame, wrap, svg, 1, container),
        "[": () => jumpToWarning(frame, wrap, svg, -1, container),
      };
      const handler = Object.hasOwn(keyHandlers, event.key) ? keyHandlers[event.key] : undefined;
      if (handler) {
        event.preventDefault();
        handler();
      }
    },
    { signal: lifetime.signal }
  );

  container.addEventListener(
    "wheel",
    (event) => {
      if (!(event.ctrlKey || event.metaKey) || !(event.target instanceof Element)) return;
      const wrap = event.target.closest<HTMLElement>(".protocolSvgWrap");
      const frame = wrap?.closest<HTMLElement>("[data-diagram-frame]");
      const svg = wrap?.querySelector<SVGSVGElement>("svg");
      if (!wrap || !frame || !svg) return;
      event.preventDefault();
      const current = Number(frame.dataset.zoom) || 1;
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      applyDiagramZoom(frame, svg, current * factor, false, {
        wrap,
        clientX: event.clientX,
        clientY: event.clientY,
      });
    },
    { passive: false, signal: lifetime.signal }
  );

  return () => lifetime.abort();
}
