// Included by scripts/build-client.mjs inside the lazy ModuleLoader factory.
// React is provided by the Harness module table; no private Client imports.
function createBrowserRpc() {
  const lifetime = new AbortController();
  let afterSnapshot;
  const load = async (sessionId, signal = lifetime.signal) => {
    const signals = [signal, lifetime.signal, AbortSignal.timeout(10000)];
    const response = await fetch(`/api/software-engineer/snapshot?sessionId=${encodeURIComponent(sessionId)}`, {
      credentials: 'same-origin', signal: AbortSignal.any(signals),
    });
    if (!response.ok) {
      const error = new Error(response.status === 404
        ? 'The workflow endpoint is not available. Enable the Software Engineer host plugin in Plugins, then use Retry.'
        : `Workflow connection failed (${response.status}). Use Retry to reconnect.`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  };
  return {
    dispose: () => lifetime.abort(),
    async fetchSnapshot(sessionId, signal) {
      const schedule = afterSnapshot;
      const raw = await load(sessionId, signal);
      if (!signal?.aborted && schedule === afterSnapshot) schedule?.(raw);
      return raw;
    },
    subscribe(sessionId, onEvent, onDrop, fetching) {
      const abort = new AbortController();
      let timer;
      let failures = 0;
      const nextDelay = raw => {
        if (failures === 0) return raw?.stateTag === 'Idle' ? 15000 : 2000;
        const base = Math.min(30000, 2000 * Math.pow(2, failures));
        const jitter = 0.85 + Math.random() * 0.3;
        return Math.round(base * jitter);
      };
      const tick = async () => {
        let raw;
        try {
          raw = await load(sessionId, abort.signal);
          onEvent(raw);
          failures = 0;
        } catch (error) {
          if (!abort.signal.aborted && !lifetime.signal.aborted) {
            failures += 1;
            onDrop();
            if (error && (error.status === 401 || error.status === 403)) return;
          }
        }
        schedule(raw);
      };
      const schedule = raw => {
        if (abort.signal.aborted || lifetime.signal.aborted) return;
        clearTimeout(timer);
        timer = setTimeout(tick, nextDelay(raw));
      };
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

function datasetKey(el) {
  return Object.keys(el.dataset).sort().map(k => `${k}=${el.dataset[k] ?? ''}`).join('&');
}

// Files is local to this session. Only capture user folds outside search;
// opening matching groups temporarily must not change their saved state.
function captureFiles(panel, files, input) {
  if (!files.value.trim()) {
    for (const group of panel.querySelectorAll('details[data-wave-group]')) {
      files.expanded.set(group.dataset.waveGroup, group.open);
    }
  }
  files.value = input.value;
  files.selection = [input.selectionStart, input.selectionEnd, input.selectionDirection];
}

function filterFiles(panel, files) {
  const query = files.value.trim().toLowerCase();
  let matches = 0;
  for (const row of panel.querySelectorAll('.artifactButton')) {
    row.hidden = Boolean(query) && !row.dataset.path.toLowerCase().includes(query)
      && !row.querySelector('.artifactLabel')?.textContent.toLowerCase().includes(query);
    if (!row.hidden) matches++;
  }
  for (const group of panel.querySelectorAll('[data-wave-group]')) {
    group.hidden = !group.querySelector('.artifactButton:not([hidden])');
    group.open = Boolean(query) || (files.expanded.get(group.dataset.waveGroup) ?? true);
  }
  const empty = panel.querySelector('[data-no-matches]');
  if (empty) empty.hidden = matches !== 0;
}

function applyBrowser(ctx, config) {
  const h = React.createElement;
  const en = {
    workflow: 'Workflow',
    copied: 'Example copied to clipboard.',
    copyFailed: 'Copy failed. Select the example text and copy it manually.',
    openFailed: 'Could not open this file in the sidebar viewer.',
  };
  const zh = {
    workflow: '工作流',
    copied: '示例已复制到剪贴板。',
    copyFailed: '复制失败。请选中示例文本并手动复制。',
    openFailed: '无法在侧栏查看器中打开此文件。',
  };
  ctx.effect(() => ctx.locale.register('softwareEngineer', { en: { ...en, ...VIEW_MESSAGES.en }, zh: { ...zh, ...VIEW_MESSAGES.zh } }));
  const translate = ctx.locale.bind('softwareEngineer');
  const t = (key, fallback) => translate(key) || fallback;
  function WorkflowView({ sessionId }) {
    const instanceId = React.useId();
    const root = React.useRef(null);
    const focusIdentity = React.useRef(null);
    const focusSelectedTab = React.useRef(false);
    const historyOpen = React.useRef(false);
    const files = React.useRef(null);
    const tabPositions = React.useRef(new Map());
    const lastHtmlRef = React.useRef('');
    const [controller, setController] = React.useState(null);
    const [html, setHtml] = React.useState('');
    // React compares the innerHTML prop by identity. Notice-only updates must
    // not replace the open dialog, file input, or focused graph nodes.
    const markup = React.useMemo(() => ({ __html: html }), [html]);
    const [feedback, setFeedback] = React.useState(null);
    const noticeToFeedback = notice => {
      if (!notice || notice.tag === 'None' || notice.tag === 'CopyPending') return null;
      const key = notice.tag === 'Copied' ? 'copied' : notice.tag === 'CopyFailed' ? 'copyFailed' : 'openFailed';
      return { text: t(key, en[key]), id: notice.noticeId };
    };
    React.useEffect(() => {
      let alive = true;
      let focusFrame;
      lastHtmlRef.current = '';
      const rpc = createBrowserRpc();
      const c = createUiController(sessionId, {
        rpc,
        sidebarRight: {
          openResource: address => {
            try { ctx.sidebarRight.openResource(address); }
            catch { if (alive) c.dispatch({ tag: 'OpenResourceFailed', noticeId: `open-err-${performance.now()}` }); }
          },
        },
        copyText: text => navigator.clipboard.writeText(text),
        focusTarget: target => {
          cancelAnimationFrame(focusFrame);
          focusFrame = requestAnimationFrame(() => {
            if (alive && root.current?.getClientRects().length) root.current.querySelector(`[data-focus-target="${target}"]`)?.focus();
          });
        },
      }, { copyNoticeDurationMs: 5000, ...config, initialVisibility: document.hidden ? 'Hidden-Preserved' : 'Foreground' });
      setController(c);
      const initialHtml = renderOperatorPanelHtml({ ...c.getViewModel(), copyAnnouncement: null }, t, instanceId);
      lastHtmlRef.current = initialHtml;
      setHtml(initialHtml);
      tabPositions.current.clear();
      historyOpen.current = false;
      files.current = { value: '', selection: null, expanded: new Map() };
      focusIdentity.current = null;
      focusSelectedTab.current = false;
      setFeedback(null);
      const render = vm => {
        setFeedback(noticeToFeedback(vm.notice));
        const nextHtml = renderOperatorPanelHtml({ ...vm, copyAnnouncement: null }, t, instanceId);
        if (nextHtml === lastHtmlRef.current) return;
        lastHtmlRef.current = nextHtml;
        const visibleTab = root.current?.querySelector('[role="tab"][aria-selected="true"]')?.dataset.tab;
        focusSelectedTab.current = Boolean(visibleTab && visibleTab !== vm.activeTab);
        if (visibleTab) {
          const graphs = new Map();
          for (const el of root.current.querySelectorAll('[data-scroll-key]')) {
            graphs.set(el.dataset.scrollKey, el.scrollLeft);
          }
          tabPositions.current.set(visibleTab, { top: root.current.querySelector('[role=tabpanel]:not([hidden])')?.scrollTop ?? 0, graphs });
        }
        const active = document.activeElement;
        const history = root.current?.querySelector('.workerHistory');
        if (history) historyOpen.current = history.open;
        const input = root.current?.querySelector('input[data-file-filter]');
        if (input) captureFiles(root.current, files.current, input);
        focusIdentity.current = root.current?.contains(active)
          ? active.matches('[role=tabpanel]') ? 'main' : datasetKey(active) : null;
        setHtml(nextHtml);
      };
      const off = c.subscribeViewModel(render);
      const offLocale = ctx.locale.subscribe(() => render(c.getViewModel()));
      const syncVisibility = () => c.dispatch({ tag: 'PanelVisibilityChanged', visibility: document.hidden ? 'Hidden-Preserved' : 'Foreground' });
      document.addEventListener('visibilitychange', syncVisibility);
      return () => {
        alive = false;
        document.removeEventListener('visibilitychange', syncVisibility);
        cancelAnimationFrame(focusFrame);
        offLocale(); off(); c.dispose(); rpc.dispose();
      };
    }, [sessionId]);
    React.useEffect(() => {
      if (!controller || !root.current || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(entries => {
        const width = entries[0]?.contentRect?.width;
        if (typeof width === 'number' && width > 0) controller.dispatch({ tag: 'PaneResized', width });
      });
      observer.observe(root.current);
      return () => observer.disconnect();
    }, [controller]);
    React.useEffect(() => {
      if (!controller || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      const sync = () => controller.dispatch({ tag: 'ReducedMotionChanged', reducedMotion: mq.matches });
      sync();
      const lifetime = new AbortController();
      mq.addEventListener?.('change', sync, { signal: lifetime.signal });
      return () => lifetime.abort();
    }, [controller]);
    React.useLayoutEffect(() => {
      const dialog = root.current?.querySelector('dialog');
      const lifetime = new AbortController();
      if (dialog) {
        dialog.showModal();
        dialog.addEventListener('cancel', event => {
          event.preventDefault();
          controller?.handleAction('close-guide');
        }, { signal: lifetime.signal });
      }
      const history = root.current?.querySelector('.workerHistory');
      if (history) history.open = historyOpen.current;
      const input = root.current?.querySelector('input[data-file-filter]');
      if (input) {
        input.value = files.current.value;
        if (files.current.selection) input.setSelectionRange(...files.current.selection);
        filterFiles(root.current, files.current);
      }
      const selected = root.current?.querySelector('[role="tab"][aria-selected="true"]');
      if (focusSelectedTab.current) {
        selected?.focus();
        focusSelectedTab.current = false;
      } else if (focusIdentity.current === 'main') {
        root.current?.querySelector('[role=tabpanel]:not([hidden])')?.focus({ preventScroll: true });
      } else if (focusIdentity.current) {
        [...(root.current?.querySelectorAll('[data-action],[data-focus-key],[data-focus-target],input[data-file-filter]') ?? [])]
          .find(item => datasetKey(item) === focusIdentity.current)?.focus();
      }
      focusIdentity.current = null;
      const body = root.current?.querySelector('[role=tabpanel]:not([hidden])');
      const position = tabPositions.current.get(selected?.dataset.tab);
      if (body) body.scrollTop = position?.top ?? 0;
      if (position && root.current) {
        for (const el of root.current.querySelectorAll('[data-scroll-key]')) {
          const saved = position.graphs.get(el.dataset.scrollKey);
          if (typeof saved === 'number') el.scrollLeft = saved;
        }
      }
      return () => { lifetime.abort(); if (dialog?.open) dialog.close(); };
    }, [html, controller]);
    React.useLayoutEffect(() => {
      const status = root.current?.querySelector('[data-copy-feedback]');
      if (status) status.textContent = feedback?.text ?? '';
    }, [feedback, html]);
    const onInput = event => {
      if (!event.target.matches('input[data-file-filter]')) return;
      captureFiles(event.currentTarget, files.current, event.target);
      filterFiles(event.currentTarget, files.current);
    };
    const click = event => {
      const target = event.target.closest('[data-action]');
      if (!target || !root.current?.contains(target) || target.tagName === 'SELECT' || target.disabled) return;
      controller?.handleAction(target.dataset.action, target.dataset);
    };
    const keyDown = event => {
      if (!controller) return;
      if (event.target.closest('input,textarea,select')) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
      if (event.target.closest('[role="tablist"]') && event.key.length === 1) {
        const tabs = [...root.current.querySelectorAll('[role="tab"]')];
        const start = tabs.indexOf(event.target.closest('[role="tab"]'));
        const ordered = [...tabs.slice(start + 1), ...tabs.slice(0, start + 1)];
        const match = ordered.find(item => item.textContent.toLowerCase().startsWith(event.key.toLowerCase()));
        if (match) { event.preventDefault(); controller.handleAction('select-tab', match.dataset); return; }
      }
      if (event.key !== 'Escape' && event.key !== '?' && !event.target.closest('[role="tablist"]')) return;
      if (controller.handleKeyDown(event.key)) event.preventDefault();
    };
    return h('div', { 'data-se-workflow': true, style: { height: '100%', minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' } },
      h('style', null, PANEL_CSS),
      h('div', { ref: root, style: { flex: '1 1 auto', minHeight: 0, minWidth: 0 }, onClick: click, onKeyDown: keyDown, onInput,
        dangerouslySetInnerHTML: markup }),
      h('div', { className: 'se-feedback', 'data-visible': feedback ? 'true' : 'false', role: 'status', 'aria-live': 'polite', 'aria-atomic': true }, feedback ? h('span', { key: feedback.id }, feedback.text) : null));
  }
  ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view', id: 'software-engineer-workflow', order: 20, locale: 'softwareEngineer',
    label: () => t('workflow', 'Workflow'),
  }, WorkflowView)));
}
