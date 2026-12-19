import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { createBrowseSearchHandlers } from '../src/core/watch-turbo/browse-search-handler.js';
import { createWatchTurboPrefetcher } from '../src/core/watch-turbo/prefetch.js';
import { startSplitWatchPrefetch, synthesizeColdSplitWatch } from '../src/core/watch-turbo/split-watch.js';

const createStats = () => ({
  currentlyOffloadedImages: 0,
  imagesOffloaded: 0,
  imagesRestored: 0,
  browseHits: 0,
  watchNextPrefetched: 0,
  getWatchPrefetched: 0,
  getWatchHits: 0,
  getWatchSplitFastPaths: 0,
  getWatchColdSplits: 0,
});

function makePolymerList(count, onSplice) {
  const contents = Array.from({ length: count }, (_, i) => ({ id: i }));
  return {
    data: { contents },
    splice(path, start, deleteCount) {
      if (path === 'data.contents') {
        contents.splice(start, deleteCount);
        onSplice(deleteCount);
      }
    },
  };
}

function makeMemoryReclaimerHarness() {
  const winListeners = new Map();
  const timers = [];
  const idles = [];
  let commentsSpliced = 0;
  let secondarySpliced = 0;
  let offloadedImgQueries = 0;

  const commentsList = makePolymerList(12, (n) => { commentsSpliced += n; });
  const secondaryList = makePolymerList(14, (n) => { secondarySpliced += n; });
  const secResults = { querySelector: (sel) => (sel === 'ytd-item-section-renderer' ? secondaryList : null) };
  const makeWatchPage = (hidden) => ({
    tagName: 'YTD-WATCH-FLEXY',
    hidden,
    querySelector: (sel) => {
      if (sel === 'ytd-comments ytd-item-section-renderer') return commentsList;
      if (sel === '#secondary ytd-watch-next-secondary-results-renderer') return secResults;
      return null;
    },
    querySelectorAll: () => [],
    getElementsByTagName: () => [],
  });
  const visibleWatch = makeWatchPage(false);
  const hiddenWatch = makeWatchPage(true);
  const visibleHome = {
    tagName: 'YTD-BROWSE',
    hidden: false,
    querySelectorAll: (sel) => {
      if (sel === 'img[data-ytho-offloaded="1"]') offloadedImgQueries += 1;
      return [];
    },
    getElementsByTagName: () => [],
  };

  let navFinished = false;
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    head: {},
    addEventListener() {},
    querySelector: (sel) => {
      if (!navFinished && sel.includes('ytd-watch-flexy:not([hidden])')) return visibleWatch;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === 'ytd-page-manager > :not([hidden])') return navFinished ? [visibleHome] : [visibleWatch];
      if (sel.includes('ytd-watch-flexy[hidden]')) return navFinished ? [hiddenWatch] : [];
      return [];
    },
  };
  const win = {
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=curVid00001' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  };
  const natives = {
    setTimeout: (fn, ms) => {
      const entry = { id: timers.length + 1, fn, ms, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    requestIdleCallback: (fn, opts) => {
      const entry = { id: idles.length + 1, fn, opts, cancelled: false };
      idles.push(entry);
      return entry.id;
    },
    cancelIdleCallback: (id) => {
      const h = idles.find((x) => x.id === id);
      if (h) h.cancelled = true;
    },
  };
  const stats = createStats();
  installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats, natives });
  timers.length = 0;
  idles.length = 0;

  return {
    win,
    stats,
    timers,
    idles,
    setNavFinished: (v) => { navFinished = v; },
    emitWin: (type, ev) => {
      for (const fn of winListeners.get(type) || []) fn(ev);
    },
    getCounts: () => ({ commentsSpliced, secondarySpliced, offloadedImgQueries }),
  };
}

test('memory-reclaimer: Watch -> Home yt-navigate-start skips nav-start watch pruning and reclaims hidden watch after 350ms + idle', () => {
  const h = makeMemoryReclaimerHarness();

  // 1. Watch -> Home yt-navigate-start must NOT schedule navStartPruneTimer or splice watch DOM on critical path
  h.emitWin('yt-navigate-start', {
    detail: { url: '/', endpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } } },
  });
  assert.equal(h.timers.filter((t) => !t.cleared).length, 0, 'Watch -> Home must not schedule nav-start prune timer');
  assert.equal(h.getCounts().commentsSpliced, 0);
  assert.equal(h.getCounts().secondarySpliced, 0);

  // 2. yt-navigate-finish skips img[data-ytho-offloaded="1"] query when currentlyOffloadedImages === 0
  //    and defers hidden ytd-watch-flexy[hidden] reclaim to 350ms + idle(500ms)
  h.setNavFinished(true);
  h.emitWin('yt-navigate-finish');
  assert.equal(h.getCounts().offloadedImgQueries, 0, 'Must skip offloaded img query when 0 images are offloaded');
  const finishTimer = h.timers.find((t) => !t.cleared && t.ms === 350);
  assert.ok(finishTimer, 'yt-navigate-finish must schedule hidden-page reclaim after 350ms');
  finishTimer.fn();
  const idle = h.idles.find((x) => !x.cancelled && x.opts?.timeout === 500);
  assert.ok(idle, 'Hidden-page reclaim must run inside scheduleIdle(500ms)');
  idle.fn();
  assert.ok(h.getCounts().commentsSpliced > 0, 'Hidden watch comments must be pruned in idle after yt-navigate-finish');
  assert.ok(h.getCounts().secondarySpliced > 0, 'Hidden watch #secondary must be pruned in idle after yt-navigate-finish');
});

test('memory-reclaimer: Watch -> Watch yt-navigate-start still schedules setTimeout(0) watch-section pruning', () => {
  const h = makeMemoryReclaimerHarness();

  h.emitWin('yt-navigate-start', {
    detail: { url: '/watch?v=nextVid1234', endpoint: { watchEndpoint: { videoId: 'nextVid1234' } } },
  });
  const navTimer = h.timers.find((t) => !t.cleared && t.ms === 0);
  assert.ok(navTimer, 'Watch -> Watch should keep deferred setTimeout(0) watch-section pruning');
  navTimer.fn();
  assert.ok(h.getCounts().commentsSpliced > 0);
  assert.ok(h.getCounts().secondarySpliced > 0);
});

test('browse-search-handler: claims in-flight FEwhat_to_watch prefetch even after pathname updates to / and skips opaque clone when caches are empty', async () => {
  const win = {
    location: { pathname: '/', href: 'https://www.youtube.com/' },
    Response: globalThis.Response,
    TextDecoder: globalThis.TextDecoder,
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, warpBrowsePrefetch: true };
  const stats = createStats();
  const rt = {
    cap: { browseUrl: null, searchUrl: null, context: { client: { clientName: 'WEB' } } },
    navB: { key: 'FEwhat_to_watch', ts: Date.now() },
    homeRec: null,
    brC: new Map(),
    brF: new Map(),
    hiC: new Map(),
    srC: new Map(),
    srF: new Map(),
    popUntil: 0,
    authKey: () => 'anon',
    capCtx() {},
    dec: () => new TextDecoder(),
  };
  const hist = { tap: (res) => res, recText() {}, lookup: () => null };
  const { handleBrowse } = createBrowseSearchHandlers({ win, config, stats }, rt, hist);

  // 1. Even when location.pathname is already '/', an in-flight pointerdown FEwhat_to_watch prefetch MUST be claimed
  let baseFetchCalls = 0;
  const baseFetch = async () => {
    baseFetchCalls += 1;
    return new Response(JSON.stringify({ fromBase: true }), { status: 200 });
  };
  const prefetchedRes = new Response(JSON.stringify({ fromPrefetch: true }), { status: 200 });
  const flight = { claimed: false, abortController: null, promise: Promise.resolve({ rawRes: prefetchedRes }) };
  rt.brF.set('FEwhat_to_watch', flight);

  const bodyStr = JSON.stringify({ browseId: 'FEwhat_to_watch' });
  const res = await handleBrowse('/youtubei/v1/browse', { method: 'POST', body: bodyStr }, '/youtubei/v1/browse', baseFetch, win, ['/youtubei/v1/browse', { method: 'POST', body: bodyStr }]);
  assert.equal(baseFetchCalls, 0, 'Must claim in-flight FEwhat_to_watch prefetch instead of firing duplicate baseFetch');
  assert.equal(flight.claimed, true);
  assert.equal(stats.browseHits, 1);
  assert.deepEqual(await res.json(), { fromPrefetch: true });

  // 2. Opaque Request with rt.navB set but empty brC/brF/hiC/homeRec must NOT clone the Request body
  let cloneCalls = 0;
  rt.navB = { key: 'FEwhat_to_watch', ts: Date.now() };
  rt.brC.clear();
  rt.brF.clear();
  rt.hiC.clear();
  const opaqueReq = {
    url: 'https://www.youtube.com/youtubei/v1/browse',
    method: 'POST',
    bodyUsed: false,
    clone() {
      cloneCalls += 1;
      return { arrayBuffer: async () => new TextEncoder().encode(bodyStr).buffer };
    },
  };
  const res2 = await handleBrowse(opaqueReq, undefined, opaqueReq.url, baseFetch, win, [opaqueReq]);
  assert.equal(cloneCalls, 0, 'Must not clone opaque Request when browse caches/flights are empty');
  assert.equal(baseFetchCalls, 1, 'Must pass directly to baseFetch with zero async delay');
  assert.deepEqual(await res2.json(), { fromBase: true });
});

test('prefetch: abortHover normalizes gw:<videoId> keep keys/prefixes so same-video /next is preserved while other-video /next is aborted', async () => {
  const calls = [];
  const resolvers = [];
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curVid00001', origin: 'https://www.youtube.com', pathname: '/watch' },
    navigator: { connection: { saveData: false } },
    AbortController: globalThis.AbortController,
    Response: globalThis.Response,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
  };
  const rt = {
    nf: (url, opts) => {
      const rec = { url, opts, aborted: false };
      opts?.signal?.addEventListener('abort', () => { rec.aborted = true; });
      calls.push(rec);
      return new Promise((resolve) => { resolvers.push(resolve); });
    },
    cap: { apiUrl: '/youtubei/v1/next', getWatchUrl: '/youtubei/v1/get_watch' },
    nextC: new Map(),
    nextF: new Map(),
    gwC: new Map(),
    gwF: new Map(),
    brC: new Map(),
    brF: new Map(),
    srC: new Map(),
    srF: new Map(),
    ytSpecGw: new Map(),
    actPf: 0,
    wGen: 0,
    bGen: 0,
    ctx: () => ({ client: { clientName: 'WEB', clientScreen: 'WATCH' } }),
    apiUrl: (ep, capUrl) => capUrl || `/youtubei/v1/${ep}`,
    authHdr: () => ({ 'Content-Type': 'application/json' }),
    authKey: () => 'anon',
    canStart: () => true,
    curVid: () => 'curVid00001',
    isStream: () => false,
    isMob: () => false,
    dec: () => new TextDecoder(),
    enc: () => new TextEncoder(),
    getPoToken: () => null,
    hasSeenPoToken: () => true,
    abortHover() {},
  };
  const pf = createWatchTurboPrefetcher(
    { win, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true }, stats: createStats(), hasJsonParseHook: true },
    rt,
    { makeScanner: () => ({ feed() {}, finish() {}, isDone: () => true }), emitGv() {} }
  );

  // 1. Expired-PO suppression: non-urgent getWatch skips /next, urgent getWatch fires urgent /next
  assert.equal(pf.getWatch({ videoId: 'sameVid1234' }, { urgent: false }), false);
  assert.equal(calls.length, 0, 'Non-urgent hover must remain suppressed when PO token is expired');
  assert.equal(pf.getWatch({ videoId: 'sameVid1234' }, { urgent: true }), false);
  assert.equal(calls.length, 1, 'Urgent click must still prefetch /next when PO token is expired');

  pf.next({ videoId: 'otherVid999' }, { urgent: true });
  assert.equal(calls.length, 2);

  // 2. abortHover with gw: lookupKeys preserves sameVid1234 /next and aborts otherVid999 /next
  rt.abortHover(['gw:sameVid1234::0'], { includeUrgent: true });
  assert.equal(calls[0].aborted, false, 'sameVid1234 /next must be preserved when keep has gw:sameVid1234::0');
  assert.equal(calls[1].aborted, true, 'otherVid999 /next must be aborted');

  // 3. abortHover with keepPrefix: 'gw:sameVid1234:' also preserves sameVid1234 /next
  rt.abortHover(null, { includeUrgent: true, keepPrefix: 'gw:sameVid1234:' });
  assert.equal(calls[0].aborted, false, 'sameVid1234 /next must be preserved when keepPrefix is gw:sameVid1234:');

  for (const r of resolvers) r(null);
});

test('split-watch: keeps /next at auto priority (low when speculative) so /player and media are never starved', async () => {
  const sent = [];
  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Firefox/135.0' },
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    AbortController: globalThis.AbortController,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
  };
  const makeOkJson = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
  const rt = {
    nf: (url, opts) => {
      sent.push({ url, priority: opts.priority });
      return Promise.resolve(makeOkJson({ ok: true }));
    },
    cap: { playerUrl: '/youtubei/v1/player', apiUrl: '/youtubei/v1/next' },
    gwC: new Map(),
    gwF: new Map(),
    nextC: new Map(),
    nextF: new Map(),
    ytSpecGw: new Map(),
    wGen: 0,
    bufferedGw: true,
    apiUrl: (ep, capUrl) => capUrl || `/youtubei/v1/${ep}`,
    authHdr: () => ({ 'content-type': 'application/json' }),
    enc: () => new TextEncoder(),
    dec: () => new TextDecoder(),
  };
  const ctx = { win, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true }, stats: createStats(), hasJsonParseHook: true };
  const com = { emitGv() {}, isLcFor: () => false };
  const rawPayloads = {
    context: { client: { clientName: 'WEB' } },
    playerRequest: { videoId: 'vidSplit001' },
    watchNextRequest: { videoId: 'vidSplit001' },
  };

  // 1. startSplitWatchPrefetch(urgent: true/false) -> /player uses 'high', /next stays 'auto'
  await startSplitWatchPrefetch(ctx, rt, com, { videoId: 'vidSplit001' }, 'gw:vidSplit001::0', rawPayloads, {
    urgent: true,
    priority: 'high',
    lowPriority: false,
    startGen: 0,
    abortController: new AbortController(),
    entry: { claimed: false },
    releaseSlot() {},
  });
  assert.equal(sent.find((x) => x.url.includes('/player'))?.priority, 'high');
  assert.equal(sent.find((x) => x.url.includes('/next'))?.priority, 'auto', 'Urgent split-watch prefetch must keep /next at auto priority');

  sent.length = 0;
  await startSplitWatchPrefetch(ctx, rt, com, { videoId: 'vidSplit002' }, 'gw:vidSplit002::0', rawPayloads, {
    urgent: false,
    priority: 'high',
    lowPriority: false,
    startGen: 0,
    abortController: new AbortController(),
    entry: { claimed: false },
    releaseSlot() {},
  });
  assert.equal(sent.find((x) => x.url.includes('/next'))?.priority, 'auto', 'Non-urgent split-watch prefetch should keep /next at auto priority');

  // 2. synthesizeColdSplitWatch: non-speculative -> 'auto', speculative -> 'low'
  sent.length = 0;
  const boost = { boost() {} };
  const realRes = await synthesizeColdSplitWatch(ctx, rt, com, boost, rawPayloads, '/youtubei/v1/get_watch', {}, null, async () => null, win, [], false);
  await realRes.text();
  assert.equal(sent.find((x) => x.url.includes('/player'))?.priority, 'high');
  assert.equal(sent.find((x) => x.url.includes('/next'))?.priority, 'auto', 'Non-speculative cold split must keep /next at auto priority');

  sent.length = 0;
  const specRes = await synthesizeColdSplitWatch(ctx, rt, com, boost, rawPayloads, '/youtubei/v1/get_watch', {}, null, async () => null, win, [], true);
  await specRes.text();
  assert.equal(sent.find((x) => x.url.includes('/next'))?.priority, 'low', 'Speculative cold split must keep /next at low priority');
});
