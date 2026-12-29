import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installPlayerShield } from '../src/core/player-shield.js';
import { installShieldRequestHooks } from '../src/core/player-shield/request-hooks.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import {
  FEED_AD_SUBSTRING_RE,
  FEED_AD_OR_AMBIENT_SUBSTRING_RE,
  trimBrowseOrSearchPayload,
} from '../src/core/payload-trimmer/raw-json.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function makeBaseDoc({ readyState = 'loading' } = {}) {
  const listeners = new Map();
  const links = [];
  const head = {
    appendChild(el) {
      links.push(el);
      return el;
    },
    querySelectorAll() {
      return [];
    },
  };
  return {
    readyState,
    head,
    documentElement: {
      getAttribute: () => null,
      setAttribute: () => {},
      removeAttribute: () => {},
    },
    links,
    createElement(tag) {
      const attrs = {};
      return {
        tagName: tag.toUpperCase(),
        attrs,
        setAttribute(k, v) {
          attrs[k] = String(v);
        },
        getAttribute(k) {
          return attrs[k] ?? null;
        },
      };
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    fire(type, ev = {}) {
      const list = (listeners.get(type) || []).slice();
      for (const fn of list) fn(ev);
    },
  };
}

function makeShieldCtx({ hasJsonParseHook = false, setTimeoutImpl = null, doc = null, pathname = '/watch' } = {}) {
  const timers = [];
  const win = {
    location: {
      href: `https://www.youtube.com${pathname}`,
      pathname,
      search: pathname === '/watch' ? '?v=vidTest1234' : '',
      hostname: 'www.youtube.com',
    },
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    addEventListener() {},
    removeEventListener() {},
  };
  const ctx = {
    win,
    doc: doc || makeBaseDoc({ readyState: 'complete' }),
    config: { ...DEFAULT_CONFIG, enabled: true },
    stats: createStats(),
    natives: {
      fetch: async () => ({ status: 200, json: async () => ({}) }),
      jsonParse: JSON.parse,
      jsonStringify: JSON.stringify,
      setTimeout: setTimeoutImpl || ((fn, ms) => {
        const id = timers.length + 1;
        timers.push({ id, fn, ms, cleared: false });
        return id;
      }),
      clearTimeout: (id) => {
        const t = timers.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
    },
    timers,
  };
  if (hasJsonParseHook) ctx.hasJsonParseHook = true;
  return ctx;
}

// 1. player-shield.js: skip wrapShieldResponse when ctx.hasJsonParseHook === true
test('player-shield handleFetchResponse skips wrapShieldResponse when hasJsonParseHook is true', async () => {
  const ctx = makeShieldCtx();
  const shield = installPlayerShield(ctx);
  // Request hooks set ctx.hasJsonParseHook = true during install
  assert.equal(ctx.hasJsonParseHook, true);

  const rawRes = { status: 200, json: async () => ({ ok: true }), clone() { return this; } };
  const inputPromise = Promise.resolve(rawRes);
  const outPromise = shield.handleFetchResponse('https://www.youtube.com/youtubei/v1/player', inputPromise, 'player');
  assert.equal(outPromise, inputPromise);
  const resolved = await outPromise;
  assert.equal(resolved.__ytHyperOptShielded, undefined);

  // Fallback: when hasJsonParseHook is absent/false, handleFetchResponse wraps .json()
  ctx.hasJsonParseHook = false;
  const fallbackRes = { status: 200, json: async () => ({ playabilityStatus: { status: 'OK' } }), clone() { return this; } };
  const wrapped = await shield.handleFetchResponse(
    'https://www.youtube.com/youtubei/v1/player',
    Promise.resolve(fallbackRes),
    'player'
  );
  assert.equal(wrapped.__ytHyperOptShielded, true);
});

// 2a. net-pipeline.js: skip wrapFeedResponseJson when ctx.hasJsonParseHook === true
test('net-pipeline skips wrapFeedResponseJson when hasJsonParseHook is true and wraps when absent', async () => {
  const makeEnv = (hasHook) => {
    const rawRes = {
      status: 200,
      json: async () => ({ contents: { twoColumnBrowseResultsRenderer: {} } }),
    };
    const nativeFetch = async () => rawRes;
    const win = {
      location: { href: 'https://www.youtube.com/', pathname: '/', search: '', hostname: 'www.youtube.com' },
      fetch: nativeFetch,
    };
    const ctx = {
      win,
      doc: makeBaseDoc({ readyState: 'complete' }),
      config: { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true },
      stats: createStats(),
      natives: { fetch: nativeFetch },
      onFeedParsed: () => {},
      hasJsonParseHook: hasHook,
    };
    installNetPipeline(ctx, {});
    return { win, rawRes };
  };

  const withHook = makeEnv(true);
  const resWithHook = await withHook.win.fetch('https://www.youtube.com/youtubei/v1/browse', { method: 'POST', body: '{}' });
  assert.equal(resWithHook.__ytHyperOptFeedTrimmed, undefined);

  const withoutHook = makeEnv(false);
  const resWithoutHook = await withoutHook.win.fetch('https://www.youtube.com/youtubei/v1/browse', { method: 'POST', body: '{}' });
  assert.equal(resWithoutHook.__ytHyperOptFeedTrimmed, true);
});

// 2b. net-pipeline.js: swap-pop in activeAsyncCalls release()
test('net-pipeline uses swap-pop instead of splice in activeAsyncCalls release()', async () => {
  const src = readSrc('src/core/net-pipeline.js');
  assert.doesNotMatch(src, /cur\.splice\(/);
  assert.match(src, /cur\[pos\]\s*=\s*cur\[last\]/);

  const resolvers = [];
  const nativeFetch = () => new Promise((resolve) => resolvers.push(resolve));
  const win = {
    location: { href: 'https://www.youtube.com/', pathname: '/', search: '', hostname: 'www.youtube.com' },
    fetch: nativeFetch,
  };
  const ctx = {
    win,
    doc: makeBaseDoc({ readyState: 'complete' }),
    config: { ...DEFAULT_CONFIG, enabled: true },
    stats: createStats(),
    natives: { fetch: nativeFetch },
  };
  installNetPipeline(ctx, {});
  const downstream = (input, init) => nativeFetch(input, init);
  win.fetch = downstream;

  const p1 = win.fetch('https://www.youtube.com/youtubei/v1/browse?a=1');
  const p2 = win.fetch('https://www.youtube.com/youtubei/v1/browse?a=2');
  const p3 = win.fetch('https://www.youtube.com/youtubei/v1/browse?a=3');
  assert.equal(resolvers.length, 3);
  // Resolve out of order: middle, last, first
  resolvers[1]({ status: 200 });
  resolvers[2]({ status: 200 });
  resolvers[0]({ status: 200 });
  await Promise.all([p1, p2, p3]);
});

// 3. player-shield/request-hooks.js: hyperShieldParse fast-bail & caption/shorts preservation
test('hyperShieldParse fast-bails without active sentinels and preserves captions/exp=xpe', () => {
  let playerCalls = 0;
  let feedCalls = 0;
  let wnCalls = 0;
  let menuCalls = 0;
  let shortsCalls = 0;
  const lastCaptionUrls = [];

  const jsonObj = { parse: JSON.parse, stringify: JSON.stringify };
  const ctx = {
    win: {
      JSON: jsonObj,
      location: { href: 'https://www.youtube.com/watch?v=abc', pathname: '/watch', search: '?v=abc', hostname: 'www.youtube.com' },
    },
    config: {
      ...DEFAULT_CONFIG,
      enabled: true,
      trimWatchPayload: true,
      hideLowViewRecs: true,
      cleanMenus: false,
    },
    stats: createStats(),
    natives: { jsonParse: JSON.parse, jsonStringify: JSON.stringify },
    onFeedParsed: () => { feedCalls += 1; },
    onWatchNextParsed: () => { wnCalls += 1; },
    onMenuParsed: () => { menuCalls += 1; },
    onShortsMetaParsed: () => { shortsCalls += 1; },
  };

  installShieldRequestHooks(ctx, {
    isActiveForCurrentPage: () => true,
    maybePatchObject: (o) => o,
    handleParsedResponse: (obj) => {
      playerCalls += 1;
      const tracks = obj?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (Array.isArray(tracks) && tracks[0]?.baseUrl) {
        if (!tracks[0].baseUrl.includes('exp=xpe')) {
          tracks[0].baseUrl += '&exp=xpe';
        }
        lastCaptionUrls.push(tracks[0].baseUrl);
      }
      return obj;
    },
  });

  // Unrelated JSON >= 24 chars: fast-bail (no callbacks)
  const unrelated = JSON.stringify({ someOtherKey: 'abcdefghijklmnopqrstuvwxyz0123456789' });
  jsonObj.parse(unrelated);
  assert.equal(playerCalls + feedCalls + wnCalls + menuCalls + shortsCalls, 0);

  // 'items' when cleanMenus is false: fast-bail
  jsonObj.parse(JSON.stringify({ items: [{ foo: 'barbaz1234567890' }] }));
  assert.equal(menuCalls, 0);

  // 'captions' sentinel still reaches handleParsedResponse
  const capPayload = JSON.stringify({
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [{ baseUrl: 'https://www.youtube.com/api/timedtext?v=abc&lang=en' }],
      },
    },
  });
  jsonObj.parse(capPayload);
  assert.equal(playerCalls, 1);
  assert.ok(lastCaptionUrls[0].includes('exp=xpe'));

  // 'videoDetails' sentinel still reaches onShortsMetaParsed when hideLowViewRecs is true
  jsonObj.parse(JSON.stringify({ videoDetails: { videoId: 'shortVid12345' } }));
  assert.equal(shortsCalls, 1);

  // cleanMenus enabled -> 'items' triggers onMenuParsed
  ctx.config.cleanMenus = true;
  jsonObj.parse(JSON.stringify({ items: [{ menuServiceItemRenderer: { id: '123456' } }] }));
  assert.equal(menuCalls, 1);
});

// 4. player-shield.js: scheduleDeferredErrCheck guard
test('player-shield skips blind 150ms deferred err timer when domRecoveryAttached and no pendingErrorRecovery', () => {
  const src = readSrc('src/core/player-shield.js');
  assert.match(src, /function scheduleDeferredErrCheck\(\)\s*\{\s*if \(!isFn\(natives\?\.setTimeout\)\) return;\s*if \(domRecoveryAttached && !pendingErrorRecovery\) return;/);

  const ctx = makeShieldCtx({ pathname: '/watch' });
  const shield = installPlayerShield(ctx);
  shield.attachDomRecovery(
    () => ({
      scrubUa() {},
      attachObs() {},
      checkErr() {},
      maskErr() {},
      showErr() {},
      armErrRetry() {},
      clearErrRetry() {},
      scanSnack() {},
      reload() {},
      dispose() {},
    }),
    () => ({ rearmPending() {}, clearStall() {} })
  );
  const timersBefore = ctx.timers.filter((t) => t.ms === 150).length;
  // Trigger unplayable response (idx < max) with domRecoveryAttached === true and pendingErrorRecovery === false
  ctx.onPlayerResponseParsed({
    videoDetails: { videoId: 'vidTest1234' },
    playabilityStatus: { status: 'UNPLAYABLE', reason: 'test' },
  });
  const timersAfter = ctx.timers.filter((t) => t.ms === 150).length;
  assert.equal(timersAfter, timersBefore);
});

// 5. payload-trimmer/raw-json.js: fast includes sentinel pre-filter
test('trimBrowseOrSearchPayload fast-bails without sentinels and preserves regex exports', () => {
  assert.ok(FEED_AD_SUBSTRING_RE instanceof RegExp);
  assert.ok(FEED_AD_OR_AMBIENT_SUBSTRING_RE instanceof RegExp);

  const src = readSrc('src/core/payload-trimmer/raw-json.js');
  assert.match(src, /if \(!ptHasFeedAdSubstring\(rawJsonText, Boolean\(config\.disableAmbientMode\)\)\)/);

  const clean = JSON.stringify({ contents: { twoColumnBrowseResultsRenderer: { tabs: [] } } });
  const resClean = trimBrowseOrSearchPayload(clean, { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, hideLowViewRecs: false });
  assert.equal(resClean.trimmedItems, 0);
  assert.equal(resClean.text, clean);

  const withAd = JSON.stringify({
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            content: {
              richGridRenderer: {
                contents: [
                  { richItemRenderer: { content: { adSlotRenderer: { id: 'a1' } } } },
                  { richItemRenderer: { content: { videoRenderer: { videoId: 'v1' } } } },
                ],
              },
            },
          },
        }],
      },
    },
  });
  const resAd = trimBrowseOrSearchPayload(withAd, { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, hideLowViewRecs: false });
  assert.ok(resAd.trimmedItems > 0);
  assert.equal(resAd.text.includes('adSlotRenderer'), false);

  const withAmbient = JSON.stringify({ cinematicContainerRenderer: { config: {} } });
  const noAmbientFlag = trimBrowseOrSearchPayload(withAmbient, {
    ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, hideLowViewRecs: false, disableAmbientMode: false,
  });
  assert.equal(noAmbientFlag.trimmedItems, 0);
  assert.equal(noAmbientFlag.text, withAmbient);
});

// 6. page-load-accelerator.js: gate warmAvatar at install and defer non-critical preconnects
test('page-load-accelerator gates install warmAvatar to channel paths and defers non-critical preconnects', () => {
  const src = readSrc('src/core/page-load-accelerator.js');
  assert.match(src, /if \(isChannelPath\(bootPath\)\) warmups\.warmAvatar\(\);/);

  const boot = (pathname) => {
    const doc = makeBaseDoc({ readyState: 'loading' });
    const win = {
      location: { href: `https://www.youtube.com${pathname}`, pathname, search: '', hostname: 'www.youtube.com' },
      addEventListener() {},
      removeEventListener() {},
    };
    const ctx = {
      win,
      doc,
      config: { ...DEFAULT_CONFIG, enabled: true, cdnPreconnect: true },
      stats: createStats(),
      natives: { fetch: async () => ({ status: 200, json: async () => ({}) }) },
    };
    installPageLoadAccelerator(ctx);
    const immediate = doc.links.filter((l) => (l.rel || l.attrs.rel) === 'preconnect').map((l) => l.href || l.attrs.href);
    doc.readyState = 'interactive';
    doc.fire('DOMContentLoaded');
    const afterReady = doc.links.filter((l) => (l.rel || l.attrs.rel) === 'preconnect').map((l) => l.href || l.attrs.href);
    return { immediate, afterReady };
  };

  const watch = boot('/watch');
  assert.ok(watch.immediate.includes('https://i.ytimg.com'));
  assert.ok(watch.immediate.includes('https://www.gstatic.com'));
  assert.equal(watch.immediate.includes('https://fonts.gstatic.com'), false);
  assert.equal(watch.immediate.includes('https://yt3.ggpht.com'), false);
  assert.ok(watch.afterReady.includes('https://fonts.gstatic.com'));
  assert.ok(watch.afterReady.includes('https://yt3.ggpht.com'));

  const channel = boot('/@SomeChannel');
  assert.ok(channel.immediate.includes('https://i.ytimg.com'));
  assert.ok(channel.immediate.includes('https://yt3.ggpht.com'));
  assert.equal(channel.immediate.includes('https://fonts.gstatic.com'), false);
  assert.equal(channel.immediate.includes('https://www.gstatic.com'), false);
  assert.ok(channel.afterReady.includes('https://fonts.gstatic.com'));
  assert.ok(channel.afterReady.includes('https://www.gstatic.com'));
});

// 7. extension/bridge.js: immediate storage.local.get + digest short-circuit without waitForCoreReady()
test('extension/bridge.js short-circuits on matching data-ytho-cfg without calling waitForCoreReady()', async () => {
  const src = readSrc('extension/bridge.js');
  assert.doesNotMatch(src, /Promise\.all\(\[\s*Promise\.resolve\(ext\.storage\.local\.get/);

  // Extract computeCfgDigest to compute a real matching digest in a tiny VM sandbox
  const digestMatch = src.match(/function computeCfgDigest\([\s\S]*?\n  \}/);
  assert.ok(digestMatch, 'computeCfgDigest helper must exist in extension/bridge.js');

  const storedCfg = { ...DEFAULT_CONFIG, enabled: true };
  let listenerAdded = 0;
  let postMessages = 0;
  const runBridge = async (initialDigest) => {
    listenerAdded = 0;
    postMessages = 0;
    const docEl = {
      getAttribute(name) {
        if (name === 'data-ytho-cfg') return initialDigest;
        if (name === 'data-ytho-ready') return null; // intentionally NOT ready
        return null;
      },
      setAttribute() {},
    };
    const sandbox = {
      console,
      Promise,
      Object,
      Array,
      Map,
      Set,
      Number,
      String,
      Boolean,
      JSON,
      setTimeout: (fn) => {
        // Resolve quickly if waitForCoreReady fallback is triggered
        const id = setTimeout(fn, 5);
        return id;
      },
      clearTimeout,
      document: { documentElement: docEl, createElement: () => ({}) },
      window: {
        location: { href: 'https://www.youtube.com/', hostname: 'www.youtube.com' },
        addEventListener(type) {
          if (type === 'yt-hyperopt:ready') listenerAdded += 1;
        },
        removeEventListener() {},
        postMessage() {
          postMessages += 1;
        },
      },
      chrome: {
        storage: {
          local: { get: async () => ({ ytHyperOptConfig: storedCfg }), set: async () => {} },
          onChanged: { addListener() {} },
        },
        runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({}) },
      },
    };
    vm.runInNewContext(src, sandbox, { filename: 'extension/bridge.js' });
    await new Promise((r) => setTimeout(r, 30));
    return { listenerAdded, postMessages };
  };

  // Compute real digest using the bridge's own helpers
  const sortedKeysMatch = src.match(/function getSortedCfgKeys\([\s\S]*?\n  \}/);
  const fnvMatch = src.match(/function fnvMixStr\([\s\S]*?\n  \}/);
  assert.ok(sortedKeysMatch && fnvMatch, 'digest helpers must exist in extension/bridge.js');
  const digestFn = vm.runInNewContext(
    `(() => { let cachedDigestKeys = null; ${sortedKeysMatch[0]}; ${fnvMatch[0]}; ${digestMatch[0]}; return computeCfgDigest; })()`
  );
  const realDigest = digestFn(storedCfg);

  const hit = await runBridge(realDigest);
  assert.equal(hit.listenerAdded, 0, 'matching data-ytho-cfg must skip waitForCoreReady()');
  assert.equal(hit.postMessages, 0, 'matching data-ytho-cfg must not send SYNC_STORED_CONFIG');

  const miss = await runBridge(null);
  assert.ok(miss.listenerAdded >= 1, 'missing data-ytho-cfg must fall back to waitForCoreReady()');
});
