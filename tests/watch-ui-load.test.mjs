import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { extractCommentsTokenFromWatchNext } from '../src/core/payload-trimmer.js';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { startSplitWatchPrefetch, synthesizeColdSplitWatch } from '../src/core/watch-turbo/split-watch.js';
import { installPageLoadAccelerator } from '../src/core/page-load-accelerator.js';
import { buildExperimentFlags } from '../src/core/ytcfg-patcher/flags.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_CSS = fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.css'), 'utf8');

function makeWatchNextFixture(token = 'Eg0SC1doV2MzYjNLaG5ZGAYyJSIRIgtXaFdjM2IzS2huWTAAeAJCEGNvbW1lbnRzLXNlY3Rpb24%3D') {
  return {
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              { videoPrimaryInfoRenderer: { title: { runs: [{ text: 'Demo' }] } } },
              {
                videoSecondaryInfoRenderer: {
                  owner: {
                    videoOwnerRenderer: {
                      thumbnail: {
                        thumbnails: [
                          { url: 'https://yt3.ggpht.com/avatar=s48', width: 48, height: 48 },
                          { url: 'https://yt3.ggpht.com/avatar=s88', width: 88, height: 88 },
                        ],
                      },
                    },
                  },
                },
              },
              {
                itemSectionRenderer: {
                  targetId: 'comments-section',
                  sectionIdentifier: 'comment-item-section',
                  contents: [
                    {
                      continuationItemRenderer: {
                        continuationEndpoint: {
                          continuationCommand: { token },
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
        secondaryResults: {
          secondaryResults: {
            results: [
              {
                itemSectionRenderer: {
                  contents: [
                    {
                      lockupViewModel: {
                        contentImage: {
                          thumbnailViewModel: {
                            image: {
                              sources: [
                                { url: 'https://i.ytimg.com/vi/rec00000001/hqdefault.jpg', width: 168 },
                                { url: 'https://i.ytimg.com/vi/rec00000001/hqdefault_hd.jpg', width: 336 },
                              ],
                            },
                          },
                        },
                      },
                    },
                    {
                      compactVideoRenderer: {
                        thumbnail: {
                          thumbnails: [{ url: 'https://i.ytimg.com/vi/rec00000002/hqdefault.jpg', width: 168 }],
                        },
                      },
                    },
                    {
                      compactVideoRenderer: {
                        thumbnail: {
                          thumbnails: [{ url: 'https://i.ytimg.com/vi/rec00000003/hqdefault.jpg', width: 168 }],
                        },
                      },
                    },
                    {
                      compactVideoRenderer: {
                        thumbnail: {
                          thumbnails: [{ url: 'https://i.ytimg.com/vi/rec00000004/hqdefault.jpg', width: 168 }],
                        },
                      },
                    },
                    {
                      compactVideoRenderer: {
                        thumbnail: {
                          thumbnails: [{ url: 'https://i.ytimg.com/vi/rec00000005/hqdefault.jpg', width: 168 }],
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
}

test('watch-ui-load: split-watch dispatches /player before /next and uses auto priority for urgent /next, low for lowPriority', async () => {
  const calls = [];
  const win = {
    navigator: { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/140.0' },
    ReadableStream,
    Response,
    AbortController,
  };
  const rt = {
    bufferedGw: false,
    wGen: 0,
    gwC: new Map(),
    ytSpecGw: new Map(),
    cap: { playerUrl: '/youtubei/v1/player?prettyPrint=false', apiUrl: '/youtubei/v1/next?prettyPrint=false' },
    enc: () => new TextEncoder(),
    authHdr: () => ({ 'content-type': 'application/json' }),
    apiUrl: (ep) => `/youtubei/v1/${ep}?prettyPrint=false`,
    nf: async (url, opts) => {
      calls.push({ url: String(url), priority: opts.priority });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  };
  const ctx = {
    win,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    hasJsonParseHook: true,
  };
  const com = { emitGv() {}, isLcFor: () => false };

  // 1. synthesizeColdSplitWatch dispatches /player BEFORE /next
  const parsed = {
    context: { client: { clientName: 'WEB' } },
    playerRequest: { videoId: 'ordVid00001' },
    watchNextRequest: { videoId: 'ordVid00001' },
  };
  const res = await synthesizeColdSplitWatch(
    ctx, rt, com, { boost() {} }, parsed, '/youtubei/v1/get_watch', {}, null, () => {}, win, ['/youtubei/v1/get_watch', {}], false
  );
  await res.text();
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes('/player'), 'Cold split-watch must dispatch /player first');
  assert.ok(calls[1].url.includes('/next'), 'Cold split-watch must dispatch /next second');
  assert.equal(calls[0].priority, 'high');
  assert.equal(calls[1].priority, 'auto');

  // 2. startSplitWatchPrefetch: urgent=true -> /next auto; lowPriority=true -> /next low
  calls.length = 0;
  const urgentEntry = { claimed: false, urgent: true };
  await startSplitWatchPrefetch(
    ctx, rt, com, { videoId: 'urgVid00001' }, 'gw:urgVid00001:::',
    { context: parsed.context, playerRequest: { videoId: 'urgVid00001' }, watchNextRequest: { videoId: 'urgVid00001' } },
    { urgent: true, priority: null, lowPriority: false, startGen: 0, abortController: new AbortController(), entry: urgentEntry, releaseSlot() {} }
  );
  assert.equal(calls.find((c) => c.url.includes('/player')).priority, 'high');
  assert.equal(calls.find((c) => c.url.includes('/next')).priority, 'auto');

  calls.length = 0;
  const lowEntry = { claimed: false, urgent: false };
  await startSplitWatchPrefetch(
    ctx, rt, com, { videoId: 'lowVid00001' }, 'gw:lowVid00001:::',
    { context: parsed.context, playerRequest: { videoId: 'lowVid00001' }, watchNextRequest: { videoId: 'lowVid00001' } },
    { urgent: false, priority: null, lowPriority: true, startGen: 0, abortController: new AbortController(), entry: lowEntry, releaseSlot() {} }
  );
  assert.equal(calls.find((c) => c.url.includes('/next')).priority, 'low');
});

test('watch-ui-load: early comments continuation prefetch serves 0ms hit on opaque /next and clears on nav-start or ?lc=', async () => {
  const token = 'Eg0SC1doV2MzYjNLaG5ZGAYyJSIRIgtXaFdjM2IzS2huWTAAeAJCEGNvbW1lbnRzLXNlY3Rpb24%3D';
  const wn = makeWatchNextFixture(token);
  assert.equal(extractCommentsTokenFromWatchNext(wn), token);

  const networkCalls = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=WhWc3b3KhnY', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=WhWc3b3KhnY' },
    navigator: { connection: { saveData: false } },
    ytcfg: {
      get(k) {
        if (k === 'INNERTUBE_CONTEXT') return { client: { clientName: 'WEB', clientVersion: '2.2026' } };
        if (k === 'INNERTUBE_API_KEY') return 'KEY123';
        if (k === 'LOGGED_IN') return false;
        return undefined;
      },
    },
    Response,
    Request,
    TextDecoder,
    TextEncoder,
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    fetch: async (url, init) => {
      networkCalls.push({ url: String(url), priority: init?.priority, body: init?.body });
      return new Response(JSON.stringify({ onResponseReceivedEndpoints: [{ commentsLoaded: true }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
  };

  const wt = installWatchTurbo({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { fetch: win.fetch, setTimeout, clearTimeout },
  });

  // Trigger yt-page-data-fetched on /watch -> starts comments continuation prefetch
  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({ detail: { pageData: { url: '/watch?v=WhWc3b3KhnY', response: wn } } });
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(networkCalls.length, 1);
  assert.ok(networkCalls[0].url.includes('/youtubei/v1/next'));
  assert.equal(networkCalls[0].priority, 'auto');
  assert.equal(JSON.parse(networkCalls[0].body).continuation, token);

  // YouTube's subsequent opaque Request /next with same continuation token gets a 0ms cache hit (no second network call!)
  const req = new Request('https://www.youtube.com/youtubei/v1/next?prettyPrint=false', {
    method: 'POST',
    body: JSON.stringify({ context: { client: { clientName: 'WEB' } }, continuation: token }),
  });
  const res = await win.fetch(req);
  const data = await res.json();
  assert.equal(data.onResponseReceivedEndpoints[0].commentsLoaded, true);
  assert.equal(networkCalls.length, 1, 'Comments /next must be served from prefetch cache without duplicate fetch');

  // Linked comment (?lc=) must NOT prefetch comments
  win.location.href = 'https://www.youtube.com/watch?v=WhWc3b3KhnY&lc=Ugz123';
  win.location.search = '?v=WhWc3b3KhnY&lc=Ugz123';
  assert.equal(wt.prefetchWatchComments(makeWatchNextFixture('OtherToken1234567890')), false);
  assert.equal(networkCalls.length, 1);
});

test('watch-ui-load: page-load-accelerator preloads watch owner avatar + top 4 sidebar thumbs at auto priority and cleans up on nav-start', () => {
  const appended = [];
  const winListeners = new Map();
  let commentHintCalls = 0;
  const win = {
    location: { href: 'https://www.youtube.com/watch?v=WhWc3b3KhnY', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=WhWc3b3KhnY' },
    devicePixelRatio: 1,
    navigator: { connection: { saveData: false } },
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
  };
  const head = {
    appendChild(el) {
      el.removed = false;
      el.remove = () => { el.removed = true; };
      appended.push(el);
    },
  };
  const doc = {
    readyState: 'loading',
    head,
    documentElement: head,
    createElement(tag) {
      return { tagName: tag.toUpperCase(), setAttribute(k, v) { this[k] = v; } };
    },
    addEventListener() {},
  };

  installPageLoadAccelerator({
    win,
    doc,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: { setTimeout, clearTimeout },
    onWatchCommentsHint() { commentHintCalls += 1; },
  });

  // 1. Cold ytInitialData on /watch preloads owner avatar + 4 sidebar thumbs without fetchpriority=high, and fires comments hint
  win.ytInitialData = makeWatchNextFixture();
  const coldPreloads = appended.filter((el) => el.rel === 'preload' && el.as === 'image');
  assert.equal(coldPreloads.length, 5, 'Must preload 1 channel avatar + 4 top sidebar thumbnails (capped at 4)');
  assert.ok(coldPreloads.some((el) => el.href === 'https://yt3.ggpht.com/avatar=s48'));
  assert.ok(coldPreloads.some((el) => el.href === 'https://i.ytimg.com/vi/rec00000001/hqdefault.jpg'));
  assert.ok(coldPreloads.some((el) => el.href === 'https://i.ytimg.com/vi/rec00000004/hqdefault.jpg'));
  assert.ok(!coldPreloads.some((el) => el.href.includes('rec00000005')), 'Must cap sidebar preloads at 4');
  assert.ok(coldPreloads.every((el) => el.fetchPriority !== 'high'), 'Watch UI image preloads must not steal high priority from player');
  assert.equal(commentHintCalls, 1);

  // 2. SPA yt-page-data-fetched preloads next watch hero images and removes them on next yt-navigate-start
  appended.length = 0;
  const spaWn = makeWatchNextFixture();
  spaWn.contents.twoColumnWatchNextResults.results.results.contents[1].videoSecondaryInfoRenderer.owner.videoOwnerRenderer.thumbnail.thumbnails = [
    { url: 'https://yt3.ggpht.com/spaAvatar=s48', width: 48 },
  ];
  spaWn.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results = [
    { compactVideoRenderer: { thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/spaRec00001/hqdefault.jpg', width: 168 }] } } },
  ];
  for (const fn of winListeners.get('yt-page-data-fetched') || []) {
    fn({ detail: { pageData: { url: '/watch?v=spaVid', response: spaWn } } });
  }
  const spaPreloads = appended.filter((el) => el.rel === 'preload' && el.as === 'image');
  assert.equal(spaPreloads.length, 2);
  for (const fn of winListeners.get('yt-navigate-start') || []) fn({});
  assert.ok(spaPreloads.every((el) => el.removed), 'SPA watch hero preload links must be cleaned up on yt-navigate-start');
});

test('watch-ui-load: content.css defers sidebar content-visibility to nth-child(n+9) and flags disable mweb scheduler stop', () => {
  assert.ok(
    CONTENT_CSS.includes('ytd-compact-movie-renderer):nth-child(n+9)'),
    'Sidebar content-visibility: auto should start at nth-child(n+9) so visible items paint on frame 1'
  );
  const flags = buildExperimentFlags({ ...DEFAULT_CONFIG });
  assert.equal(flags.web_watch_stop_scheduler_on_player_response, false);
  assert.equal(flags.mweb_watch_stop_scheduler_on_player_response, false);
});
