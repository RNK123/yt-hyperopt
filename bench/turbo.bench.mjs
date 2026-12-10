import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { installWatchTurbo } from '../src/core/watch-turbo.js';
import { createWatchTurboAuthContext } from '../src/core/watch-turbo/auth-context.js';
import { createIdleSchedulerBoost } from '../src/core/watch-turbo/idle-scheduler.js';

function createMockEnv(initialUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ') {
  const listeners = new Map();
  const docListeners = new Map();
  let curUrl = new URL(initialUrl);

  const makeDispatcher = (map) => ({
    addEventListener(type, fn) {
      let arr = map.get(type);
      if (!arr) {
        arr = [];
        map.set(type, arr);
      }
      arr.push(fn);
    },
    removeEventListener(type, fn) {
      const arr = map.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const arr = map.get(ev.type);
      if (!arr) return;
      for (let i = 0; i < arr.length; i++) arr[i](ev);
    },
  });

  const winDisp = makeDispatcher(listeners);
  const docDisp = makeDispatcher(docListeners);

  const ytcfgData = {
    INNERTUBE_API_KEY: 'AIzaSyTestKey1234567890',
    INNERTUBE_CLIENT_NAME: 'WEB',
    INNERTUBE_CONTEXT_CLIENT_NAME: 1,
    INNERTUBE_CONTEXT_CLIENT_VERSION: '2.20260401.01.00',
    VISITOR_DATA: 'Cgt0ZXN0VmlzaXRvckRhdGE%3D',
    LOGGED_IN: true,
    SESSION_INDEX: '0',
    DELEGATED_SESSION_ID: '109876543210987654321',
    USER_SESSION_ID: 'user_sess_123',
    STS: 20190,
    EXPERIMENT_FLAGS: {
      web_streaming_watch: true,
      mweb_streaming_watch: false,
    },
    INNERTUBE_CONTEXT: {
      client: {
        hl: 'en',
        gl: 'US',
        clientName: 'WEB',
        clientVersion: '2.20260401.01.00',
        clientScreen: 'WATCH',
        mainAppWebInfo: { graftUrl: '/watch?v=dQw4w9WgXcQ' },
      },
      user: { lockedSafetyMode: false },
      request: { useSsl: true },
    },
  };

  const ytScheduler = {
    jobs: 0,
    addJob(fn, priority, delayMs) {
      this.jobs += 1;
      return this.jobs;
    },
    cancelJob() {},
    cancelAllJobs() {},
    clearPriorityThreshold() {},
  };

  const elementsById = new Map();
  const h1El = {
    children: [],
    appendChild(child) {
      this.children.push(child);
      child.parentNode = this;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
    },
  };
  const chBoxEl = {
    children: [],
    appendChild(child) {
      this.children.push(child);
      child.parentNode = this;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
    },
  };
  const docElAttrs = new Map();
  const docEl = {
    setAttribute(k, v) {
      docElAttrs.set(k, v);
    },
    removeAttribute(k) {
      docElAttrs.delete(k);
    },
    getAttribute(k) {
      return docElAttrs.get(k) ?? null;
    },
  };
  const activeVideo = { tagName: 'VIDEO', readyState: 4, paused: false, duration: 300, currentTime: 290, closest: () => null };
  const ytdShortsEl = { firstShortsData: true, reelWatchSequenceResponse: null, cachedReelWatchSequenceResponse: null };

  const doc = {
    ...docDisp,
    hidden: false,
    readyState: 'complete',
    cookie: 'SAPISID=abc123def456; __Secure-1PAPISID=1pabc; __Secure-3PAPISID=3pabc',
    documentElement: docEl,
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        _id: '',
        textContent: '',
        parentNode: null,
        set id(v) {
          if (this._id) elementsById.delete(this._id);
          this._id = v;
          if (v) elementsById.set(v, this);
        },
        get id() {
          return this._id;
        },
        setAttribute() {},
        remove() {
          if (this._id) elementsById.delete(this._id);
          if (this.parentNode) this.parentNode.removeChild(this);
        },
      };
      return el;
    },
    querySelector(sel) {
      if (sel.includes('ytd-watch-metadata #title h1')) return h1El;
      if (sel.includes('ytd-video-owner-renderer #channel-name #text-container')) return chBoxEl;
      if (sel === 'ytd-shorts') return ytdShortsEl;
      if (sel.includes('video')) return activeVideo;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };

  let nextTimerId = 1;
  const timers = new Map();
  const natives = {
    setTimeout(fn) {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    fetch: null,
  };

  const makeStubResponse = (bodyText, status = 200) => {
    const bytes = new TextEncoder().encode(bodyText);
    return {
      status,
      statusText: 'OK',
      headers: {
        get(k) {
          return k.toLowerCase() === 'content-type' ? 'application/json; charset=UTF-8' : null;
        },
      },
      text: () => Promise.resolve(bodyText),
      arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
      clone() {
        return makeStubResponse(bodyText, status);
      },
    };
  };

  const defaultFetch = (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    if (u.includes('reel_watch_sequence')) {
      return Promise.resolve(
        makeStubResponse(
          JSON.stringify({
            entries: Array.from({ length: 6 }, (_, i) => ({
              command: { reelWatchEndpoint: { videoId: `shSeqVid00${i}`, params: 'seqP' } },
            })),
          })
        )
      );
    }
    return Promise.resolve(makeStubResponse('{"responseContext":{},"streamingData":{"formats":[]}}'));
  };
  natives.fetch = defaultFetch;

  const win = {
    ...winDisp,
    location: {
      get href() {
        return curUrl.href;
      },
      get origin() {
        return curUrl.origin;
      },
      get pathname() {
        return curUrl.pathname;
      },
      get search() {
        return curUrl.search;
      },
      get hostname() {
        return curUrl.hostname;
      },
    },
    setUrl(u) {
      curUrl = new URL(u, 'https://www.youtube.com');
    },
    navigator: { connection: { saveData: false } },
    ytcfg: {
      data_: ytcfgData,
      get(k) {
        return ytcfgData[k];
      },
    },
    yt: { scheduler: { instance: ytScheduler } },
    Response: globalThis.Response,
    ReadableStream: globalThis.ReadableStream,
    AbortController: globalThis.AbortController,
    TextDecoder: globalThis.TextDecoder,
    TextEncoder: globalThis.TextEncoder,
    queueMicrotask: globalThis.queueMicrotask,
    fetch: defaultFetch,
    setTimeout: natives.setTimeout,
    clearTimeout: natives.clearTimeout,
    localStorage: {
      getItem: () => null,
    },
  };

  const config = {
    enabled: true,
    warpWatchPrefetch: true,
    warpBrowsePrefetch: true,
    warpHydrationBoost: true,
    instantWatchPaint: true,
    predictiveWatchUi: true,
    trimWatchPayload: false,
    disableAmbientMode: true,
  };

  const stats = {
    getWatchHits: 0,
    getWatchCacheHits: 0,
    getWatchMisses: 0,
    getWatchPrefetched: 0,
    watchNextHits: 0,
    watchNextPrefetched: 0,
    browseHits: 0,
    browsePrefetched: 0,
    schedulerJobsPromoted: 0,
  };

  const ctx = {
    win,
    doc,
    config,
    stats,
    natives,
    useUnifiedFetch: true,
    hasJsonParseHook: true,
    onWarmPlayerAssets() {},
    onPreconnectOrigin() {},
    onWatchTargetHint() {},
    onShieldPrefetchClaimed() {},
  };

  return { ctx, win, doc, natives, timers, ytScheduler, makeStubResponse };
}

function makeAnchor(href, title, channel, isWatch = true) {
  const titleEl = {
    getAttribute: (k) => (k === 'title' ? title : null),
    textContent: title,
  };
  const chEl = {
    textContent: channel,
    closest: () => null,
  };
  const card = {
    tagName: isWatch ? 'YTD-RICH-ITEM-RENDERER' : 'YTD-GUIDE-ENTRY-RENDERER',
    querySelector(sel) {
      if (sel === 'h3[title]') return titleEl;
      if (sel.includes('a[href')) return anchor;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('video-title')) return [titleEl];
      if (sel.includes('channel-name')) return [chEl];
      return [];
    },
    closest() {
      return null;
    },
  };
  const anchor = {
    tagName: 'A',
    nodeType: 1,
    href,
    target: '',
    textContent: title,
    getAttribute(k) {
      if (k === 'href') return href;
      if (k === 'title') return title;
      return null;
    },
    hasAttribute: () => false,
    closest(sel) {
      if (sel === 'a[href]') return anchor;
      if (sel.includes('ytd-rich-item-renderer') || sel.includes('ytd-guide-entry-renderer')) return card;
      return null;
    },
  };
  return anchor;
}

function median(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function measureBench(name, fn, { warmup = 15, samples = 9, opsPerSample = 200 } = {}) {
  for (let i = 0; i < warmup; i++) {
    await fn(i);
  }
  const times = [];
  const heaps = [];
  for (let s = 0; s < samples; s++) {
    if (globalThis.gc) globalThis.gc();
    const h0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    for (let i = 0; i < opsPerSample; i++) {
      await fn(s * opsPerSample + i);
    }
    const dt = performance.now() - t0;
    const h1 = process.memoryUsage().heapUsed;
    times.push(dt / opsPerSample);
    heaps.push(Math.max(0, (h1 - h0) / opsPerSample));
  }
  return {
    name,
    msPerOp: Number(median(times).toFixed(6)),
    heapBytesPerOp: Math.round(median(heaps)),
  };
}

// Pre-generate varied realistic inputs so nothing can be memoized on a single object
const VIDEO_IDS = Array.from({ length: 64 }, (_, i) => `vid_${String(i).padStart(7, '0')}`);
const SHORTS_IDS = Array.from({ length: 32 }, (_, i) => `sht_${String(i).padStart(7, '0')}`);
const BROWSE_IDS = [
  'FEwhat_to_watch',
  'FEsubscriptions',
  'FEhistory',
  'FEyou',
  'FElibrary',
  'FEtrending',
  'UC_x5XG1OV2P6uZZ5FSM9Ttw',
  'UCBJycsmduvYEL83R_U4JriQ',
];

export async function run() {
  const results = [];

  // 1. Fetch-handler interception (/browse, /next, /player, /reel/reel_item_watch, non-YT passthrough)
  {
    const { ctx, win, makeStubResponse } = createMockEnv('https://www.youtube.com/watch?v=vid_0000000');
    const turbo = installWatchTurbo(ctx);
    const baseCtx = win.ytcfg.data_.INNERTUBE_CONTEXT;
    const stubRes = makeStubResponse('{"responseContext":{}}');
    const baseFetch = () => Promise.resolve(stubRes);

    const reqs = VIDEO_IDS.map((vid, i) => {
      const kind = i % 5;
      if (kind === 0) {
        const bId = BROWSE_IDS[i % BROWSE_IDS.length];
        return [
          'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false',
          { method: 'POST', body: JSON.stringify({ context: baseCtx, browseId: bId }) },
        ];
      }
      if (kind === 1) {
        return [
          'https://www.youtube.com/youtubei/v1/next?prettyPrint=false',
          { method: 'POST', body: JSON.stringify({ context: baseCtx, videoId: vid }) },
        ];
      }
      if (kind === 2) {
        return [
          'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
          { method: 'POST', body: JSON.stringify({ context: baseCtx, videoId: vid }) },
        ];
      }
      if (kind === 3) {
        const sid = SHORTS_IDS[i % SHORTS_IDS.length];
        return [
          'https://www.youtube.com/youtubei/v1/reel/reel_item_watch?prettyPrint=false',
          { method: 'POST', body: JSON.stringify({ context: baseCtx, playerRequest: { videoId: sid }, disablePlayerResponse: true }) },
        ];
      }
      return ['https://i.ytimg.com/vi/' + vid + '/hqdefault.jpg', { method: 'GET' }];
    });

    results.push(
      await measureBench(
        'fetch_handlers_mixed_5req',
        async (iter) => {
          const base = (iter * 5) % reqs.length;
          for (let k = 0; k < 5; k++) {
            const [url, init] = reqs[(base + k) % reqs.length];
            await turbo.handleFetch(url, init, url, baseFetch, win, [url, init]);
          }
        },
        { warmup: 25, samples: 9, opsPerSample: 400 }
      )
    );
  }

  // 2. SPA navigation: watch->watch & home->watch lifecycle (pointerdown -> click -> yt-navigate-start -> yt-page-data-updated -> yt-navigate-finish)
  {
    const { ctx, win, doc } = createMockEnv('https://www.youtube.com/watch?v=vid_0000000');
    installWatchTurbo(ctx);
    const watchAnchors = VIDEO_IDS.map((vid, i) =>
      makeAnchor(`https://www.youtube.com/watch?v=${vid}`, `Video Title Number ${i} — Deep Dive`, `Channel ${i}`, true)
    );

    results.push(
      await measureBench(
        'spa_nav_watch_and_home',
        (iter) => {
          const idx = iter % watchAnchors.length;
          const vid = VIDEO_IDS[idx];
          const anchor = watchAnchors[idx];
          const toHome = iter % 3 === 2;
          if (toHome) {
            win.setUrl('https://www.youtube.com/');
            win.dispatchEvent({
              type: 'yt-navigate-start',
              detail: { url: '/', endpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch' } } },
            });
            win.dispatchEvent({ type: 'yt-page-data-updated' });
            win.dispatchEvent({ type: 'yt-navigate-finish' });
          } else {
            doc.dispatchEvent({ type: 'pointerdown', target: anchor, button: 0 });
            doc.dispatchEvent({ type: 'click', target: anchor, button: 0 });
            win.setUrl(`https://www.youtube.com/watch?v=${vid}`);
            win.dispatchEvent({
              type: 'yt-navigate-start',
              detail: {
                url: `/watch?v=${vid}`,
                endpoint: { watchEndpoint: { videoId: vid }, commandMetadata: { webCommandMetadata: { url: `/watch?v=${vid}` } } },
              },
            });
            win.dispatchEvent({ type: 'yt-page-data-updated' });
            win.dispatchEvent({ type: 'yt-navigate-finish' });
          }
        },
        { warmup: 25, samples: 9, opsPerSample: 500 }
      )
    );
  }

  // 3. Shorts swipe sequence (reel_watch_sequence + reel_item_watch + /player + nav start/finish)
  {
    const { ctx, win, makeStubResponse } = createMockEnv('https://www.youtube.com/shorts/sht_0000000');
    const turbo = installWatchTurbo(ctx);
    const baseCtx = win.ytcfg.data_.INNERTUBE_CONTEXT;
    const seqRes = makeStubResponse(
      JSON.stringify({
        entries: SHORTS_IDS.slice(0, 8).map((sid) => ({
          command: { reelWatchEndpoint: { videoId: sid, params: 'p1' } },
        })),
      })
    );
    const playerRes = makeStubResponse('{"responseContext":{},"streamingData":{"formats":[{"url":"https://rr1---sn-test.googlevideo.com/videoplayback"}]}}');
    const baseFetch = (u) => Promise.resolve(String(u).includes('sequence') ? seqRes : playerRes);

    const seqBody = JSON.stringify({ context: baseCtx, sequenceParams: 'CAAQARgB' });
    const reelBodies = SHORTS_IDS.map((sid) =>
      JSON.stringify({ context: baseCtx, playerRequest: { videoId: sid }, disablePlayerResponse: true })
    );
    const playerBodies = SHORTS_IDS.map((sid) =>
      JSON.stringify({ context: baseCtx, videoId: sid, params: '8AEB' })
    );

    results.push(
      await measureBench(
        'shorts_swipe_sequence',
        async (iter) => {
          const idx = iter % SHORTS_IDS.length;
          const sid = SHORTS_IDS[idx];
          win.setUrl(`https://www.youtube.com/shorts/${sid}`);
          win.dispatchEvent({
            type: 'yt-navigate-start',
            detail: { url: `/shorts/${sid}`, endpoint: { reelWatchEndpoint: { videoId: sid } } },
          });
          if (idx % 4 === 0) {
            const url = 'https://www.youtube.com/youtubei/v1/reel/reel_watch_sequence?prettyPrint=false';
            const init = { method: 'POST', body: seqBody };
            await turbo.handleFetch(url, init, url, baseFetch, win, [url, init]);
          }
          {
            const url = 'https://www.youtube.com/youtubei/v1/reel/reel_item_watch?prettyPrint=false';
            const init = { method: 'POST', body: reelBodies[idx] };
            await turbo.handleFetch(url, init, url, baseFetch, win, [url, init]);
          }
          {
            const url = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
            const init = { method: 'POST', body: playerBodies[idx] };
            await turbo.handleFetch(url, init, url, baseFetch, win, [url, init]);
          }
          win.dispatchEvent({ type: 'yt-navigate-finish' });
        },
        { warmup: 25, samples: 9, opsPerSample: 350 }
      )
    );
  }

  // 4. Hover / prefetch decision logic over ~50 anchors
  {
    const { ctx, doc } = createMockEnv('https://www.youtube.com/');
    installWatchTurbo(ctx);
    const anchors = [];
    for (let i = 0; i < 50; i++) {
      if (i % 5 === 0) {
        const paths = ['/', '/feed/subscriptions', '/feed/history', '/feed/you', '/channel/UC_x5XG1OV2P6uZZ5FSM9Ttw'];
        anchors.push(makeAnchor(`https://www.youtube.com${paths[(i / 5) % paths.length]}`, `Nav ${i}`, '', false));
      } else {
        anchors.push(makeAnchor(`https://www.youtube.com/watch?v=${VIDEO_IDS[i % VIDEO_IDS.length]}`, `Card ${i}`, `Ch ${i}`, true));
      }
    }

    results.push(
      await measureBench(
        'hover_prefetch_50_anchors',
        (iter) => {
          const offset = iter % 50;
          for (let i = 0; i < 50; i++) {
            const a = anchors[(offset + i) % 50];
            doc.dispatchEvent({ type: 'pointerover', target: a, pointerType: 'mouse' });
            doc.dispatchEvent({ type: 'pointerout', target: a, relatedTarget: null, pointerType: 'mouse' });
          }
        },
        { warmup: 20, samples: 9, opsPerSample: 150 }
      )
    );
  }

  // 5. Idle-scheduler queue promotion + cancellation + passthrough
  {
    const { ctx, ytScheduler } = createMockEnv('https://www.youtube.com/watch?v=vid_0000000');
    const boost = createIdleSchedulerBoost(ctx);
    boost.wrapYt();
    boost.boost(60_000);
    const noop = () => {};

    results.push(
      await measureBench(
        'idle_scheduler_queue_50_jobs',
        async () => {
          let ran = 0;
          const inc = () => {
            ran += 1;
          };
          boost.runWithWatchPageDataUpdate(() => {
            for (let i = 0; i < 20; i++) {
              const id = ytScheduler.addJob(inc, 2, undefined);
              if (i % 4 === 0) ytScheduler.cancelJob(id);
            }
          });
          for (let i = 0; i < 15; i++) {
            ytScheduler.addJob(noop, 0, 1000);
          }
          for (let i = 0; i < 15; i++) {
            ytScheduler.addJob(noop, 1, 50);
          }
          await Promise.resolve();
          return ran;
        },
        { warmup: 30, samples: 9, opsPerSample: 600 }
      )
    );
  }

  // 6. Auth-context hot path (buildAuthHeaders, captureHeaders, getAuthKey, getApiUrl)
  {
    const { ctx } = createMockEnv('https://www.youtube.com/watch?v=vid_0000000');
    const auth = createWatchTurboAuthContext(ctx, () => {});
    const headerVariants = Array.from({ length: 16 }, (_, i) => ({
      authorization: `SAPISIDHASH 170000000${i}_abcdef0123456789`,
      'x-goog-authuser': '0',
      'x-goog-pageid': '109876543210987654321',
      'x-youtube-client-name': '1',
      'x-youtube-client-version': '2.20260401.01.00',
      'x-goog-visitor-id': `Cgt0ZXN0_${i}`,
      'x-origin': 'https://www.youtube.com',
    }));
    const endpoints = ['browse', 'next', 'get_watch', 'player', 'search'];

    results.push(
      await measureBench(
        'auth_context_hot_path',
        (iter) => {
          const h = headerVariants[iter & 15];
          const ep = endpoints[iter % endpoints.length];
          auth.captureHeaders(h);
          const built = auth.buildAuthHeaders();
          const key = auth.getAuthKey();
          const url = auth.getApiUrl(ep, null);
          return built['content-type'].length + key.length + url.length;
        },
        { warmup: 40, samples: 9, opsPerSample: 3000 }
      )
    );
  }

  return results;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = await run();
  console.log(JSON.stringify(results, null, 2));
}
