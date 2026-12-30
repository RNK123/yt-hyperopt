import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import {
  YTHO_COMMENT_VID_SYM,
  createWatchCommentGuard,
} from '../src/core/watch-comment-guard.js';
import { createWatchTurboFetchHandlers } from '../src/core/watch-turbo/fetch-handlers.js';
import { createWatchCommentsHelpers } from '../src/core/polymer-optimizer/watch-comments.js';
import { installNetPipeline } from '../src/core/net-pipeline.js';
import { installShieldRequestHooks } from '../src/core/player-shield/request-hooks.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';

function makeEventWin(initialHref) {
  const listeners = new Map();
  const win = {
    location: {
      origin: 'https://www.youtube.com',
      pathname: new URL(initialHref).pathname,
      search: new URL(initialHref).search,
      href: initialHref,
    },
    Response,
    Request,
    Headers,
    AbortController,
    DOMException,
    TextDecoder,
    TextEncoder,
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    queueMicrotask: globalThis.queueMicrotask,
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
    setHref(href) {
      const u = new URL(href, 'https://www.youtube.com');
      win.location.href = u.href;
      win.location.pathname = u.pathname;
      win.location.search = u.search;
    },
    emit(type, detail = {}, extra = {}) {
      const ev = { type, detail, target: win, ...extra };
      for (const fn of [...(listeners.get(type) || [])]) fn(ev);
      return ev;
    },
  };
  return win;
}

function makeWatchNextPayload(videoId, commentsToken) {
  return {
    currentVideoEndpoint: { watchEndpoint: { videoId } },
    contents: {
      twoColumnWatchNextResults: {
        results: {
          results: {
            contents: [
              {
                itemSectionRenderer: {
                  targetId: 'comments-section',
                  sectionIdentifier: 'comment-item-section',
                  contents: [
                    {
                      continuationItemRenderer: {
                        continuationEndpoint: {
                          continuationCommand: { token: commentsToken },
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

function makeCommentsReloadPayload(countLabel, commentText, nextPageToken = null, sortToken = null) {
  const headerItem = {
    commentsHeaderRenderer: {
      countText: { runs: [{ text: countLabel }] },
      ...(sortToken
        ? {
            sortMenu: {
              sortFilterSubMenuRenderer: {
                subMenuItems: [{ serviceEndpoint: { continuationCommand: { token: sortToken } } }],
              },
            },
          }
        : {}),
    },
  };
  const bodyItems = [{ commentThreadRenderer: { comment: { text: commentText } } }];
  if (nextPageToken) {
    bodyItems.push({
      continuationItemRenderer: {
        continuationEndpoint: { continuationCommand: { token: nextPageToken } },
      },
    });
  }
  return {
    onResponseReceivedEndpoints: [
      {
        reloadContinuationItemsCommand: {
          targetId: 'comments-section',
          slot: 'RELOAD_CONTINUATION_SLOT_HEADER',
          continuationItems: [headerItem],
        },
      },
      {
        reloadContinuationItemsCommand: {
          targetId: 'comments-section',
          slot: 'RELOAD_CONTINUATION_SLOT_BODY',
          continuationItems: bodyItems,
        },
      },
    ],
  };
}

function makeRt(ctx) {
  const rt = {
    cap: { context: { client: { clientName: 'WEB' } }, apiUrl: null },
    nextC: new Map(),
    nextF: new Map(),
    gwC: new Map(),
    gwF: new Map(),
    hiC: new Map(),
    navW: null,
    navPending: false,
    popUntil: 0,
    wGen: 1,
    watchNextContAborters: new Set(),
    abortWatchNextConts(keepVid = null) {
      ctx.commentGuard?.abortInFlight?.(keepVid);
      for (const entry of Array.from(rt.watchNextContAborters)) {
        if (keepVid && entry.startVid === keepVid) continue;
        rt.watchNextContAborters.delete(entry);
        entry.abort();
      }
    },
    capCtx() {},
    capFetch() {},
    dec: () => new TextDecoder(),
  };
  return rt;
}

test('stale-comments-guard: post-header res.json(), res.text(), res.arrayBuffer(), and res.clone().json() reject with AbortError when navigating to Video B mid-body', async () => {
  const win = makeEventWin('https://www.youtube.com/watch?v=vidOldAAAAA');
  const ctx = {
    win,
    doc: {},
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {},
  };
  ctx.commentGuard = createWatchCommentGuard(ctx);
  const rt = makeRt(ctx);
  const handleFetch = createWatchTurboFetchHandlers(
    ctx,
    rt,
    { isLcFor: () => false },
    { invFeed() {} },
    { boost() {} },
    {}
  );

  const url = 'https://www.youtube.com/youtubei/v1/next?prettyPrint=false';
  const initA = { method: 'POST', body: JSON.stringify({ continuation: 'TOKEN_VID_A' }) };
  const payloadStr = JSON.stringify(makeCommentsReloadPayload('708 commentaires', 'Tentacool is way better'));

  let resolveBodyJson;
  let resolveBodyText;
  let cancelledCount = 0;

  const makeMockRes = (mode) => ({
    status: 200,
    ok: true,
    body: {
      cancel() {
        cancelledCount += 1;
        return Promise.resolve();
      },
    },
    json() {
      if (mode === 'async-json') {
        return new Promise((r) => {
          resolveBodyJson = () => r(JSON.parse(payloadStr));
        });
      }
      return Promise.resolve(JSON.parse(payloadStr));
    },
    text() {
      if (mode === 'async-text') {
        return new Promise((r) => {
          resolveBodyText = () => r(payloadStr);
        });
      }
      return Promise.resolve(payloadStr);
    },
    arrayBuffer() {
      return Promise.resolve(new TextEncoder().encode(payloadStr).buffer);
    },
    clone() {
      return makeMockRes('sync');
    },
  });

  // 1. Fetch resolves HTTP 200 headers while still on Video A
  const resJson = await handleFetch(url, initA, url, () => Promise.resolve(makeMockRes('async-json')), win, [url, initA]);
  const resText = await handleFetch(url, initA, url, () => Promise.resolve(makeMockRes('async-text')), win, [url, initA]);
  const resAb = await handleFetch(url, initA, url, () => Promise.resolve(makeMockRes('sync')), win, [url, initA]);
  const resCloned = resAb.clone();

  // Start reading json & text while still on Video A (streaming body in-flight)
  const pendingJson = resJson.json();
  const pendingText = resText.text();

  // User clicks Video B before body finishes streaming
  win.emit('yt-navigate-start', { url: '/watch?v=vidNewBBBBB', endpoint: { watchEndpoint: { videoId: 'vidNewBBBBB' } } });
  win.setHref('https://www.youtube.com/watch?v=vidNewBBBBB');
  win.emit('yt-navigate-finish');

  // Body streams complete after navigating to Video B
  resolveBodyJson();
  resolveBodyText();

  await assert.rejects(pendingJson, (err) => err?.name === 'AbortError', 'in-flight res.json() from Video A must reject after navigating to Video B');
  await assert.rejects(pendingText, (err) => err?.name === 'AbortError', 'in-flight res.text() from Video A must reject after navigating to Video B');
  await assert.rejects(resAb.arrayBuffer(), (err) => err?.name === 'AbortError', 'unread res.arrayBuffer() from Video A must reject after navigating to Video B');
  await assert.rejects(resCloned.json(), (err) => err?.name === 'AbortError', 'cloned res.json() from Video A must reject after navigating to Video B');
  assert.ok(cancelledCount >= 2, 'unread stale response streams must be cancelled');
});

test('stale-comments-guard: opaque Request /next continuation during popUntil or navPending is inspected and guarded (never bypasses into Video B)', async () => {
  const win = makeEventWin('https://www.youtube.com/watch?v=vidOldAAAAA');
  const ctx = {
    win,
    doc: {},
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {},
  };
  ctx.commentGuard = createWatchCommentGuard(ctx);
  const rt = makeRt(ctx);
  const handleFetch = createWatchTurboFetchHandlers(
    ctx,
    rt,
    { isLcFor: () => false },
    { invFeed() {} },
    { boost() {} },
    {}
  );

  // User just arrived on Video A via Back/Forward: popUntil is active for 2500ms, caches are empty
  rt.popUntil = Date.now() + 2500;
  let resolveA = null;
  let baseFetchCalls = 0;
  const baseFetch = () => {
    baseFetchCalls += 1;
    return new Promise((resolve) => {
      resolveA = () =>
        resolve(
          new Response(JSON.stringify(makeCommentsReloadPayload('708 commentaires', 'Tentacool')), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
    });
  };

  const url = 'https://www.youtube.com/youtubei/v1/next?prettyPrint=false';
  const reqA = new Request(url, {
    method: 'POST',
    body: JSON.stringify({ context: { client: { clientName: 'WEB' } }, continuation: 'OPAQUE_TOK_A' }),
  });

  const pendingA = handleFetch(reqA, undefined, url, baseFetch, win, [reqA]);
  // Allow async opaque body inspection to run while still on Video A
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(baseFetchCalls, 1, 'opaque continuation started on Video A during popUntil must proceed while on Video A');

  // Now navigate to Video B before Video A comments resolve
  win.emit('yt-navigate-start', { url: '/watch?v=vidNewBBBBB', endpoint: { watchEndpoint: { videoId: 'vidNewBBBBB' } } });
  win.setHref('https://www.youtube.com/watch?v=vidNewBBBBB');
  win.emit('yt-navigate-finish');

  resolveA?.();
  await assert.rejects(pendingA, (err) => err?.name === 'AbortError', 'opaque continuation launched during popUntil must abort when switching to Video B');

  // Non-continuation watch-next page load { videoId: 'vidNewBBBBB' } during popUntil/navPending must NOT be aborted
  const reqWatchNext = new Request(url, {
    method: 'POST',
    body: JSON.stringify({ context: { client: { clientName: 'WEB' } }, videoId: 'vidNewBBBBB' }),
  });
  const resWn = await handleFetch(
    reqWatchNext,
    undefined,
    url,
    () =>
      Promise.resolve(
        new Response(JSON.stringify(makeWatchNextPayload('vidNewBBBBB', 'TOK_B_INIT')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      ),
    win,
    [reqWatchNext]
  );
  const wnJson = await resWn.json();
  assert.equal(wnJson.currentVideoEndpoint.watchEndpoint.videoId, 'vidNewBBBBB');
});

test('stale-comments-guard: tokenToVid registry blocks stale Video A token pre-fetch AND preserves early Video B token firing before pushState updates URL', async () => {
  const win = makeEventWin('https://www.youtube.com/watch?v=vidOldAAAAA');
  const ctx = {
    win,
    doc: {},
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {},
  };
  ctx.commentGuard = createWatchCommentGuard(ctx);
  ctx.commentGuard.ingestWatchNext(makeWatchNextPayload('vidOldAAAAA', 'TOK_VID_A_INIT'));
  ctx.commentGuard.ingestWatchNext(makeWatchNextPayload('vidNewBBBBB', 'TOK_VID_B_INIT'));

  const rt = makeRt(ctx);
  const handleFetch = createWatchTurboFetchHandlers(
    ctx,
    rt,
    { isLcFor: () => false },
    { invFeed() {} },
    { boost() {} },
    {}
  );

  // yt-navigate-start fires with RELATIVE url while win.location.href is STILL Video A!
  rt.navPending = true;
  win.emit('yt-navigate-start', { url: '/watch?v=vidNewBBBBB' });
  assert.equal(win.location.href, 'https://www.youtube.com/watch?v=vidOldAAAAA');

  const url = 'https://www.youtube.com/youtubei/v1/next?prettyPrint=false';
  let staleNetworkCalls = 0;
  const staleReqA = new Request(url, {
    method: 'POST',
    body: JSON.stringify({ continuation: 'TOK_VID_A_INIT' }),
  });
  await assert.rejects(
    handleFetch(staleReqA, undefined, url, () => {
      staleNetworkCalls += 1;
      return Promise.resolve(new Response('{}', { status: 200 }));
    }, win, [staleReqA]),
    (err) => err?.name === 'AbortError',
    'stale Video A token firing mid-transition must reject immediately'
  );
  assert.equal(staleNetworkCalls, 0, 'stale Video A token must not even hit the network');

  // Video B early initial comments continuation fires BEFORE pushState changes win.location.href!
  let resolveB = null;
  const initB = { method: 'POST', body: JSON.stringify({ continuation: 'TOK_VID_B_INIT' }) };
  const pendingB = handleFetch(
    url,
    initB,
    url,
    () =>
      new Promise((resolve) => {
        resolveB = () =>
          resolve(
            new Response(
              JSON.stringify(
                makeCommentsReloadPayload('120 commentaires', 'Ermes vs Matt Mask!', 'TOK_VID_B_PAGE2', 'TOK_VID_B_SORT')
              ),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          );
      }),
    win,
    [url, initB]
  );

  // pushState updates URL and yt-navigate-finish runs abortWatchNextConts('vidNewBBBBB')
  win.setHref('https://www.youtube.com/watch?v=vidNewBBBBB');
  rt.navPending = false;
  rt.abortWatchNextConts('vidNewBBBBB');
  win.emit('yt-navigate-finish');

  resolveB();
  const resB = await pendingB;
  const dataB = await resB.json();
  assert.equal(
    dataB.onResponseReceivedEndpoints[1].reloadContinuationItemsCommand.continuationItems[0].commentThreadRenderer.comment.text,
    'Ermes vs Matt Mask!',
    'early Video B comments continuation must survive pushState + yt-navigate-finish'
  );

  // Child tokens (page 2 + sort) inherited Video B ownership; switching to Video C rejects them pre-fetch
  win.emit('yt-navigate-start', { url: '/watch?v=vidThirdCCC' });
  let page2Calls = 0;
  const initBPage2 = { method: 'POST', body: JSON.stringify({ continuation: 'TOK_VID_B_PAGE2' }) };
  await assert.rejects(
    handleFetch(url, initBPage2, url, () => {
      page2Calls += 1;
      return Promise.resolve(new Response('{}', { status: 200 }));
    }, win, [url, initBPage2]),
    (err) => err?.name === 'AbortError'
  );
  assert.equal(page2Calls, 0, 'Video B child page-2 token must reject pre-fetch after navigating to Video C');
});

test('stale-comments-guard: already-parsed Video A comment commands (via res.json and res.text+JSON.parse) are dropped by watch-comments Polymer guard after navigating to Video B', async () => {
  const win = makeEventWin('https://www.youtube.com/watch?v=vidOldAAAAA');
  const ctx = {
    win,
    doc: { querySelector: () => null, querySelectorAll: () => [] },
    config: { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true },
    stats: createStats(),
    natives: {},
  };
  ctx.commentGuard = createWatchCommentGuard(ctx);
  installShieldRequestHooks(ctx, {
    isActiveForCurrentPage: () => false,
    maybePatchObject: (o) => o,
    handleParsedResponse() {},
  });

  const rt = makeRt(ctx);
  const handleFetch = createWatchTurboFetchHandlers(
    ctx,
    rt,
    { isLcFor: () => false },
    { invFeed() {} },
    { boost() {} },
    {}
  );

  // Install watch-comments Polymer guards
  const helpers = createWatchCommentsHelpers(ctx, {
    wrapMethod(target, method, build) {
      if (typeof target[method] === 'function') target[method] = build(target[method]);
    },
    markWrapped: (fn) => fn,
    markOwn() {},
    hasOwnMarker: () => false,
    setSidebarInitialCount() {},
  });

  let reloadCalls = 0;
  let appendCalls = 0;
  const isrProto = {
    handleReloadContinuationItemsCommand() { reloadCalls += 1; },
    handleAppendContinuationItemsAction() { appendCalls += 1; },
    setInitialItemsOnDataChanged() {},
    numberOfGhostCommentsChanged(n) { return n; },
  };
  helpers.applyItemSectionProto(isrProto);
  const section = Object.create(isrProto);

  const url = 'https://www.youtube.com/youtubei/v1/next?prettyPrint=false';
  const initA = { method: 'POST', body: JSON.stringify({ continuation: 'TOK_A_PARSED' }) };
  const rawPayloadA = JSON.stringify(makeCommentsReloadPayload('708 commentaires', 'Tentacool'));

  // Path 1: parsed via res.json() BEFORE navigating away
  const resAJson = await handleFetch(
    url,
    initA,
    url,
    () => Promise.resolve(new Response(rawPayloadA, { status: 200, headers: { 'Content-Type': 'application/json' } })),
    win,
    [url, initA]
  );
  const parsedViaJson = await resAJson.json();
  const cmdViaJson = parsedViaJson.onResponseReceivedEndpoints[1].reloadContinuationItemsCommand;
  assert.equal(cmdViaJson[YTHO_COMMENT_VID_SYM], 'vidOldAAAAA');
  // Non-enumerable symbol must not leak into Object.keys or JSON.stringify
  assert.equal(Object.keys(cmdViaJson).includes(String(YTHO_COMMENT_VID_SYM)), false);
  assert.doesNotThrow(() => JSON.stringify(parsedViaJson));

  // Path 2: parsed via res.text() + win.JSON.parse() BEFORE navigating away
  const resAText = await handleFetch(
    url,
    initA,
    url,
    () => Promise.resolve(new Response(rawPayloadA, { status: 200, headers: { 'Content-Type': 'application/json' } })),
    win,
    [url, initA]
  );
  const rawTxtA = await resAText.text();
  const parsedViaText = win.JSON.parse(rawTxtA);
  const cmdViaText = parsedViaText.onResponseReceivedEndpoints[1].reloadContinuationItemsCommand;
  assert.equal(cmdViaText[YTHO_COMMENT_VID_SYM], 'vidOldAAAAA');

  // Now navigate to Video B before Polymer executes those queued commands
  win.emit('yt-navigate-start', { url: '/watch?v=vidNewBBBBB' });
  win.setHref('https://www.youtube.com/watch?v=vidNewBBBBB');
  win.emit('yt-navigate-finish');

  // Capture-phase yt-action must stop propagation for stale Video A command
  let stopped = false;
  win.emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [parsedViaJson.onResponseReceivedEndpoints[1]],
    },
    { stopImmediatePropagation() { stopped = true; } }
  );
  assert.equal(stopped, true, 'capture-phase yt-action must stop stale Video A comment reload command');

  // Direct Polymer method calls must be dropped for both res.json() and res.text()+JSON.parse() stamped commands
  section.handleReloadContinuationItemsCommand(parsedViaJson.onResponseReceivedEndpoints[1]);
  section.handleReloadContinuationItemsCommand(cmdViaText);
  section.handleAppendContinuationItemsAction({ appendContinuationItemsAction: cmdViaJson });
  assert.equal(reloadCalls, 0, 'stale Video A handleReloadContinuationItemsCommand must be dropped on Video B');
  assert.equal(appendCalls, 0, 'stale Video A handleAppendContinuationItemsAction must be dropped on Video B');

  // Video B's own command MUST execute normally
  const initB = { method: 'POST', body: JSON.stringify({ continuation: 'TOK_B_PARSED' }) };
  const resB = await handleFetch(
    url,
    initB,
    url,
    () =>
      Promise.resolve(
        new Response(JSON.stringify(makeCommentsReloadPayload('42 commentaires', 'East vs West')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      ),
    win,
    [url, initB]
  );
  const parsedB = await resB.json();
  let stoppedB = false;
  win.emit(
    'yt-action',
    {
      actionName: 'yt-reload-continuation-items-command',
      args: [parsedB.onResponseReceivedEndpoints[1]],
    },
    { stopImmediatePropagation() { stoppedB = true; } }
  );
  assert.equal(stoppedB, false, 'Video B comment reload yt-action must pass through');
  section.handleReloadContinuationItemsCommand(parsedB.onResponseReceivedEndpoints[1]);
  assert.equal(reloadCalls, 1, 'Video B handleReloadContinuationItemsCommand must run normally');
});

test('stale-comments-guard: cold /watch boot guards /next continuation in net-pipeline before watchTurbo installs', async () => {
  const win = makeEventWin('https://www.youtube.com/watch?v=vidColdAAAA');
  let resolveCold = null;
  let bodyCancelled = false;
  const nativeFetch = () =>
    new Promise((resolve) => {
      resolveCold = () =>
        resolve({
          status: 200,
          ok: true,
          body: {
            cancel() {
              bodyCancelled = true;
              return Promise.resolve();
            },
          },
          json: () => Promise.resolve(makeCommentsReloadPayload('708 commentaires', 'Tentacool')),
        });
    });
  win.fetch = nativeFetch;

  const ctx = {
    win,
    doc: {},
    config: { ...DEFAULT_CONFIG, enabled: true },
    stats: createStats(),
    natives: { fetch: nativeFetch },
  };
  ctx.commentGuard = createWatchCommentGuard(ctx);
  ctx.commentGuard.ingestWatchNext(makeWatchNextPayload('vidColdAAAA', 'TOK_COLD_A'));

  // Install net-pipeline with watchTurbo = null (simulating cold /watch before deferred boot)
  installNetPipeline(ctx, { watchTurbo: null });

  const url = 'https://www.youtube.com/youtubei/v1/next?prettyPrint=false';
  const pendingCold = win.fetch(url, {
    method: 'POST',
    body: JSON.stringify({ continuation: 'TOK_COLD_A' }),
  });

  // Navigate to Video B before cold comments resolve
  win.emit('yt-navigate-start', { url: '/watch?v=vidNextBBBB' });
  win.setHref('https://www.youtube.com/watch?v=vidNextBBBB');
  win.emit('yt-navigate-finish');

  await assert.rejects(pendingCold, (err) => err?.name === 'AbortError', 'cold-boot /next continuation must abort when navigating to Video B');
  resolveCold();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bodyCancelled, true, 'late cold-boot stale response stream must be cancelled');
});

test('stale-comments-guard: A -> B -> A rapid back-and-forth invalidates visit-1 Video A body via epoch while allowing visit-2, and same-video relative URL preserves comments', async () => {
  const win = makeEventWin('https://www.youtube.com/watch?v=vidAlpha001');
  const ctx = {
    win,
    doc: {},
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {},
  };
  ctx.commentGuard = createWatchCommentGuard(ctx);
  const rt = makeRt(ctx);
  const handleFetch = createWatchTurboFetchHandlers(
    ctx,
    rt,
    { isLcFor: () => false },
    { invFeed() {} },
    { boost() {} },
    {}
  );

  const url = 'https://www.youtube.com/youtubei/v1/next?prettyPrint=false';
  const initA = { method: 'POST', body: JSON.stringify({ continuation: 'TOK_ALPHA_1' }) };

  let resolveVisit1Json;
  const resVisit1 = await handleFetch(
    url,
    initA,
    url,
    () =>
      Promise.resolve({
        status: 200,
        ok: true,
        body: { cancel: () => Promise.resolve() },
        json: () =>
          new Promise((r) => {
            resolveVisit1Json = () => r(makeCommentsReloadPayload('708 commentaires', 'Stale Visit 1'));
          }),
      }),
    win,
    [url, initA]
  );
  const pendingVisit1Json = resVisit1.json();

  // Same-video relative nav (?t=120) must NOT bump epoch or invalidate visit 1
  const epochBeforeSame = ctx.commentGuard.getEpoch();
  win.emit('yt-navigate-start', { url: '/watch?v=vidAlpha001&t=120' });
  win.setHref('https://www.youtube.com/watch?v=vidAlpha001&t=120');
  win.emit('yt-navigate-finish');
  assert.equal(ctx.commentGuard.getEpoch(), epochBeforeSame, 'same-video relative nav must not bump epoch');

  // Now navigate A -> B -> A!
  win.emit('yt-navigate-start', { url: '/watch?v=vidBeta0002' });
  win.setHref('https://www.youtube.com/watch?v=vidBeta0002');
  win.emit('yt-navigate-finish');

  win.setHref('https://www.youtube.com/watch?v=vidAlpha001');
  win.emit('popstate');

  // Visit 1 body resolves after returning to Video A -> MUST still reject because epoch changed
  resolveVisit1Json();
  await assert.rejects(pendingVisit1Json, (err) => err?.name === 'AbortError', 'visit-1 Video A body must reject after A -> B -> A epoch bump');

  // Visit 2 fresh continuation on Video A must succeed
  const resVisit2 = await handleFetch(
    url,
    initA,
    url,
    () =>
      Promise.resolve(
        new Response(JSON.stringify(makeCommentsReloadPayload('708 commentaires', 'Fresh Visit 2')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      ),
    win,
    [url, initA]
  );
  const data2 = await resVisit2.json();
  assert.equal(
    data2.onResponseReceivedEndpoints[1].reloadContinuationItemsCommand.continuationItems[0].commentThreadRenderer.comment.text,
    'Fresh Visit 2'
  );

  // Verify memory-reclaimer also treats relative same-video destUrl as sameVideo (never splices live comments)
  let spliceCount = 0;
  const commentsIsr = {
    data: { contents: Array.from({ length: 10 }, (_, i) => ({ commentThreadRenderer: { id: i } })) },
    splice() { spliceCount += 1; },
  };
  const timers = [];
  const winMr = makeEventWin('https://www.youtube.com/watch?v=vidSame0001');
  winMr.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  const docMr = {
    documentElement: { setAttribute() {}, removeAttribute() {} },
    readyState: 'complete',
    hidden: false,
    addEventListener() {},
    querySelector: (sel) => {
      if (sel.includes('ytd-watch-flexy')) {
        return {
          querySelector: (s) => (s === 'ytd-comments ytd-item-section-renderer' ? commentsIsr : null),
          querySelectorAll: () => [],
        };
      }
      return null;
    },
    querySelectorAll: () => [],
  };
  installMemoryReclaimer({
    win: winMr,
    doc: docMr,
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {
      setTimeout: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimeout() {},
      requestIdleCallback: () => 1,
      cancelIdleCallback() {},
    },
  });
  timers.length = 0;
  // Relative URL without endpoint.watchEndpoint (same video + timestamp)
  winMr.emit('yt-navigate-start', { url: '/watch?v=vidSame0001&t=90' });
  const navPrune = timers.find((t) => t.ms === 0);
  assert.ok(navPrune);
  navPrune.fn();
  assert.equal(spliceCount, 0, 'memory-reclaimer must recognize relative same-video destUrl and skip splicing live comments');
});

test('stale-comments-guard: unconfirmed pointerdown on Video B never aborts Video A comments continuation', async () => {
  const win = makeEventWin('https://www.youtube.com/watch?v=vidOldAAAAA');
  const ctx = {
    win,
    doc: {},
    config: { ...DEFAULT_CONFIG },
    stats: createStats(),
    natives: {},
  };
  ctx.commentGuard = createWatchCommentGuard(ctx);
  const rt = makeRt(ctx);
  // Unconfirmed pointerdown on Video B (user dragged away before releasing)
  rt.navW = { target: { videoId: 'vidNewBBBBB' }, ts: Date.now(), confirmed: false };

  const handleFetch = createWatchTurboFetchHandlers(
    ctx,
    rt,
    { isLcFor: () => false },
    { invFeed() {} },
    { boost() {} },
    {}
  );

  const url = 'https://www.youtube.com/youtubei/v1/next?prettyPrint=false';
  const reqA = new Request(url, {
    method: 'POST',
    body: JSON.stringify({ continuation: 'TOK_A_UNCONFIRMED_DOWN' }),
  });
  const res = await handleFetch(
    reqA,
    undefined,
    url,
    () =>
      Promise.resolve(
        new Response(JSON.stringify(makeCommentsReloadPayload('50 commentaires', 'Still on A')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      ),
    win,
    [reqA]
  );
  const data = await res.json();
  assert.equal(
    data.onResponseReceivedEndpoints[1].reloadContinuationItemsCommand.continuationItems[0].commentThreadRenderer.comment.text,
    'Still on A'
  );
});
