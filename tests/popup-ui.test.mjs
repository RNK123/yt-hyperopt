import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { readPopupSource } from '../src/popup/files.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const POPUP_HTML_PATH = path.join(ROOT, 'extension/popup.html');
const CONFIG_SHARED_PATH = path.join(ROOT, 'dist/firefox-extension/config-shared.js');
const POPUP_SRC = readPopupSource(ROOT);
const POPUP_HTML = fs.readFileSync(POPUP_HTML_PATH, 'utf8');

const flushMicrotasks = async (turns = 3) => {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
};

function createFakeTimers() {
  let nextId = 1;
  let now = 0;
  const tasks = new Map();

  return {
    setTimeout(fn, delay = 0) {
      const id = nextId++;
      tasks.set(id, { fn, runAt: now + Number(delay), interval: null });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    setInterval(fn, delay = 0) {
      const id = nextId++;
      const period = Math.max(1, Number(delay) || 1);
      tasks.set(id, { fn, runAt: now + period, interval: period });
      return id;
    },
    clearInterval(id) {
      tasks.delete(id);
    },
    advance(ms) {
      now += ms;
      while (true) {
        let nextEntry = null;
        for (const [id, task] of tasks) {
          if (task.runAt <= now && (!nextEntry || task.runAt < nextEntry.task.runAt)) {
            nextEntry = { id, task };
          }
        }
        if (!nextEntry) break;
        const { id, task } = nextEntry;
        if (task.interval !== null) {
          task.runAt += task.interval;
        } else {
          tasks.delete(id);
        }
        task.fn();
      }
    },
    pendingCount() {
      return tasks.size;
    },
    intervalCount() {
      let count = 0;
      for (const task of tasks.values()) {
        if (task.interval !== null) count += 1;
      }
      return count;
    },
  };
}

function createMockElement(tagName, id = '') {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();

  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id,
    type: '',
    value: '',
    textContent: '',
    checked: false,
    disabled: false,
    open: false,
    focused: false,
    children: [],
    parentNode: null,
    get className() {
      return [...classes].join(' ');
    },
    set className(val) {
      classes.clear();
      for (const part of String(val || '').split(/\s+/)) {
        if (part) classes.add(part);
      }
    },
    classList: {
      add(...names) {
        for (const n of names) if (n) classes.add(n);
      },
      remove(...names) {
        for (const n of names) classes.delete(n);
      },
      contains(name) {
        return classes.has(name);
      },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === 'open') el.open = true;
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    hasAttribute(k) {
      return attrs.has(k);
    },
    appendChild(child) {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      let prevented = false;
      const ev = {
        type,
        target: el,
        preventDefault() {
          prevented = true;
        },
        ...event,
      };
      for (const fn of listeners.get(type) || []) {
        fn(ev);
      }
      return { prevented };
    },
    focus() {
      el.focused = true;
    },
    queryAll(predicate, out = []) {
      for (const child of el.children) {
        if (predicate(child)) out.push(child);
        child.queryAll(predicate, out);
      }
      return out;
    },
  };

  return el;
}

function makeSampleStats(overrides = {}) {
  return {
    domNodes: 1850,
    jsHeapMB: 142,
    spaNavCount: 4,
    getWatchHits: 3,
    browseHits: 2,
    fastNavClicks: 5,
    commentsHits: 1,
    commentsPrefetched: 2,
    sponsorsSkipped: 3,
    sponsorSecondsSaved: 145,
    playerShieldPatched: 2,
    playerShieldRecoveries: 1,
    playerShieldToastsHidden: 0,
    fbEnabled: true,
    fbBrightnessPct: 55,
    ytcfgFlagsPatched: 19,
    schedulerJobsPromoted: 7,
    apiCacheHits: 6,
    telemetrySilenced: 28,
    liveChatPruned: 12,
    mseSecondsFreed: 45,
    ...overrides,
  };
}

function createPopupHarness({
  namespace = 'browser',
  tab = { id: 101, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
  storedConfig = {},
  snapshot = null,
  onSendMessage = null,
  tabsQueryError = null,
  storageGetError = null,
  storageSetError = null,
  withSharedConfig = false,
} = {}) {
  const timers = createFakeTimers();
  const els = new Map();
  const reg = (id, tag = 'div', init = {}) => {
    const el = createMockElement(tag, id);
    if (init.classes) el.className = init.classes;
    if (init.textContent !== undefined) el.textContent = init.textContent;
    if (init.value !== undefined) el.value = init.value;
    if (init.attrs) {
      for (const [k, v] of Object.entries(init.attrs)) el.setAttribute(k, v);
    }
    els.set(id, el);
    return el;
  };

  reg('toggle-enabled', 'input');
  reg('status-pill', 'span', { classes: 'status-pill is-inactive' });
  reg('status-text', 'span', { textContent: 'Chargement…' });

  reg('tab-essential', 'button', { attrs: { 'data-tab': 'essential', 'aria-selected': 'true' }, textContent: 'Essentiel' });
  reg('tab-advanced', 'button', { attrs: { 'data-tab': 'advanced', 'aria-selected': 'false' }, textContent: 'Avancé' });
  reg('panel-essential', 'section');
  reg('panel-advanced', 'section', { classes: 'hidden' });

  reg('main-content', 'main');
  reg('inactive-banner', 'div', { classes: 'banner hidden' });
  reg('kpi-strip', 'div', { classes: 'kpi-strip hidden' });
  reg('kpi-mem-val', 'span', { textContent: '—' });
  reg('kpi-mem-sub', 'span', { textContent: 'Mémoire / DOM' });
  reg('kpi-sb-val', 'span', { textContent: '0' });
  reg('kpi-sb-sub', 'span', { textContent: 'Sponsors sautés' });
  reg('kpi-boost-val', 'span', { textContent: '0' });
  reg('kpi-boost-sub', 'span', { textContent: 'Accélérations' });

  reg('essential-list', 'div');
  reg('sb-categories', 'div', { classes: 'subcard subcard-sb is-collapsed' });
  reg('sb-categories-grid', 'div', { classes: 'sb-categories-grid' });
  reg('sb-cat-hint', 'span', { textContent: 'Min. 1 active' });
  reg('fb-sliders', 'div', { classes: 'subcard' });
  reg('fb-bright', 'input', { value: '55' });
  reg('fb-bright-val', 'span', { textContent: '55%' });
  reg('fb-contrast', 'input', { value: '100' });
  reg('fb-contrast-val', 'span', { textContent: '100%' });

  reg('codec-select', 'select', { value: 'auto' });
  reg('advanced-groups', 'div');
  reg('stats-box', 'pre', { textContent: 'Ouvrez un onglet YouTube…' });
  reg('btn-reset', 'button', { textContent: 'Réinitialiser les réglages par défaut' });
  reg('btn-purge', 'button', { textContent: 'Purger RAM' });
  reg('btn-reload', 'button', { textContent: 'Recharger propre' });

  let storageState = storedConfig ? { ...storedConfig } : null;
  const storageWrites = [];
  const sentMessages = [];
  const storageOnChangedListeners = new Set();
  let windowClosed = false;
  const winListeners = new Map();

  let currentSnap = snapshot;

  const api = {
    tabs: {
      query: async () => {
        if (tabsQueryError) throw tabsQueryError;
        return tab ? [tab] : [];
      },
      sendMessage: async (tabId, msg) => {
        sentMessages.push({ tabId, ...msg });
        if (onSendMessage) return onSendMessage(tabId, msg);
        if (msg.type === 'GET_SNAPSHOT') return currentSnap;
        if (msg.type === 'UPDATE_CONFIG') {
          if (currentSnap) {
            currentSnap = {
              stats: { ...currentSnap.stats },
              config: { ...(currentSnap.config || {}), ...(msg.payload || {}) },
            };
          }
          return currentSnap;
        }
        if (msg.type === 'PURGE_NOW') return currentSnap;
        return null;
      },
    },
    storage: {
      local: {
        get: async () => {
          if (storageGetError) throw storageGetError;
          return storageState ? { ytHyperOptConfig: { ...storageState } } : {};
        },
        set: async (obj) => {
          if (storageSetError) throw storageSetError;
          if (obj && obj.ytHyperOptConfig) {
            storageState = { ...obj.ytHyperOptConfig };
            storageWrites.push({ ...obj.ytHyperOptConfig });
          }
        },
      },
      onChanged: {
        addListener(fn) {
          storageOnChangedListeners.add(fn);
        },
        removeListener(fn) {
          storageOnChangedListeners.delete(fn);
        },
      },
    },
  };

  const doc = {
    getElementById: (id) => {
      if (els.has(id)) return els.get(id);
      for (const root of [els.get('essential-list'), els.get('advanced-groups'), els.get('sb-categories-grid')]) {
        const found = root?.queryAll((n) => n.id === id)[0];
        if (found) return found;
      }
      return null;
    },
    createElement: (tag) => createMockElement(tag),
  };

  const win = {
    close() {
      windowClosed = true;
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatch(type, ev = {}) {
      for (const fn of winListeners.get(type) || []) fn({ type, ...ev });
    },
  };

  const ctx = {
    URL,
    document: doc,
    window: win,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    console,
  };
  ctx[namespace] = api;
  ctx.globalThis = ctx;

  const vmCtx = vm.createContext(ctx);
  if (withSharedConfig && fs.existsSync(CONFIG_SHARED_PATH)) {
    vm.runInContext(fs.readFileSync(CONFIG_SHARED_PATH, 'utf8'), vmCtx);
  }
  vm.runInContext(POPUP_SRC, vmCtx);

  function findCheckboxByKey(key) {
    if (key === 'enabled') return els.get('toggle-enabled');
    const all = [
      ...els.get('essential-list').queryAll((n) => n.tagName === 'INPUT' && n.type === 'checkbox'),
      ...els.get('advanced-groups').queryAll((n) => n.tagName === 'INPUT' && n.type === 'checkbox'),
    ];
    return all.find((cb) => cb.getAttribute('data-key') === key) || null;
  }

  return {
    els,
    doc,
    timers,
    win,
    sentMessages,
    storageWrites,
    getStorage: () => storageState,
    isWindowClosed: () => windowClosed,
    findCheckboxByKey,
    setSnapshot: (s) => {
      currentSnap = s;
    },
    triggerStorageChanged(changes, areaName = 'local') {
      for (const fn of storageOnChangedListeners) fn(changes, areaName);
    },
    storageOnChangedListenerCount: () => storageOnChangedListeners.size,
  };
}

test('popup static hygiene and HTML/JS DOM contract coherence', () => {
  const forbidden = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\s*\(|new\s+Function)\b/;
  assert.equal(forbidden.test(POPUP_SRC), false, 'Forbidden DOM/eval sink found in extension/popup.js');
  assert.equal(forbidden.test(POPUP_HTML), false, 'Forbidden DOM/eval sink found in extension/popup.html');

  // Every getElementById in popup.js must exist in popup.html
  const idMatches = [...POPUP_SRC.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  assert.ok(idMatches.length >= 20);
  for (const id of new Set(idMatches)) {
    assert.ok(
      POPUP_HTML.includes(`id="${id}"`),
      `DOM ID #${id} referenced in popup.js is missing from popup.html`
    );
  }
});

test('init on active YouTube tab renders KPIs (with and without jsHeapMB), stats, status pill, and enabled actions', async () => {
  const snap = {
    stats: makeSampleStats(),
    config: { ...DEFAULT_CONFIG },
  };
  const h = createPopupHarness({ snapshot: snap });
  await flushMicrotasks();

  assert.equal(h.els.get('inactive-banner').classList.contains('hidden'), true);
  assert.equal(h.els.get('kpi-strip').classList.contains('hidden'), false);
  assert.equal(h.els.get('status-pill').classList.contains('is-active'), true);
  assert.equal(h.els.get('status-pill').classList.contains('is-paused'), false);
  assert.equal(h.els.get('status-pill').classList.contains('is-inactive'), false);
  assert.equal(h.els.get('status-text').textContent, 'Actif');
  assert.equal(h.els.get('main-content').classList.contains('is-disabled'), false);
  assert.equal(h.els.get('btn-purge').disabled, false);
  assert.equal(h.els.get('btn-reload').disabled, false);

  // KPIs with jsHeapMB present
  assert.equal(h.els.get('kpi-mem-val').textContent, '142 Mo');
  assert.equal(h.els.get('kpi-mem-sub').textContent, '1850 nœuds');
  assert.equal(h.els.get('kpi-sb-val').textContent, '3 sauts');
  assert.equal(h.els.get('kpi-sb-sub').textContent, '2m 25s gagnées');
  assert.equal(h.els.get('kpi-boost-val').textContent, '11 boosts'); // 3+2+5+1
  assert.equal(h.els.get('kpi-boost-sub').textContent, '2 protégés');
  assert.ok(h.els.get('stats-box').textContent.includes('DOM: 1850 nœuds | Heap: 142 Mo'));

  // Without jsHeapMB (Firefox) and 0 sponsors saved
  const hFirefox = createPopupHarness({
    snapshot: {
      stats: makeSampleStats({
        jsHeapMB: null,
        domNodes: 940,
        sponsorsSkipped: 0,
        sponsorSecondsSaved: 0,
        playerShieldPatched: 0,
      }),
      config: { ...DEFAULT_CONFIG, sponsorBlock: true, proactiveAdShield: true },
    },
  });
  await flushMicrotasks();
  assert.equal(hFirefox.els.get('kpi-mem-val').textContent, '940');
  assert.equal(hFirefox.els.get('kpi-mem-sub').textContent, 'nœuds DOM');
  assert.equal(hFirefox.els.get('kpi-sb-val').textContent, '0 sauts');
  assert.equal(hFirefox.els.get('kpi-sb-sub').textContent, 'SponsorBlock actif');
  assert.equal(hFirefox.els.get('kpi-boost-sub').textContent, 'Bouclier actif');

  // Duration formatting (hours, exact minutes, singular skip) and SponsorBlock off
  const hHour = createPopupHarness({
    snapshot: {
      stats: makeSampleStats({ sponsorsSkipped: 1, sponsorSecondsSaved: 3725, playerShieldPatched: 1 }),
      config: { ...DEFAULT_CONFIG },
    },
  });
  await flushMicrotasks();
  assert.equal(hHour.els.get('kpi-sb-val').textContent, '1 saut');
  assert.equal(hHour.els.get('kpi-sb-sub').textContent, '1h 2m gagnées');
  assert.equal(hHour.els.get('kpi-boost-sub').textContent, '1 protégé');

  const hSbOff = createPopupHarness({
    snapshot: {
      stats: makeSampleStats({ sponsorsSkipped: 0, sponsorSecondsSaved: 0, playerShieldPatched: 0 }),
      config: { ...DEFAULT_CONFIG, sponsorBlock: false, proactiveAdShield: false },
    },
  });
  await flushMicrotasks();
  assert.equal(hSbOff.els.get('kpi-sb-sub').textContent, 'SponsorBlock off');
  assert.equal(hSbOff.els.get('kpi-boost-sub').textContent, 'Accélérations');

  // Singular / zero boost label formatting
  const hZeroBoost = createPopupHarness({
    snapshot: {
      stats: makeSampleStats({ getWatchHits: 0, browseHits: 0, fastNavClicks: 0, commentsHits: 0 }),
      config: { ...DEFAULT_CONFIG },
    },
  });
  await flushMicrotasks();
  assert.equal(hZeroBoost.els.get('kpi-boost-val').textContent, '0 boost');

  const hOneBoost = createPopupHarness({
    snapshot: {
      stats: makeSampleStats({ getWatchHits: 1, browseHits: 0, fastNavClicks: 0, commentsHits: 0 }),
      config: { ...DEFAULT_CONFIG },
    },
  });
  await flushMicrotasks();
  assert.equal(hOneBoost.els.get('kpi-boost-val').textContent, '1 boost');
});

test('init off YouTube hides KPI strip, shows banner, disables footer actions, hydrates storage, and blocks spoofed URLs', async () => {
  const h = createPopupHarness({
    tab: { id: 5, url: 'https://developer.mozilla.org/fr/' },
    storedConfig: {
      enabled: true,
      flashbangDefender: false,
      flashbangBrightness: 38,
      flashbangContrast: 118,
      codecPolicy: 'blockAV1',
      autoDiscardBackgroundTabs: true,
    },
  });
  await flushMicrotasks();

  assert.equal(h.sentMessages.length, 0);
  assert.equal(h.els.get('inactive-banner').classList.contains('hidden'), false);
  assert.equal(h.els.get('kpi-strip').classList.contains('hidden'), true);
  assert.equal(h.els.get('status-pill').classList.contains('is-inactive'), true);
  assert.equal(h.els.get('status-text').textContent, 'Hors YouTube');
  assert.equal(h.els.get('btn-purge').disabled, true);
  assert.equal(h.els.get('btn-reload').disabled, true);
  assert.equal(h.els.get('fb-bright').value, '38');
  assert.equal(h.els.get('fb-bright-val').textContent, '38%');
  assert.equal(h.els.get('fb-contrast').value, '118');
  assert.equal(h.els.get('fb-contrast-val').textContent, '118%');
  assert.equal(h.els.get('codec-select').value, 'blockAV1');
  assert.equal(h.els.get('fb-sliders').classList.contains('is-collapsed'), true);
  assert.equal(h.findCheckboxByKey('autoDiscardBackgroundTabs').checked, true);

  // Spoofed URL & non-HTTPS YouTube URL must never send messages
  for (const badUrl of ['https://evil.test/?next=www.youtube.com', 'http://www.youtube.com/watch?v=1']) {
    const hBad = createPopupHarness({ tab: { id: 9, url: badUrl } });
    await flushMicrotasks();
    assert.equal(hBad.sentMessages.length, 0, `Should reject URL: ${badUrl}`);
  }

  // Mobile YouTube HTTPS is supported
  const hMobile = createPopupHarness({
    tab: { id: 10, url: 'https://m.youtube.com/watch?v=abc' },
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG } },
  });
  await flushMicrotasks();
  assert.equal(hMobile.sentMessages[0].type, 'GET_SNAPSHOT');
  assert.equal(hMobile.els.get('status-pill').classList.contains('is-active'), true);
});

test('tab switching works via click and keyboard arrows/Home/End', async () => {
  const h = createPopupHarness({
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG } },
  });
  await flushMicrotasks();

  const tabEss = h.els.get('tab-essential');
  const tabAdv = h.els.get('tab-advanced');
  const panelEss = h.els.get('panel-essential');
  const panelAdv = h.els.get('panel-advanced');

  assert.equal(tabEss.getAttribute('aria-selected'), 'true');
  assert.equal(tabAdv.getAttribute('aria-selected'), 'false');
  assert.equal(panelEss.classList.contains('hidden'), false);
  assert.equal(panelAdv.classList.contains('hidden'), true);

  // Click Advanced tab (resets scrollTop)
  h.els.get('main-content').scrollTop = 180;
  tabAdv.dispatch('click');
  assert.equal(h.els.get('main-content').scrollTop, 0);
  assert.equal(tabEss.getAttribute('aria-selected'), 'false');
  assert.equal(tabAdv.getAttribute('aria-selected'), 'true');
  assert.equal(panelEss.classList.contains('hidden'), true);
  assert.equal(panelAdv.classList.contains('hidden'), false);

  // ArrowLeft switches back to Essential and moves focus
  tabEss.focused = false;
  const leftRes = tabAdv.dispatch('keydown', { key: 'ArrowLeft' });
  assert.equal(leftRes.prevented, true);
  assert.equal(tabEss.getAttribute('aria-selected'), 'true');
  assert.equal(panelEss.classList.contains('hidden'), false);
  assert.equal(tabEss.focused, true);

  // ArrowRight switches to Advanced
  tabAdv.focused = false;
  const rightRes = tabEss.dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(rightRes.prevented, true);
  assert.equal(tabAdv.getAttribute('aria-selected'), 'true');
  assert.equal(panelAdv.classList.contains('hidden'), false);
  assert.equal(tabAdv.focused, true);

  // Home / End
  tabAdv.dispatch('keydown', { key: 'Home' });
  assert.equal(tabEss.getAttribute('aria-selected'), 'true');
  tabEss.dispatch('keydown', { key: 'End' });
  assert.equal(tabAdv.getAttribute('aria-selected'), 'true');
});

test('master switch toggles #main-content.is-disabled and #status-pill.is-paused', async () => {
  const h = createPopupHarness({
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG } },
  });
  await flushMicrotasks();

  const master = h.els.get('toggle-enabled');
  assert.equal(master.checked, true);
  assert.equal(h.els.get('main-content').classList.contains('is-disabled'), false);

  master.checked = false;
  master.dispatch('change');
  await flushMicrotasks();

  assert.equal(h.els.get('main-content').classList.contains('is-disabled'), true);
  assert.equal(h.els.get('status-pill').classList.contains('is-paused'), true);
  assert.equal(h.els.get('status-pill').classList.contains('is-active'), false);
  assert.equal(h.els.get('status-text').textContent, 'En pause');
  assert.equal(h.getStorage().enabled, false);
  assert.ok(h.sentMessages.some((m) => m.type === 'UPDATE_CONFIG' && m.payload.enabled === false));

  master.checked = true;
  master.dispatch('change');
  await flushMicrotasks();

  assert.equal(h.els.get('main-content').classList.contains('is-disabled'), false);
  assert.equal(h.els.get('status-pill').classList.contains('is-active'), true);
  assert.equal(h.els.get('status-text').textContent, 'Actif');
});

test('all 21 active boolean toggles are rendered (5 unused options removed), wired, and update advanced group counters dynamically', async () => {
  const h = createPopupHarness({
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG } },
  });
  await flushMicrotasks();

  const expected21Keys = [
    'enabled',
    // Essential (4)
    'proactiveAdShield',
    'sponsorBlock',
    'flashbangDefender',
    'cleanMenus',
    // Advanced: Vitesse & Navigation (5)
    'warpWatchPrefetch',
    'warpBrowsePrefetch',
    'instantWatchPaint',
    'fastFullscreen',
    'trimWatchPayload',
    // Advanced: Interface & Effets (5)
    'disableAmbientMode',
    'reduceBlurFilters',
    'disableHeavyTransitions',
    'disableRipples',
    'disableLottieAnimations',
    // Advanced: Mémoire & Lecteur (4)
    'offloadOffscreenImages',
    'pruneLiveChat',
    'trimMediaBuffer',
    'smartSpaHeapReset',
    // Advanced: Confidentialité & Onglets (2)
    'silenceTelemetry',
    'autoDiscardBackgroundTabs',
  ];

  // Unused/deprecated v12 options must not clutter the popup menu
  for (const removedKey of [
    'fastPointerNavigation',
    'warpCommentsPrefetch',
    'warpHydrationBoost',
    'apiResponseCache',
    'speculativePrefetch',
  ]) {
    assert.equal(h.findCheckboxByKey(removedKey), null, `Unused option ${removedKey} must not be rendered in popup`);
  }

  // Check structure of essential list & advanced groups
  const essentialCards = h.els.get('essential-list').children;
  assert.equal(essentialCards.length, 4);
  assert.deepEqual(
    essentialCards.map((c) => c.queryAll((n) => n.tagName === 'INPUT')[0].getAttribute('data-key')),
    ['proactiveAdShield', 'sponsorBlock', 'flashbangDefender', 'cleanMenus']
  );

  const advDetails = h.els.get('advanced-groups').children;
  assert.equal(advDetails.length, 4);
  assert.equal(advDetails[0].open, true, 'Vitesse & Navigation must be open by default');
  assert.equal(advDetails[1].open, false);
  assert.equal(advDetails[2].open, false);
  assert.equal(advDetails[3].open, false);
  for (const d of advDetails) {
    assert.equal(d.getAttribute('name'), 'adv-accordion');
  }

  const getGroupCounts = () =>
    advDetails.map((d) => d.queryAll((n) => n.classList.contains('adv-count'))[0].textContent);

  // Initial defaults: speed=5/5, ui=5/5, memory=4/4, privacy=1/2
  assert.deepEqual(getGroupCounts(), ['5/5', '5/5', '4/4', '1/2']);

  // Verify every single one of the 21 toggles exists, matches DEFAULT_CONFIG, and persists on change
  for (const key of expected21Keys) {
    const cb = h.findCheckboxByKey(key);
    assert.ok(cb, `Missing checkbox for ${key}`);
    assert.equal(cb.checked, DEFAULT_CONFIG[key], `Default mismatch for ${key}`);

    const nextVal = !cb.checked;
    cb.checked = nextVal;
    cb.dispatch('change');
    await flushMicrotasks();

    assert.equal(h.getStorage()[key], nextVal, `Storage did not persist ${key}=${nextVal}`);
    const sent = h.sentMessages.filter((m) => m.type === 'UPDATE_CONFIG' && key in m.payload).at(-1);
    assert.equal(sent.payload[key], nextVal, `UPDATE_CONFIG missing ${key}=${nextVal}`);
  }

  // After inverting every toggle, counts invert cleanly: 0/5, 0/5, 0/4, 1/2
  assert.deepEqual(getGroupCounts(), ['0/5', '0/5', '0/4', '1/2']);
  assert.equal(advDetails[0].queryAll((n) => n.classList.contains('adv-count'))[0].classList.contains('is-zero'), true);
  assert.equal(advDetails[3].queryAll((n) => n.classList.contains('adv-count'))[0].classList.contains('is-zero'), false);
});

test('FlashBang toggle collapses/expands #fb-sliders and sliders debounce 120ms + flush on change and pagehide', async () => {
  const h = createPopupHarness({
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG } },
  });
  await flushMicrotasks();

  const fbToggle = h.findCheckboxByKey('flashbangDefender');
  const fbSliders = h.els.get('fb-sliders');
  assert.equal(fbSliders.classList.contains('is-collapsed'), false);

  fbToggle.checked = false;
  fbToggle.dispatch('change');
  assert.equal(fbSliders.classList.contains('is-collapsed'), true);

  fbToggle.checked = true;
  fbToggle.dispatch('change');
  assert.equal(fbSliders.classList.contains('is-collapsed'), false);
  await flushMicrotasks();

  // Debounce test on brightness slider
  const bright = h.els.get('fb-bright');
  const brightVal = h.els.get('fb-bright-val');
  const updatesBefore = h.sentMessages.filter((m) => m.type === 'UPDATE_CONFIG').length;

  bright.value = '48';
  bright.dispatch('input');
  assert.equal(brightVal.textContent, '48%');

  h.timers.advance(80);
  bright.value = '42';
  bright.dispatch('input');
  assert.equal(brightVal.textContent, '42%');
  await flushMicrotasks();
  assert.equal(h.sentMessages.filter((m) => m.type === 'UPDATE_CONFIG').length, updatesBefore);

  h.timers.advance(120);
  await flushMicrotasks();
  const brightUpdates = h.sentMessages.filter((m) => m.type === 'UPDATE_CONFIG' && 'flashbangBrightness' in m.payload);
  assert.equal(brightUpdates.length, 1);
  assert.equal(brightUpdates[0].payload.flashbangBrightness, 42);

  // pagehide flushes pending contrast slider immediately without duplicate send after 120ms
  const contrast = h.els.get('fb-contrast');
  const contrastVal = h.els.get('fb-contrast-val');
  contrast.value = '116';
  contrast.dispatch('input');
  assert.equal(contrastVal.textContent, '116%');

  h.win.dispatch('pagehide');
  await flushMicrotasks();
  h.timers.advance(200);
  await flushMicrotasks();

  const contrastUpdates = h.sentMessages.filter((m) => m.type === 'UPDATE_CONFIG' && 'flashbangContrast' in m.payload);
  assert.equal(contrastUpdates.length, 1);
  assert.equal(contrastUpdates[0].payload.flashbangContrast, 116);

  // change event flushes immediately without waiting 120ms
  bright.value = '60';
  bright.dispatch('input');
  bright.dispatch('change');
  await flushMicrotasks();
  h.timers.advance(200);
  await flushMicrotasks();
  const brightAfterChange = h.sentMessages.filter((m) => m.type === 'UPDATE_CONFIG' && 'flashbangBrightness' in m.payload);
  assert.equal(brightAfterChange.length, 2);
  assert.equal(brightAfterChange[1].payload.flashbangBrightness, 60);
});

test('footer actions (#btn-purge feedback + snapshot refresh, #btn-reload closes window) and #btn-reset + #codec-select', async () => {
  const h = createPopupHarness({
    snapshot: { stats: makeSampleStats({ domNodes: 3000, jsHeapMB: 210 }), config: { ...DEFAULT_CONFIG } },
    onSendMessage: (_tabId, msg) => {
      if (msg.type === 'GET_SNAPSHOT') {
        return { stats: makeSampleStats({ domNodes: 3000, jsHeapMB: 210 }), config: { ...DEFAULT_CONFIG } };
      }
      if (msg.type === 'PURGE_NOW') {
        return { stats: makeSampleStats({ domNodes: 1100, jsHeapMB: 98 }), config: { ...DEFAULT_CONFIG } };
      }
      if (msg.type === 'UPDATE_CONFIG') {
        return { stats: makeSampleStats({ domNodes: 1100, jsHeapMB: 98 }), config: { ...DEFAULT_CONFIG, ...msg.payload } };
      }
      return null;
    },
  });
  await flushMicrotasks();

  // Purge RAM
  const btnPurge = h.els.get('btn-purge');
  btnPurge.dispatch('click');
  await flushMicrotasks();
  assert.equal(h.els.get('kpi-mem-val').textContent, '98 Mo');
  assert.equal(h.els.get('kpi-mem-sub').textContent, '1100 nœuds');
  assert.equal(btnPurge.textContent, 'Purgé ✓');

  h.timers.advance(1200);
  assert.equal(btnPurge.textContent, 'Purger RAM');

  // Codec select
  const codec = h.els.get('codec-select');
  codec.value = 'forceH264';
  codec.dispatch('change');
  await flushMicrotasks();
  assert.equal(h.getStorage().codecPolicy, 'forceH264');

  // Modify several controls then click Reset
  const sbCb = h.findCheckboxByKey('sponsorBlock');
  sbCb.checked = false;
  sbCb.dispatch('change');
  const discardCb = h.findCheckboxByKey('autoDiscardBackgroundTabs');
  discardCb.checked = true;
  discardCb.dispatch('change');
  const fbCb = h.findCheckboxByKey('flashbangDefender');
  fbCb.checked = false;
  fbCb.dispatch('change');
  await flushMicrotasks();
  assert.equal(h.els.get('fb-sliders').classList.contains('is-collapsed'), true);

  const btnReset = h.els.get('btn-reset');
  btnReset.dispatch('click');
  await flushMicrotasks();

  assert.equal(sbCb.checked, true);
  assert.equal(discardCb.checked, false);
  assert.equal(fbCb.checked, true);
  assert.equal(h.els.get('fb-sliders').classList.contains('is-collapsed'), false);
  assert.equal(codec.value, 'auto');
  assert.equal(h.els.get('fb-bright').value, '55');
  assert.equal(h.els.get('fb-bright-val').textContent, '55%');
  assert.equal(h.els.get('fb-contrast').value, '100');
  assert.equal(h.els.get('fb-contrast-val').textContent, '100%');
  assert.equal(h.getStorage().codecPolicy, 'auto');
  assert.equal(h.getStorage().flashbangBrightness, 55);
  assert.equal(h.getStorage().flashbangContrast, 100);
  assert.equal(h.getStorage().speculativePrefetch, false);
  assert.equal(h.getStorage().autoDiscardBackgroundTabs, false);
  assert.equal(btnReset.textContent, 'Réinitialisé ✓');

  h.timers.advance(1500);
  assert.equal(btnReset.textContent, 'Réinitialiser les réglages par défaut');

  // Reload button sends HARD_RELOAD_KEEP_TIME and closes popup
  assert.equal(h.isWindowClosed(), false);
  h.els.get('btn-reload').dispatch('click');
  await flushMicrotasks();
  assert.ok(h.sentMessages.some((m) => m.type === 'HARD_RELOAD_KEEP_TIME'));
  assert.equal(h.isWindowClosed(), true);
});

test('cross-browser compatibility (chrome.* and browser.*) and resilience to API failures', async () => {
  // Chromium chrome.* namespace (without browser.*)
  const hChrome = createPopupHarness({
    namespace: 'chrome',
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG, sponsorBlock: false } },
  });
  await flushMicrotasks();
  assert.equal(hChrome.els.get('status-pill').classList.contains('is-active'), true);
  assert.equal(hChrome.findCheckboxByKey('sponsorBlock').checked, false);

  const sb = hChrome.findCheckboxByKey('sponsorBlock');
  sb.checked = true;
  sb.dispatch('change');
  await flushMicrotasks();
  assert.equal(hChrome.getStorage().sponsorBlock, true);

  // Error resilience: sendMessage throws & storage rejects -> no unhandled rejection
  const hErr = createPopupHarness({
    namespace: 'browser',
    onSendMessage: async () => {
      throw new Error('Receiving end does not exist');
    },
    storageGetError: new Error('storage read fail'),
    storageSetError: new Error('storage write fail'),
  });
  await flushMicrotasks();
  assert.equal(hErr.els.get('inactive-banner').classList.contains('hidden'), false);
  assert.equal(hErr.els.get('btn-purge').disabled, true);
  assert.equal(hErr.els.get('toggle-enabled').checked, true);

  // Toggling still updates local UI without throwing
  hErr.els.get('toggle-enabled').checked = false;
  hErr.els.get('toggle-enabled').dispatch('change');
  await flushMicrotasks();
  assert.equal(hErr.els.get('main-content').classList.contains('is-disabled'), true);
  assert.equal(hErr.els.get('status-pill').classList.contains('is-paused'), true);

  // tabs.query throwing also handled gracefully
  const hQueryErr = createPopupHarness({
    namespace: 'chrome',
    tabsQueryError: new Error('tabs permission denied'),
  });
  await flushMicrotasks();
  assert.equal(hQueryErr.els.get('status-text').textContent, 'Hors YouTube');
  assert.equal(hQueryErr.els.get('btn-purge').disabled, true);
});

test('SponsorBlock 8-category selector toggles categories, updates pill counter, enforces min-1 guard, and collapses when OFF', async () => {
  const h = createPopupHarness({
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG } },
    withSharedConfig: true,
  });
  await flushMicrotasks();

  const toggleBtn = h.doc.getElementById('sb-cat-toggle');
  const panel = h.els.get('sb-categories');
  const grid = h.els.get('sb-categories-grid');
  const hint = h.els.get('sb-cat-hint');

  assert.ok(toggleBtn, 'Missing #sb-cat-toggle button');
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(panel.classList.contains('is-collapsed'), true);
  assert.equal(toggleBtn.queryAll((n) => n.classList.contains('sb-cat-count'))[0].textContent, 'Catégories (6/8)');

  // All 8 category chips rendered
  const chips = grid.children;
  assert.equal(chips.length, 8);
  assert.deepEqual(
    chips.map((c) => c.getAttribute('data-category')),
    ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic', 'preview', 'filler']
  );

  // Expand sub-panel
  toggleBtn.dispatch('click');
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(panel.classList.contains('is-collapsed'), false);

  // Enable 'preview' -> 7/8
  const chipById = (id) => chips.find((c) => c.getAttribute('data-category') === id);
  assert.equal(chipById('preview').getAttribute('aria-pressed'), 'false');
  chipById('preview').dispatch('click');
  await flushMicrotasks();
  assert.equal(chipById('preview').getAttribute('aria-pressed'), 'true');
  assert.equal(toggleBtn.queryAll((n) => n.classList.contains('sb-cat-count'))[0].textContent, 'Catégories (7/8)');
  assert.ok(h.getStorage().sponsorBlockCategories.includes('preview'));

  // Disable down to 1 active category ('sponsor')
  for (const id of ['selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic', 'preview']) {
    chipById(id).dispatch('click');
  }
  await flushMicrotasks();
  assert.deepEqual([...h.getStorage().sponsorBlockCategories], ['sponsor']);
  assert.equal(toggleBtn.queryAll((n) => n.classList.contains('sb-cat-count'))[0].textContent, 'Catégories (1/8)');

  // Guard: attempting to disable the last remaining active category is blocked and warns user
  const writesBeforeGuard = h.storageWrites.length;
  chipById('sponsor').dispatch('click');
  await flushMicrotasks();
  assert.equal(chipById('sponsor').getAttribute('aria-pressed'), 'true');
  assert.equal(hint.classList.contains('is-warn'), true);
  assert.equal(h.storageWrites.length, writesBeforeGuard);
  assert.deepEqual([...h.getStorage().sponsorBlockCategories], ['sponsor']);

  h.timers.advance(900);
  assert.equal(hint.classList.contains('is-warn'), false);

  // Turning SponsorBlock OFF hides trigger and collapses sub-panel
  const sbCb = h.findCheckboxByKey('sponsorBlock');
  sbCb.checked = false;
  sbCb.dispatch('change');
  await flushMicrotasks();
  assert.equal(toggleBtn.disabled, true);
  assert.equal(toggleBtn.classList.contains('hidden'), true);
  assert.equal(panel.classList.contains('is-collapsed'), true);
});

test('live 1500ms stats refresh updates KPIs + Shield mode, protects dirty sliders, and stops on pagehide/reload', async () => {
  let pollCount = 0;
  let resolveSlowPoll = null;
  const h = createPopupHarness({
    snapshot: {
      stats: makeSampleStats({ domNodes: 1500, jsHeapMB: 120, playerShieldMode: 'param_first', playerShieldExhausted: false }),
      config: { ...DEFAULT_CONFIG, flashbangBrightness: 55 },
    },
    onSendMessage: (_tabId, msg) => {
      if (msg.type === 'GET_SNAPSHOT') {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            stats: makeSampleStats({ domNodes: 1500, jsHeapMB: 120, playerShieldMode: 'param_first', playerShieldExhausted: false }),
            config: { ...DEFAULT_CONFIG, flashbangBrightness: 55 },
          };
        }
        if (pollCount === 2) {
          return {
            stats: makeSampleStats({ domNodes: 2400, jsHeapMB: 188, playerShieldMode: 'client_screen', playerShieldExhausted: true }),
            config: { ...DEFAULT_CONFIG, flashbangBrightness: 70 },
          };
        }
        // Slow 3rd poll to test non-overlapping guard
        return new Promise((resolve) => {
          resolveSlowPoll = () => resolve({
            stats: makeSampleStats({ domNodes: 2500, jsHeapMB: 190 }),
            config: { ...DEFAULT_CONFIG, flashbangBrightness: 70 },
          });
        });
      }
      return { stats: makeSampleStats({ domNodes: 2400, jsHeapMB: 188 }), config: { ...DEFAULT_CONFIG, ...msg.payload } };
    },
  });
  await flushMicrotasks();
  assert.equal(h.timers.intervalCount(), 1);
  assert.ok(h.els.get('stats-box').textContent.includes('Shield [param_first]'));

  // User starts dragging brightness slider (dirty, debounce not flushed yet)
  const bright = h.els.get('fb-bright');
  const brightVal = h.els.get('fb-bright-val');
  bright.value = '37';
  bright.dispatch('input');
  assert.equal(brightVal.textContent, '37%');

  // Advance to t=1450ms and re-drag right before the 1500ms poll boundary so the slider stays dirty
  h.timers.advance(1450);
  await flushMicrotasks();
  // Now re-drag at t=1450ms so slider is dirty when the 1500ms interval ticks at t=1500ms
  bright.value = '33';
  bright.dispatch('input');
  assert.equal(brightVal.textContent, '33%');

  h.timers.advance(50); // t=1500ms -> 2nd GET_SNAPSHOT fires returning flashbangBrightness: 70
  await flushMicrotasks();

  // Live stats updated, including Shield mode with exhausted marker, while dirty slider was NOT clobbered!
  assert.equal(h.els.get('kpi-mem-val').textContent, '188 Mo');
  assert.equal(h.els.get('kpi-mem-sub').textContent, '2400 nœuds');
  assert.ok(h.els.get('stats-box').textContent.includes('Shield [client_screen!]'));
  assert.equal(bright.value, '33');
  assert.equal(brightVal.textContent, '33%');

  // Non-overlapping poll guard: t=3000ms starts 3rd poll (pending), t=4500ms must NOT overlap
  h.timers.advance(1500);
  await flushMicrotasks();
  assert.equal(pollCount, 3);
  h.timers.advance(1500);
  await flushMicrotasks();
  assert.equal(pollCount, 3, 'In-flight poll must prevent overlapping GET_SNAPSHOT');
  resolveSlowPoll();
  await flushMicrotasks();

  // pagehide cleans up polling interval
  h.win.dispatch('pagehide');
  assert.equal(h.timers.intervalCount(), 0);
});

test('full 50-key reset via config-shared.js replaces storage without residual keys, and autoDiscardMinutes + storage.onChanged work live', async () => {
  const h = createPopupHarness({
    withSharedConfig: true,
    storedConfig: {
      ...DEFAULT_CONFIG,
      autoDiscardBackgroundTabs: true,
      autoDiscardMinutes: 45, // custom non-preset value
      jsHeapResetMB: 2048,
      elementPoolCap: 15,
      sponsorBlockCategories: ['sponsor'],
      legacyStaleKey: 'should-be-removed',
    },
    snapshot: {
      stats: makeSampleStats(),
      config: {
        ...DEFAULT_CONFIG,
        autoDiscardBackgroundTabs: true,
        autoDiscardMinutes: 45,
        jsHeapResetMB: 2048,
        elementPoolCap: 15,
        sponsorBlockCategories: ['sponsor'],
      },
    },
  });
  await flushMicrotasks();

  // Custom autoDiscardMinutes=45 preserved and select enabled
  const discardSel = h.doc.getElementById('auto-discard-min');
  assert.ok(discardSel, 'Missing #auto-discard-min select');
  assert.equal(discardSel.disabled, false);
  assert.equal(discardSel.value, '45');

  // Change autoDiscardMinutes to preset 30
  discardSel.value = '30';
  discardSel.dispatch('change');
  await flushMicrotasks();
  assert.equal(h.getStorage().autoDiscardMinutes, 30);
  assert.ok(h.sentMessages.some((m) => m.type === 'UPDATE_CONFIG' && m.payload.autoDiscardMinutes === 30));

  // Disabling autoDiscardBackgroundTabs disables & collapses the delay selector
  const discardCb = h.findCheckboxByKey('autoDiscardBackgroundTabs');
  discardCb.checked = false;
  discardCb.dispatch('change');
  await flushMicrotasks();
  assert.equal(discardSel.disabled, true);
  assert.equal(discardSel.parentNode.parentNode.classList.contains('is-collapsed'), true);

  // External storage.onChanged (e.g. keyboard shortcut Alt+Shift+Y / Alt+Shift+F) updates popup UI live
  h.triggerStorageChanged(
    {
      ytHyperOptConfig: {
        newValue: {
          ...DEFAULT_CONFIG,
          enabled: false,
          flashbangDefender: false,
          autoDiscardBackgroundTabs: true,
          autoDiscardMinutes: 60,
          sponsorBlockCategories: ['sponsor', 'intro'],
        },
      },
    },
    'local'
  );
  assert.equal(h.els.get('toggle-enabled').checked, false);
  assert.equal(h.els.get('status-text').textContent, 'En pause');
  assert.equal(h.findCheckboxByKey('flashbangDefender').checked, false);
  assert.equal(discardSel.disabled, false);
  assert.equal(discardSel.value, '60');
  assert.equal(
    h.doc.getElementById('sb-cat-toggle').queryAll((n) => n.classList.contains('sb-cat-count'))[0].textContent,
    'Catégories (2/8)'
  );

  // Non-local storage.onChanged must be ignored
  h.triggerStorageChanged(
    { ytHyperOptConfig: { newValue: { ...DEFAULT_CONFIG, enabled: true } } },
    'sync'
  );
  assert.equal(h.els.get('toggle-enabled').checked, false);

  // Full 50-key reset via #btn-reset replaces storage completely (no legacyStaleKey, all 50 DEFAULT_CONFIG keys restored)
  const expectedKeys = Object.keys(DEFAULT_CONFIG).sort();
  assert.equal(expectedKeys.length, 50);

  h.els.get('btn-reset').dispatch('click');
  await flushMicrotasks();

  const resetStored = h.getStorage();
  assert.deepEqual(Object.keys(resetStored).sort(), expectedKeys);
  assert.equal('legacyStaleKey' in resetStored, false);
  assert.equal(resetStored.enabled, true);
  assert.equal(resetStored.jsHeapResetMB, DEFAULT_CONFIG.jsHeapResetMB);
  assert.equal(resetStored.elementPoolCap, DEFAULT_CONFIG.elementPoolCap);
  assert.equal(resetStored.autoDiscardBackgroundTabs, false);
  assert.equal(resetStored.autoDiscardMinutes, 20);
  assert.deepEqual([...resetStored.sponsorBlockCategories], [...DEFAULT_CONFIG.sponsorBlockCategories]);

  // Cleanup removes storage.onChanged listener on unload/pagehide
  assert.equal(h.storageOnChangedListenerCount(), 1);
  h.win.dispatch('pagehide');
  assert.equal(h.storageOnChangedListenerCount(), 0);
});
