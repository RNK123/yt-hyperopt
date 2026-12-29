import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createActivePanelItemSync } from '../src/core/polymer-optimizer/watch-panels.js';
import { restoreCaptionTracksInResponse } from '../src/core/player-shield/payload.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { installShieldIframeGuard } from '../src/core/player-shield/iframe-guard.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { wtPreparseJson, wtMakeFastCachedResponse } from '../src/core/watch-turbo/constants.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';
import { getColdFeedSets } from '../src/core/polymer-optimizer/cold-feed-helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function makeCaptionPr(url = 'https://www.youtube.com/api/timedtext?v=fxydl-t7F-8&sparams=ip,v&lang=en', videoId = 'fxydl-t7F-8') {
  return {
    videoDetails: { videoId },
    playabilityStatus: { status: 'OK' },
    adPlacements: [{ dummy: 1 }],
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [{ baseUrl: url, languageCode: 'en', kind: 'asr' }],
      },
    },
  };
}

function makeShieldCtx(overrides = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=fxydl-t7F-8&t=924s',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=fxydl-t7F-8&t=924s',
    },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    Response,
    addEventListener(ev, fn) { (winListeners.get(ev) || winListeners.set(ev, []).get(ev)).push(fn); },
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    ...(overrides.win || {}),
  };
  const doc = {
    readyState: 'complete',
    getElementById: () => null,
    querySelector: () => null,
    addEventListener(ev, fn) { (docListeners.get(ev) || docListeners.set(ev, []).get(ev)).push(fn); },
    removeEventListener() {},
    ...(overrides.doc || {}),
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, ...(overrides.config || {}) };
  const stats = createStats();
  const natives = { setTimeout, clearTimeout, fetch: async () => new Response('{}'), ...(overrides.natives || {}) };
  return { win, doc, config, stats, natives };
}

test('Bug 1 CSS: suppresses pointer :focus-within on inactive chapters while keeping :focus-visible and zero content-visibility thrash', () => {
  const css = fs.readFileSync(path.join(root, 'extension', 'content.css'), 'utf8');
  assert.ok(
    css.includes('html[data-ytho-enabled="1"] :is(ytd-macro-markers-list-item-renderer, macro-markers-panel-item-view-model):focus-within:not([active]):not(:hover):not(:has(:focus-visible))'),
    'expected :focus-within suppression selector for chapter marker renderers'
  );
  assert.match(
    css,
    /:is\(ytd-macro-markers-list-item-renderer,\s*macro-markers-panel-item-view-model\):focus-within:not\(\[active\]\):not\(:hover\):not\(:has\(:focus-visible\)\)\s*\{\s*background-color:\s*transparent\s*!important;/
  );
  assert.doesNotMatch(css, /:focus-within[^{]*\{[^}]*content-visibility\s*:/);
  assert.doesNotMatch(css, /ytd-macro-markers-list-item-renderer[^{]*\{[^}]*content-visibility\s*:/);
});

test('Bug 1 watch-panels: syncEntity.activeItemIndex overrides stale scrollController.activeItem and clears stale [active] siblings even when target is already active', () => {
  class FakeCustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  }
  const win = {
    CustomEvent: FakeCustomEvent,
    queueMicrotask: (fn) => fn(),
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = { addEventListener() {}, removeEventListener() {} };
  const sync = createActivePanelItemSync(win, doc, { enabled: true }, () => null, () => {});

  const makeItem = (idx, stickyAttr = false) => {
    let active = false;
    const events = [];
    return {
      idx,
      isConnected: true,
      events,
      get active() { return active; },
      set active(v) { active = Boolean(v); },
      hasAttribute(name) { return name === 'active' && active; },
      removeAttribute(name) { if (name === 'active') active = false; },
      dispatchEvent(ev) {
        events.push(ev);
        if (ev.type === 'yt-synced-panel-active-item-update' && !stickyAttr) {
          active = Boolean(ev.detail?.active);
        }
      },
    };
  };

  // (a) syncEntity.activeItemIndex = 2 overrides stale sc.activeItem = items[1]
  const items = [makeItem(0), makeItem(1), makeItem(2)];
  items[1].active = true;
  const sc = { activeItem: items[1], getItemByIndex: (i) => items[i] };
  const listEl = {
    contains: (el) => items.includes(el),
    querySelectorAll: (sel) => (sel.includes('[active]') ? items.filter((it) => it.hasAttribute('active')) : items),
    childElementCount: items.length,
    scrollController: sc,
    syncEntity: { activeItemIndex: 2 },
  };
  sync.reconcileMarkerList(listEl);
  assert.equal(sc.activeItem, items[2], 'scrollController.activeItem updated to syncEntity index');
  assert.equal(items[1].hasAttribute('active'), false, 'stale item 1 deactivated');
  assert.equal(items[2].hasAttribute('active'), true, 'target item 2 activated');

  // (b) target item 2 ALREADY active, while sibling item 0 has sticky stale [active] attribute
  const stickyItems = [makeItem(0, true), makeItem(1), makeItem(2)];
  stickyItems[0].active = true;
  stickyItems[2].active = true;
  const sc2 = { activeItem: stickyItems[2], getItemByIndex: (i) => stickyItems[i] };
  const listEl2 = {
    contains: (el) => stickyItems.includes(el),
    querySelectorAll: (sel) => (sel.includes('[active]') ? stickyItems.filter((it) => it.hasAttribute('active')) : stickyItems),
    childElementCount: stickyItems.length,
    scrollController: sc2,
    syncEntity: { activeItemIndex: 2 },
  };
  sync.reconcileMarkerList(listEl2);
  assert.equal(stickyItems[0].hasAttribute('active'), false, 'stale active sibling stripped even when target was already active');
  assert.equal(stickyItems[2].hasAttribute('active'), true, 'target stays active');
});

test('Bug 2 restoreCaptionTracksInResponse: handles direct PR, wrapper, wrapped/bare arrays, and respects signed sparams', () => {
  const direct = makeCaptionPr();
  assert.equal(restoreCaptionTracksInResponse(direct), true);
  assert.match(direct.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /[?&]exp=xpe(?:&|$)/);
  assert.equal(restoreCaptionTracksInResponse(direct), false, 'idempotent once exp=xpe is present');

  const wrapped = { playerResponse: makeCaptionPr() };
  assert.equal(restoreCaptionTracksInResponse(wrapped), true);
  assert.match(wrapped.playerResponse.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /[?&]exp=xpe/);

  const arrWrapped = [{ playerResponse: makeCaptionPr() }];
  assert.equal(restoreCaptionTracksInResponse(arrWrapped), true);
  assert.match(arrWrapped[0].playerResponse.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /[?&]exp=xpe/);

  const arrBare = [makeCaptionPr()];
  assert.equal(restoreCaptionTracksInResponse(arrBare), true);
  assert.match(arrBare[0].captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /[?&]exp=xpe/);

  const signed = makeCaptionPr('https://www.youtube.com/api/timedtext?v=fxydl-t7F-8&sparams=ip,exp,v&lang=en');
  assert.equal(restoreCaptionTracksInResponse(signed), false, 'must not mutate URL when exp is in sparams');
});

test('Bug 2 player-shield: restores exp=xpe when proactiveAdShield=false, wraps res.clone().json(), hooks XHR responseType=json, and guards 0-byte timedtext', async () => {
  let reloadCalls = 0;
  const livePr = makeCaptionPr();
  const fakePlayer = {
    getPlayerResponse: () => livePr,
    setOption(mod, key, val) {
      if (mod === 'captions' && key === 'reload' && val === true) reloadCalls += 1;
    },
  };
  const ctx = makeShieldCtx({
    config: { proactiveAdShield: false },
    doc: { getElementById: (id) => (id === 'movie_player' ? fakePlayer : null) },
  });
  const shield = installPlayerShield(ctx);

  // (a) proactiveAdShield=false still restores exp=xpe without stripping ads
  const prOff = makeCaptionPr();
  ctx.onPlayerResponseParsed(prOff);
  assert.match(prOff.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /exp=xpe/);
  assert.ok(Array.isArray(prOff.adPlacements), 'ads untouched when proactiveAdShield=false');

  // (b) handleFetchResponse wraps both res.json() and res.clone().json()
  const rawRes = new Response(JSON.stringify(makeCaptionPr()), { status: 200 });
  const shieldedRes = await shield.handleFetchResponse('/youtubei/v1/player?prettyPrint=false', Promise.resolve(rawRes), 'player');
  const clonedData = await shieldedRes.clone().json();
  const directData = await shieldedRes.json();
  assert.match(clonedData.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /exp=xpe/);
  assert.match(directData.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /exp=xpe/);

  // (c) handleXhrSend hooks xhr.response for responseType='json'
  const xhrPr = makeCaptionPr();
  class FakeXhr {
    constructor() {
      this.readyState = 4;
      this.responseType = 'json';
      this._resp = xhrPr;
    }
    get response() { return this._resp; }
  }
  const xhr = new FakeXhr();
  shield.handleXhrSend('https://www.youtube.com/youtubei/v1/player', '{}', xhr, FakeXhr.prototype);
  const readResp = xhr.response;
  assert.match(readResp.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /exp=xpe/);

  // (d) handleEmptyTimedtext repairs live player tracks and reloads captions once per videoId
  assert.equal(shield.handleEmptyTimedtext('https://www.youtube.com/api/timedtext?v=fxydl-t7F-8&lang=en'), true);
  assert.match(livePr.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /exp=xpe/);
  assert.equal(reloadCalls, 1);
  assert.equal(shield.handleEmptyTimedtext('https://www.youtube.com/api/timedtext?v=fxydl-t7F-8&lang=en'), false);
  assert.equal(reloadCalls, 1);
});

test('Bug 2 iframe-guard: same-origin iframe XHR responseType=json runs handleXhrSend and restores exp=xpe', () => {
  const ctx = makeShieldCtx({ config: { proactiveAdShield: false } });
  const shield = installPlayerShield(ctx);
  const cwPr = makeCaptionPr();

  class CwXhr {
    constructor() {
      this.readyState = 4;
      this.responseType = 'json';
      this._resp = cwPr;
    }
    open() {}
    send() {}
    get response() { return this._resp; }
  }
  const cw = {
    fetch: async () => new Response('{}'),
    XMLHttpRequest: CwXhr,
    JSON: { parse: JSON.parse },
    TextEncoder,
  };
  class FakeHTMLIFrameElement {
    constructor(winRef) {
      this.tagName = 'IFRAME';
      this.src = 'about:blank';
      this._cw = winRef;
    }
    get contentWindow() { return this._cw; }
  }
  const win = {
    frames: [cw],
    document: null,
    HTMLIFrameElement: FakeHTMLIFrameElement,
  };
  installShieldIframeGuard(win, ctx.config, {
    isActiveForCurrentPage: () => false,
    handleParsedResponse: ctx.onPlayerResponseParsed,
    handleFetchResponse: shield.handleFetchResponse,
    handleXhrSend: shield.handleXhrSend,
  });

  const iframeEl = new FakeHTMLIFrameElement(cw);
  const patchedCw = iframeEl.contentWindow;
  const xhr = new patchedCw.XMLHttpRequest();
  xhr.open('POST', 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false');
  xhr.send('{}');
  assert.match(xhr.response.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /exp=xpe/);
});

test('Bug 2 watch-turbo constants: wtPreparseJson and wtMakeFastCachedResponse invoke ctx.onPlayerResponseParsed', async () => {
  const seen = [];
  const ctx = {
    win: { Response, JSON },
    config: { enabled: true },
    hasJsonParseHook: false,
    onPlayerResponseParsed: (obj) => {
      seen.push(obj);
      restoreCaptionTracksInResponse(obj);
    },
  };
  const parsed = wtPreparseJson(ctx, null, JSON.stringify(makeCaptionPr()));
  assert.equal(seen.length, 1);
  assert.match(parsed.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /exp=xpe/);

  const pr2 = makeCaptionPr();
  const res = wtMakeFastCachedResponse({ Response }, { parsedObj: pr2, bodyText: JSON.stringify(pr2), statusText: 'OK', contentType: 'application/json' }, ctx);
  const json = await res.json();
  assert.match(json.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl, /exp=xpe/);
  assert.equal(seen.length, 2);
});

test('Bug 2 net-pipeline: observes HTTP 200 content-length:0 /api/timedtext without pot= while preserving exact Promise identity', async () => {
  const emptyCalls = [];
  let nextPromise = null;
  const win = {
    location: { origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=fxydl-t7F-8' },
  };
  const nativeFetch = () => nextPromise;
  installNetPipeline(
    { win, natives: { fetch: nativeFetch }, config: { ...DEFAULT_CONFIG, enabled: true } },
    { playerShield: { handleEmptyTimedtext: (url) => emptyCalls.push(url) } }
  );

  // Missing pot= and 0-byte 200 -> triggers callback & keeps exact promise identity
  nextPromise = Promise.resolve(new Response('', { status: 200, headers: { 'content-length': '0' } }));
  const ret1 = win.fetch('https://www.youtube.com/api/timedtext?v=fxydl-t7F-8&lang=en');
  assert.strictEqual(ret1, nextPromise, 'must preserve exact downstream promise identity');
  await ret1;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(emptyCalls.length, 1);

  // With pot= -> ignored
  nextPromise = Promise.resolve(new Response('', { status: 200, headers: { 'content-length': '0' } }));
  const ret2 = win.fetch('https://www.youtube.com/api/timedtext?v=fxydl-t7F-8&lang=en&pot=abc123');
  assert.strictEqual(ret2, nextPromise);
  await ret2;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(emptyCalls.length, 1);

  // Non-zero content-length -> ignored
  nextPromise = Promise.resolve(new Response('{"events":[]}', { status: 200, headers: { 'content-length': '13' } }));
  const ret3 = win.fetch('https://www.youtube.com/api/timedtext?v=fxydl-t7F-8&lang=en');
  assert.strictEqual(ret3, nextPromise);
  await ret3;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(emptyCalls.length, 1);
});

test('Bug 3 cold-feed-helpers + idle-scheduler: keeps guide immediate on Home/Search and accelerates yt-icon priority 0 delay 10 jobs', async () => {
  const sets = getColdFeedSets();
  assert.equal(sets.appDeferSlots.has('guide'), false);
  assert.equal(sets.appDeferSlots.has('mini-guide'), false);
  assert.equal(sets.appDeferSlots.has('miniGuide'), false);
  assert.equal(sets.appDeferCids.has('guide'), false);
  assert.equal(sets.appDeferCids.has('mini-guide'), false);
  assert.equal(sets.appDeferSlots.has('popup'), true);
  assert.equal(sets.appDeferSlots.has('miniplayer'), true);
  assert.equal(sets.mediaAppDeferSlots.has('guide'), true);
  assert.equal(sets.mediaAppDeferCids.has('mini-guide'), true);

  const nativeCalls = [];
  const win = {
    location: { pathname: '/' },
    yt: {
      scheduler: {
        instance: {
          setPriorityThreshold() {},
          enablePriorityThreshold() {},
          clearPriorityThreshold() {},
          addJob(fn, prio, delay) {
            nativeCalls.push({ prio, delay });
            return nativeCalls.length;
          },
          addLowPriorityJob() { return 0; },
          cancelJob() {},
          isJobPending() { return false; },
        },
      },
    },
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  };
  const stats = createStats();
  const boost = createIdleSchedulerBoost({
    win,
    doc: { readyState: 'loading', addEventListener() {} },
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true, warpHydrationBoost: true },
    stats,
    natives: { setTimeout, clearTimeout },
  });
  boost.wrapYt();

  const inst = win.yt.scheduler.instance;
  let iconRan = 0;
  const id = inst.addJob(() => { iconRan += 1; }, 0, 10);
  assert.ok(id < 0, 'priority 0 delay 10 yt-icon job promoted to cooperative uiSliceQueue');
  assert.equal(nativeCalls.length, 0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(iconRan, 1, 'promoted yt-icon job executed cooperatively');

  // priority 0 delay 0 and delay 5000 stay on native scheduler
  inst.addJob(() => {}, 0, 0);
  inst.addJob(() => {}, 0, 5000);
  assert.equal(nativeCalls.length, 2);

  // When player holds schedThreshold >= 4, priority 0 delay 10 is NOT promoted
  inst.setPriorityThreshold(4);
  inst.addJob(() => {}, 0, 10);
  assert.equal(nativeCalls.length, 3);
  inst.clearPriorityThreshold();
  boost.markNavStart();
  const navId = inst.addJob(() => { iconRan += 1; }, 0, 10);
  assert.ok(navId < 0, 'icon hydration re-armed after SPA markNavStart');
});
