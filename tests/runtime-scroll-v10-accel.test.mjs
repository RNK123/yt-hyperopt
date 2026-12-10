import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installDeferredWatchUi } from '../src/core/polymer-optimizer/watch-ui.js';
import { installDeferredFullscreen } from '../src/core/polymer-optimizer/fullscreen.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { installTelemetryCollector } from '../src/core/telemetry-collector.js';
import { createPredictiveNextPrefetcher } from '../src/core/watch-turbo/predictive-next.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONTENT_CSS = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');

function makeCustomElementsEnv(pathname = '/watch') {
  const registry = new Map();
  const waiters = new Map();
  const rafs = [];
  let perfNow = 0;

  const customElements = {
    get: (tag) => registry.get(tag),
    define(tag, ctor) {
      registry.set(tag, ctor);
      const list = waiters.get(tag);
      if (list) {
        waiters.delete(tag);
        for (const resolve of list) resolve(ctor);
      }
    },
    whenDefined(tag) {
      if (registry.has(tag)) return Promise.resolve(registry.get(tag));
      return new Promise((resolve) => {
        if (!waiters.has(tag)) waiters.set(tag, []);
        waiters.get(tag).push(resolve);
      });
    },
  };

  const docListeners = new Map();
  const doc = {
    readyState: 'complete',
    hidden: false,
    fullscreenElement: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (arr) {
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      }
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const win = {
    document: doc,
    location: { pathname, href: `https://www.youtube.com${pathname}` },
    customElements,
    performance: { now: () => perfNow },
    requestAnimationFrame: (fn) => {
      rafs.push(fn);
      return rafs.length;
    },
    cancelAnimationFrame() {},
    setTimeout: (fn) => {
      fn();
      return 1;
    },
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {},
  };

  return {
    win,
    doc,
    rafs,
    docListeners,
    setPerfNow: (ms) => { perfNow = ms; },
    advancePerfNow: (ms) => { perfNow += ms; },
  };
}

test('watch-ui PolySi first-mount interception clamps numberOfGhostCommentsChanged BEFORE initial property flush', async () => {
  const env = makeCustomElementsEnv('/watch');
  const config = { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true };
  installDeferredWatchUi({ win: env.win, doc: env.doc, config });

  const ghostCalls = [];
  class IsrCtrl {
    constructor() {
      this.numberOfGhostComments = 20;
    }
    numberOfGhostCommentsChanged(n) {
      ghostCalls.push([n, this.numberOfGhostComments]);
    }
  }

  // Simulate YouTube PolySi wrapper: createElement returns controller (before this.inst assignment),
  // then mountComponent immediately flushes initial properties (numberOfGhostComments = 20).
  class PolySiIsrHost {
    createElement() {
      return new IsrCtrl();
    }
    mountComponent() {
      this.inst = this.createElement();
      this.inst.numberOfGhostCommentsChanged(this.inst.numberOfGhostComments);
      return this.inst;
    }
  }

  env.win.customElements.define('ytd-item-section-renderer', PolySiIsrHost);
  await Promise.resolve();
  await Promise.resolve();

  const firstHost = new PolySiIsrHost();
  firstHost.mountComponent();

  assert.deepEqual(
    ghostCalls,
    [[0, 0]],
    'First-ever PolySi mount must clamp numberOfGhostCommentsChanged 20 -> 0 before initial flush'
  );
  assert.equal(firstHost.inst.numberOfGhostComments, 0);

  // Also verify host with polymerController forwards clamped 0 without invoking polymerController setter
  firstHost.inst.numberOfGhostComments = 20;
  let setterInvoked = false;
  firstHost.inst.polymerController = {
    get numberOfGhostComments() { return 20; },
    set numberOfGhostComments(_) { setterInvoked = true; },
  };
  firstHost.inst.numberOfGhostCommentsChanged(20);
  assert.equal(setterInvoked, false, 'Must not invoke Polymer reactive setter on polymerController');
  assert.deepEqual(ghostCalls, [[0, 0], [0, 20]]);
  // Explicit 0 call still passes through so existing skeletons can be cleared
  firstHost.inst.numberOfGhostCommentsChanged(0);
  assert.deepEqual(ghostCalls, [[0, 0], [0, 20], [0, 20]]);

  // Also test connectedCallback pre-orig discovery when controller is created in constructor
  const headerGhostCalls = [];
  class HeaderCtrl {
    constructor() {
      this.numberOfGhostComments = 20;
    }
    numberOfGhostCommentsChanged(n) {
      headerGhostCalls.push([n, this.numberOfGhostComments]);
    }
  }
  class HeaderHost {
    constructor() {
      this.inst = new HeaderCtrl();
    }
    connectedCallback() {
      this.inst.numberOfGhostCommentsChanged(this.inst.numberOfGhostComments);
    }
  }

  env.win.customElements.define('ytd-comments-header-renderer', HeaderHost);
  await Promise.resolve();
  await Promise.resolve();

  const header = new HeaderHost();
  header.connectedCallback();
  assert.deepEqual(
    headerGhostCalls,
    [[0, 0]],
    'connectedCallback must patch existing host.inst BEFORE orig connectedCallback flushes initial properties'
  );
  assert.equal(header.inst.numberOfGhostComments, 0);
});

test('watch-ui polymerController setter trap intercepts numberOfGhostCommentsChanged and calculateCanCollapse INSIDE mountComponent on first mount', async () => {
  const rafs = [];
  const env = makeCustomElementsEnv('/watch');
  env.win.requestAnimationFrame = (cb) => { rafs.push(cb); return rafs.length; };
  const config = { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true };
  installDeferredWatchUi({ win: env.win, doc: env.doc, config });

  const ghostCalls = [];
  const collapseCalls = [];
  class Ctrl {
    constructor() {
      this.numberOfGhostComments = 20;
    }
    numberOfGhostCommentsChanged(n) {
      ghostCalls.push(n);
    }
    calculateCanCollapse() {
      collapseCalls.push(this);
    }
  }

  // Kevlar mountComponent creates ctrl, assigns this.polymerController = ctrl,
  // and immediately flushes numberOfGhostCommentsChanged(20) + calculateCanCollapse()
  // BEFORE mountComponent returns.
  class KevlarMountHost {
    mountComponent() {
      const ctrl = new Ctrl();
      this.polymerController = ctrl;
      ctrl.numberOfGhostCommentsChanged(20);
      ctrl.calculateCanCollapse();
      return ctrl;
    }
  }

  env.win.customElements.define('ytd-item-section-renderer', KevlarMountHost);
  await Promise.resolve();
  await Promise.resolve();

  const host = new KevlarMountHost();
  host.mountComponent();

  assert.deepEqual(
    ghostCalls,
    [0],
    'First-ever mountComponent must intercept polymerController.numberOfGhostCommentsChanged(20) -> 0 before mountComponent returns'
  );
  assert.deepEqual(
    collapseCalls,
    [],
    'First-ever mountComponent must rAF-defer polymerController.calculateCanCollapse() before mountComponent returns'
  );
  assert.equal(rafs.length, 1, 'Expected calculateCanCollapse to schedule 1 rAF');
  rafs.shift()();
  assert.equal(collapseCalls.length, 1, 'Expected calculateCanCollapse to flush on rAF');
  // Verify polymerController became an own data property on the host instance
  const ownDesc = Object.getOwnPropertyDescriptor(host, 'polymerController');
  assert.ok(ownDesc && 'value' in ownDesc, 'polymerController must become an own data property on instance');
});

test('watch-ui prototype accessor trap and patchOwnWatchMethods clamp Kevlar own-property numberOfGhostCommentsChanged on continuation & replies renderers', async () => {
  const env = makeCustomElementsEnv('/watch');
  const config = { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true };
  installDeferredWatchUi({ win: env.win, doc: env.doc, config });

  // 1) Kevlar copies/assigns numberOfGhostCommentsChanged directly onto ytd-continuation-item-renderer instance during constructor/mount
  const contCalls = [];
  class ContinuationItemRenderer {
    constructor() {
      this.numberOfGhostComments = 20;
      this.numberOfGhostCommentsChanged = function (n) {
        contCalls.push([n, this.numberOfGhostComments]);
      };
    }
  }

  env.win.customElements.define('ytd-continuation-item-renderer', ContinuationItemRenderer);
  await Promise.resolve();
  await Promise.resolve();

  const contEl = new ContinuationItemRenderer();
  contEl.numberOfGhostCommentsChanged(20);
  assert.deepEqual(
    contCalls,
    [[0, 0]],
    'Prototype setter trap on ytd-continuation-item-renderer must wrap own-property assignment and forward clamped 0'
  );
  assert.equal(contEl.numberOfGhostComments, 0);

  // Verify Object.defineProperty still works (configurable: true)
  const defCalls = [];
  Object.defineProperty(contEl, 'numberOfGhostCommentsChanged', {
    value(n) { defCalls.push(n); },
    writable: true,
    configurable: true,
  });
  assert.equal(typeof contEl.numberOfGhostCommentsChanged, 'function');

  // 2) ytd-comment-replies-renderer with pre-existing own numberOfGhostCommentsChanged on continuationItemRenderer and hostElement
  const repliesContCalls = [];
  const hostElCalls = [];
  const rawChildCont = {
    numberOfGhostComments: 20,
    numberOfGhostCommentsChanged(n) {
      repliesContCalls.push([n, this.numberOfGhostComments]);
    },
  };
  const rawHostEl = {
    numberOfGhostComments: 20,
    numberOfGhostCommentsChanged(n) {
      hostElCalls.push([n, this.numberOfGhostComments]);
    },
  };
  class CommentRepliesRenderer {
    constructor() {
      this.continuationItemRenderer = rawChildCont;
      this.hostElement = rawHostEl;
    }
    connectedCallback() {
      this.continuationItemRenderer.numberOfGhostCommentsChanged(20);
      this.hostElement.numberOfGhostCommentsChanged(20);
    }
  }

  env.win.customElements.define('ytd-comment-replies-renderer', CommentRepliesRenderer);
  await Promise.resolve();
  await Promise.resolve();

  const repliesEl = new CommentRepliesRenderer();
  repliesEl.connectedCallback();
  assert.deepEqual(
    repliesContCalls,
    [[0, 0]],
    'ytd-comment-replies-renderer.continuationItemRenderer.numberOfGhostCommentsChanged must forward clamped 0'
  );
  assert.equal(rawChildCont.numberOfGhostComments, 0);
  assert.deepEqual(
    hostElCalls,
    [[0, 0]],
    'hostElement.numberOfGhostCommentsChanged must forward clamped 0'
  );
  assert.equal(rawHostEl.numberOfGhostComments, 0);
});

test('watch-ui flushPendingExpanders time-slices >6 items across rAFs and respects 3.5ms budget while flushing <=4 in 1 rAF', async () => {
  const env = makeCustomElementsEnv('/watch');
  const config = { ...DEFAULT_CONFIG, enabled: true, instantWatchPaint: true };
  installDeferredWatchUi({ win: env.win, doc: env.doc, config });

  const calls = [];
  let costPerCallMs = 0;
  class Expander {
    constructor(id, connected = true) {
      this.id = id;
      this.isConnected = connected;
    }
    calculateCanCollapse() {
      env.advancePerfNow(costPerCallMs);
      calls.push(this.id);
    }
  }

  env.win.customElements.define('ytd-expander', Expander);
  await Promise.resolve();
  await Promise.resolve();

  // 1) <= 4 items always flush in 1 rAF even if each takes 2ms
  costPerCallMs = 2;
  for (let i = 1; i <= 4; i++) new Expander(`small-${i}`).calculateCanCollapse();
  assert.equal(env.rafs.length, 1);
  env.rafs.shift()();
  assert.deepEqual(calls, ['small-1', 'small-2', 'small-3', 'small-4']);
  assert.equal(env.rafs.length, 0);

  // 2) > 6 items (10 connected + 2 disconnected) split at 6-item cap across 2 rAFs (6 then 4)
  calls.length = 0;
  costPerCallMs = 0;
  new Expander('disc-1', false).calculateCanCollapse();
  for (let i = 1; i <= 10; i++) new Expander(`batch-${i}`).calculateCanCollapse();
  new Expander('disc-2', false).calculateCanCollapse();
  assert.equal(env.rafs.length, 1);

  env.rafs.shift()();
  assert.equal(calls.length, 6, 'First rAF must cap at 6 expanders');
  assert.equal(env.rafs.length, 1, 'Remaining expanders must schedule next rAF');

  env.rafs.shift()();
  assert.equal(calls.length, 10, 'Second rAF must flush remaining 4 expanders');
  assert.equal(env.rafs.length, 0);

  // 3) Budget check: >= 4 items exceeding 3.5ms breaks at 4 items and schedules next rAF
  calls.length = 0;
  costPerCallMs = 1.0; // 4 items = 4.0ms >= 3.5ms
  for (let i = 1; i <= 5; i++) new Expander(`budget-${i}`).calculateCanCollapse();
  assert.equal(env.rafs.length, 1);

  env.rafs.shift()();
  assert.deepEqual(calls, ['budget-1', 'budget-2', 'budget-3', 'budget-4']);
  assert.equal(env.rafs.length, 1, '5th item must be deferred to next rAF after 3.5ms budget');

  env.rafs.shift()();
  assert.equal(calls.length, 5);
  assert.equal(env.rafs.length, 0);
});

test('watch-ui deduplicates fullscreen listeners when installDeferredFullscreen already ran', () => {
  const env = makeCustomElementsEnv('/watch');
  const config = { ...DEFAULT_CONFIG, enabled: true };
  const ctx = { win: env.win, doc: env.doc, config };

  installDeferredFullscreen(ctx);
  const fsCountAfterFullscreen = (env.docListeners.get('fullscreenchange') || []).length;
  assert.equal(fsCountAfterFullscreen, 1);

  installDeferredWatchUi(ctx);
  const fsCountAfterWatchUi = (env.docListeners.get('fullscreenchange') || []).length;
  assert.equal(
    fsCountAfterWatchUi,
    fsCountAfterFullscreen,
    'installDeferredWatchUi must reuse ctx.fsPolishUntil without attaching a duplicate fullscreenchange listener'
  );
});

test('memory-reclaimer defers mid-scroll rIC timeout without reading scrollHeight and prunes hidden Shorts/Channel pages', () => {
  const winListeners = new Map();
  const timers = [];
  const idles = [];
  let scrollHeightReads = 0;
  let queryAllSelectors = [];

  const activePage = {
    childElementCount: 3,
    get scrollHeight() {
      scrollHeightReads += 1;
      return 4000;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: { setAttribute() {}, removeAttribute() {} },
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
    querySelector: (sel) => (sel.includes(':not([hidden])') ? activePage : null),
    querySelectorAll: (sel) => {
      queryAllSelectors.push(sel);
      return [];
    },
  };

  const win = {
    document: doc,
    location: { href: 'https://www.youtube.com/watch?v=1', pathname: '/watch' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };

  const natives = {
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    requestIdleCallback(fn) {
      const id = idles.length + 1;
      idles.push({ id, fn, cancelled: false });
      return id;
    },
    cancelIdleCallback(id) {
      const i = idles.find((x) => x.id === id);
      if (i) i.cancelled = true;
    },
  };

  installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });

  // Trigger scroll -> fires 1500ms timer -> queues rIC -> simulate didTimeout with <8ms remaining right after scroll
  const scrollHandlers = winListeners.get('scroll') || [];
  assert.ok(scrollHandlers.length >= 1);
  scrollHandlers[0]();

  const scrollTimer = timers.find((t) => !t.cleared && t.ms === 1500);
  assert.ok(scrollTimer);
  // Advance scrollReclaimDueAt check by invoking timer when remaining <= 50? Let's call it via a fake Date.now jump
  const origDateNow = Date.now;
  let fakeNow = origDateNow();
  Date.now = () => fakeNow;
  try {
    scrollHandlers[0](); // sets lastScrollAt = fakeNow, scrollReclaimDueAt = fakeNow + 1500
    fakeNow += 1500;
    scrollTimer.fn();
    assert.ok(idles.length >= 1);
    // Simulate another scroll 50ms before rIC fires with didTimeout:true, timeRemaining: 2ms
    scrollHandlers[0]();
    fakeNow += 50;
    idles.shift().fn({ didTimeout: true, timeRemaining: () => 2 });
    assert.equal(scrollHeightReads, 0, 'Mid-scroll rIC timeout with <8ms must NOT read activePage.scrollHeight');
    assert.ok(timers.some((t) => !t.cleared && (t.ms === 500 || t.ms === 1500)), 'Scroll reclaim timer must remain scheduled');
  } finally {
    Date.now = origDateNow;
  }

  // Trigger yt-navigate-finish -> 100ms timer -> idle -> verify expanded hidden-page selector
  queryAllSelectors = [];
  const navFinish = winListeners.get('yt-navigate-finish') || [];
  assert.ok(navFinish.length >= 1);
  navFinish[0]();
  const navTimer = timers.find((t) => !t.cleared && t.ms === 100);
  assert.ok(navTimer);
  navTimer.fn();
  while (idles.length > 0) {
    const item = idles.shift();
    if (!item.cancelled) item.fn({ didTimeout: false, timeRemaining: () => 50 });
  }
  const hiddenSel = queryAllSelectors.find((s) => s.includes('ytd-browse[hidden]'));
  assert.ok(hiddenSel, 'Expected post-nav hidden page query');
  assert.equal(hiddenSel.includes('ytd-shorts[hidden]'), false, 'Post-nav hidden prune must NOT mutate ytd-shorts[hidden] reels');
  assert.ok(hiddenSel.includes('ytd-channel-page[hidden]'), 'Post-nav hidden prune must include ytd-channel-page[hidden]');
});

test('content.css excludes /watch sidebar lockups from :hover content-visibility and adds comment/sidebar layout containment', () => {
  assert.ok(
    CONTENT_CSS.includes('ytd-browse yt-lockup-view-model') && CONTENT_CSS.includes('ytd-search yt-lockup-view-model'),
    'yt-lockup-view-model:hover must be scoped to feed/search pages, excluding /watch sidebar'
  );
  assert.equal(
    CONTENT_CSS.includes(':is(ytd-rich-item-renderer, yt-lockup-view-model, ytd-video-renderer, ytd-grid-video-renderer):hover'),
    false,
    'Unscoped yt-lockup-view-model:hover must not remain in content.css'
  );
  for (const tag of [
    'ytd-comment-thread-renderer',
    'ytd-comment-view-model',
    'ytd-comment-renderer',
    'ytd-comments-header-renderer',
    'ytd-watch-next-secondary-results-renderer',
  ]) {
    assert.ok(CONTENT_CSS.includes(tag), `content.css must include ${tag}`);
  }
});

test('spa-heap-guard & telemetry-collector use O(1) getElementsByTagName(*) on Chromium, preserve querySelectorAll(*) on Gecko, and buffer longtasks', () => {
  // 1) Chromium (win.chrome present): prefers getElementsByTagName('*')
  let qsaCalls = 0;
  let gebtCalls = 0;
  const idles = [];
  const doc = {
    readyState: 'complete',
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    querySelectorAll: () => { qsaCalls += 1; return { length: 111 }; },
    getElementsByTagName: () => { gebtCalls += 1; return { length: 222 }; },
  };
  const observedOpts = [];
  class MockPO {
    static supportedEntryTypes = ['longtask'];
    constructor() {}
    observe(opts) {
      observedOpts.push(opts);
      if (opts.buffered) throw new TypeError('buffered unsupported');
    }
    disconnect() {}
  }
  const win = {
    chrome: {},
    document: doc,
    location: { href: 'https://www.youtube.com/watch?v=1', pathname: '/watch', origin: 'https://www.youtube.com' },
    performance: { now: () => 100 },
    PerformanceObserver: MockPO,
    CustomEvent: class { constructor(t, i) { this.type = t; this.detail = i?.detail; } },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };
  win.top = win;
  const natives = {
    requestIdleCallback: (fn) => { idles.push(fn); return idles.length; },
    cancelIdleCallback() {},
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
  };

  const guardCtx = { win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives };
  installSpaHeapGuard(guardCtx, null);
  assert.equal(idles.length, 1);
  idles.shift()();
  assert.equal(gebtCalls, 1, 'Chromium spa-heap-guard must prefer getElementsByTagName(*)');
  assert.equal(qsaCalls, 0);
  assert.equal(guardCtx.getCachedDomCount(), 222);

  const collector = installTelemetryCollector({ win, doc, stats: createStats(), natives });
  collector.flush();
  assert.equal(idles.length, 1);
  idles.shift()();
  assert.equal(gebtCalls, 2, 'Chromium telemetry-collector must prefer getElementsByTagName(*)');
  assert.equal(qsaCalls, 0);

  // Verify longtask observer tried buffered:true first, then fell back to entryTypes
  assert.deepEqual(observedOpts[0], { type: 'longtask', buffered: true });
  assert.deepEqual(observedOpts[1], { entryTypes: ['longtask'] });
  collector.destroy();

  // 2) Gecko (no win.chrome): also prefers O(1) getElementsByTagName('*') without UA/chrome branching
  const geckoWin = { ...win, chrome: undefined };
  geckoWin.top = geckoWin;
  const geckoCtx = { win: geckoWin, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives };
  installSpaHeapGuard(geckoCtx, null);
  idles.shift()();
  assert.equal(gebtCalls, 3, 'Gecko spa-heap-guard also prefers getElementsByTagName(*)');
  assert.equal(qsaCalls, 0);
});

test('predictive-next warms top-2 sidebar cards when watch video played and was paused (currentTime > 0, readyState >= 3)', async () => {
  const timers = [];
  const winListeners = new Map();
  const fetchedBodies = [];
  const sidebarLinks = [
    { href: 'https://www.youtube.com/watch?v=sideVid0001' },
    { href: 'https://www.youtube.com/watch?v=sideVid0002' },
    { href: 'https://www.youtube.com/watch?v=sideVid0003' },
  ];
  const doc = {
    readyState: 'loading',
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    querySelector: (sel) => (sel === '#movie_player video' ? { paused: true, readyState: 3, currentTime: 5 } : null),
    querySelectorAll: (sel) => (sel.includes('#secondary') ? sidebarLinks : []),
  };
  const win = {
    document: doc,
    location: { origin: 'https://www.youtube.com', pathname: '/watch', href: 'https://www.youtube.com/watch?v=curVideo000' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener() {},
  };
  const natives = {
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    requestIdleCallback(fn) {
      fn({ didTimeout: false, timeRemaining: () => 50 });
      return 1;
    },
    cancelIdleCallback() {},
  };
  const stats = createStats();
  const rt = {
    nf: async (_url, opts) => {
      fetchedBodies.push(JSON.parse(opts.body).videoId);
      return {
        status: 200,
        statusText: 'OK',
        headers: { get: () => 'application/json' },
        text: async () => '{"ok":true}',
      };
    },
    wGen: 1,
    navPending: false,
    isVideoLoading: () => false,
    canPf: () => true,
    nextC: new Map(),
    nextF: new Map(),
    gwC: new Map(),
    gwF: new Map(),
    actPf: 0,
    ctx: () => ({ client: { clientName: 'WEB' } }),
    cap: { apiUrl: 'https://www.youtube.com/youtubei/v1/next' },
    apiUrl: () => 'https://www.youtube.com/youtubei/v1/next',
    authHdr: () => ({}),
  };

  createPredictiveNextPrefetcher(
    { win, doc, config: { ...DEFAULT_CONFIG, enabled: true, warpWatchPrefetch: true, predictiveWatchUi: true }, stats, natives },
    rt,
    { isLcFor: () => false }
  );

  // Fire cold window load while video is paused with readyState >= 3
  doc.readyState = 'complete';
  const loadHandlers = winListeners.get('load') || [];
  assert.equal(loadHandlers.length, 1);
  loadHandlers[0]();

  // Drain sidebar settle timer and gap timer sequentially
  let safety = 0;
  while (timers.some((t) => !t.cleared) && safety++ < 10) {
    const next = timers.find((t) => !t.cleared);
    next.cleared = true;
    next.fn();
    await new Promise((r) => setTimeout(r, 0));
  }

  assert.deepEqual(
    fetchedBodies,
    ['sideVid0001', 'sideVid0002', 'sideVid0003'],
    'Paused buffered video (readyState >= 3) must allow warming top-3 sidebar cards'
  );
  assert.equal(stats.watchNextPrefetched, 3);
});
