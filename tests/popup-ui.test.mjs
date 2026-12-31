import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { readPopupSource, readPopupCssSource } from '../src/popup/files.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const POPUP_HTML_PATH = path.join(ROOT, 'extension/popup.html');
const CONFIG_SHARED_PATH = path.join(ROOT, 'dist/firefox-extension/config-shared.js');
const POPUP_SRC = readPopupSource(ROOT);
const POPUP_CSS = readPopupCssSource(ROOT);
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
  onRuntimeMessage = null,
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

  reg('codec-select', 'select', { value: 'auto' });
  reg('advanced-groups', 'div');
  reg('stats-box', 'pre', { textContent: 'Ouvrez un onglet YouTube…' });
  reg('btn-reset', 'button', { textContent: 'Réinitialiser les réglages par défaut' });
  reg('btn-purge', 'button', { textContent: 'Purger RAM' });
  reg('btn-reload', 'button', { textContent: 'Recharger propre' });
  reg('btn-header-update', 'button', { classes: 'hdr-icon-btn', attrs: { title: 'Vérifier les mises à jour' } });
  reg('update-banner', 'div', { classes: 'banner update-banner hidden' });
  reg('update-banner-text', 'p', { textContent: 'Mise à jour disponible' });
  reg('btn-update-install', 'button', { textContent: 'Installer' });
  reg('update-details', 'details', { classes: 'adv-group' });
  reg('update-version-badge', 'span', { textContent: 'v…' });
  reg('update-status-text', 'p', { textContent: 'Version locale · non vérifiée' });
  reg('update-source-input', 'input', { value: '' });
  reg('btn-update-check', 'button', { textContent: 'Vérifier maintenant' });
  reg('btn-update-download', 'button', { classes: 'btn-diag btn-diag-accent hidden', textContent: 'Installer la MAJ' });

  let storageState = storedConfig ? { ...storedConfig } : null;
  const storageWrites = [];
  const sentMessages = [];
  const storageOnChangedListeners = new Set();
  let windowClosed = false;
  const winListeners = new Map();

  let currentSnap = snapshot;

  const api = {
    runtime: onRuntimeMessage
      ? {
          sendMessage: async (msg) => onRuntimeMessage(msg),
        }
      : undefined,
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

  // Subcards/sub-controls must collapse via display:none + GPU reveal (no max-height transition fighting popup resize)
  const subcardBlock = POPUP_CSS.match(/\.subcard\s*\{[^}]*\}/)?.[0] || '';
  const subcardCollapsed = POPUP_CSS.match(/\.subcard\.is-collapsed\s*\{[^}]*\}/)?.[0] || '';
  const subControlCollapsed = POPUP_CSS.match(/\.sub-control-row\.is-collapsed\s*\{[^}]*\}/)?.[0] || '';
  assert.ok(subcardBlock.includes('animation: subcard-reveal'), '.subcard must use GPU-only subcard-reveal animation');
  assert.equal(/max-height\s*:/.test(subcardBlock), false, '.subcard must not animate max-height');
  assert.equal(/border-left\s*:/.test(subcardBlock), false, '.subcard must use ::before accent strip instead of border-left miter');
  assert.ok(/display\s*:\s*none/.test(subcardCollapsed), '.subcard.is-collapsed must use display: none');
  assert.ok(/display\s*:\s*none/.test(subControlCollapsed), '.sub-control-row.is-collapsed must use display: none');
  assert.ok(POPUP_CSS.includes('.subcard::before'), '.subcard::before accent strip missing');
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
  assert.equal(h.els.get('kpi-boost-val').textContent, '5 boosts'); // 3+2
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
  assert.equal(h.els.get('codec-select').value, 'blockAV1');
  assert.equal(h.findCheckboxByKey('flashbangDefender').checked, false);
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

test('all 23 active boolean toggles are rendered (unused/cheat options removed), wired, and update advanced group counters dynamically', async () => {
  const h = createPopupHarness({
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG } },
  });
  await flushMicrotasks();

  const expected22Keys = [
    'enabled',
    // Essential (5)
    'proactiveAdShield',
    'sponsorBlock',
    'flashbangDefender',
    'disableAutoTranslateTitles',
    'cleanMenus',
    // Advanced: Vitesse & Navigation (4)
    'warpWatchPrefetch',
    'warpBrowsePrefetch',
    'instantWatchPaint',
    'trimWatchPayload',
    // Advanced: Interface & Effets (5)
    'disableAmbientMode',
    'reduceBlurFilters',
    'disableHeavyTransitions',
    'disableRipples',
    'disableLottieAnimations',
    'hideLowViewRecs',
    'hideInfoPanels',
    // Advanced: Mémoire & Lecteur (4)
    'offloadOffscreenImages',
    'pruneLiveChat',
    'trimMediaBuffer',
    'smartSpaHeapReset',
    // Advanced: Confidentialité & Onglets (2)
    'silenceTelemetry',
    'autoDiscardBackgroundTabs',
  ];

  // Unused/deprecated/cheat options must not clutter the popup menu
  for (const removedKey of [
    'fastPointerNavigation',
    'warpCommentsPrefetch',
    'warpHydrationBoost',
    'apiResponseCache',
    'speculativePrefetch',
    'fastFullscreen',
    'predictiveWatchUi',
  ]) {
    assert.equal(h.findCheckboxByKey(removedKey), null, `Unused option ${removedKey} must not be rendered in popup`);
  }

  // Check structure of essential list & advanced groups
  const essentialCards = h.els.get('essential-list').children.filter((c) => c.classList.contains('toggle-card'));
  assert.equal(essentialCards.length, 5);
  assert.deepEqual(
    essentialCards.map((c) => c.queryAll((n) => n.tagName === 'INPUT')[0].getAttribute('data-key')),
    ['proactiveAdShield', 'sponsorBlock', 'flashbangDefender', 'disableAutoTranslateTitles', 'cleanMenus']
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

  // Initial defaults: speed=4/4 (confirmed-click warpWatchPrefetch & warpBrowsePrefetch enabled), ui=6/7, memory=4/4, privacy=1/2
  assert.deepEqual(getGroupCounts(), ['4/4', '6/7', '4/4', '1/2']);

  // Verify every single one of the 22 toggles exists, matches DEFAULT_CONFIG, and persists on change
  for (const key of expected22Keys) {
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

  // After inverting every toggle, counts invert cleanly: 0/4, 1/7, 0/4, 1/2
  assert.deepEqual(getGroupCounts(), ['0/4', '1/7', '0/4', '1/2']);
  assert.equal(advDetails[0].queryAll((n) => n.classList.contains('adv-count'))[0].classList.contains('is-zero'), true);
  assert.equal(advDetails[1].queryAll((n) => n.classList.contains('adv-count'))[0].classList.contains('is-zero'), false);
  assert.equal(advDetails[2].queryAll((n) => n.classList.contains('adv-count'))[0].classList.contains('is-zero'), true);
  assert.equal(advDetails[3].queryAll((n) => n.classList.contains('adv-count'))[0].classList.contains('is-zero'), false);

  // hideLowViewRecs is now ON -> #min-rec-views select is enabled and persists changes
  const minViewsSel = h.doc.getElementById('min-rec-views');
  assert.ok(minViewsSel, 'Missing #min-rec-views select');
  assert.equal(minViewsSel.disabled, false);
  minViewsSel.value = '1000';
  minViewsSel.dispatch('change');
  await flushMicrotasks();
  assert.equal(h.getStorage().minRecViews, 1000);
  assert.ok(h.sentMessages.some((m) => m.type === 'UPDATE_CONFIG' && m.payload.minRecViews === 1000));
});

test('FlashBang toggle persists enabled state without popup intensity sliders', async () => {
  const h = createPopupHarness({
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG } },
  });
  await flushMicrotasks();

  assert.equal(POPUP_HTML.includes('id="fb-sliders"'), false);
  assert.equal(POPUP_HTML.includes('id="fb-bright"'), false);
  assert.equal(POPUP_HTML.includes('id="fb-contrast"'), false);

  const fbToggle = h.findCheckboxByKey('flashbangDefender');
  assert.equal(fbToggle.checked, true);

  fbToggle.checked = false;
  fbToggle.dispatch('change');
  await flushMicrotasks();
  assert.equal(h.getStorage().flashbangDefender, false);

  fbToggle.checked = true;
  fbToggle.dispatch('change');
  await flushMicrotasks();
  assert.equal(h.getStorage().flashbangDefender, true);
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

  const btnReset = h.els.get('btn-reset');
  btnReset.dispatch('click');
  await flushMicrotasks();

  assert.equal(sbCb.checked, true);
  assert.equal(discardCb.checked, false);
  assert.equal(fbCb.checked, true);
  assert.equal(codec.value, 'auto');
  assert.equal(h.getStorage().codecPolicy, 'auto');
  assert.equal(h.getStorage().flashbangBrightness, 55);
  assert.equal(h.getStorage().flashbangContrast, 100);
  assert.equal('speculativePrefetch' in h.getStorage(), false);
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

  // #sb-categories must be placed inside #essential-list immediately after the SponsorBlock toggle card
  const essentialChildren = h.els.get('essential-list').children;
  const sbCardIdx = essentialChildren.findIndex((c) => c.queryAll((n) => n.id === 'opt-sponsorBlock').length > 0);
  const fbCardIdx = essentialChildren.findIndex((c) => c.queryAll((n) => n.id === 'opt-flashbangDefender').length > 0);
  const sbPanelIdx = essentialChildren.indexOf(panel);
  assert.ok(sbCardIdx >= 0);
  assert.equal(sbPanelIdx, sbCardIdx + 1, '#sb-categories must appear directly under the SponsorBlock row');
  assert.equal(fbCardIdx, sbPanelIdx + 1, 'Flash Bang Defender row must follow #sb-categories');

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

test('live 1500ms stats refresh updates KPIs + Shield mode and stops on pagehide/reload', async () => {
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

  h.timers.advance(1500); // t=1500ms -> 2nd GET_SNAPSHOT fires
  await flushMicrotasks();

  // Live stats updated, including Shield mode with exhausted marker
  assert.equal(h.els.get('kpi-mem-val').textContent, '188 Mo');
  assert.equal(h.els.get('kpi-mem-sub').textContent, '2400 nœuds');
  assert.ok(h.els.get('stats-box').textContent.includes('Shield [client_screen!]'));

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

test('full 44-key reset via config-shared.js replaces storage without residual keys, and autoDiscardMinutes + storage.onChanged work live', async () => {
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

  // Full 47-key reset via #btn-reset replaces storage completely (no legacyStaleKey, all 47 DEFAULT_CONFIG keys restored)
  const expectedKeys = Object.keys(DEFAULT_CONFIG).sort();
  assert.equal(expectedKeys.length, 47);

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

test('Firefox popup CSS locks XUL panel dimensions (360x540), removes scroll pointer-events blocking, and avoids non-composited transitions', () => {
  const htmlBodyBlock = POPUP_CSS.match(/html,\s*body\s*\{[^}]*\}/)?.[0] || '';
  assert.ok(/width\s*:\s*360px/.test(htmlBodyBlock), 'html, body must lock width to 360px');
  assert.ok(/height\s*:\s*540px/.test(htmlBodyBlock), 'html, body must lock height to 540px to prevent Firefox XUL panel resize thrashing');
  assert.ok(/overflow\s*:\s*hidden/.test(htmlBodyBlock), 'html, body must keep overflow: hidden');
  assert.equal(/\b100vh\b/.test(POPUP_CSS), false, 'popup CSS must never use 100vh (Mozilla Bug 1395025)');

  assert.equal(POPUP_CSS.includes('is-scrolling'), false, 'popup CSS must not contain .is-scrolling pointer-events lock');
  assert.equal(POPUP_SRC.includes('is-scrolling'), false, 'popup JS must not toggle .is-scrolling on scroll');
  assert.equal(/\.tab-panel\s*\{[^}]*pointer-events\s*:\s*none/.test(POPUP_CSS), false);
  assert.equal(POPUP_CSS.includes('will-change: scroll-position'), false, 'permanent will-change: scroll-position degrades Gecko APZ');
  assert.equal(/filter\s*:\s*saturate/.test(POPUP_CSS), false, '.main.is-disabled must not force a full-panel saturate filter target');
  assert.equal(
    /transition\s*:[^;]*(?:background-color|border-color|box-shadow)/.test(POPUP_CSS),
    false,
    'popup CSS must not animate non-composited paint properties on main thread'
  );
});

test('controls remain clickable immediately (0ms) during/after scroll and full-row clicks toggle cards without double-firing on inner controls', async () => {
  const h = createPopupHarness({
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG } },
  });
  await flushMicrotasks();

  const mainEl = h.els.get('main-content');
  mainEl.scrollTop = 120;
  mainEl.dispatch('scroll');
  assert.equal(mainEl.classList.contains('is-scrolling'), false);

  const essentialCards = h.els.get('essential-list').children.filter((c) => c.classList.contains('toggle-card'));
  const sbCard = essentialCards.find((c) => c.queryAll((n) => n.id === 'opt-sponsorBlock').length > 0);
  const sbCb = h.findCheckboxByKey('sponsorBlock');
  const sbDesc = sbCard.queryAll((n) => n.classList.contains('toggle-desc'))[0];
  const sbTitleLabel = sbCard.queryAll((n) => n.classList.contains('toggle-title'))[0];
  const sbCatTrigger = h.doc.getElementById('sb-cat-toggle');

  assert.equal(sbCb.checked, true);

  // Immediately after scroll (0ms), clicking the description text inside .toggle-card toggles the option
  sbCard.dispatch('click', { target: sbDesc });
  await flushMicrotasks();
  assert.equal(sbCb.checked, false);
  assert.equal(h.getStorage().sponsorBlock, false);

  // Clicking the card container background toggles it back ON
  sbCard.dispatch('click', { target: sbCard });
  await flushMicrotasks();
  assert.equal(sbCb.checked, true);
  assert.equal(h.getStorage().sponsorBlock, true);

  // Clicking inner <button id="sb-cat-toggle">, <label>, or <input> must NOT trigger row handler
  sbCard.dispatch('click', { target: sbCatTrigger });
  assert.equal(sbCb.checked, true, 'clicking #sb-cat-toggle must not flip sponsorBlock checkbox');

  sbCard.dispatch('click', { target: sbTitleLabel });
  assert.equal(sbCb.checked, true, 'native <label> target must be ignored by row click handler to prevent double-toggle');

  sbCard.dispatch('click', { target: sbCb });
  assert.equal(sbCb.checked, true, 'native <input> target must be ignored by row click handler to prevent double-toggle');
});

test('toggle writes reuse cached storage config without extra storage.local.get calls and ignore stale in-flight GET_SNAPSHOT polls', async () => {
  let resolveStalePoll = null;
  let pollIndex = 0;

  const h = createPopupHarness({
    withSharedConfig: true,
    storedConfig: {
      ...DEFAULT_CONFIG,
      jsHeapResetMB: 2048,
      flashbangDefender: true,
    },
    onSendMessage: (_tabId, msg) => {
      if (msg.type === 'GET_SNAPSHOT') {
        pollIndex += 1;
        if (pollIndex === 1) {
          return {
            stats: makeSampleStats({ domNodes: 1400, jsHeapMB: 96 }),
            config: { ...DEFAULT_CONFIG, jsHeapResetMB: 2048, flashbangDefender: true },
          };
        }
        return new Promise((resolve) => {
          resolveStalePoll = resolve;
        });
      }
      if (msg.type === 'UPDATE_CONFIG') {
        return {
          stats: makeSampleStats({ domNodes: 1450, jsHeapMB: 99 }),
          config: { ...DEFAULT_CONFIG, jsHeapResetMB: 2048, ...(msg.payload || {}) },
        };
      }
      return null;
    },
  });
  await flushMicrotasks();

  // Start periodic poll #2 (remains in-flight with old flashbangDefender: true)
  h.timers.advance(1500);
  await flushMicrotasks();
  assert.equal(typeof resolveStalePoll, 'function');

  // While poll #2 is in-flight, user toggles flashbangDefender -> false and write completes
  const fbCb = h.findCheckboxByKey('flashbangDefender');
  assert.equal(fbCb.checked, true);
  fbCb.checked = false;
  fbCb.dispatch('change');
  await flushMicrotasks();

  assert.equal(fbCb.checked, false);
  assert.equal(h.getStorage().flashbangDefender, false);
  assert.equal(h.getStorage().jsHeapResetMB, 2048, 'cached stored config must preserve non-UI keys');

  // Now the older poll #2 finally resolves with stale flashbangDefender: true + newer stats
  resolveStalePoll({
    stats: makeSampleStats({ domNodes: 1920, jsHeapMB: 112 }),
    config: { ...DEFAULT_CONFIG, jsHeapResetMB: 2048, flashbangDefender: true },
  });
  await flushMicrotasks();

  assert.equal(fbCb.checked, false, 'stale poll resolving after write completion must not revert user toggle');
  assert.equal(h.els.get('kpi-mem-val').textContent, '112 Mo', 'stale poll must still update live stats');
});

test('header update icon (#btn-header-update) checks, highlights available updates, applies/downloads in 1 click, and opens settings if unconfigured', async () => {
  const runtimeCalls = [];
  let state = {
    currentVersion: '9.9.18',
    browser: 'firefox',
    source: 'RNK123/yt-hyperopt',
    effectiveSource: 'RNK123/yt-hyperopt',
    autoCheck: true,
    hasNativeUpdateUrl: false,
    latestVersion: '9.9.18',
    nativeReadyVersion: null,
    nativeDownloading: false,
    updateAvailable: false,
    downloadUrl: null,
    releaseUrl: null,
    checkedAt: null,
    error: null,
  };

  const h = createPopupHarness({
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG } },
    onRuntimeMessage: async (msg) => {
      runtimeCalls.push(msg);
      if (msg.type === 'UPDATE_GET_STATE') return { ok: true, state: { ...state } };
      if (msg.type === 'UPDATE_SET_CONFIG') return { ok: true, state: { ...state } };
      if (msg.type === 'UPDATE_CHECK_NOW') {
        state = {
          ...state,
          latestVersion: '9.9.19',
          updateAvailable: true,
          downloadUrl: 'https://github.com/RNK123/yt-hyperopt/releases/latest/download/yt-hyperopt-firefox.xpi',
          checkedAt: Date.now(),
        };
        return { ok: true, state: { ...state } };
      }
      if (msg.type === 'UPDATE_OPEN_DOWNLOAD') return { ok: true };
      return { ok: false };
    },
  });
  await flushMicrotasks();

  const headerBtn = h.els.get('btn-header-update');
  assert.equal(headerBtn.classList.contains('is-update'), false);
  assert.ok(headerBtn.getAttribute('title').includes('9.9.18'));

  // 1st click: checks for updates and highlights green update indicator
  headerBtn.dispatch('click');
  await flushMicrotasks();
  assert.ok(runtimeCalls.some((m) => m.type === 'UPDATE_CHECK_NOW'));
  assert.equal(headerBtn.classList.contains('is-update'), true);
  assert.equal(headerBtn.classList.contains('is-checking'), false);
  assert.equal(headerBtn.disabled, false);
  assert.ok(headerBtn.getAttribute('title').includes('9.9.19'));
  assert.equal(h.els.get('update-banner').classList.contains('hidden'), false);

  // 2nd click: update is available -> directly triggers download/install without clobbering icon textContent
  headerBtn.dispatch('click');
  await flushMicrotasks();
  assert.ok(runtimeCalls.some((m) => m.type === 'UPDATE_OPEN_DOWNLOAD'));
  assert.equal(headerBtn.textContent, '', 'icon button textContent must not be overwritten');
  assert.equal(headerBtn.disabled, false);

  // Unconfigured source case: clicking header icon opens Advanced > Mises à jour and focuses input
  const hUnconfigured = createPopupHarness({
    snapshot: { stats: makeSampleStats(), config: { ...DEFAULT_CONFIG } },
    onRuntimeMessage: async (msg) => {
      if (msg.type === 'UPDATE_GET_STATE') {
        return {
          ok: true,
          state: {
            currentVersion: '9.9.18',
            browser: 'chromium',
            source: '',
            effectiveSource: '',
            autoCheck: true,
            hasNativeUpdateUrl: false,
            latestVersion: null,
            nativeReadyVersion: null,
            nativeDownloading: false,
            updateAvailable: false,
            downloadUrl: null,
            releaseUrl: null,
            checkedAt: null,
            error: null,
          },
        };
      }
      return { ok: false };
    },
  });
  await flushMicrotasks();
  hUnconfigured.els.get('btn-header-update').dispatch('click');
  await flushMicrotasks();
  assert.equal(hUnconfigured.els.get('tab-advanced').getAttribute('aria-selected'), 'true');
  assert.equal(hUnconfigured.els.get('update-details').open, true);
});
