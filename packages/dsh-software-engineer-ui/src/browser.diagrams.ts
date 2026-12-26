// Browser-side diagram zoom, fit, fullscreen, drag-to-pan, shortcuts, and Ctrl/Cmd+wheel zoom helpers.

import {
  applyDiagramFramePrefs,
  calcAnchoredScroll,
  calcFitZoom,
  captureDiagramSnapshot,
  clampDiagramZoom,
  type DiagramFrameSnapshot,
  type DiagramFrameState,
  type DiagramPathFilter,
  getSvgBaseSize,
  jumpToWarning,
  MAX_DIAGRAM_ZOOM,
  MIN_DIAGRAM_ZOOM,
  nextPathFilter,
  parsePathFilter,
  populateDomainFilterBar,
  syncMinimap,
  syncWarningStepper,
} from "./browser.diagrams.nav.js";

export {
  captureDiagramSnapshot,
  type DiagramFrameSnapshot,
  type DiagramFrameState,
  type DiagramPathFilter,
  getSvgBaseSize,
};

export function restoreDiagramSnapshot(container: HTMLElement, snap: DiagramFrameSnapshot): void {
  for (const el of container.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
    const key = el.dataset.scrollKey;
    const state = key !== undefined ? snap.frames.get(key) : undefined;
    if (!state) {
      continue;
    }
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
      if (typeof state.inlineZoom === "number") {
        frame.dataset.inlineZoom = String(state.inlineZoom);
      }
      if (state.zoom !== 1) {
        applyDiagramZoom(frame, svg, state.zoom, state.fitMode === "fit");
      } else if (state.fitMode === "fit") {
        frame.dataset.fitted = "true";
      }
      applyDiagramFramePrefs(frame, state);
      el.scrollLeft = state.scrollLeft;
      el.scrollTop = state.scrollTop;
      if (isExpanded) {
        syncMinimap(frame, el, svg);
      }
    } else {
      el.scrollLeft = state.scrollLeft;
      el.scrollTop = state.scrollTop;
    }
  }
}

export function computeFitZoom(svg: SVGSVGElement, wrap: HTMLElement, isExpanded: boolean): number {
  return calcFitZoom(
    getSvgBaseSize(svg),
    { width: wrap.clientWidth, height: wrap.clientHeight },
    isExpanded,
  );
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
  anchor?: ZoomAnchor,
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
      clamped,
    );
    scrollTarget = { wrap: anchor.wrap, ...nextScroll };
  }
  const prevLod = frame.dataset.lodCompact === "true";
  const nextLod = clamped < 0.55;
  if (prevLod !== nextLod) {
    frame.dataset.lodCompact = nextLod ? "true" : "false";
  }
  frame.dataset.zoom = String(clamped);
  frame.dataset.fitted = fitted ? "true" : "false";
  const { width: baseW, height: baseH } = getSvgBaseSize(svg);
  svg.style.width = `${Math.round(baseW * clamped)}px`;
  svg.style.height = `${Math.round(baseH * clamped)}px`;
  const readout = frame.querySelector<HTMLElement>("[data-diagram-zoom-label]");
  if (readout) {
    readout.textContent = `${Math.round(clamped * 100)}%`;
  }
  const fitBtn = frame.querySelector<HTMLButtonElement>('[data-diagram-action="zoom-fit"]');
  if (fitBtn) {
    fitBtn.setAttribute("aria-pressed", fitted ? "true" : "false");
  }
  const outBtn = frame.querySelector<HTMLButtonElement>('[data-diagram-action="zoom-out"]');
  if (outBtn) {
    outBtn.disabled = clamped <= MIN_DIAGRAM_ZOOM;
  }
  const inBtn = frame.querySelector<HTMLButtonElement>('[data-diagram-action="zoom-in"]');
  if (inBtn) {
    inBtn.disabled = clamped >= MAX_DIAGRAM_ZOOM;
  }
  if (scrollTarget) {
    scrollTarget.wrap.scrollLeft = scrollTarget.scrollLeft;
    scrollTarget.wrap.scrollTop = scrollTarget.scrollTop;
  }
  const wrap = anchor?.wrap ?? frame.querySelector<HTMLElement>(".protocolSvgWrap");
  if (wrap) {
    syncMinimap(frame, wrap, svg);
  }
}

export function syncExpandButton(frame: HTMLElement, isExpanded: boolean): void {
  const btn = frame.querySelector<HTMLElement>('[data-diagram-action="expand"]');
  if (!btn) {
    return;
  }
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
    if (!wrap || !svg) {
      continue;
    }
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
    if (p.fitZoom !== undefined) {
      applyDiagramZoom(p.frame, p.svg, p.fitZoom, true);
    } else if (p.clearAuto) {
      p.frame.dataset.fitted = "false";
    }
  }
}

export function reframeFittedDiagrams(container: HTMLElement): void {
  autoFitInlineDiagrams(container);
  const fittedPlans: {
    readonly frame: HTMLElement;
    readonly svg: SVGSVGElement;
    readonly zoom: number;
  }[] = [];
  for (const frame of container.querySelectorAll<HTMLElement>(
    '[data-diagram-frame][data-fitted="true"]',
  )) {
    const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
    const svg = wrap?.querySelector<SVGSVGElement>("svg");
    if (!wrap || !svg || wrap.clientWidth <= 0) {
      continue;
    }
    fittedPlans.push({
      frame,
      svg,
      zoom: computeFitZoom(svg, wrap, frame.classList.contains("diagramFrameExpanded")),
    });
  }
  for (const p of fittedPlans) {
    applyDiagramZoom(p.frame, p.svg, p.zoom, true);
  }
  for (const frame of container.querySelectorAll<HTMLElement>(".diagramFrameExpanded")) {
    const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
    const svg = wrap?.querySelector<SVGSVGElement>("svg");
    if (wrap && svg) {
      syncMinimap(frame, wrap, svg);
    }
  }
}

function setFullscreenBackdropInert(frame: HTMLElement, active: boolean): void {
  const root = frame.closest<HTMLElement>("[data-se-workflow]") ?? frame.parentElement;
  if (!root) {
    return;
  }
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
  if (mapEl) {
    mapEl.hidden = true;
  }
  const searchInput = frame.querySelector<HTMLInputElement>("[data-diagram-search]");
  if (searchInput) {
    searchInput.value = "";
  }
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
    frame
      .querySelector<HTMLElement>('[data-diagram-action="expand"]')
      ?.focus({ preventScroll: true });
  }
}

export function toggleFitZoom(frame: HTMLElement, svg: SVGSVGElement, wrap: HTMLElement): void {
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

const diagramToolbarTraits: Readonly<
  Record<DiagramToolbarAction, (ctx: DiagramToolbarCtx) => void>
> = {
  "zoom-in": ({ current, wrap, applyZoom }) => applyZoom(current * 1.2, false, { wrap }),
  "zoom-out": ({ current, wrap, applyZoom }) => applyZoom(current / 1.2, false, { wrap }),
  "zoom-reset": ({ frame, svg, wrap, current, applyZoom }) => {
    if (Math.abs(current - 1) < 0.04) {
      toggleFitZoom(frame, svg, wrap);
    } else {
      applyZoom(1, false, { wrap });
    }
  },
  "zoom-fit": ({ frame, svg, wrap }) => toggleFitZoom(frame, svg, wrap),
  "toggle-labels": ({ frame, btn }) => {
    const compact = frame.classList.toggle("diagramLabelsCompact");
    btn.setAttribute("aria-pressed", compact ? "false" : "true");
    btn.textContent = compact ? "Hover" : "Labels";
  },
  "cycle-filter": ({ frame, btn }) => {
    const next = nextPathFilter(parsePathFilter(frame.dataset.pathFilter));
    const labels: Record<typeof next, string> = { all: "All", happy: "Happy", errors: "Errors" };
    frame.dataset.pathFilter = next;
    btn.setAttribute("aria-pressed", next !== "all" ? "true" : "false");
    btn.textContent = labels[next];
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
        if (!frame.classList.contains("diagramFrameExpanded")) {
          return;
        }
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
  onCopySvg: (svgMarkup: string) => void,
): boolean {
  const action = btn.dataset.diagramAction;
  const trait =
    action && Object.hasOwn(diagramToolbarTraits, action)
      ? diagramToolbarTraits[action as DiagramToolbarAction]
      : undefined;
  if (!trait) {
    return false;
  }
  const frame = btn.closest<HTMLElement>("[data-diagram-frame]");
  const wrap = frame?.querySelector<HTMLElement>(".protocolSvgWrap");
  const svg = wrap?.querySelector<SVGSVGElement>("svg");
  if (!frame || !wrap || !svg) {
    return false;
  }
  const targetFrame = frame;
  const targetSvg = svg;

  function applyZoom(z: number, fitted = false, anchor?: ZoomAnchor) {
    applyDiagramZoom(targetFrame, targetSvg, z, fitted, anchor);
  }

  trait({
    container,
    frame,
    wrap,
    svg,
    btn,
    current: Number(frame.dataset.zoom) || 1,
    applyZoom,
    onCopySvg,
  });
  return true;
}

export function clearSvgFocus(svg: Element): void {
  svg.classList.remove("graphHasFocus");
  delete (svg as HTMLElement).dataset.focusedTarget;
  for (const el of svg.querySelectorAll(".graphFocused")) {
    el.classList.remove("graphFocused");
  }
  const block = svg.closest(".protocolBlock");
  if (!block) {
    return;
  }
  for (const el of block.querySelectorAll(".protocolCrossFocused")) {
    el.classList.remove("protocolCrossFocused");
  }
}

export function handleSvgGraphInteraction(target: Element): boolean {
  const svg = target.closest<SVGSVGElement>("svg[data-interactive-graph]");
  if (!svg) {
    return false;
  }
  const node = target.closest<SVGGElement>("[data-graph-node]");
  const edge = target.closest<SVGElement>("[data-graph-edge]");
  if (!node && !edge) {
    clearSvgFocus(svg);
    return true;
  }
  const key = node
    ? `n:${node.dataset.graphNode}`
    : `e:${edge!.dataset.edgeFrom}->${edge!.dataset.edgeTo}`;
  if (svg.dataset.focusedTarget === key) {
    clearSvgFocus(svg);
    return true;
  }
  clearSvgFocus(svg);
  svg.classList.add("graphHasFocus");
  svg.dataset.focusedTarget = key;
  const activeNodes = new Set<string>();

  function markEdge(e: Element): void {
    e.classList.add("graphFocused");
    if (e.tagName.toLowerCase() === "path" && e.parentElement) {
      e.parentElement.classList.add("graphFocused");
    }
  }

  if (node && node.dataset.graphNode !== undefined) {
    const id = node.dataset.graphNode;
    activeNodes.add(id);
    for (const e of svg.querySelectorAll<SVGElement>("[data-graph-edge],[data-graph-edge-label]")) {
      if (e.dataset.edgeFrom !== id && e.dataset.edgeTo !== id) {
        continue;
      }
      markEdge(e);
      if (e.dataset.edgeFrom) {
        activeNodes.add(e.dataset.edgeFrom);
      }
      if (e.dataset.edgeTo) {
        activeNodes.add(e.dataset.edgeTo);
      }
    }
    const sym = node.dataset.protocolSymbol;
    const block = sym ? svg.closest(".protocolBlock") : null;
    if (sym && block) {
      for (const peer of block.querySelectorAll<Element>("[data-protocol-symbol]")) {
        if ((peer as HTMLElement).dataset.protocolSymbol === sym) {
          peer.classList.add("protocolCrossFocused");
        }
      }
    }
  } else if (edge) {
    const from = edge.dataset.edgeFrom ?? "";
    const to = edge.dataset.edgeTo ?? "";
    if (from) {
      activeNodes.add(from);
    }
    if (to) {
      activeNodes.add(to);
    }
    for (const e of svg.querySelectorAll<SVGElement>("[data-graph-edge],[data-graph-edge-label]")) {
      if (e.dataset.edgeFrom === from && e.dataset.edgeTo === to) {
        markEdge(e);
      }
    }
  }
  for (const n of svg.querySelectorAll<SVGGElement>("[data-graph-node]")) {
    if (n.dataset.graphNode && activeNodes.has(n.dataset.graphNode)) {
      n.classList.add("graphFocused");
    }
  }
  return true;
}
