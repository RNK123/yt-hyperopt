import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { createWatchTurboPrefetcher } from '../src/core/watch-turbo/prefetch.js';
import { createBrowsePrefetcher } from '../src/core/watch-turbo/predictive-browse.js';
import { attachWatchTurboInteractions } from '../src/core/watch-turbo/interactions.js';
import { trimGetWatchPayload } from '../src/core/payload-trimmer/raw-json.js';

function makePrefetchHarness({ fetchImpl, poToken = null, hasSeenPo = false } = {}) {
  const calls = [];
  const config = { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true, warpBrowsePrefetch: true, trimWatchPayload: true };
  const stats = createStats();
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=curVid00001', origin: 'https://www.youtube.com', pathname: '/watch' },
    navigator: { connection: { saveData: false } },
    AbortController: globalThis.AbortController,
    Response: globalThis.Response,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
  };
  const ctx = { win, config, stats, hasJsonParseHook: false };
  const nf = (url, opts) => {
    const rec = { url, opts, aborted: false };
    if (opts?.signal) {
      opts.signal.addEventListener('abort', () => { rec.aborted = true; });
    }
    calls.push(rec);
    return fetchImpl(url, opts, rec);
  };
  let origAbortCalls = 0;
  const rt = {
    nf,
    cap: { apiUrl: '/youtubei/v1/next', getWatchUrl: '/youtubei/v1/get_watch', browseUrl: '/youtubei/v1/browse', searchUrl: '/youtubei/v1/search' },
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
    navPending: false,
    navW: null,
    ctx: () => ({ client: { clientName: 'WEB', clientScreen: 'WATCH' } }),
    apiUrl: (ep, capUrl) => capUrl || `/youtubei/v1/${ep}`,
    authHdr: () => ({ 'Content-Type': 'application/json' }),
    authKey: () => 'auth0',
    canStart: () => true,
    curVid: () => 'curVid00001',
    isStream: () => true,
    isMob: () => false,
    dec: () => new TextDecoder(),
    enc: () => new TextEncoder(),
    getPoToken: () => poToken,
    hasSeenPoToken: () => hasSeenPo,
    abortHover: () => { origAbortCalls += 1; },
  };
  const scannerApi = { makeScanner: () => ({ feed() {}, finish() {}, isDone: () => true }), emitGv() {} };
  const pf = createWatchTurboPrefetcher(ctx, rt, scannerApi);
  return { ctx, rt, pf, calls, stats, config, getOrigAbortCalls: () => origAbortCalls };
}

test('prefetch: expired PO token suppresses speculative hover, but urgent clicks fall back to /next in both streaming and legacy modes', async () => {
  const h = makePrefetchHarness({
    poToken: null,
    hasSeenPo: true,
    fetchImpl: async () => new Response(JSON.stringify({ contents: { twoColumnWatchNextResults: {} } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  });

  // Speculative hover (urgent: false) must NOT fire /next or /get_watch
  const hoverResult = h.pf.getWatch({ videoId: 'vidHover001' }, { urgent: false });
  assert.equal(hoverResult, false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.calls.length, 0, 'Expired PO token on speculative hover must fire 0 network requests');

  // Urgent click (urgent: true) in streaming /get_watch mode falls back to /next so click is not unprefetched
  const streamUrgentResult = h.pf.getWatch({ videoId: 'vidClick002' }, { urgent: true });
  assert.equal(streamUrgentResult, false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.calls.length, 1, 'Expired PO token on streaming urgent click must fall back to 1 /next request');
  assert.ok(h.calls[0].url.includes('/next'));
  assert.equal(h.stats.watchNextPrefetched, 1);

  // Urgent click (urgent: true) in legacy non-streaming mode must also fall back to /next
  h.rt.isStream = () => false;
  const legacyUrgentResult = h.pf.getWatch({ videoId: 'vidClick003' }, { urgent: true });
  assert.equal(legacyUrgentResult, false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.calls.length, 2, 'Expired PO token on legacy non-streaming urgent click must fire 1 /next request');
  assert.ok(h.calls[1].url.includes('/next'));
  assert.equal(h.stats.watchNextPrefetched, 2);
});

test('prefetch: runWatchTextPrefetch wires AbortController into rt.abortHover without aborting urgent or claimed fetches', async () => {
  const resolvers = [];
  const h = makePrefetchHarness({
    fetchImpl: (_url, opts) => new Promise((resolve, reject) => {
      if (opts?.signal) {
        opts.signal.addEventListener('abort', () => reject(new Error('AbortError')));
      }
      resolvers.push(resolve);
    }),
  });

  // 1. Non-urgent hover /next is aborted by rt.abortHover(null, { includeUrgent: false })
  h.pf.next({ videoId: 'vidNextHov1' }, { urgent: false });
  assert.equal(h.calls.length, 1);
  assert.ok(h.calls[0].opts.signal, 'runWatchTextPrefetch must attach AbortController signal');
  assert.equal(h.rt.nextF.size, 1);

  h.rt.abortHover(null, { includeUrgent: false });
  assert.equal(h.calls[0].aborted, true, 'Non-urgent hover /next must be aborted by abortHover');
  assert.equal(h.rt.nextF.size, 0, 'Aborted /next must be removed from nextF');
  assert.equal(h.getOrigAbortCalls(), 1, 'Wrapped abortHover must delegate to original abortHover');

  // Even if the underlying promise somehow resolves late, it must not populate cache
  resolvers[0](new Response(JSON.stringify({ ok: true }), { status: 200 }));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.rt.nextC.size, 0);
  assert.equal(h.stats.watchNextPrefetched, 0);

  // 2. Urgent /next is NOT aborted by non-urgent abortHover, but IS aborted by includeUrgent: true
  h.pf.next({ videoId: 'vidNextUrg2' }, { urgent: true });
  assert.equal(h.calls.length, 2);
  h.rt.abortHover(null, { includeUrgent: false });
  assert.equal(h.calls[1].aborted, false, 'Urgent /next must NOT be aborted when includeUrgent is false');
  h.rt.abortHover(null, { includeUrgent: true });
  assert.equal(h.calls[1].aborted, true, 'Unclaimed urgent /next must be aborted when includeUrgent is true');

  // 3. Claimed /next (removed from rt.nextF by consumer) is NOT aborted even when includeUrgent: true
  h.pf.next({ videoId: 'vidNextClm3' }, { urgent: false });
  assert.equal(h.calls.length, 3);
  const claimedKey = [...h.rt.nextF.keys()][0];
  h.rt.nextF.delete(claimedKey); // Simulate fetch-handlers / split-watch claiming it
  h.rt.abortHover(null, { includeUrgent: true });
  assert.equal(h.calls[2].aborted, false, 'Claimed /next must NOT be aborted by abortHover');

  // 4. Non-urgent /next upgraded to urgent is NOT aborted by non-urgent abortHover
  h.pf.next({ videoId: 'vidNextUpg4' }, { urgent: false });
  h.pf.next({ videoId: 'vidNextUpg4' }, { urgent: true });
  h.rt.abortHover(null, { includeUrgent: false });
  assert.equal(h.calls[3].aborted, false, 'Upgraded urgent /next must NOT be aborted by non-urgent abortHover');
});

test('interactions: Watch -> Home activateBrowseNav boosts idle-scheduler instead of calling markNavPlaying', () => {
  const docListeners = new Map();
  const doc = {
    addEventListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener: () => {},
  };
  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=vidWatch001',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=vidWatch001',
    },
  };
  const config = { ...DEFAULT_CONFIG, enabled: true, warpBrowsePrefetch: true };
  const boostCalls = [];
  let markNavPlayingCalls = 0;
  let wrapYtCalls = 0;
  const boost = {
    boost: (ms) => boostCalls.push(ms),
    wrapYt: () => { wrapYtCalls += 1; },
    markNavStart: () => {},
    markNavPlaying: () => { markNavPlayingCalls += 1; },
  };
  const browseCalls = [];
  const pf = {
    getWatch: () => {},
    next: () => {},
    browse: (target, href, opts) => browseCalls.push({ target, href, opts }),
    shorts: () => {},
    search: () => {},
  };
  const rt = {
    clrNav: () => {},
    setPend: () => {},
    navVid: () => null,
    seekBoost: () => {},
    abortHover: () => {},
    isStream: () => true,
    hasFreshExplicitBrowseCache: () => false,
    navW: null,
    navB: null,
    navS: null,
  };

  attachWatchTurboInteractions({ win, doc, config }, rt, pf, boost);

  const homeAnchor = {
    href: 'https://www.youtube.com/',
    target: '',
    hasAttribute: () => false,
    closest: (sel) => (sel.includes('a') ? homeAnchor : null),
  };
  for (const fn of docListeners.get('pointerdown') || []) {
    fn({ button: 0, target: homeAnchor });
  }

  assert.equal(markNavPlayingCalls, 0, 'activateBrowseNav must NOT call boost.markNavPlaying()');
  assert.ok(boostCalls.length === 1 && boostCalls[0] >= 1500, 'activateBrowseNav must call boost.boost(1500)');
  assert.equal(wrapYtCalls, 1, 'activateBrowseNav must call boost.wrapYt()');
  assert.equal(browseCalls.length, 1);
  assert.equal(browseCalls[0].target.browseId, 'FEwhat_to_watch');
  assert.equal(browseCalls[0].opts.urgent, true);
});

test('predictive-browse: claimed browse returns { rawRes } immediately without res.text(), unclaimed trims and caches', async () => {
  const config = { ...DEFAULT_CONFIG, enabled: true, warpBrowsePrefetch: true, trimWatchPayload: true };
  const stats = createStats();
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=vidBr001', origin: 'https://www.youtube.com', pathname: '/watch' },
    navigator: { connection: { saveData: false } },
    AbortController: globalThis.AbortController,
    Response: globalThis.Response,
  };
  const ctx = { win, config, stats, hasJsonParseHook: false };

  let resolveFetch = null;
  const rt = {
    nf: () => new Promise((r) => { resolveFetch = r; }),
    cap: { browseUrl: '/youtubei/v1/browse', searchUrl: '/youtubei/v1/search' },
    brC: new Map(),
    brF: new Map(),
    srC: new Map(),
    srF: new Map(),
    actPf: 0,
    bGen: 0,
    ctx: () => ({ client: { clientName: 'WEB', clientScreen: 'WATCH', mainAppWebInfo: { graftUrl: '/watch?v=vidBr001' } } }),
    apiUrl: (_ep, u) => u,
    authHdr: () => ({}),
    authKey: () => 'auth0',
    canStart: () => true,
    abortHover: () => {},
  };

  const browsePf = createBrowsePrefetcher(ctx, rt);

  // Case 1: Claimed fetch with hasJsonParseHook === false -> returns { rawRes } directly, never calls res.text()
  browsePf.browse({ browseId: 'FEwhat_to_watch' }, 'https://www.youtube.com/', { urgent: true });
  const claimedEntry = rt.brF.get('FEwhat_to_watch');
  assert.ok(claimedEntry, 'Browse flight entry must be registered');
  claimedEntry.claimed = true;

  let textCalled = false;
  const fakeRes = {
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'Content-Type': 'application/json' }),
    text: async () => {
      textCalled = true;
      return '{}';
    },
  };
  resolveFetch(fakeRes);
  const claimedResult = await claimedEntry.promise;
  assert.equal(claimedResult?.rawRes, fakeRes, 'Claimed browse must resolve directly to { rawRes: res }');
  assert.equal(textCalled, false, 'Claimed browse hot path must NOT await res.text()');
  assert.equal(rt.brC.size, 0, 'Claimed browse must not be stored in cache');

  // Case 2: Unclaimed background prefetch -> reads res.text(), trims ads, and stores in brC
  browsePf.browse({ browseId: 'FEsubscriptions' }, 'https://www.youtube.com/feed/subscriptions', { urgent: false });
  const unclaimedEntry = rt.brF.get('FEsubscriptions');
  assert.ok(unclaimedEntry);

  const feedWithAd = JSON.stringify({
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{
          tabRenderer: {
            content: {
              richGridRenderer: {
                contents: [
                  { richItemRenderer: { content: { adSlotRenderer: { ad: true } } } },
                  { richItemRenderer: { content: { videoRenderer: { videoId: 'keep001' } } } },
                ],
              },
            },
          },
        }],
      },
    },
  });
  resolveFetch(new Response(feedWithAd, { status: 200, headers: { 'Content-Type': 'application/json' } }));
  const unclaimedResult = await unclaimedEntry.promise;
  assert.ok(unclaimedResult && !unclaimedResult.rawRes, 'Unclaimed browse must build a cached text record');
  assert.ok(rt.brC.has('FEsubscriptions'), 'Unclaimed browse must be stored in brC');
  assert.equal(unclaimedResult.bodyText.includes('adSlotRenderer'), false, 'Unclaimed browse must be trimmed of ads');
  assert.equal(unclaimedResult.bodyText.includes('keep001'), true, 'Unclaimed browse must preserve organic videos');
});

test('raw-json: trimGetWatchPayload zero-parse splices watchNextResponse while leaving playerResponse untouched', () => {
  const config = { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, maxInitialSidebarItems: 6, silenceTelemetry: true };

  // Build realistic /get_watch array with tricky escaped quotes & decoy "watchNextResponse" inside playerResponse
  const sidebarItems = [];
  for (let i = 0; i < 10; i++) {
    sidebarItems.push({ compactVideoRenderer: { videoId: `vid_${i}` } });
  }
  sidebarItems.push({ compactPromotedVideoRenderer: { ad: 1 } });
  sidebarItems.push({ continuationItemRenderer: { continuationEndpoint: { token: 'NEXT_TOK' } } });

  const playerObj = {
    videoDetails: {
      videoId: 'mainVid001',
      title: 'Tricky \\"watchNextResponse\\":{\\"twoColumnWatchNextResults\\":{}} and \\\\ trailing slash',
      shortDescription: 'Escaped quotes \\\\\\"watchNextResponse\\":{} plus braces {{{}}}',
    },
    streamingData: { formats: [{ url: 'https://rr1---sn.googlevideo.com/videoplayback' }] },
  };
  const wnObj = {
    responseContext: { serviceTrackingParams: [{ service: 'GFEEDBACK', params: [] }] },
    playerAds: [{ ad: true }],
    contents: {
      twoColumnWatchNextResults: {
        results: { results: { contents: [{ videoPrimaryInfoRenderer: { title: 'ok' } }] } },
        secondaryResults: { secondaryResults: { results: sidebarItems } },
      },
    },
  };

  const raw = JSON.stringify([
    { page: 'watch', playerResponse: playerObj },
    { page: 'watch', watchNextResponse: wnObj },
  ]);

  const res = trimGetWatchPayload(raw, config);
  assert.ok(res.trimmedItems > 0, 'Must trim playerAds + promoted item + overflow sidebar items + serviceTrackingParams');

  const parsed = JSON.parse(res.text);
  assert.equal(parsed.length, 2);
  // playerResponse must be 100% preserved
  assert.deepEqual(parsed[0].playerResponse, playerObj, 'playerResponse must be preserved intact');
  // watchNextResponse must be properly trimmed
  const outWn = parsed[1].watchNextResponse;
  assert.equal(outWn.playerAds, undefined, 'playerAds must be removed');
  assert.equal(outWn.responseContext.serviceTrackingParams, undefined, 'serviceTrackingParams must be removed');
  const outSec = outWn.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results;
  assert.equal(outSec.length, 7, '6 kept videos + 1 continuationItemRenderer');
  assert.equal(outSec.some((x) => x.compactPromotedVideoRenderer), false, 'Promoted sidebar item must be removed');
  assert.ok(outSec[6].continuationItemRenderer, 'Continuation item must be preserved');
});

test('raw-json: trimGetWatchPayload handles whitespace, missing watchNextResponse, bail-out fallback, and invalid JSON', () => {
  const config = { ...DEFAULT_CONFIG, enabled: true, trimWatchPayload: true, maxInitialSidebarItems: 6, silenceTelemetry: true };

  // 1. Missing watchNextResponse (only decoy string in playerResponse containing twoColumnWatchNextResults)
  const decoyOnly = JSON.stringify([
    { page: 'watch', playerResponse: { desc: 'mentions twoColumnWatchNextResults in text' } },
  ]);
  const decoyRes = trimGetWatchPayload(decoyOnly, config);
  assert.equal(decoyRes.trimmedItems, 0);
  assert.equal(decoyRes.text, decoyOnly);

  // 2. Bail-out key inside watchNextResponse (e.g. hintRenderer) + pretty-printed whitespace -> falls back cleanly to ptTrimJsonPayload
  const withBailout = JSON.stringify([
    null,
    {
      page: 'watch',
      watchNextResponse: {
        playerAds: [{ ad: true }],
        hintRenderer: { hintId: 'promo' },
        contents: {
          twoColumnWatchNextResults: {
            results: { results: { contents: [{ videoPrimaryInfoRenderer: { title: 'hi' } }] } },
            secondaryResults: {
              secondaryResults: {
                results: [
                  { compactPromotedVideoRenderer: { ad: 1 } },
                  { compactVideoRenderer: { videoId: 'v1' } },
                ],
              },
            },
          },
        },
      },
    },
  ], null, 2);
  const bailRes = trimGetWatchPayload(withBailout, config);
  assert.ok(bailRes.trimmedItems > 0, 'Fallback must still trim when ptTrySpliceWatchNext bails out');
  const bailParsed = JSON.parse(bailRes.text);
  assert.equal(bailParsed[1].watchNextResponse.playerAds, undefined);
  assert.equal(
    bailParsed[1].watchNextResponse.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results.length,
    1
  );

  // 3. Malformed JSON -> safe no-op
  const malformed = '[{"watchNextResponse":{"twoColumnWatchNextResults":{';
  const badRes = trimGetWatchPayload(malformed, config);
  assert.equal(badRes.trimmedItems, 0);
  assert.equal(badRes.text, malformed);

  // 4. Non-array JSON -> safe no-op
  const nonArr = JSON.stringify({ watchNextResponse: { playerAds: [1], contents: { twoColumnWatchNextResults: {} } } });
  const nonArrRes = trimGetWatchPayload(nonArr, config);
  assert.equal(nonArrRes.trimmedItems, 0);
  assert.equal(nonArrRes.text, nonArr);
});
