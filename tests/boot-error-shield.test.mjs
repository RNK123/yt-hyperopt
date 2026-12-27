import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createBootErrorGuard,
  createErrorScreenToggler,
  findErrorScreenEl,
  inspectRecoverableErrorScreenDom,
  PS_SHIELD_RECOVERING_ATTR,
} from '../src/core/player-shield/error-screen.js';
import { createShieldDomRecovery } from '../src/core/player-shield/dom-recovery.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { CORE_BOOT_FILES, CORE_DEFERRED_FILES } from '../scripts/build.mjs';
import { createStats } from '../src/core/stats.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeHarness({ videoId = 'vidCold1', watch = true, pendingError = false, initialPr = null } = {}) {
  const observers = [];
  const timers = [];
  const reloads = [];
  const diagEvents = [];
  const stateMap = new Map();
  const stats = createStats();
  let nextId = 1;
  let pending = pendingError;

  const matchesPart = (node, sel) => {
    const s = sel.trim();
    if (!s) return false;
    if (s === '#movie_player') return node.id === 'movie_player';
    if (s === '.ytp-error') return node.classList.includes('ytp-error');
    if (s === 'button') return node.tagName === 'BUTTON';
    if (s === 'yt-button-view-model') return node.tagName === 'YT-BUTTON-VIEW-MODEL';
    if (s === 'player-captcha-view-model') return node.tagName === 'PLAYER-CAPTCHA-VIEW-MODEL';
    if (s === 'video') return node.tagName === 'VIDEO';
    if (s === 'a[href]') return node.tagName === 'A' && node.hasAttribute('href');
    if (s.includes('2802245')) return node.tagName === 'A' && String(node.getAttribute('href') || '').includes('2802245');
    return false;
  };

  const makeNode = (tag, attrs = {}) => {
    const props = new Map();
    const attrMap = new Map(Object.entries(attrs));
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: attrs.id || '',
      attrs: attrMap,
      classList: attrs.class ? String(attrs.class).split(/\s+/).filter(Boolean) : [],
      children: [],
      isConnected: true,
      hidden: false,
      textContent: '',
      innerText: '',
      style: {
        display: '',
        visibility: '',
        pointerEvents: '',
        setProperty(k, v) { props.set(k, v); this[k] = v; },
        getPropertyValue(k) { return props.get(k) || ''; },
        removeProperty(k) { props.delete(k); this[k] = ''; },
      },
      getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
      setAttribute(k, v) { attrMap.set(k, String(v)); },
      removeAttribute(k) { attrMap.delete(k); },
      hasAttribute(k) { return attrMap.has(k); },
      appendChild(child) { node.children.push(child); return child; },
      getBoundingClientRect() { return { width: 640, height: 360 }; },
      querySelector(sel) {
        const parts = String(sel).split(',');
        const walk = (cur) => {
          for (const child of cur.children) {
            if (parts.some((p) => matchesPart(child, p))) return child;
            const nested = walk(child);
            if (nested) return nested;
          }
          return null;
        };
        return walk(node);
      },
      querySelectorAll(sel) {
        const out = [];
        const parts = String(sel).split(',');
        const walk = (cur) => {
          for (const child of cur.children) {
            if (parts.some((p) => matchesPart(child, p))) out.push(child);
            walk(child);
          }
        };
        walk(node);
        return out;
      },
    };
    return node;
  };

  class MockMO {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.opts = null;
      this.disconnected = false;
      observers.push(this);
    }
    observe(target, opts) { this.target = target; this.opts = opts; }
    disconnect() { this.disconnected = true; }
  }

  const doc = {
    documentElement: makeNode('html'),
    moviePlayer: null,
    errorScreen: null,
    flexy: null,
    getElementById(id) {
      if (id === 'movie_player') return doc.moviePlayer;
      if (id === 'error-screen') return doc.errorScreen;
      return null;
    },
    querySelector(sel) {
      if (sel === 'ytd-watch-flexy[player-unavailable]') return doc.flexy?.hasAttribute('player-unavailable') ? doc.flexy : null;
      if (sel === 'ytd-watch-flexy') return doc.flexy;
      if (sel === 'yt-playability-error-supported-renderers#error-screen' || sel === '#error-screen') return doc.errorScreen;
      if (sel.includes('2802245')) return doc.errorScreen?.querySelector('a[href*="2802245"]') || null;
      if (sel === '#movie_player') return doc.moviePlayer;
      if (sel === '#movie_player .ytp-error' || sel === '#movie_player > .ytp-error') return doc.moviePlayer?.querySelector('.ytp-error') || null;
      return null;
    },
    querySelectorAll() { return []; },
  };

  const natives = {
    setTimeout(cb, ms) {
      const entry = { id: nextId++, cb, ms, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout(id) {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
  };

  const win = {
    MutationObserver: MockMO,
    location: { href: `https://www.youtube.com/watch?v=${videoId}` },
    ytInitialPlayerResponse: initialPr,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };

  const vidState = (id) => {
    if (!stateMap.has(id)) {
      stateMap.set(id, { idx: 0, lastPatchedIdx: -1, lastReloadIdx: -1, retries: 0, lastReloadTs: 0, resumeAt: 0, patchedOnce: false, exhausted: false });
    }
    return stateMap.get(id);
  };

  const env = {
    isOn: () => true,
    isActive: () => true,
    href: () => ({ watch, videoId }),
    watch: () => ({ player: doc.moviePlayer, videoId, startSeconds: 0 }),
    vidState,
    exhaust: (id) => { const st = vidState(id); st.exhausted = true; },
    setVis: () => {},
    clearStall: () => {},
    hasPendingError: () => pending,
    clearPendingError: () => { pending = false; },
  };

  const ctx = {
    win,
    doc,
    stats,
    natives,
    onShieldReloadVideo: () => {},
    recordDiagEvent: (m, c, msg) => diagEvents.push({ m, c, msg }),
  };

  return { makeNode, observers, timers, reloads, diagEvents, stats, doc, win, env, ctx };
}

test('boot guard Path A: masks html before #error-screen mounts, fast-polls 80ms, recovers param_first retry=1, and hands off cleanly', () => {
  const h = makeHarness({
    videoId: 'vidCold1',
    pendingError: true,
    initialPr: { videoDetails: { videoId: 'vidCold1' }, playabilityStatus: { status: 'ERROR', errorScreen: { playerErrorMessageRenderer: { subreason: { simpleText: '282054944' } } } } },
  });
  const guard = createBootErrorGuard(h.ctx, h.env);
  guard.maskErr();
  assert.equal(h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), '1');

  guard.armErrRetry();
  assert.equal(h.timers.at(-1)?.ms, 80);

  const mp = h.makeNode('div', { id: 'movie_player' });
  mp.loadVideoById = (id, t) => h.reloads.push({ id, t });
  h.doc.moviePlayer = mp;
  h.timers.at(-1).cb();

  assert.equal(h.reloads.length, 1);
  assert.equal(h.reloads[0].id, 'vidCold1');
  assert.equal(h.stats.playerShieldRecoveries, 1);
  assert.equal(h.diagEvents.some((e) => e.msg.includes('mode=param_first retry=1')), true);
  assert.equal(h.env.hasPendingError(), false);
  assert.equal(h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), '1');

  guard.dispose();
  assert.equal(h.observers.every((o) => o.disconnected), true);
  assert.equal(h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), '1');

  const liveVideo = h.makeNode('video');
  liveVideo.paused = false;
  liveVideo.ended = false;
  liveVideo.readyState = 3;
  mp.appendChild(liveVideo);
  const rec = createShieldDomRecovery(h.ctx, h.env);
  rec.checkErr();
  assert.equal(h.reloads.length, 1);
  assert.equal(h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), '1');

  rec.showErr();
  assert.equal(h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), null);
});

test('boot guard Path B: ignores benign #movie_player child mutations and immediately hides/recovers .ytp-error 282054944 before document_idle', async () => {
  const h = makeHarness({
    videoId: 'vidClient1',
    pendingError: false,
    initialPr: { videoDetails: { videoId: 'vidClient1' }, playabilityStatus: { status: 'OK' } },
  });
  const mp = h.makeNode('div', { id: 'movie_player' });
  mp.loadVideoById = (id, t) => h.reloads.push({ id, t });
  mp.getPlayerResponse = () => h.win.ytInitialPlayerResponse;
  h.doc.moviePlayer = mp;

  const guard = createBootErrorGuard(h.ctx, h.env);
  guard.attachObs();
  const mpObs = h.observers.find((o) => o.target === mp);
  assert.ok(mpObs);

  mpObs.cb([]);
  await Promise.resolve();
  assert.equal(h.reloads.length, 0);
  assert.equal(h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), null);

  const ytpErr = h.makeNode('div', { class: 'ytp-error' });
  ytpErr.textContent = 'Un problème est survenu. 282054944';
  mp.appendChild(ytpErr);
  mpObs.cb([]);
  await Promise.resolve();

  assert.equal(h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), '1');
  assert.equal(ytpErr.style.getPropertyValue('display'), 'none');
  assert.equal(h.reloads.length, 1);
});

test('dom-recovery pre-mount hide: masks html and hides visible 282054944 #error-screen immediately before movie_player mounts', () => {
  const h = makeHarness({ videoId: 'vidPre1' });
  const errScreen = h.makeNode('yt-playability-error-supported-renderers', { id: 'error-screen' });
  errScreen.textContent = 'Un problème est survenu. 282054944';
  errScreen.appendChild(h.makeNode('yt-button-view-model'));
  h.doc.errorScreen = errScreen;

  const rec = createShieldDomRecovery(h.ctx, h.env);
  rec.checkErr();

  assert.equal(h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), '1');
  assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  assert.equal(h.reloads.length, 0);
  assert.equal(h.timers.length, 1);
});

test('safety invariants: CAPTCHA/2802245 clear data-ytho-shield-recovering, maskActive ignores [hidden] #error-screen, fresh toggler clears stale attr', () => {
  const h = makeHarness({ videoId: 'vidSafe1' });
  h.doc.documentElement.setAttribute(PS_SHIELD_RECOVERING_ATTR, '1');
  const errScreen = h.makeNode('yt-playability-error-supported-renderers', { id: 'error-screen' });
  errScreen.hidden = true;
  errScreen.textContent = '282054944';
  errScreen.appendChild(h.makeNode('button'));
  h.doc.errorScreen = errScreen;

  assert.equal(inspectRecoverableErrorScreenDom(h.doc, h.win, { flexyUnavailable: false, shieldHidden: true }).matched, false);

  errScreen.hidden = false;
  errScreen.appendChild(h.makeNode('player-captcha-view-model'));
  const captchaRes = inspectRecoverableErrorScreenDom(h.doc, h.win, { flexyUnavailable: false, shieldHidden: true });
  assert.equal(captchaRes.genuineBlocked, true);
  assert.equal(captchaRes.matched, false);

  createBootErrorGuard(h.ctx, h.env).checkErr();
  assert.equal(h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), null);
  assert.equal(h.reloads.length, 0);

  h.doc.documentElement.setAttribute(PS_SHIELD_RECOVERING_ATTR, '1');
  const genuineErr = h.makeNode('yt-playability-error-supported-renderers', { id: 'error-screen' });
  genuineErr.appendChild(h.makeNode('a', { href: 'https://support.google.com/youtube/answer/2802245' }));
  h.doc.errorScreen = genuineErr;
  createBootErrorGuard(h.ctx, h.env).checkErr();
  assert.equal(h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), null);
  assert.equal(h.reloads.length, 0);

  h.doc.documentElement.setAttribute(PS_SHIELD_RECOVERING_ATTR, '1');
  createErrorScreenToggler(h.doc)(false);
  assert.equal(h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), null);
});

test('build split and CSS guard: error-screen.js lives in CORE_BOOT_FILES and content.css scopes mask to html[data-ytho-shield-recovering="1"]', () => {
  assert.equal(CORE_BOOT_FILES.includes('src/core/player-shield/error-screen.js'), true);
  assert.equal(CORE_DEFERRED_FILES.includes('src/core/player-shield/error-screen.js'), false);
  const css = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
  assert.equal(css.includes('html[data-ytho-shield-recovering="1"]'), true);
  assert.equal(css.includes('#error-screen'), true);
  assert.equal(css.includes(':not(ytd-shorts yt-playability-error-supported-renderers)'), true);
  assert.equal(css.includes('ytd-watch-grid #error-screen'), true);
  assert.equal(css.includes('#movie_player .ytp-error'), true);
});

test('SPA nav: Watch->Home keeps 282054944 masked through finish & background responses; /watch, /shorts, and /embed transitions', () => {
  const winEv = new Map(), mk282 = (videoId) => ({ videoDetails: { videoId }, playabilityStatus: { status: 'ERROR', errorScreen: { playerErrorMessageRenderer: { subreason: { simpleText: '282054944' } } } } });
  const h = makeHarness({ videoId: 'vidNavA', initialPr: mk282('vidNavA') });
  h.doc.readyState = 'complete';
  const errScreen = h.makeNode('yt-playability-error-supported-renderers', { id: 'error-screen' });
  errScreen.textContent = 'Un problème est survenu. 282054944';
  errScreen.appendChild(h.makeNode('a', { href: 'https://support.google.com/youtube/answer/9999999' }));
  h.doc.errorScreen = errScreen;
  let pr = h.win.ytInitialPlayerResponse;
  h.doc.moviePlayer = { getPlayerResponse: () => pr, getVideoData: () => ({}), getCurrentTime: () => 0, loadVideoById: (id) => h.reloads.push(id), querySelector: () => null };
  h.win.JSON = { stringify: JSON.stringify, parse: JSON.parse };
  h.win.addEventListener = (t, fn) => { (winEv.get(t) || winEv.set(t, []).get(t)).push(fn); };
  h.win.removeEventListener = h.doc.addEventListener = h.doc.removeEventListener = () => {};
  const emit = (t) => (winEv.get(t) || []).forEach((fn) => fn({})), attr = () => h.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR);
  installPlayerShield({ win: h.win, doc: h.doc, config: { ...DEFAULT_CONFIG, enabled: true, proactiveAdShield: true }, stats: createStats(), natives: h.ctx.natives });
  assert.equal(attr(), '1');
  // 1. Watch -> Home (/): stays masked across start, page-data-updated, finish, and a background LOGIN_REQUIRED response
  h.win.location.href = 'https://www.youtube.com/'; h.win.location.pathname = '/';
  emit('yt-navigate-start'); assert.equal(attr(), '1'); assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  emit('yt-page-data-updated'); assert.equal(attr(), '1'); assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  emit('yt-navigate-finish'); assert.equal(attr(), '1'); assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  pr = { videoDetails: { videoId: 'vidBgHome' }, playabilityStatus: { status: 'LOGIN_REQUIRED' } };
  h.win.JSON.parse(JSON.stringify(pr));
  assert.equal(attr(), '1'); assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  // 2. Home (/) -> Watch B (genuine LOGIN_REQUIRED): stays masked on start, clears cleanly on /watch page-data-updated
  h.win.location.href = 'https://www.youtube.com/watch?v=vidGenB'; h.win.location.pathname = '/watch';
  emit('yt-navigate-start'); assert.equal(attr(), '1'); assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  pr = { videoDetails: { videoId: 'vidGenB' }, playabilityStatus: { status: 'LOGIN_REQUIRED' } };
  emit('yt-page-data-updated'); assert.equal(attr(), null); assert.equal(errScreen.style.getPropertyValue('display'), '');
  // 3. Watch A -> Watch B (recoverable 282054944): mask stays uninterrupted across start, page-data-updated, finish
  h.win.location.href = 'https://www.youtube.com/watch?v=vidNavA2'; pr = mk282('vidNavA2');
  emit('yt-navigate-finish'); assert.equal(attr(), '1');
  h.win.location.href = 'https://www.youtube.com/watch?v=vidRecB'; emit('yt-navigate-start'); assert.equal(attr(), '1');
  pr = mk282('vidRecB'); h.win.JSON.parse(JSON.stringify(pr)); assert.equal(attr(), '1');
  emit('yt-page-data-updated'); emit('yt-navigate-finish');
  assert.equal(attr(), '1'); assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  // 4. Watch (masked) -> /shorts/vidS: keeps watch mask across finish; findErrorScreenEl skips ytd-shorts #error-screen
  h.win.location.href = 'https://www.youtube.com/shorts/vidS'; h.win.location.pathname = '/shorts/vidS';
  emit('yt-navigate-start'); emit('yt-navigate-finish');
  assert.equal(attr(), '1'); assert.equal(errScreen.style.getPropertyValue('display'), 'none');
  const shortsErr = h.makeNode('yt-playability-error-supported-renderers', { id: 'error-screen' });
  shortsErr.closest = (sel) => (sel === 'ytd-shorts' ? h.makeNode('ytd-shorts') : null);
  assert.equal(findErrorScreenEl({
    querySelector: (sel) => (sel === 'yt-playability-error-supported-renderers#error-screen' ? shortsErr : null),
    getElementById: () => null,
  }), null);
  // 5. Watch (masked) -> excluded (/embed/vidE): clears mask on yt-navigate-finish
  h.win.location.href = 'https://www.youtube.com/watch?v=vidEmbedSrc'; h.win.location.pathname = '/watch';
  pr = mk282('vidEmbedSrc');
  emit('yt-navigate-start'); h.win.JSON.parse(JSON.stringify(pr));
  emit('yt-page-data-updated'); emit('yt-navigate-finish'); assert.equal(attr(), '1');
  h.win.location.href = 'https://www.youtube.com/embed/vidE'; h.win.location.pathname = '/embed/vidE';
  emit('yt-navigate-start'); emit('yt-navigate-finish');
  assert.equal(attr(), null); assert.equal(errScreen.style.getPropertyValue('display'), '');
});

test('watch-skeleton player box CSS guard: Section 11b reserves 16:9 dark box when #player-placeholder or #player.skeleton is absent', () => {
  const css = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
  for (const s of [
    'html[data-ytho-enabled="1"] #player.skeleton:not([hidden]):has(~ #watch-page-skeleton):not(:has(#player-placeholder)) #player-api:empty',
    'html[data-ytho-enabled="1"] body:not(:has(> #player.skeleton:not([hidden]))) #watch-page-skeleton',
    'padding-top: 80px;', '#watch-page-skeleton::before', 'aspect-ratio: 16 / 9;',
    '#watch-page-skeleton:not(.theater)::before', '#watch-page-skeleton.theater::before',
  ]) assert.equal(css.includes(s), true, `missing CSS: ${s}`);
});

test('retry exhaustion unmask: boot guard and dom recovery clear mask and unhide #error-screen when retries exhaust', () => {
  const mkErr = (h) => {
    const el = h.makeNode('yt-playability-error-supported-renderers', { id: 'error-screen' });
    el.textContent = 'Un problème est survenu. 282054944';
    el.appendChild(h.makeNode('a', { href: 'https://support.google.com/youtube/answer/9999999' }));
    return (h.doc.errorScreen = el);
  };
  const drain = (h, n) => { for (let i = 0; i < n; i++) { const t = h.timers.at(-1); assert.ok(t && !t.cleared); t.cb(); } };

  const hb = makeHarness({ videoId: 'vidExhBoot', pendingError: true });
  const errB = mkErr(hb), guard = createBootErrorGuard(hb.ctx, hb.env);
  guard.checkErr(); drain(hb, 59);
  assert.equal(hb.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), '1');
  assert.equal(errB.style.getPropertyValue('display'), 'none');
  drain(hb, 1);
  assert.equal(hb.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), null);
  assert.equal(errB.style.getPropertyValue('display'), '');
  assert.equal(hb.env.hasPendingError(), false);
  guard.dispose();

  const hd = makeHarness({ videoId: 'vidExhDom', pendingError: true });
  const errD = mkErr(hd), rec = createShieldDomRecovery(hd.ctx, hd.env);
  rec.checkErr(); drain(hd, 23);
  assert.equal(hd.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), '1');
  drain(hd, 1);
  assert.equal(hd.doc.documentElement.getAttribute(PS_SHIELD_RECOVERING_ATTR), null);
  assert.equal(errD.style.getPropertyValue('display'), '');
});
