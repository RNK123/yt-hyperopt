import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SHIELD_STALL_PATCHED_MS,
  SHIELD_STALL_UNPATCHED_MS,
  installPlayerShield,
} from '../src/core/player-shield.js';
import { installShieldIframeGuard } from '../src/core/player-shield/iframe-guard.js';

function makeColdWatchEnv(opts = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const timers = [];
  const reloads = [];

  const player = opts.player || {
    getCurrentTime: () => 0,
    getPlayerStateObject: () => ({ isBuffering: true }),
    getStatsForNerds: () => ({ buffer_health_seconds: '0.00 s', resolution: '0x0' }),
    getPlayerResponse: () => ({ videoDetails: { videoId: 'coldVid01' }, playabilityStatus: { status: 'OK' } }),
    loadVideoById: (id, t) => reloads.push({ id, t }),
  };

  const doc = {
    readyState: opts.readyState ?? 'complete',
    hidden: opts.hidden ?? false,
    getElementById: (id) => (id === 'movie_player' ? player : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: () => {},
  };

  class MockTextEncoder {
    encode(str) {
      return new globalThis.TextEncoder().encode(str);
    }
  }

  const win = {
    document: doc,
    location: {
      href: opts.href || 'https://www.youtube.com/watch?v=coldVid01',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
    },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    TextEncoder: MockTextEncoder,
    TextDecoder: globalThis.TextDecoder,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: () => {},
  };

  const natives = {
    setTimeout: (fn, ms) => {
      const entry = { id: timers.length + 1, fn, ms, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout: (id) => {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
  };

  const config = {
    enabled: true,
    proactiveAdShield: true,
    trimWatchPayload: true,
    cleanMenus: true,
  };
  const stats = {
    playerShieldPatched: 0,
    playerShieldRecoveries: 0,
    playerShieldToastsHidden: 0,
  };

  const ctx = { win, doc, config, stats, natives, ...(opts.ctxExtra || {}) };
  return {
    ctx,
    win,
    doc,
    timers,
    reloads,
    emitDoc: (type, ev = {}) => {
      const list = docListeners.get(type) || [];
      for (const fn of list) fn({ type, ...ev });
    },
    emitWin: (type, ev = {}) => {
      const list = winListeners.get(type) || [];
      for (const fn of list) fn({ type, ...ev });
    },
  };
}

test('cold-watch stall watchdog: never arms while doc.hidden, re-arms on visibilitychange->visible with 5000ms', () => {
  assert.equal(SHIELD_STALL_UNPATCHED_MS, 5000);
  const env = makeColdWatchEnv({ hidden: true, readyState: 'complete' });
  installPlayerShield(env.ctx);

  const video = { tagName: 'VIDEO', seeking: false, readyState: 2, isConnected: true, closest: () => null };
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 0, 'must not arm stall timer in background tab');

  env.doc.hidden = false;
  env.emitDoc('visibilitychange');
  assert.equal(env.timers.length, 1, 'must re-arm on visibilitychange->visible');
  assert.equal(env.timers[0].ms, SHIELD_STALL_UNPATCHED_MS);

  env.timers[0].fn();
  assert.equal(env.reloads.length, 1);
  assert.equal(env.reloads[0].id, 'coldVid01');
});

test('cold-watch stall watchdog: never arms while doc.readyState !== complete, re-arms on load with 5000ms and recovers start stall', () => {
  const env = makeColdWatchEnv({ hidden: false, readyState: 'interactive' });
  installPlayerShield(env.ctx);

  const video = { tagName: 'VIDEO', seeking: false, readyState: 0, isConnected: true, closest: () => null };
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.length, 0, 'must not arm while doc.readyState is interactive');

  env.doc.readyState = 'complete';
  env.emitWin('load');
  assert.equal(env.timers.length, 1, 'must re-arm on window load once readyState is complete');
  assert.equal(env.timers[0].ms, SHIELD_STALL_UNPATCHED_MS);

  env.timers[0].fn();
  assert.equal(env.reloads.length, 1, 'genuine start stall on cold load still recovers after load+visible');
  assert.equal(env.reloads[0].id, 'coldVid01');
});

test('cold-watch stall watchdog: SPA nav and patched videos still recover genuine stalls', () => {
  const envSpa = makeColdWatchEnv({ hidden: false, readyState: 'complete' });
  installPlayerShield(envSpa.ctx);
  envSpa.emitWin('yt-navigate-finish');

  const videoSpa = { tagName: 'VIDEO', seeking: false, readyState: 0, closest: () => null };
  envSpa.emitDoc('waiting', { target: videoSpa });
  assert.equal(envSpa.timers.length, 1, 'SPA nav should still arm stall watchdog');
  assert.equal(envSpa.timers[0].ms, SHIELD_STALL_UNPATCHED_MS);
  envSpa.timers[0].fn();
  assert.equal(envSpa.reloads.length, 1);

  const envPatched = makeColdWatchEnv({ hidden: false, readyState: 'complete' });
  const shield = installPlayerShield(envPatched.ctx);
  shield.markPrefetchClaimed('coldVid01');

  const videoPatched = { tagName: 'VIDEO', seeking: false, readyState: 0, closest: () => null };
  envPatched.emitDoc('waiting', { target: videoPatched });
  assert.equal(envPatched.timers.length, 1, 'patched video should still arm stall watchdog');
  assert.equal(envPatched.timers[0].ms, SHIELD_STALL_PATCHED_MS);
  envPatched.timers[0].fn();
  assert.equal(envPatched.reloads.length, 1);
});

test('iframe-guard: non-iframe insertions exit early without touching win.frames, while about:blank iframes are still patched', () => {
  let framesLengthReads = 0;
  const framesArr = [];
  const framesProxy = new Proxy(framesArr, {
    get(target, prop, receiver) {
      if (prop === 'length') framesLengthReads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });

  function FakeNode() {}
  FakeNode.prototype.appendChild = function appendChild(node) { return node; };
  FakeNode.prototype.insertBefore = function insertBefore(node) { return node; };
  function FakeElement() {}
  FakeElement.prototype.append = function append() {};
  FakeElement.prototype.prepend = function prepend() {};
  FakeElement.prototype.replaceWith = function replaceWith() {};

  const origAppendChild = FakeNode.prototype.appendChild;
  const origInsertBefore = FakeNode.prototype.insertBefore;
  const origAppend = FakeElement.prototype.append;
  const origPrepend = FakeElement.prototype.prepend;
  const origReplaceWith = FakeElement.prototype.replaceWith;

  class MockHTMLIFrameElement {
    constructor(src, cw) {
      this.nodeType = 1;
      this.tagName = 'IFRAME';
      this.src = src;
      this._cw = cw;
    }
    get contentWindow() { return this._cw; }
    get contentDocument() { return { defaultView: this._cw }; }
  }

  const win = {
    document: {},
    frames: framesProxy,
    Node: FakeNode,
    Element: FakeElement,
    HTMLIFrameElement: MockHTMLIFrameElement,
  };
  const config = { enabled: true, proactiveAdShield: true };
  installShieldIframeGuard(win, config);

  assert.equal(FakeNode.prototype.appendChild, origAppendChild, 'Node.prototype.appendChild must not be wrapped');
  assert.equal(FakeNode.prototype.insertBefore, origInsertBefore, 'Node.prototype.insertBefore must not be wrapped');
  assert.equal(FakeElement.prototype.append, origAppend, 'Element.prototype.append must not be wrapped');
  assert.equal(FakeElement.prototype.prepend, origPrepend, 'Element.prototype.prepend must not be wrapped');
  assert.equal(FakeElement.prototype.replaceWith, origReplaceWith, 'Element.prototype.replaceWith must not be wrapped');

  const parent = Object.assign(new FakeElement(), { isConnected: true });
  const div = { nodeType: 1, tagName: 'DIV' };
  const text = { nodeType: 3 };
  const singleDivFrag = {
    nodeType: 11,
    firstElementChild: div,
    lastElementChild: div,
  };

  FakeNode.prototype.appendChild.call(parent, div);
  FakeNode.prototype.insertBefore.call(parent, text, null);
  FakeElement.prototype.append.call(parent, div, 'hello', text);
  FakeNode.prototype.appendChild.call(parent, singleDivFrag);
  assert.equal(framesLengthReads, 0, 'non-iframe nodes and single-div fragments must not touch win.frames.length');

  let cwFetchCalled = 0;
  const cw = {
    location: { href: 'about:blank' },
    fetch: () => { cwFetchCalled += 1; return Promise.resolve({}); },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
  };
  const iframe = new MockHTMLIFrameElement('about:blank', cw);
  const origCwFetch = cw.fetch;
  FakeNode.prototype.appendChild.call(parent, iframe);
  const accessedCw = iframe.contentWindow;
  assert.equal(accessedCw, cw);
  assert.notEqual(cw.fetch, origCwFetch, 'about:blank iframe contentWindow.fetch must still be wrapped');
  cw.fetch('https://www.youtube.com/api/timedtext?v=abc');
  assert.equal(cwFetchCalled, 1, 'non-player URLs in about:blank iframe pass through untouched');
});

test('request-hooks: TextEncoder.encode and JSON.parse fast-exit for non-player / non-YouTube strings', () => {
  let feedCalls = 0;
  let wnCalls = 0;
  let menuCalls = 0;
  const env = makeColdWatchEnv({
    ctxExtra: {
      onFeedParsed: () => { feedCalls += 1; },
      onWatchNextParsed: () => { wnCalls += 1; },
      onMenuParsed: () => { menuCalls += 1; },
    },
  });
  installPlayerShield(env.ctx);

  const enc = new env.win.TextEncoder();
  const shortStr = '{"a":1,"b":2}';
  const plainStr = 'plain non-json text that is definitely longer than forty eight characters';
  const nonPlayerJson = JSON.stringify({ hello: 'world', count: 12345, items: ['a', 'b', 'c', 'd'] });
  assert.equal(new TextDecoder().decode(enc.encode(shortStr)), shortStr);
  assert.equal(new TextDecoder().decode(enc.encode(plainStr)), plainStr);
  assert.equal(new TextDecoder().decode(enc.encode(nonPlayerJson)), nonPlayerJson);

  // Valid player payload is still patched through TextEncoder.encode
  const playerPayload = JSON.stringify({
    videoId: 'coldVid01',
    context: { client: { clientName: 'WEB', configInfo: { appInstallData: 'tok' } } },
    playbackContext: { contentPlaybackContext: { currentUrl: '/watch?v=coldVid01' } },
  });
  const patchedObj = JSON.parse(new TextDecoder().decode(enc.encode(playerPayload)));
  assert.equal(patchedObj.params, 'eAFgAQ');
  assert.equal('appInstallData' in patchedObj.context.client.configInfo, false);

  // JSON.parse hot path skips non-YouTube objects/arrays without invoking trimmers
  const plainParsed = env.win.JSON.parse('{"alpha":1,"beta":2,"gamma":"three","delta":true}');
  assert.equal(plainParsed.alpha, 1);
  const plainArr = env.win.JSON.parse('["one","two","three","four","five"]');
  assert.equal(plainArr.length, 5);
  assert.equal(feedCalls, 0);
  assert.equal(wnCalls, 0);
  assert.equal(menuCalls, 0);
});

test('cold-watch stall watchdog: yt-navigate-finish after load re-arms active buffering video and recovers unstarted spinner stall without reloading user-paused video', () => {
  const video = { tagName: 'VIDEO', seeking: false, paused: false, ended: false, readyState: 0, isConnected: true, closest: () => null };
  let pso = { isBuffering: true, isPaused: false, isUnstarted: true, isOrWillBePlaying: true };
  const reloads = [];
  const env = makeColdWatchEnv({
    hidden: false,
    readyState: 'loading',
    player: {
      getCurrentTime: () => 0,
      getPlayerStateObject: () => pso,
      getStatsForNerds: () => ({ buffer_health_seconds: '0.00 s', resolution: '0x0' }),
      getPlayerResponse: () => ({ videoDetails: { videoId: 'coldVid01' }, playabilityStatus: { status: 'OK' } }),
      querySelector: (sel) => (sel === 'video' ? video : null),
      loadVideoById: (id, t) => reloads.push({ id, t }),
    },
  });
  installPlayerShield(env.ctx);

  // Real YouTube cold-load order: waiting (loading) -> load (complete) -> yt-navigate-finish (72ms later)
  env.emitDoc('waiting', { target: video });
  assert.equal(env.timers.filter((t) => !t.cleared).length, 0);

  env.doc.readyState = 'complete';
  env.emitWin('load');
  assert.equal(env.timers.filter((t) => !t.cleared).length, 1);

  env.emitWin('yt-navigate-finish');
  const activeTimers = env.timers.filter((t) => !t.cleared && t.ms === SHIELD_STALL_UNPATCHED_MS);
  assert.equal(activeTimers.length, 1, 'yt-navigate-finish must re-arm watchdog for actively buffering video');

  // Even if <video>.paused is still true while YouTube shows an unstarted buffering spinner, recovery must fire
  video.paused = true;
  activeTimers[0].fn();
  assert.equal(reloads.length, 1);
  assert.equal(reloads[0].id, 'coldVid01');

  // Genuinely user-paused video must never arm or reload
  pso = { isBuffering: false, isPaused: true, isUnstarted: false, isOrWillBePlaying: false };
  const timersBeforePaused = env.timers.length;
  env.emitWin('yt-navigate-finish');
  assert.equal(env.timers.length, timersBeforePaused, 'user-paused video must not arm stall watchdog');
});
