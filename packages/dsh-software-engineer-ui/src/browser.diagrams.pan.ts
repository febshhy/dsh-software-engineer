import {
  applyDiagramZoom,
  collapseExpandedDiagram,
  handleDiagramToolbarAction,
  toggleFitZoom,
} from "./browser.diagrams.js";
import {
  centerNodeInWrap,
  jumpToWarning,
  MAX_DIAGRAM_ZOOM,
  runDiagramSearch,
  syncMinimap,
  updateDiagramInspector,
} from "./browser.diagrams.nav.js";

export type DiagramNavTarget =
  | { readonly kind: "unit"; readonly unitId: string }
  | { readonly kind: "artifact"; readonly path: string };

export function bindDiagramPanAndWheelZoom(
  container: HTMLElement,
  onCopyText?: (label: string, text: string) => void,
  onNavigate?: (target: DiagramNavTarget) => void,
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
    if (!frame || !wrap || !svg) {
      return;
    }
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
      if (!(event.target instanceof Element)) {
        return;
      }
      const domPill = event.target.closest<HTMLElement>("[data-diagram-domain-filter]");
      if (domPill) {
        const frame = domPill.closest<HTMLElement>("[data-diagram-frame]");
        const svg = frame?.querySelector<SVGSVGElement>("svg[data-interactive-graph]");
        if (!frame || !svg) {
          return;
        }
        const domain = domPill.dataset.diagramDomainFilter ?? "";
        for (const p of frame.querySelectorAll<HTMLElement>("[data-diagram-domain-filter]")) {
          p.setAttribute("aria-pressed", p === domPill ? "true" : "false");
        }
        svg.classList.remove("graphHasFocus");
        delete svg.dataset.focusedTarget;
        for (const el of svg.querySelectorAll(".graphFocused")) {
          el.classList.remove("graphFocused");
        }
        if (!domain) {
          return;
        }
        svg.classList.add("graphHasFocus");
        const activeNodes = new Set<string>();
        for (const n of svg.querySelectorAll<SVGGElement>(
          "[data-graph-node][data-protocol-symbol]",
        )) {
          const sym = n.dataset.protocolSymbol ?? "";
          if (sym === domain || sym.startsWith(`${domain}.`)) {
            if (n.dataset.graphNode) {
              activeNodes.add(n.dataset.graphNode);
            }
          }
        }
        for (const e of svg.querySelectorAll<SVGElement>(
          "[data-graph-edge],[data-graph-edge-label]",
        )) {
          const f = e.dataset.edgeFrom ?? "";
          const t = e.dataset.edgeTo ?? "";
          if (activeNodes.has(f) || activeNodes.has(t)) {
            e.classList.add("graphFocused");
            if (e.tagName.toLowerCase() === "path" && e.parentElement) {
              e.parentElement.classList.add("graphFocused");
            }
            if (f) {
              activeNodes.add(f);
            }
            if (t) {
              activeNodes.add(t);
            }
          }
        }
        for (const n of svg.querySelectorAll<SVGGElement>("[data-graph-node]")) {
          if (n.dataset.graphNode && activeNodes.has(n.dataset.graphNode)) {
            n.classList.add("graphFocused");
          }
        }
        return;
      }
      const closeBtn = event.target.closest<HTMLElement>("[data-inspector-close]");
      if (closeBtn) {
        const inspector = closeBtn.closest<HTMLElement>("[data-diagram-inspector]");
        if (inspector) {
          inspector.hidden = true;
        }
        return;
      }
      const copyBtn = event.target.closest<HTMLElement>("[data-inspector-copy]");
      if (copyBtn) {
        const text = copyBtn.dataset.inspectorCopy ?? "";
        if (text && onCopyText) {
          onCopyText("Details", text);
        }
        return;
      }
      const healthBtn = event.target.closest<HTMLElement>("[data-diagram-jump-health]");
      if (healthBtn) {
        const scopeRoot =
          healthBtn.closest<HTMLElement>(".taskCard")
          ?? healthBtn.closest<HTMLElement>('[role="tabpanel"]:not([hidden])')
          ?? container;
        const warnNode = scopeRoot.querySelector<SVGGElement>(
          ".protocolNodeWarn, .protocolNodeError",
        );
        const frame = warnNode?.closest<HTMLElement>("[data-diagram-frame]");
        const wrap = frame?.querySelector<HTMLElement>(".protocolSvgWrap");
        const svg = wrap?.querySelector<SVGSVGElement>("svg");
        if (warnNode && frame && wrap && svg) {
          let p: HTMLElement | null = frame;
          while (p) {
            if (p.tagName === "DETAILS") {
              p.setAttribute("open", "");
            }
            p = p.parentElement;
          }
          const reduced =
            container.querySelector(".root")?.getAttribute("data-reduced-motion") === "true";
          frame.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
          jumpToWarning(frame, wrap, svg, 1, container);
        }
        return;
      }
      const unitBtn = event.target.closest<HTMLElement>("[data-inspector-unit]");
      if (unitBtn && onNavigate) {
        const unitId = unitBtn.dataset.inspectorUnit;
        const expanded = container.querySelector<HTMLElement>(".diagramFrameExpanded");
        if (expanded) {
          collapseExpandedDiagram(expanded, false);
        }
        if (unitId) {
          onNavigate({ kind: "unit", unitId });
        }
        return;
      }
      const artBtn = event.target.closest<HTMLElement>("[data-inspector-artifact]");
      if (artBtn && onNavigate) {
        const path = artBtn.dataset.inspectorArtifact;
        if (path) {
          onNavigate({ kind: "artifact", path });
        }
        return;
      }
      const drillBtn = event.target.closest<HTMLElement>("[data-inspector-drill]");
      if (drillBtn) {
        const sym = drillBtn.dataset.inspectorDrill;
        const expanded = container.querySelector<HTMLElement>(".diagramFrameExpanded");
        if (expanded) {
          collapseExpandedDiagram(expanded, false);
        }
        const card = sym
          ? [...container.querySelectorAll<HTMLElement>("[data-machine-symbol]")].find(
              (el) => el.dataset.machineSymbol === sym,
            )
          : undefined;
        if (card) {
          let p: HTMLElement | null = card;
          while (p) {
            if (p.tagName === "DETAILS") {
              p.setAttribute("open", "");
            }
            p = p.parentElement;
          }
          const reduced =
            container.querySelector(".root")?.getAttribute("data-reduced-motion") === "true";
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
    { capture: true, signal: lifetime.signal },
  );

  // Close fullscreen diagram when clicking anywhere on the dimmed backdrop outside the expanded frame.
  window.addEventListener(
    "pointerdown",
    (event) => {
      const expanded = container.querySelector<HTMLElement>(".diagramFrameExpanded");
      if (!expanded || !(event.target instanceof Element)) {
        return;
      }
      if (expanded.contains(event.target)) {
        return;
      }
      event.stopPropagation();
      event.preventDefault();
      collapseExpandedDiagram(expanded, true);
    },
    { capture: true, signal: lifetime.signal },
  );

  container.addEventListener(
    "pointerdown",
    (event) => {
      if (
        (event.pointerType !== "mouse" && event.pointerType !== "pen")
        || event.button !== 0
        || !(event.target instanceof Element)
      ) {
        return;
      }
      const mapEl = event.target.closest<HTMLElement>("[data-diagram-minimap]");
      if (mapEl) {
        minimapDrag = mapEl;
        mapEl.setPointerCapture?.(event.pointerId);
        scrubMinimapTo(mapEl, event.clientX, event.clientY);
        return;
      }
      if (event.target.closest("button, a, input, select, .diagramToolbar")) {
        return;
      }
      const wrap = event.target.closest<HTMLElement>(".protocolSvgWrap");
      if (!wrap) {
        return;
      }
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
    { signal: lifetime.signal },
  );

  window.addEventListener(
    "pointermove",
    (event) => {
      if (minimapDrag) {
        scrubMinimapTo(minimapDrag, event.clientX, event.clientY);
        return;
      }
      if (!panState) {
        return;
      }
      const dx = event.clientX - panState.startX;
      const dy = event.clientY - panState.startY;
      if (!panState.moved && Math.hypot(dx, dy) < 4) {
        return;
      }
      if (!panState.moved) {
        panState.moved = true;
        panState.wrap.classList.add("isPanning");
      }
      panState.wrap.scrollLeft = panState.scrollLeft - dx;
      panState.wrap.scrollTop = panState.scrollTop - dy;
    },
    { signal: lifetime.signal },
  );

  function endPan(): void {
    minimapDrag = null;
    if (!panState) {
      return;
    }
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
    function handleDiagramDoubleClick(event) {
      if (!(event.target instanceof Element)) {
        return;
      }
      if (event.target.closest("button, a, input, select")) {
        return;
      }
      const dblNode = event.target.closest<SVGGElement>("[data-graph-node]");
      if (dblNode) {
        const wrap = dblNode.closest<HTMLElement>(".protocolSvgWrap");
        const frame = wrap?.closest<HTMLElement>("[data-diagram-frame]");
        const svg = wrap?.querySelector<SVGSVGElement>("svg");
        if (wrap && frame && svg) {
          const cur = Number(frame.dataset.zoom) || 1;
          applyDiagramZoom(
            frame,
            svg,
            Math.min(MAX_DIAGRAM_ZOOM, Math.max(1.35, cur * 1.25)),
            false,
          );
          centerNodeInWrap(wrap, dblNode);
          syncMinimap(frame, wrap, svg);
        }
        return;
      }
      if (event.target.closest("[data-graph-edge]")) {
        return;
      }
      const toolbar = event.target.closest<HTMLElement>(".diagramToolbar");
      if (toolbar) {
        const expandBtn = toolbar.querySelector<HTMLElement>('[data-diagram-action="expand"]');
        if (expandBtn) {
          handleDiagramToolbarAction(expandBtn, container, () => {});
        }
        return;
      }
      const wrap = event.target.closest<HTMLElement>(".protocolSvgWrap");
      const frame = wrap?.closest<HTMLElement>("[data-diagram-frame]");
      const svg = wrap?.querySelector<SVGSVGElement>("svg");
      if (!wrap || !frame || !svg) {
        return;
      }
      toggleFitZoom(frame, svg, wrap);
    },
    { signal: lifetime.signal },
  );

  container.addEventListener(
    "input",
    (event) => {
      if (
        !(event.target instanceof HTMLInputElement)
        || !event.target.matches("[data-diagram-search]")
      ) {
        return;
      }
      const frame = event.target.closest<HTMLElement>("[data-diagram-frame]");
      const wrap = frame?.querySelector<HTMLElement>(".protocolSvgWrap");
      const svg = wrap?.querySelector<SVGSVGElement>("svg");
      if (frame && wrap && svg) {
        runDiagramSearch(frame, wrap, svg, event.target.value, false, container);
      }
    },
    { signal: lifetime.signal },
  );

  container.addEventListener(
    "scroll",
    (event) => {
      if (
        !(event.target instanceof HTMLElement)
        || !event.target.classList.contains("protocolSvgWrap")
      ) {
        return;
      }
      const frame = event.target.closest<HTMLElement>("[data-diagram-frame]");
      const svg = event.target.querySelector<SVGSVGElement>("svg");
      if (frame && svg && frame.classList.contains("diagramFrameExpanded")) {
        syncMinimap(frame, event.target, svg);
      }
    },
    { capture: true, passive: true, signal: lifetime.signal },
  );

  container.addEventListener(
    "keydown",
    function handleDiagramKeyDown(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) {
        return;
      }
      if (!(event.target instanceof Element)) {
        return;
      }
      if (
        event.target instanceof HTMLInputElement
        && event.target.matches("[data-diagram-search]")
      ) {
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
      if (event.target.closest("input,textarea,select")) {
        return;
      }
      const expanded = container.querySelector<HTMLElement>(".diagramFrameExpanded");
      if (expanded && event.key === "Tab") {
        const focusables = [
          ...expanded.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ];
        if (focusables.length > 0) {
          const idx = focusables.indexOf(document.activeElement as HTMLElement);
          const delta = event.shiftKey ? -1 : 1;
          let base = idx;
          if (base < 0) {
            base = event.shiftKey ? 0 : -1;
          }
          const next = (base + delta + focusables.length) % focusables.length;
          event.preventDefault();
          focusables[next]?.focus();
        }
        return;
      }
      const frame = event.target.closest<HTMLElement>("[data-diagram-frame]") ?? expanded;
      if (!frame) {
        return;
      }
      const wrap = frame.querySelector<HTMLElement>(".protocolSvgWrap");
      const svg = wrap?.querySelector<SVGSVGElement>("svg");
      if (!wrap || !svg) {
        return;
      }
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
          if (expandBtn) {
            handleDiagramToolbarAction(expandBtn, container, () => {});
          }
        },
        F: () => {
          const expandBtn = frame.querySelector<HTMLElement>('[data-diagram-action="expand"]');
          if (expandBtn) {
            handleDiagramToolbarAction(expandBtn, container, () => {});
          }
        },
        "/": () => {
          const input = frame.querySelector<HTMLInputElement>("[data-diagram-search]");
          if (input && frame.classList.contains("diagramFrameExpanded")) {
            input.focus();
          }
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
    { signal: lifetime.signal },
  );

  container.addEventListener(
    "wheel",
    (event) => {
      const hasZoomModifier = event.ctrlKey || event.metaKey;
      if (!hasZoomModifier || !(event.target instanceof Element)) {
        return;
      }
      const wrap = event.target.closest<HTMLElement>(".protocolSvgWrap");
      const frame = wrap?.closest<HTMLElement>("[data-diagram-frame]");
      const svg = wrap?.querySelector<SVGSVGElement>("svg");
      if (!wrap || !frame || !svg) {
        return;
      }
      event.preventDefault();
      const current = Number(frame.dataset.zoom) || 1;
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      applyDiagramZoom(frame, svg, current * factor, false, {
        wrap,
        clientX: event.clientX,
        clientY: event.clientY,
      });
    },
    { passive: false, signal: lifetime.signal },
  );

  return () => lifetime.abort();
}
