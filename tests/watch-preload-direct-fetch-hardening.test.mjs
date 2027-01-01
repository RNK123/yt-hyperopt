import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { plaAppendPreloadLink } from '../src/core/page-load-accelerator/cold-preload.js';
import { installSponsorBlock } from '../src/core/sponsorblock.js';
import { tatFetchTitleDirect } from '../src/core/title-antitranslate/dom-utils.js';

function makeFakeTimers() {
  const timers = new Map();
  let nextId = 1;
  return {
    timers,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    runAll() {
      const entries = [...timers.entries()];
      for (const [id, t] of entries) {
        if (!timers.has(id)) continue;
        timers.delete(id);
        t.fn();
      }
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function makePreloadEnv() {
  const fake = makeFakeTimers();
  const winListeners = new Map();
  const removed = [];
  const link = {
    tagName: 'LINK',
    rel: 'preload',
    listeners: new Map(),
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const arr = this.listeners.get(ev) || [];
      this.listeners.set(ev, arr.filter((f) => f !== fn));
    },
    remove() {
      removed.push('remove');
    },
    setAttribute() {},
  };
  const head = {
    appendChild(el) {
      return el;
    },
    removeChild(el) {
      removed.push(el);
      return el;
    },
  };
  const doc = {
    defaultView: null,
    createElement(tag) {
      if (tag === 'link') {
        link.tagName = 'LINK';
        return link;
      }
      return { tagName: tag.toUpperCase() };
    },
  };
  const win = {
    setTimeout: fake.setTimeout,
    clearTimeout: fake.clearTimeout,
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const arr = winListeners.get(ev) || [];
      winListeners.set(ev, arr.filter((f) => f !== fn));
    },
  };
  doc.defaultView = win;
  return { fake, win, winListeners, doc, head, link, removed };
}

test('preload harden: injected <link rel=preload> removed after short timer and listeners cleaned', () => {
  const { fake, winListeners, doc, head, link, removed } = makePreloadEnv();
  const out = plaAppendPreloadLink(doc, head, 'image', 'https://i.ytimg.com/vi/abc/hq.jpg', false);
  assert.equal(out, link);
  assert.equal(fake.timers.size, 1);
  const [[, timer]] = [...fake.timers.entries()];
  assert.ok(timer.ms > 0 && timer.ms <= 4000, `preload lifetime timer must be short, got ${timer.ms}ms`);
  (winListeners.get('yt-navigate-start') || []).forEach((fn) => fn());
  assert.equal(removed.length, 1, 'SPA navigation must remove the preload link immediately');
  assert.equal(fake.timers.size, 0, 'timer must be cleared on removal');
  for (const ev of ['load', 'error', 'abort']) {
    assert.equal((link.listeners.get(ev) || []).length, 0);
  }
  for (const ev of ['yt-navigate-start', 'popstate', 'pagehide']) {
    assert.equal((winListeners.get(ev) || []).length, 0);
  }
});

test('preload harden: error/abort/load removes link immediately; timer path removes link too', () => {
  for (const ev of ['error', 'abort', 'load']) {
    const { fake, doc, head, link, removed } = makePreloadEnv();
    plaAppendPreloadLink(doc, head, 'script', 'https://www.youtube.com/s/player/x/base.js', true);
    const fns = link.listeners.get(ev) || [];
    assert.ok(fns.length >= 1, `expected ${ev} listener`);
    fns[0]();
    assert.equal(removed.length, 1);
    assert.equal(fake.timers.size, 0);
  }
  const env = makePreloadEnv();
  plaAppendPreloadLink(env.doc, env.head, 'style', 'https://www.youtube.com/s/player/x/www-player.css', false);
  env.fake.runAll();
  assert.equal(env.removed.length, 1, 'timer path must detach link');
  assert.equal(env.fake.timers.size, 0);
});

function makeVideo() {
  return {
    currentTime: 0,
    duration: 200,
    paused: true,
    playbackRate: 1,
    readyState: 4,
    isConnected: true,
    listeners: new Map(),
    addEventListener(t, fn) {
      this.listeners.set(t, fn);
    },
    removeEventListener(t) {
      this.listeners.delete(t);
    },
  };
}

function makeSponsorEnv(fetchImpl, fake) {
  const video = makeVideo();
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=directVid02' },
    crypto: webcrypto,
    AbortController: globalThis.AbortController,
  };
  const doc = {
    readyState: 'complete',
    getElementById: () => null,
    querySelector: (sel) => (sel === '#movie_player video' || sel === 'video' ? video : null),
    querySelectorAll: () => [],
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      style: {},
      children: [],
      appendChild() {},
      addEventListener() {},
      remove() {},
    }),
    addEventListener() {},
    removeEventListener() {},
  };
  installSponsorBlock({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { fetch: fetchImpl, setTimeout: fake.setTimeout, clearTimeout: fake.clearTimeout },
  });
  return { video };
}

test('sponsorblock direct fetch: hanging fetch aborts at timeout and clears timer', async () => {
  const fake = makeFakeTimers();
  let aborted = false;
  let fetchCalled = 0;
  makeSponsorEnv((url, opts) => {
    fetchCalled += 1;
    assert.ok(url.startsWith('https://sponsor.ajay.app/api/skipSegments/'));
    opts?.signal?.addEventListener?.('abort', () => {
      aborted = true;
    });
    return new Promise(() => {});
  }, fake);
  await flush();
  assert.equal(fetchCalled, 1);
  const timeoutEntry = [...fake.timers.entries()].find(([, t]) => t.ms >= 4000 && t.ms <= 5000);
  assert.ok(timeoutEntry, 'sponsorblock direct fetch must arm an abort timeout of ~4.5s');
  assert.equal(timeoutEntry[1].ms, 4500);
  timeoutEntry[1].fn();
  fake.clearTimeout(timeoutEntry[0]);
  await flush();
  assert.equal(aborted, true, 'abort signal must fire on timeout');
  assert.equal(fake.timers.size, 0, 'no timer may remain after timeout');
});

test('sponsorblock direct fetch: non-OK response cancels body', async () => {
  const fake = makeFakeTimers();
  let cancelled = 0;
  makeSponsorEnv(async () => ({
    ok: false,
    status: 500,
    body: {
      cancel() {
        cancelled += 1;
        return Promise.resolve();
      },
    },
  }), fake);
  await flush();
  assert.equal(cancelled, 1, 'non-OK response body must be cancelled');
  assert.equal(fake.timers.size, 0);
});

test('sponsorblock direct fetch: normal success still returns segments and cleans timer', async () => {
  const fake = makeFakeTimers();
  let cancelled = 0;
  let fetchCalled = 0;
  makeSponsorEnv(async () => {
    fetchCalled += 1;
    return {
      ok: true,
      status: 200,
      body: {
        cancel() {
          cancelled += 1;
          return Promise.resolve();
        },
      },
      json: async () => [
        {
          videoID: 'directVid02',
          segments: [{ UUID: 'seg-1', category: 'sponsor', actionType: 'skip', segment: [10, 40] }],
        },
      ],
    };
  }, fake);
  await flush();
  assert.equal(fetchCalled, 1, 'direct fetch must still run on success path');
  assert.equal(cancelled, 0, 'consumed success body must not be cancelled');
  const leftoverFetchTimer = [...fake.timers.values()].find((t) => t.ms === 4500);
  assert.equal(leftoverFetchTimer, undefined, 'timeout timer must be cleared on success');
});

test('title direct fetch: hanging fetch aborts at 5s timeout and cleans timer', async () => {
  const fake = makeFakeTimers();
  let aborted = false;
  const win = { AbortController: globalThis.AbortController };
  const natives = {
    fetch: (url, opts) => {
      assert.ok(url.startsWith('https://www.youtube.com/oembed?url='));
      opts?.signal?.addEventListener?.('abort', () => {
        aborted = true;
      });
      return new Promise(() => {});
    },
    setTimeout: fake.setTimeout,
    clearTimeout: fake.clearTimeout,
  };
  const pending = tatFetchTitleDirect(win, natives, 'dQw4w9WgXcQ', null);
  await flush();
  const timeoutEntry = [...fake.timers.entries()].find(([, t]) => t.ms >= 4000 && t.ms <= 5000);
  assert.ok(timeoutEntry, 'title direct fetch must arm an abort timeout');
  assert.equal(timeoutEntry[1].ms, 5000);
  fake.clearTimeout(timeoutEntry[0]);
  timeoutEntry[1].fn();
  const res = await pending;
  assert.equal(aborted, true);
  assert.deepEqual(res, { ok: false, title: null, notFound: false });
  assert.equal(fake.timers.size, 0, 'no timer may remain after timeout');
});

test('title direct fetch: non-OK and 404 cancel body; errors clean timer', async () => {
  const fake = makeFakeTimers();
  let cancelled500 = 0;
  let cancelled404 = 0;
  const win = { AbortController: globalThis.AbortController };
  const natives = {
    fetch: async () => ({
      ok: false,
      status: 500,
      body: {
        cancel() {
          cancelled500 += 1;
          return Promise.resolve();
        },
      },
    }),
    setTimeout: fake.setTimeout,
    clearTimeout: fake.clearTimeout,
  };
  const r500 = await tatFetchTitleDirect(win, natives, 'dQw4w9WgXcQ', null);
  assert.deepEqual(r500, { ok: false, title: null, notFound: false });
  assert.equal(cancelled500, 1);
  assert.equal(fake.timers.size, 0);
  const natives404 = {
    fetch: async () => ({
      ok: false,
      status: 404,
      body: {
        cancel() {
          cancelled404 += 1;
          return Promise.resolve();
        },
      },
    }),
    setTimeout: fake.setTimeout,
    clearTimeout: fake.clearTimeout,
  };
  const r404 = await tatFetchTitleDirect(win, natives404, 'dQw4w9WgXcQ', null);
  assert.deepEqual(r404, { ok: true, title: null, notFound: true });
  assert.equal(cancelled404, 1, '404 body must be cancelled');
  assert.equal(fake.timers.size, 0);
});

test('title direct fetch: normal success still resolves title', async () => {
  const fake = makeFakeTimers();
  const win = { AbortController: globalThis.AbortController };
  const natives = {
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ title: 'Ma vidéo' }),
    }),
    setTimeout: fake.setTimeout,
    clearTimeout: fake.clearTimeout,
  };
  const res = await tatFetchTitleDirect(win, natives, 'dQw4w9WgXcQ', null);
  assert.deepEqual(res, { ok: true, title: 'Ma vidéo', notFound: false });
  assert.equal(fake.timers.size, 0);
});

test('sponsorblock direct fetch: late response after timeout has its body cancelled safely', async () => {
  const fake = makeFakeTimers();
  let cancelled = 0;
  let resolveFetch;
  const fetchPromise = new Promise((resolve) => {
    resolveFetch = resolve;
  });
  makeSponsorEnv(() => fetchPromise, fake);
  await flush();
  const timeoutEntry = [...fake.timers.entries()].find(([, t]) => t.ms === 4500);
  assert.ok(timeoutEntry, 'sponsorblock direct fetch must arm a 4500ms timeout');
  fake.clearTimeout(timeoutEntry[0]);
  timeoutEntry[1].fn();
  await flush();
  resolveFetch({
    ok: true,
    status: 200,
    body: {
      cancel() {
        cancelled += 1;
        return Promise.reject(new Error('late cancel rejection'));
      },
    },
    json: async () => [],
  });
  await flush();
  await flush();
  assert.equal(cancelled, 1, 'late response body must be cancelled after timeout');
  assert.equal(fake.timers.size, 0, 'no timer may remain after late response');
});

test('title direct fetch: late response after timeout has its body cancelled safely', async () => {
  const fake = makeFakeTimers();
  let cancelled = 0;
  let resolveFetch;
  const fetchPromise = new Promise((resolve) => {
    resolveFetch = resolve;
  });
  const win = { AbortController: globalThis.AbortController };
  const natives = {
    fetch: () => fetchPromise,
    setTimeout: fake.setTimeout,
    clearTimeout: fake.clearTimeout,
  };
  const pending = tatFetchTitleDirect(win, natives, 'dQw4w9WgXcQ', null);
  await flush();
  const timeoutEntry = [...fake.timers.entries()].find(([, t]) => t.ms === 5000);
  assert.ok(timeoutEntry, 'title direct fetch must arm a 5000ms timeout');
  fake.clearTimeout(timeoutEntry[0]);
  timeoutEntry[1].fn();
  const res = await pending;
  assert.deepEqual(res, { ok: false, title: null, notFound: false });
  resolveFetch({
    ok: true,
    status: 200,
    body: {
      cancel() {
        cancelled += 1;
        return Promise.reject(new Error('late cancel rejection'));
      },
    },
    json: async () => ({ title: 'Late Title' }),
  });
  await flush();
  await flush();
  assert.equal(cancelled, 1, 'late title response body must be cancelled after timeout');
  assert.equal(fake.timers.size, 0, 'no timer may remain after late response');
});
