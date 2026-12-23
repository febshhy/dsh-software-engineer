// Included by scripts/build-client.ts inside the lazy ModuleLoader factory.
// React is provided by the Harness module table; no private Client imports.
import {
  applyDiagramZoom,
  autoFitInlineDiagrams,
  bindDiagramPanAndWheelZoom,
  collapseExpandedDiagram,
  handleDiagramToolbarAction,
  reframeFittedDiagrams,
  syncExpandButton,
} from "./browser.diagrams.js";
import { createUiController, type ClientRpcLike, type ClientUiConfig } from "./client.js";
import { VIEW_MESSAGES } from "./messages.js";
import { renderOperatorPanelHtml } from "./view.js";
import type { UiViewModel } from "./viewmodel.js";

interface ReactLike {
  createElement(type: string, props: Record<string, unknown> | null, ...children: unknown[]): unknown;
  useId(): string;
  useRef<T>(initialValue: T): { current: T };
  useState<T>(initialState: T): [T, (value: T) => void];
  useMemo<T>(factory: () => T, deps: readonly unknown[]): T;
  useEffect(effect: () => void | (() => void), deps: readonly unknown[]): void;
  useLayoutEffect(effect: () => void | (() => void), deps: readonly unknown[]): void;
}

declare const React: ReactLike;
declare const PANEL_CSS: string;

interface HttpStatusError extends Error {
  status?: number;
}

interface FilesFilterState {
  value: string;
  selection: readonly [number | null, number | null, "forward" | "backward" | "none" | null] | null;
  expanded: Map<string, boolean>;
}

interface TabScrollPosition {
  top: number;
  graphs: Map<string, { left: number; top: number }>;
  zooms: Map<string, number>;
  fitted: Map<string, boolean>;
  inlineZooms: Map<string, number>;
  expandedDiagramKey: string | null;
  expanded: Map<string, boolean>;
}

interface FeedbackState {
  text: string;
  id: string;
}

interface BrowserContext {
  effect(fn: () => void | (() => void)): void;
  locale: {
    register(namespace: string, messages: Readonly<Record<string, Readonly<Record<string, string>>>>): () => void;
    bind(namespace: string): (key: string) => string | undefined;
    subscribe(listener: () => void): () => void;
  };
  sidebarRight: {
    openResource(address: string): void;
  };
  slots: {
    inject(slotName: string, factory: () => () => void): () => void;
    register(
      meta: {
        name: string;
        id: string;
        order: number;
        locale: string;
        label: () => string;
      },
      component: (props: { sessionId: string }) => unknown
    ): () => void;
  };
}

type UiController = ReturnType<typeof createUiController>;

function isIdleSnapshot(raw: unknown): boolean {
  return typeof raw === "object" && raw !== null && (raw as { stateTag?: unknown }).stateTag === "Idle";
}

function getErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

function createBrowserRpc(): ClientRpcLike & { dispose: () => void } {
  const lifetime = new AbortController();
  let afterSnapshot: ((raw: unknown) => void) | undefined;
  async function load(sessionId: string, signal: AbortSignal = lifetime.signal): Promise<unknown> {
    const signals = [signal, lifetime.signal, AbortSignal.timeout(10000)];
    const response = await fetch(`/api/software-engineer/snapshot?sessionId=${encodeURIComponent(sessionId)}`, {
      credentials: "same-origin",
      signal: AbortSignal.any(signals),
    });
    if (!response.ok) {
      const error: HttpStatusError = new Error(
        response.status === 404
          ? "The workflow endpoint is not available. Enable the Software Engineer host plugin in Plugins, then use Retry."
          : `Workflow connection failed (${response.status}). Use Retry to reconnect.`
      );
      error.status = response.status;
      throw error;
    }
    return response.json();
  }
  return {
    dispose: () => lifetime.abort(),
    async fetchSnapshot(sessionId: string, signal?: AbortSignal): Promise<unknown> {
      const schedule = afterSnapshot;
      const raw = await load(sessionId, signal);
      if (!signal?.aborted && schedule === afterSnapshot) schedule?.(raw);
      return raw;
    },
    subscribe(
      sessionId: string,
      onEvent: (raw: unknown) => void,
      onDrop: (fatalReason?: string) => void,
      fetching?: boolean
    ): () => void {
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let failures = 0;
      function nextDelay(raw: unknown): number {
        if (failures === 0) return isIdleSnapshot(raw) ? 15000 : 2000;
        const base = Math.min(30000, 2000 * Math.pow(2, failures));
        const jitter = 0.85 + Math.random() * 0.3;
        return Math.round(base * jitter);
      }
      async function tick(): Promise<void> {
        let raw: unknown;
        try {
          raw = await load(sessionId, abort.signal);
          onEvent(raw);
          failures = 0;
        } catch (error: unknown) {
          if (!abort.signal.aborted && !lifetime.signal.aborted) {
            failures += 1;
            const status = getErrorStatus(error);
            if (status === 401 || status === 403) {
              const reason =
                error instanceof Error && error.message.trim().length > 0
                  ? error.message
                  : `Workflow snapshot rejected (HTTP ${status}).`;
              onDrop(reason);
              return;
            }
            onDrop();
          }
        }
        schedule(raw);
      }
      function schedule(raw: unknown): void {
        if (abort.signal.aborted || lifetime.signal.aborted) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          void tick();
        }, nextDelay(raw));
      }
      afterSnapshot = schedule;
      if (!fetching) void tick();
      return () => {
        if (afterSnapshot === schedule) afterSnapshot = undefined;
        abort.abort();
        clearTimeout(timer);
      };
    },
  };
}

function datasetKey(el: HTMLElement): string {
  return Object.keys(el.dataset)
    .sort()
    .map((k) => `${k}=${el.dataset[k] ?? ""}`)
    .join("&");
}

// Files is local to this session. Only capture user folds outside search;
// opening matching groups temporarily must not change their saved state.
function captureFiles(panel: HTMLElement, files: FilesFilterState, input: HTMLInputElement): void {
  if (!files.value.trim()) {
    for (const group of panel.querySelectorAll<HTMLDetailsElement>("details[data-wave-group]")) {
      const key = group.dataset.waveGroup;
      if (key !== undefined) files.expanded.set(key, group.open);
    }
  }
  files.value = input.value;
  files.selection = [input.selectionStart, input.selectionEnd, input.selectionDirection];
}

function filterFiles(panel: HTMLElement, files: FilesFilterState): void {
  const query = files.value.trim().toLowerCase();
  let matches = 0;
  let total = 0;
  const visibleByGroup = new Map<HTMLDetailsElement, number>();
  for (const row of panel.querySelectorAll<HTMLElement>(".artifactButton")) {
    total++;
    const pathText = (row.dataset.path ?? "").toLowerCase();
    const labelText = (row.querySelector(".artifactLabel")?.textContent ?? "").toLowerCase();
    const hidden = Boolean(query) && !pathText.includes(query) && !labelText.includes(query);
    row.hidden = hidden;
    if (!hidden) {
      matches++;
      const group = row.closest<HTMLDetailsElement>("[data-wave-group]");
      if (group) visibleByGroup.set(group, (visibleByGroup.get(group) ?? 0) + 1);
    }
  }
  for (const group of panel.querySelectorAll<HTMLDetailsElement>("[data-wave-group]")) {
    const visibleInGroup = visibleByGroup.get(group) ?? 0;
    group.hidden = visibleInGroup === 0;
    const key = group.dataset.waveGroup;
    group.open = Boolean(query) || (key !== undefined ? (files.expanded.get(key) ?? true) : true);
    const groupCount = group.querySelector<HTMLElement>("[data-wave-group-count]");
    if (groupCount) groupCount.textContent = `(${visibleInGroup})`;
  }
  const countEl = panel.querySelector<HTMLElement>("[data-file-filter-count]");
  if (countEl) countEl.textContent = query ? `${matches}/${total}` : `${total}`;
  const clearBtn = panel.querySelector<HTMLButtonElement>("[data-file-filter-clear]");
  if (clearBtn) clearBtn.hidden = !query;
  const empty = panel.querySelector<HTMLElement>("[data-no-matches]");
  if (empty) empty.hidden = matches !== 0;
}

export function applyBrowser(ctx: BrowserContext, config?: ClientUiConfig): void {
  const h = React.createElement;
  const en = {
    workflow: "Workflow",
    copied: "Example copied to clipboard.",
    copyFailed: "Copy failed. Select the example text and copy it manually.",
    openFailed: "Could not open this file in the sidebar viewer.",
  } as const;
  const zh = {
    workflow: "工作流",
    copied: "示例已复制到剪贴板。",
    copyFailed: "复制失败。请选中示例文本并手动复制。",
    openFailed: "无法在侧栏查看器中打开此文件。",
  } as const;
  ctx.effect(() =>
    ctx.locale.register("softwareEngineer", { en: { ...en, ...VIEW_MESSAGES.en }, zh: { ...zh, ...VIEW_MESSAGES.zh } })
  );
  const translate = ctx.locale.bind("softwareEngineer");
  const t = (key: string, fallback: string): string => translate(key) || fallback;
  function WorkflowView({ sessionId }: { sessionId: string }): unknown {
    const instanceId = React.useId();
    const root = React.useRef<HTMLDivElement | null>(null);
    const focusIdentity = React.useRef<string | null>(null);
    const focusSelectedTab = React.useRef(false);
    const files = React.useRef<FilesFilterState>({ value: "", selection: null, expanded: new Map() });
    const tabPositions = React.useRef<Map<string, TabScrollPosition>>(new Map());
    const lastHtmlRef = React.useRef("");
    const [controller, setController] = React.useState<UiController | null>(null);
    const [html, setHtml] = React.useState("");
    // React compares the innerHTML prop by identity. Notice-only updates must
    // not replace the open dialog, file input, or focused graph nodes.
    const markup = React.useMemo(() => ({ __html: html }), [html]);
    const [feedback, setFeedback] = React.useState<FeedbackState | null>(null);
    const noticeToFeedback = (notice: UiViewModel["notice"]): FeedbackState | null => {
      if (!notice || notice.tag === "None" || notice.tag === "CopyPending") return null;
      const key = notice.tag === "Copied" ? "copied" : notice.tag === "CopyFailed" ? "copyFailed" : "openFailed";
      return { text: t(key, en[key]), id: notice.noticeId };
    };
    React.useEffect(
      function mountSessionController() {
        let alive = true;
        let focusFrame: number | undefined;
        lastHtmlRef.current = "";
        const rpc = createBrowserRpc();
        const c = createUiController(
          sessionId,
          {
            rpc,
            sidebarRight: {
              openResource: (address: string) => {
                try {
                  ctx.sidebarRight.openResource(address);
                } catch {
                  if (alive) c.dispatch({ tag: "OpenResourceFailed", noticeId: `open-err-${performance.now()}` });
                }
              },
            },
            copyText: (text: string) => navigator.clipboard.writeText(text),
            focusTarget: (target) => {
              if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
              focusFrame = requestAnimationFrame(() => {
                if (alive && root.current?.getClientRects().length) {
                  root.current.querySelector<HTMLElement>(`[data-focus-target="${target}"]`)?.focus();
                }
              });
            },
          },
          {
            copyNoticeDurationMs: 5000,
            ...config,
            initialVisibility: document.hidden ? "Hidden-Preserved" : "Foreground",
          }
        );
        setController(c);
        const initialHtml = renderOperatorPanelHtml({ ...c.getViewModel(), copyAnnouncement: null }, t, instanceId);
        lastHtmlRef.current = initialHtml;
        setHtml(initialHtml);
        tabPositions.current.clear();
        files.current = { value: "", selection: null, expanded: new Map() };
        focusIdentity.current = null;
        focusSelectedTab.current = false;
        setFeedback(null);
        function render(vm: UiViewModel): void {
          setFeedback(noticeToFeedback(vm.notice));
          const nextHtml = renderOperatorPanelHtml({ ...vm, copyAnnouncement: null }, t, instanceId);
          if (nextHtml === lastHtmlRef.current) return;
          lastHtmlRef.current = nextHtml;
          const container = root.current;
          const visibleTab = container?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.dataset.phase;
          focusSelectedTab.current = Boolean(visibleTab && visibleTab !== vm.viewPhase);
          if (visibleTab && container) {
            const graphs = new Map<string, { left: number; top: number }>();
            const zooms = new Map<string, number>();
            const fitted = new Map<string, boolean>();
            const inlineZooms = new Map<string, number>();
            let expandedDiagramKey: string | null = null;
            for (const el of container.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
              const key = el.dataset.scrollKey;
              if (key !== undefined) {
                graphs.set(key, { left: el.scrollLeft, top: el.scrollTop });
                const frame = el.closest<HTMLElement>("[data-diagram-frame]");
                if (frame) {
                  const z = Number(frame.dataset.zoom);
                  if (Number.isFinite(z) && z !== 1) zooms.set(key, z);
                  if (frame.dataset.fitted === "true") fitted.set(key, true);
                  const iz = Number(frame.dataset.inlineZoom);
                  if (Number.isFinite(iz) && iz > 0) inlineZooms.set(key, iz);
                  if (frame.classList.contains("diagramFrameExpanded")) expandedDiagramKey = key;
                }
              }
            }
            const expanded = new Map<string, boolean>();
            for (const summary of container.querySelectorAll<HTMLElement>(
              "details:not([data-wave-group]) > summary[data-focus-key]"
            )) {
              expanded.set(datasetKey(summary), summary.parentElement!.hasAttribute("open"));
            }
            tabPositions.current.set(visibleTab, {
              expanded,
              top: container.querySelector<HTMLElement>("[role=tabpanel]:not([hidden])")?.scrollTop ?? 0,
              graphs,
              zooms,
              fitted,
              inlineZooms,
              expandedDiagramKey,
            });
          }
          const active = document.activeElement;
          const input = container?.querySelector<HTMLInputElement>("input[data-file-filter]");
          if (input && container) captureFiles(container, files.current, input);
          focusIdentity.current =
            container && active instanceof HTMLElement && container.contains(active)
              ? active.matches("[role=tabpanel]")
                ? "main"
                : datasetKey(active)
              : null;
          setHtml(nextHtml);
        }
        const off = c.subscribeViewModel(render);
        const offLocale = ctx.locale.subscribe(() => render(c.getViewModel()));
        function syncVisibility(): void {
          c.dispatch({
            tag: "PanelVisibilityChanged",
            visibility: document.hidden ? "Hidden-Preserved" : "Foreground",
          });
        }
        document.addEventListener("visibilitychange", syncVisibility);
        return () => {
          alive = false;
          document.removeEventListener("visibilitychange", syncVisibility);
          if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
          offLocale();
          off();
          c.dispose();
          rpc.dispose();
        };
      },
      [sessionId]
    );
    React.useEffect(
      function mountSessionController() {
        if (!controller || !root.current || typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver((entries) => {
          const width = entries[0]?.contentRect?.width;
          if (typeof width === "number" && width > 0) controller.dispatch({ tag: "PaneResized", width });
          if (root.current) reframeFittedDiagrams(root.current);
        });
        observer.observe(root.current);
        const onWindowResize = (): void => {
          if (root.current) reframeFittedDiagrams(root.current);
        };
        window.addEventListener("resize", onWindowResize);
        return () => {
          observer.disconnect();
          window.removeEventListener("resize", onWindowResize);
        };
      },
      [controller]
    );
    React.useEffect(
      function mountSessionController() {
        if (!controller || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
        const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
        const sync = (): void => {
          controller.dispatch({ tag: "ReducedMotionChanged", reducedMotion: mq.matches });
        };
        sync();
        const lifetime = new AbortController();
        mq.addEventListener?.("change", sync, { signal: lifetime.signal });
        return () => lifetime.abort();
      },
      [controller]
    );
    React.useLayoutEffect(
      function syncDialogAndScrollState() {
        const container = root.current;
        const dialog = container?.querySelector<HTMLDialogElement>("dialog");
        const lifetime = new AbortController();
        if (dialog) {
          dialog.showModal();
          dialog.addEventListener(
            "cancel",
            (event) => {
              event.preventDefault();
              controller?.handleAction("close-guide");
            },
            { signal: lifetime.signal }
          );
        }
        const selectedTab = container?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.dataset.phase;
        const position = selectedTab !== undefined ? tabPositions.current.get(selectedTab) : undefined;
        if (container && position) {
          for (const summary of container.querySelectorAll<HTMLElement>(
            "details:not([data-wave-group]) > summary[data-focus-key]"
          )) {
            const open = position.expanded.get(datasetKey(summary));
            if (open !== undefined) summary.parentElement!.toggleAttribute("open", open);
          }
        }
        const input = container?.querySelector<HTMLInputElement>("input[data-file-filter]");
        if (input && container) {
          input.value = files.current.value;
          if (files.current.selection) {
            const [start, end, direction] = files.current.selection;
            if (direction) input.setSelectionRange(start, end, direction);
            else input.setSelectionRange(start, end);
          }
          filterFiles(container, files.current);
        }
        const selected = container?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
        if (focusSelectedTab.current) {
          selected?.focus({ preventScroll: true });
          focusSelectedTab.current = false;
        } else if (focusIdentity.current === "main") {
          container?.querySelector<HTMLElement>("[role=tabpanel]:not([hidden])")?.focus({ preventScroll: true });
        } else if (focusIdentity.current && container) {
          [
            ...container.querySelectorAll<HTMLElement>(
              "[data-action],[data-focus-key],[data-focus-target],input[data-file-filter]"
            ),
          ]
            .find((item) => datasetKey(item) === focusIdentity.current)
            ?.focus({ preventScroll: true });
        }
        focusIdentity.current = null;
        const body = container?.querySelector<HTMLElement>("[role=tabpanel]:not([hidden])");
        if (body) body.scrollTop = position?.top ?? 0;
        if (position && container) {
          for (const el of container.querySelectorAll<HTMLElement>("[data-scroll-key]")) {
            const key = el.dataset.scrollKey;
            if (key === undefined) continue;
            const frame = el.closest<HTMLElement>("[data-diagram-frame]");
            const svg = el.querySelector<SVGSVGElement>("svg");
            if (frame && svg) {
              const isExpanded = position.expandedDiagramKey === key;
              if (isExpanded) {
                frame.classList.add("diagramFrameExpanded");
                syncExpandButton(frame, true);
              }
              const iz = position.inlineZooms.get(key);
              if (typeof iz === "number") frame.dataset.inlineZoom = String(iz);
              const isFitted = position.fitted.get(key) === true;
              const z = position.zooms.get(key);
              if (typeof z === "number" && z !== 1) {
                applyDiagramZoom(frame, svg, z, isFitted);
              } else if (isFitted) {
                frame.dataset.fitted = "true";
              }
            }
            const saved = position.graphs.get(key);
            if (saved) {
              el.scrollLeft = saved.left;
              el.scrollTop = saved.top;
            }
          }
        }
        if (container) autoFitInlineDiagrams(container);
        return () => {
          lifetime.abort();
          if (dialog?.open) dialog.close();
        };
      },
      [html, controller]
    );
    React.useLayoutEffect(
      function syncDialogAndScrollState() {
        const status = root.current?.querySelector<HTMLElement>("[data-copy-feedback]");
        if (status) status.textContent = feedback?.text ?? "";
      },
      [feedback, html]
    );
    const onInput = (event: { target: EventTarget | null; currentTarget: HTMLDivElement }): void => {
      if (!(event.target instanceof HTMLInputElement) || !event.target.matches("input[data-file-filter]")) return;
      captureFiles(event.currentTarget, files.current, event.target);
      filterFiles(event.currentTarget, files.current);
    };
    function clearSvgFocus(svg: Element): void {
      svg.classList.remove("graphHasFocus");
      delete (svg as HTMLElement).dataset.focusedTarget;
      for (const el of svg.querySelectorAll(".graphFocused")) el.classList.remove("graphFocused");
      const block = svg.closest(".protocolBlock");
      if (block)
        for (const el of block.querySelectorAll(".protocolCrossFocused")) el.classList.remove("protocolCrossFocused");
    }

    function handleSvgGraphInteraction(target: Element): boolean {
      const svg = target.closest<SVGSVGElement>("svg[data-interactive-graph]");
      if (!svg) return false;
      const node = target.closest<SVGGElement>("[data-graph-node]");
      const edge = target.closest<SVGElement>("[data-graph-edge]");
      if (!node && !edge) {
        clearSvgFocus(svg);
        return true;
      }
      const key = node ? `n:${node.dataset.graphNode}` : `e:${edge!.dataset.edgeFrom}->${edge!.dataset.edgeTo}`;
      if (svg.dataset.focusedTarget === key) {
        clearSvgFocus(svg);
        return true;
      }
      clearSvgFocus(svg);
      svg.classList.add("graphHasFocus");
      svg.dataset.focusedTarget = key;
      const activeNodes = new Set<string>();
      const markEdge = (e: Element): void => {
        e.classList.add("graphFocused");
        if (e.tagName.toLowerCase() === "path" && e.parentElement) e.parentElement.classList.add("graphFocused");
      };
      if (node && node.dataset.graphNode !== undefined) {
        const id = node.dataset.graphNode;
        activeNodes.add(id);
        for (const e of svg.querySelectorAll<SVGElement>("[data-graph-edge],[data-graph-edge-label]")) {
          if (e.dataset.edgeFrom === id || e.dataset.edgeTo === id) {
            markEdge(e);
            if (e.dataset.edgeFrom) activeNodes.add(e.dataset.edgeFrom);
            if (e.dataset.edgeTo) activeNodes.add(e.dataset.edgeTo);
          }
        }
        const sym = node.dataset.protocolSymbol;
        const block = sym ? svg.closest(".protocolBlock") : null;
        if (sym && block) {
          for (const peer of block.querySelectorAll<Element>("[data-protocol-symbol]")) {
            if ((peer as HTMLElement).dataset.protocolSymbol === sym) peer.classList.add("protocolCrossFocused");
          }
        }
      } else if (edge) {
        const from = edge.dataset.edgeFrom ?? "";
        const to = edge.dataset.edgeTo ?? "";
        if (from) activeNodes.add(from);
        if (to) activeNodes.add(to);
        for (const e of svg.querySelectorAll<SVGElement>("[data-graph-edge],[data-graph-edge-label]")) {
          if (e.dataset.edgeFrom === from && e.dataset.edgeTo === to) markEdge(e);
        }
      }
      for (const n of svg.querySelectorAll<SVGGElement>("[data-graph-node]")) {
        if (n.dataset.graphNode && activeNodes.has(n.dataset.graphNode)) n.classList.add("graphFocused");
      }
      return true;
    }

    function click(event: { target: EventTarget | null; clientX?: number; clientY?: number }): void {
      if (!(event.target instanceof Element)) return;
      if (event.target instanceof HTMLDialogElement && event.target.open) {
        const rect = event.target.getBoundingClientRect();
        const isBackdropClick =
          typeof event.clientX === "number" &&
          typeof event.clientY === "number" &&
          (event.clientX < rect.left ||
            event.clientX > rect.right ||
            event.clientY < rect.top ||
            event.clientY > rect.bottom);
        if (isBackdropClick) controller?.handleAction("close-guide");
        return;
      }
      const clearFilterBtn = event.target.closest<HTMLElement>("[data-file-filter-clear]");
      if (clearFilterBtn && root.current?.contains(clearFilterBtn)) {
        const input = root.current.querySelector<HTMLInputElement>("input[data-file-filter]");
        if (input) {
          input.value = "";
          captureFiles(root.current, files.current, input);
          filterFiles(root.current, files.current);
          input.focus();
        }
        return;
      }
      const diagramBtn = event.target.closest<HTMLElement>("[data-diagram-action]");
      if (diagramBtn && root.current?.contains(diagramBtn)) {
        handleDiagramToolbarAction(diagramBtn, (svgMarkup) => {
          controller?.handleAction("copy-command", { copyLabel: "SVG", copyText: svgMarkup });
        });
        return;
      }
      if (handleSvgGraphInteraction(event.target)) return;
      const target = event.target.closest<HTMLElement>("[data-action]");
      if (!target || !root.current?.contains(target) || target.tagName === "SELECT") return;
      if ("disabled" in target && (target as HTMLButtonElement).disabled) return;
      const action = target.dataset.action;
      if (action) controller?.handleAction(action, target.dataset);
    }
    function keyDown(event: {
      target: EventTarget | null;
      altKey: boolean;
      ctrlKey: boolean;
      metaKey: boolean;
      isComposing?: boolean;
      key: string;
      preventDefault: () => void;
    }): void {
      if (!controller || !(event.target instanceof Element)) return;
      if (event.target instanceof HTMLInputElement && event.target.matches("input[data-file-filter]")) {
        if (event.key === "Escape" && event.target.value && root.current) {
          event.preventDefault();
          event.target.value = "";
          captureFiles(root.current, files.current, event.target);
          filterFiles(root.current, files.current);
        } else if (event.key === "Enter" && root.current) {
          const firstMatch = root.current.querySelector<HTMLButtonElement>(
            ".artifactButton:not([hidden]):not([disabled])"
          );
          if (firstMatch?.dataset.path) {
            event.preventDefault();
            controller.handleAction("open-artifact", firstMatch.dataset);
          }
        }
        return;
      }
      if (event.target.closest("input,textarea,select")) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
      if (event.target.closest('[role="tablist"]') && event.key.length === 1 && root.current) {
        const tabs = [...root.current.querySelectorAll<HTMLElement>('[role="tab"]')];
        const currentTab = event.target.closest<HTMLElement>('[role="tab"]');
        const start = currentTab ? tabs.indexOf(currentTab) : -1;
        const ordered = [...tabs.slice(start + 1), ...tabs.slice(0, start + 1)];
        const match = ordered.find((item) =>
          (item.textContent ?? "").toLowerCase().startsWith(event.key.toLowerCase())
        );
        if (match) {
          event.preventDefault();
          controller.handleAction("select-phase", match.dataset);
          return;
        }
      }
      if ((event.key === "Enter" || event.key === " ") && event.target.closest("[data-graph-node]")) {
        event.preventDefault();
        handleSvgGraphInteraction(event.target);
        return;
      }
      if (event.key === "Escape" && root.current) {
        const expanded = root.current.querySelector<HTMLElement>(".diagramFrameExpanded");
        if (expanded) {
          event.preventDefault();
          collapseExpandedDiagram(expanded, true);
          return;
        }
        const focusedSvg = root.current.querySelector<SVGSVGElement>("svg.graphHasFocus");
        if (focusedSvg) {
          event.preventDefault();
          clearSvgFocus(focusedSvg);
          return;
        }
        const clearBtn = root.current.querySelector<HTMLElement>('[data-action="clear-selection"]');
        if (clearBtn) {
          event.preventDefault();
          controller.handleAction("clear-selection");
          return;
        }
      }
      if (event.key === "/" && root.current) {
        const filterInput = root.current.querySelector<HTMLInputElement>("input[data-file-filter]");
        if (filterInput) {
          event.preventDefault();
          filterInput.focus();
          filterInput.select();
          return;
        }
      }
      const rovingGroup = event.target.closest<HTMLElement>(".gateMatrix, .diagramControls");
      if (
        rovingGroup &&
        (event.key === "ArrowRight" || event.key === "ArrowLeft" || event.key === "Home" || event.key === "End")
      ) {
        const items = [...rovingGroup.querySelectorAll<HTMLElement>("button:not([disabled])")];
        const idx = items.indexOf(event.target as HTMLElement);
        if (idx >= 0 && items.length > 1) {
          event.preventDefault();
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : (idx + (event.key === "ArrowRight" ? 1 : items.length - 1)) % items.length;
          for (const item of items) item.tabIndex = -1;
          const targetItem = items[next];
          if (targetItem) {
            targetItem.tabIndex = 0;
            targetItem.focus();
          }
          return;
        }
      }
      if (root.current?.querySelector(".diagramFrameExpanded")) return;
      const isGlobalShortcut =
        event.key === "Escape" ||
        event.key === "?" ||
        event.key === "1" ||
        event.key === "2" ||
        event.key === "3" ||
        event.key === "f" ||
        event.key === "F";
      if (!isGlobalShortcut && !event.target.closest('[role="tablist"]')) return;
      if (controller.handleKeyDown(event.key)) event.preventDefault();
    }
    React.useEffect(function setupDiagramPanAndWheelZoom() {
      return root.current ? bindDiagramPanAndWheelZoom(root.current) : undefined;
    }, []);
    function onDoubleClick(event: { target: EventTarget | null }): void {
      if (!(event.target instanceof Element) || !root.current) return;
      if (event.target.closest("button, a, input, select, [role='tab']")) return;
      if (!event.target.closest(".stickyHeader")) return;
      const body = root.current.querySelector<HTMLElement>("[role=tabpanel]:not([hidden])");
      if (!body) return;
      const reduced = root.current.querySelector(".root")?.getAttribute("data-reduced-motion") === "true";
      body.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
    }
    return h(
      "div",
      {
        "data-se-workflow": true,
        style: { height: "100%", minHeight: 0, position: "relative", display: "flex", flexDirection: "column" },
      },
      h("style", null, PANEL_CSS),
      h("div", {
        ref: root,
        style: { flex: "1 1 auto", minHeight: 0, minWidth: 0, display: "flex", flexDirection: "column" },
        onClick: click,
        onDoubleClick,
        onKeyDown: keyDown,
        onInput,
        dangerouslySetInnerHTML: markup,
      }),
      h(
        "div",
        {
          className: "se-feedback",
          "data-visible": feedback ? "true" : "false",
          role: "status",
          "aria-live": "polite",
          "aria-atomic": true,
        },
        feedback ? h("span", { key: feedback.id }, feedback.text) : null
      )
    );
  }
  ctx.effect(() =>
    ctx.slots.inject("conversation.view", () =>
      ctx.slots.register(
        {
          name: "conversation.view",
          id: "software-engineer-workflow",
          order: 20,
          locale: "softwareEngineer",
          label: () => t("workflow", "Workflow"),
        },
        WorkflowView
      )
    )
  );
}
