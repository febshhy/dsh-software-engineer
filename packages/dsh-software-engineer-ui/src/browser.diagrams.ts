// Browser-side diagram zoom, fit, fullscreen, drag-to-pan, and Ctrl/Cmd+wheel zoom helpers.

export function getSvgBaseSize(svg: SVGSVGElement): { readonly width: number; readonly height: number } {
  const width = Number(svg.getAttribute("width")) || svg.viewBox.baseVal.width || 400;
  const height = Number(svg.getAttribute("height")) || svg.viewBox.baseVal.height || 200;
  return { width, height };
}

export function computeFitZoom(svg: SVGSVGElement, wrap: HTMLElement, isExpanded: boolean): number {
  const { width: baseW, height: baseH } = getSvgBaseSize(svg);
  const pad = isExpanded ? 32 : 20;
  const availW = Math.max(180, wrap.clientWidth - pad);
  const availH = Math.max(140, wrap.clientHeight - pad);
  if (isExpanded) {
    return Math.max(0.25, Math.min(2.5, Math.min(availW / baseW, availH / baseH)));
  }
  return Math.max(0.25, Math.min(1, availW / baseW));
}

export function applyDiagramZoom(frame: HTMLElement, svg: SVGSVGElement, z: number, fitted: boolean): void {
  const clamped = Math.max(0.25, Math.min(3, Math.round(z * 100) / 100));
  frame.dataset.zoom = String(clamped);
  frame.dataset.fitted = fitted ? "true" : "false";
  const { width: baseW, height: baseH } = getSvgBaseSize(svg);
  svg.style.width = `${Math.round(baseW * clamped)}px`;
  svg.style.height = `${Math.round(baseH * clamped)}px`;
  const readout = frame.querySelector<HTMLElement>("[data-diagram-zoom-label]");
  if (readout) readout.textContent = `${Math.round(clamped * 100)}%`;
}

export function syncExpandButton(frame: HTMLElement, isExpanded: boolean): void {
  const btn = frame.querySelector<HTMLElement>('[data-diagram-action="expand"]');
  if (!btn) return;
  btn.setAttribute("aria-pressed", isExpanded ? "true" : "false");
  btn.setAttribute("aria-label", isExpanded ? "Exit fullscreen" : "Expand diagram");
  btn.setAttribute("title", isExpanded ? "Exit fullscreen (Esc)" : "Expand diagram");
  btn.textContent = isExpanded ? "✕" : "⤢";
}

export function reframeFittedDiagrams(container: HTMLElement): void {
  for (const frame of container.querySelectorAll<HTMLElement>('[data-diagram-frame][data-fitted="true"]')) {
    const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
    const svg = wrap?.querySelector<SVGSVGElement>("svg");
    if (!wrap || !svg) continue;
    const isExpanded = frame.classList.contains("diagramFrameExpanded");
    applyDiagramZoom(frame, svg, computeFitZoom(svg, wrap, isExpanded), true);
  }
}

export function collapseExpandedDiagram(frame: HTMLElement, restoreFocus = false): void {
  const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
  const svg = wrap?.querySelector<SVGSVGElement>("svg");
  frame.classList.remove("diagramFrameExpanded");
  syncExpandButton(frame, false);
  const inlineZoom = Number(frame.dataset.inlineZoom);
  delete frame.dataset.inlineZoom;
  if (svg) {
    applyDiagramZoom(frame, svg, Number.isFinite(inlineZoom) && inlineZoom > 0 ? inlineZoom : 1, false);
  }
  if (restoreFocus) {
    frame.querySelector<HTMLElement>('[data-diagram-action="expand"]')?.focus({ preventScroll: true });
  }
}

type DiagramToolbarAction = "zoom-in" | "zoom-out" | "zoom-fit" | "expand" | "copy-svg";
type DiagramToolbarCtx = {
  readonly frame: HTMLElement;
  readonly wrap: HTMLElement;
  readonly svg: SVGSVGElement;
  readonly current: number;
  readonly applyZoom: (z: number, fitted?: boolean) => void;
  readonly onCopySvg: (svgMarkup: string) => void;
};

const diagramToolbarTraits: Readonly<Record<DiagramToolbarAction, (ctx: DiagramToolbarCtx) => void>> = {
  "zoom-in": ({ current, applyZoom }) => applyZoom(current * 1.2, false),
  "zoom-out": ({ current, applyZoom }) => applyZoom(current / 1.2, false),
  "zoom-fit": ({ frame, svg, wrap, current, applyZoom }) => {
    const isExpanded = frame.classList.contains("diagramFrameExpanded");
    const fit = computeFitZoom(svg, wrap, isExpanded);
    const toggleToOne = Math.abs(current - fit) < 0.04;
    applyZoom(toggleToOne ? 1 : fit, !toggleToOne);
  },
  expand: ({ frame, wrap, svg }) => {
    const willExpand = !frame.classList.contains("diagramFrameExpanded");
    if (willExpand) {
      frame.dataset.inlineZoom = frame.dataset.zoom || "1";
      frame.classList.add("diagramFrameExpanded");
      syncExpandButton(frame, true);
      requestAnimationFrame(() => {
        if (!frame.classList.contains("diagramFrameExpanded")) return;
        applyDiagramZoom(frame, svg, computeFitZoom(svg, wrap, true), true);
        wrap.scrollLeft = 0;
        wrap.scrollTop = 0;
      });
    } else {
      collapseExpandedDiagram(frame, false);
    }
  },
  "copy-svg": ({ svg, onCopySvg }) => {
    onCopySvg(svg.outerHTML);
  },
};

export function handleDiagramToolbarAction(btn: HTMLElement, onCopySvg: (svgMarkup: string) => void): boolean {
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
  function applyZoom(z: number, fitted = false) {
    applyDiagramZoom(targetFrame, targetSvg, z, fitted);
  }
  trait({ frame, wrap, svg, current: Number(frame.dataset.zoom) || 1, applyZoom, onCopySvg });
  return true;
}

export function bindDiagramPanAndWheelZoom(container: HTMLElement): () => void {
  const lifetime = new AbortController();
  let panState: {
    wrap: HTMLElement;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  } | null = null;

  container.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 0 || !(event.target instanceof Element)) return;
      if (event.target.closest("button, a, input, select, .diagramToolbar")) return;
      const wrap = event.target.closest<HTMLElement>(".protocolSvgWrap");
      if (!wrap) return;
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

  const endPan = (): void => {
    if (!panState) return;
    panState.wrap.classList.remove("isPanning");
    panState = null;
  };
  window.addEventListener("pointerup", endPan, { signal: lifetime.signal });
  window.addEventListener("pointercancel", endPan, { signal: lifetime.signal });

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
      applyDiagramZoom(frame, svg, current * factor, false);
    },
    { passive: false, signal: lifetime.signal }
  );

  return () => lifetime.abort();
}
