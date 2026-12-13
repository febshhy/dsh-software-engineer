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

function applyBrowser(ctx, config) {
  const h = React.createElement;
  const en = {
    workflow: 'Workflow',
    copied: 'Command copied. Paste it into chat; replace placeholders before sending.',
    copyFailed: 'Copy failed. Select and copy the command from the Guide.',
    openFailed: 'Could not open this file in the sidebar viewer.',
  };
  const zh = {
    workflow: '工作流',
    copied: '命令已复制。请粘贴到聊天中，发送前替换占位符。',
    copyFailed: '复制失败。请在指南中选择并复制命令。',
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
    const tabPositions = React.useRef(new Map());
    const lastHtmlRef = React.useRef('');
    const [controller, setController] = React.useState(null);
    const [html, setHtml] = React.useState('');
    const [feedback, setFeedback] = React.useState(null);
    const noticeToFeedback = notice => {
      if (!notice || notice.tag === 'None' || notice.tag === 'CopyPending') return null;
      if (notice.tag === 'Copied') return { text: t('copied', 'Command copied. Paste it into chat; replace placeholders before sending.'), id: notice.noticeId };
      if (notice.tag === 'CopyFailed') return { text: t('copyFailed', 'Copy failed. Select and copy the command from the Guide.'), id: notice.noticeId };
      return { text: t('openFailed', 'Could not open this file in the sidebar viewer.'), id: notice.noticeId };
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
          tabPositions.current.set(visibleTab, { top: root.current.querySelector('main')?.scrollTop ?? 0, graphs });
        }
        const active = document.activeElement;
        const history = root.current?.querySelector('.workerHistory');
        if (history) historyOpen.current = history.open;
        focusIdentity.current = root.current?.contains(active)
          ? active.matches('main') ? 'main' : datasetKey(active) : null;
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
      const selected = root.current?.querySelector('[role="tab"][aria-selected="true"]');
      if (focusSelectedTab.current) {
        selected?.focus();
        focusSelectedTab.current = false;
      } else if (focusIdentity.current === 'main') {
        root.current?.querySelector('main')?.focus({ preventScroll: true });
      } else if (focusIdentity.current) {
        [...(root.current?.querySelectorAll('[data-action],[data-focus-key],[data-focus-target]') ?? [])]
          .find(item => datasetKey(item) === focusIdentity.current)?.focus();
      }
      focusIdentity.current = null;
      const body = root.current?.querySelector('main');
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
      h('div', { ref: root, style: { flex: '1 1 auto', minHeight: 0 }, onClick: click, onKeyDown: keyDown,
        dangerouslySetInnerHTML: { __html: html } }),
      h('div', { className: 'se-feedback', 'data-visible': feedback ? 'true' : 'false', role: 'status', 'aria-live': 'polite', 'aria-atomic': true }, feedback ? h('span', { key: feedback.id }, feedback.text) : null));
  }
  ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view', id: 'software-engineer-workflow', order: 20, locale: 'softwareEngineer',
    label: () => t('workflow', 'Workflow'),
  }, WorkflowView)));
}
