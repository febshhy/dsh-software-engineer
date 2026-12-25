// Browser-side diagram zoom, fit, fullscreen, drag-to-pan, shortcuts, and Ctrl/Cmd+wheel zoom helpers.

import {
  captureDiagramSnapshot,
  captureDiagramViewPrefs,
  centerNodeInWrap,
  getSvgBaseSize,
  jumpToWarning,
  populateDomainFilterBar,
  restoreDiagramViewPrefs,
  runDiagramSearch,
  syncMinimap,
  syncWarningStepper,
  updateDiagramInspector,
  type DiagramFrameSnapshot,
  type DiagramViewPref,
} from "./browser.diagrams.nav.js";

export {
  captureDiagramSnapshot,
  captureDiagramViewPrefs,
  getSvgBaseSize,
  restoreDiagramViewPrefs,
  type DiagramFrameSnapshot,
  type DiagramViewPref,
};

export function restoreDiagramSnapshot(container: HTMLElement, snap: DiagramFrameSnapshot): void {
  for (const el of container.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
    const key = el.dataset.scrollKey;
    if (key === undefined) continue;
    const frame = el.closest<HTMLElement>("[data-diagram-frame]");
    const svg = el.querySelector<SVGSVGElement>("svg");
    if (frame && svg) {
      if (snap.expandedDiagramKey === key) {
        frame.classList.add("diagramFrameExpanded");
        syncExpandButton(frame, true);
      }
      const iz = snap.inlineZooms.get(key);
      if (typeof iz === "number") frame.dataset.inlineZoom = String(iz);
      const isFitted = snap.fitted.get(key) === true;
      const z = snap.zooms.get(key);
      if (typeof z === "number" && z !== 1) applyDiagramZoom(frame, svg, z, isFitted);
      else if (isFitted) frame.dataset.fitted = "true";
    }
    const saved = snap.graphs.get(key);
    if (saved) {
      el.scrollLeft = saved.left;
      el.scrollTop = saved.top;
    }
  }
  restoreDiagramViewPrefs(container, snap.diagramPrefs);
}

const MIN_DIAGRAM_ZOOM = 0.15;
const MAX_DIAGRAM_ZOOM = 4;

export function computeFitZoom(svg: SVGSVGElement, wrap: HTMLElement, isExpanded: boolean): number {
  const { width: baseW, height: baseH } = getSvgBaseSize(svg);
  const pad = isExpanded ? 32 : 20;
  const availW = Math.max(180, wrap.clientWidth - pad);
  const availH = Math.max(140, wrap.clientHeight - pad);
  if (isExpanded) {
    return Math.max(MIN_DIAGRAM_ZOOM, Math.min(2.5, Math.min(availW / baseW, availH / baseH)));
  }
  const inlineMaxH = Math.max(240, Math.min(600, availH));
  const fitW = availW / baseW;
  const fitH = baseH > inlineMaxH ? inlineMaxH / baseH : 1;
  return Math.max(MIN_DIAGRAM_ZOOM, Math.min(1, Math.min(fitW, fitH)));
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
  const clamped = Math.max(MIN_DIAGRAM_ZOOM, Math.min(MAX_DIAGRAM_ZOOM, Math.round(z * 100) / 100));
  let scrollTarget: { wrap: HTMLElement; svgX: number; svgY: number; relX: number; relY: number } | null = null;
  if (anchor && prevZoom > 0 && clamped !== prevZoom) {
    const wrapRect = anchor.wrap.getBoundingClientRect();
    const svgRect = svg.getBoundingClientRect();
    const pointerX = anchor.clientX ?? wrapRect.left + wrapRect.width / 2;
    const pointerY = anchor.clientY ?? wrapRect.top + wrapRect.height / 2;
    scrollTarget = {
      wrap: anchor.wrap,
      svgX: pointerX - svgRect.left,
      svgY: pointerY - svgRect.top,
      relX: pointerX - wrapRect.left,
      relY: pointerY - wrapRect.top,
    };
  }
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
    const ratio = clamped / prevZoom;
    scrollTarget.wrap.scrollLeft = Math.max(0, Math.round(scrollTarget.svgX * ratio - scrollTarget.relX));
    scrollTarget.wrap.scrollTop = Math.max(0, Math.round(scrollTarget.svgY * ratio - scrollTarget.relY));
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
  for (const frame of container.querySelectorAll<HTMLElement>('[data-diagram-frame][data-fitted="auto"]')) {
    const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
    const svg = wrap?.querySelector<SVGSVGElement>("svg");
    if (!wrap || !svg || wrap.clientWidth <= 0) continue;
    const { width: baseW, height: baseH } = getSvgBaseSize(svg);
    if (baseW > wrap.clientWidth - 20 || baseH > 600) {
      applyDiagramZoom(frame, svg, computeFitZoom(svg, wrap, false), true);
    } else {
      frame.dataset.fitted = "false";
    }
  }
}

export function reframeFittedDiagrams(container: HTMLElement): void {
  autoFitInlineDiagrams(container);
  for (const frame of container.querySelectorAll<HTMLElement>('[data-diagram-frame][data-fitted="true"]')) {
    const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
    const svg = wrap?.querySelector<SVGSVGElement>("svg");
    if (!wrap || !svg || wrap.clientWidth <= 0) continue;
    const isExpanded = frame.classList.contains("diagramFrameExpanded");
    applyDiagramZoom(frame, svg, computeFitZoom(svg, wrap, isExpanded), true);
  }
}

export function collapseExpandedDiagram(frame: HTMLElement, restoreFocus = false): void {
  const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
  const svg = wrap?.querySelector<SVGSVGElement>("svg");
  frame.classList.remove("diagramFrameExpanded");
  const mapEl = frame.querySelector<HTMLElement>("[data-diagram-minimap]");
  if (mapEl) mapEl.hidden = true;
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
    const cur = frame.dataset.pathFilter ?? "all";
    const next = cur === "all" ? "happy" : cur === "happy" ? "errors" : "all";
    frame.dataset.pathFilter = next;
    btn.setAttribute("aria-pressed", next !== "all" ? "true" : "false");
    btn.textContent = next === "all" ? "All" : next === "happy" ? "Happy" : "Errors";
  },
  "next-warning": ({ frame, wrap, svg }) => {
    const root = frame.closest<HTMLElement>(".root") ?? document.body;
    jumpToWarning(frame, wrap, svg, 1, root);
  },
  expand: ({ frame, wrap, svg }) => {
    const willExpand = !frame.classList.contains("diagramFrameExpanded");
    if (willExpand) {
      frame.dataset.inlineZoom = frame.dataset.zoom || "1";
      frame.dataset.inlineFitted = frame.dataset.fitted || "false";
      frame.classList.add("diagramFrameExpanded");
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
  function applyZoom(z: number, fitted = false, anchor?: ZoomAnchor) {
    applyDiagramZoom(targetFrame, targetSvg, z, fitted, anchor);
  }
  trait({ frame, wrap, svg, btn, current: Number(frame.dataset.zoom) || 1, applyZoom, onCopySvg });
  return true;
}

export function bindDiagramPanAndWheelZoom(container: HTMLElement): () => void {
  const lifetime = new AbortController();
  let suppressNextClick = false;
  let copyResetTimer: ReturnType<typeof setTimeout> | undefined;
  let panState: {
    wrap: HTMLElement;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  } | null = null;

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
        if (text && navigator.clipboard?.writeText) void navigator.clipboard.writeText(text);
        copyBtn.textContent = "Copied";
        if (copyResetTimer !== undefined) clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(() => {
          copyResetTimer = undefined;
          copyBtn.textContent = "Copy";
        }, 1200);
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
          card.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        return;
      }
      const mapEl = event.target.closest<HTMLElement>("[data-diagram-minimap]");
      if (mapEl) {
        const frame = mapEl.closest<HTMLElement>("[data-diagram-frame]");
        const wrap = frame?.querySelector<HTMLElement>(".protocolSvgWrap");
        const svg = wrap?.querySelector<SVGSVGElement>("svg");
        if (frame && wrap && svg) {
          const rect = mapEl.getBoundingClientRect();
          const rx = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
          const ry = Math.max(0, Math.min(1, (event.clientY - rect.top) / Math.max(1, rect.height)));
          wrap.scrollLeft = Math.max(0, Math.round(rx * wrap.scrollWidth - wrap.clientWidth / 2));
          wrap.scrollTop = Math.max(0, Math.round(ry * wrap.scrollHeight - wrap.clientHeight / 2));
          syncMinimap(frame, wrap, svg);
        }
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

  function endPan(): void {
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
        if (expandBtn) handleDiagramToolbarAction(expandBtn, () => {});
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
          if (expandBtn) handleDiagramToolbarAction(expandBtn, () => {});
        },
        F: () => {
          const expandBtn = frame.querySelector<HTMLElement>('[data-diagram-action="expand"]');
          if (expandBtn) handleDiagramToolbarAction(expandBtn, () => {});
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

  return () => {
    if (copyResetTimer !== undefined) clearTimeout(copyResetTimer);
    lifetime.abort();
  };
}
