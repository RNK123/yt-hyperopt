import { performance } from 'node:perf_hooks';
import {
  extractCurrentVideoId,
  findActiveOrPrimaryVideo,
  getApiEndpoint,
  getPrimaryPlayer,
  getUrlHostname,
  isNonNavigableRawHref,
  onSharedEvent,
  parseTimeParamSeconds,
} from '../src/core/dom-helpers.js';
import { installMemoryReclaimer, isOffloadableImage } from '../src/core/memory-reclaimer.js';
import { installPolymerOptimizer } from '../src/core/polymer-optimizer.js';
import { installFlashbangDefender } from '../src/core/flashbang-defender.js';
import { installDomWriteDedup } from '../src/core/dom-write-dedup.js';
import { installTimerScheduler } from '../src/core/timer-scheduler.js';
import { findActiveSegment, installSponsorBlock } from '../src/core/sponsorblock.js';

// ---------------------------------------------------------------------------
// Minimal realistic fake DOM (YouTube watch/home page ~3000 nodes)
// ---------------------------------------------------------------------------
class FakeClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }
  _syncFrom(str) {
    this._set.clear();
    if (!str) return;
    const parts = str.split(/\s+/);
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]) this._set.add(parts[i]);
    }
  }
  contains(c) { return this._set.has(c); }
  add(c) {
    if (!this._set.has(c)) {
      this._set.add(c);
      this._el._className = Array.from(this._set).join(' ');
    }
  }
  remove(c) {
    if (this._set.delete(c)) {
      this._el._className = Array.from(this._set).join(' ');
    }
  }
}

class FakeElement {
  constructor(tag, id = '', className = '') {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.id = id;
    this._className = className;
    this.classList = new FakeClassList(this);
    if (className) this.classList._syncFrom(className);
    this._attrs = new Map();
    if (id) this._attrs.set('id', id);
    this.children = [];
    this.parentElement = null;
    this.isConnected = true;
    this.style = {
      _props: new Map(),
      cssText: '',
      setProperty(k, v) { this._props.set(k, v); },
      getPropertyValue(k) { return this._props.get(k) || ''; },
      removeProperty(k) { this._props.delete(k); },
    };
    this.textContent = '';
    this._listeners = new Map();
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    this.complete = false;
    this.decoding = 'auto';
    this.scrollTop = 0;
    this.scrollHeight = 1200;
    this.clientHeight = 600;
  }
  get className() { return this._className; }
  set className(v) {
    this._className = String(v || '');
    this.classList._syncFrom(this._className);
  }
  getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
  setAttribute(k, v) {
    this._attrs.set(k, String(v));
    if (k === 'id') this.id = String(v);
  }
  removeAttribute(k) {
    this._attrs.delete(k);
    if (k === 'id') this.id = '';
  }
  hasAttribute(k) { return this._attrs.has(k); }
  appendChild(child) {
    if (child.parentElement) child.remove();
    child.parentElement = this;
    child.isConnected = this.isConnected;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentElement) return;
    const kids = this.parentElement.children;
    const idx = kids.indexOf(this);
    if (idx !== -1) kids.splice(idx, 1);
    this.parentElement = null;
    this.isConnected = false;
  }
  addEventListener(type, fn) {
    let list = this._listeners.get(type);
    if (!list) { list = []; this._listeners.set(type, list); }
    list.push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx !== -1) list.splice(idx, 1);
  }
  dispatchEvent(ev) {
    const list = this._listeners.get(ev.type);
    if (!list) return true;
    for (let i = 0; i < list.length; i++) list[i](ev);
    return true;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  matches(selector) {
    const parts = selector.split(',');
    for (let i = 0; i < parts.length; i++) {
      if (matchSimple(this, parts[i].trim())) return true;
    }
    return false;
  }
  closest(selector) {
    const parts = selector.split(',').map((s) => s.trim());
    let cur = this;
    while (cur) {
      for (let i = 0; i < parts.length; i++) {
        if (matchSimple(cur, parts[i])) return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector) {
    const parts = selector.split(',').map((s) => s.trim());
    const out = [];
    const walk = (node) => {
      const kids = node.children;
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i];
        for (let j = 0; j < parts.length; j++) {
          if (matchSimple(c, parts[j])) { out.push(c); break; }
        }
        if (c.children.length > 0) walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    const all = this.querySelectorAll(selector);
    return all.length > 0 ? all[0] : null;
  }
  getElementsByTagName(tag) {
    const upper = tag.toUpperCase();
    const out = [];
    const walk = (node) => {
      const kids = node.children;
      for (let i = 0; i < kids.length; i++) {
        const c = kids[i];
        if (upper === '*' || c.tagName === upper) out.push(c);
        if (c.children.length > 0) walk(c);
      }
    };
    walk(this);
    return out;
  }
}

function matchSimple(el, sel) {
  if (!sel) return false;
  // Handle descendant selector like "yt-live-chat-item-list-renderer #items"
  const spaceIdx = sel.lastIndexOf(' ');
  if (spaceIdx !== -1) {
    const tail = sel.slice(spaceIdx + 1).trim();
    const head = sel.slice(0, spaceIdx).trim();
    if (!matchSimple(el, tail)) return false;
    let p = el.parentElement;
    while (p) {
      if (matchSimple(p, head)) return true;
      p = p.parentElement;
    }
    return false;
  }
  // Attribute selector [attr] or [attr="val"]
  const br = sel.indexOf('[');
  if (br !== -1) {
    const base = sel.slice(0, br);
    if (base && !matchSimple(el, base)) return false;
    const endBr = sel.indexOf(']', br);
    const inside = sel.slice(br + 1, endBr);
    const eq = inside.indexOf('=');
    if (eq === -1) return el.hasAttribute(inside);
    const k = inside.slice(0, eq);
    const v = inside.slice(eq + 1).replace(/^["']|["']$/g, '');
    return el.getAttribute(k) === v;
  }
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  const dot = sel.indexOf('.');
  if (dot !== -1) {
    return el.tagName === sel.slice(0, dot).toUpperCase() && el.classList.contains(sel.slice(dot + 1));
  }
  return el.tagName === sel.toUpperCase();
}

function buildFakeYouTubeDom(itemCount = 200, commentCount = 80, chatCount = 180) {
  const docEl = new FakeElement('html');
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  docEl.appendChild(head);
  docEl.appendChild(body);

  const app = new FakeElement('ytd-app');
  body.appendChild(app);

  const masthead = new FakeElement('ytd-masthead');
  const avatarImg = new FakeElement('img');
  avatarImg.setAttribute('src', 'https://yt3.ggpht.com/avatar=s32');
  avatarImg.naturalWidth = 32;
  avatarImg.naturalHeight = 32;
  masthead.appendChild(avatarImg);
  app.appendChild(masthead);

  // Movie player + video
  const player = new FakeElement('div', 'movie_player', 'html5-video-player playing-mode');
  const video = new FakeElement('video', '', 'video-stream html5-main-video');
  video.currentTime = 120;
  video.duration = 900;
  video.paused = false;
  video.ended = false;
  video.readyState = 4;
  video.playbackRate = 1;
  player.appendChild(video);
  const progressList = new FakeElement('div', '', 'ytp-progress-list');
  player.appendChild(progressList);
  const rightControls = new FakeElement('div', '', 'ytp-right-controls');
  player.appendChild(rightControls);
  app.appendChild(player);

  // Home/Browse grid: 200 ytd-rich-item-renderer (~2200 nodes)
  const grid = new FakeElement('ytd-rich-grid-renderer');
  const imgs = [];
  for (let i = 0; i < itemCount; i++) {
    const item = new FakeElement('ytd-rich-item-renderer');
    const thumb = new FakeElement('ytd-thumbnail');
    const a = new FakeElement('a', 'thumbnail');
    a.setAttribute('href', `/watch?v=vid_${String(i).padStart(7, '0')}`);
    const img = new FakeElement('img', '', 'yt-core-image');
    img.setAttribute('src', `https://i.ytimg.com/vi/vid_${String(i).padStart(7, '0')}/hqdefault.jpg`);
    img.naturalWidth = 480;
    img.naturalHeight = 360;
    a.appendChild(img);
    thumb.appendChild(a);
    item.appendChild(thumb);
    const meta = new FakeElement('div', 'meta');
    const title = new FakeElement('span', 'video-title');
    title.textContent = `Video Title #${i}`;
    const chan = new FakeElement('span', 'channel-name');
    chan.textContent = `Channel ${i % 25}`;
    const badge = new FakeElement('span', '', 'badge');
    meta.appendChild(title);
    meta.appendChild(chan);
    meta.appendChild(badge);
    item.appendChild(meta);
    grid.appendChild(item);
    imgs.push(img);
  }
  app.appendChild(grid);

  // Comments (~400 nodes)
  const comments = new FakeElement('ytd-comments', 'comments');
  for (let i = 0; i < commentCount; i++) {
    const thread = new FakeElement('ytd-comment-thread-renderer');
    const author = new FakeElement('span', 'author-text');
    author.textContent = `User${i}`;
    const content = new FakeElement('div', 'content-text');
    content.textContent = `Comment body ${i}`;
    const cImg = new FakeElement('img');
    cImg.setAttribute('src', `https://yt3.ggpht.com/u${i}=s48`);
    cImg.naturalWidth = 48;
    cImg.naturalHeight = 48;
    thread.appendChild(cImg);
    thread.appendChild(author);
    thread.appendChild(content);
    comments.appendChild(thread);
  }
  app.appendChild(comments);

  // Live chat (~360 nodes)
  const chatList = new FakeElement('yt-live-chat-item-list-renderer');
  const chatScroller = new FakeElement('div', 'item-scroller');
  const chatItems = new FakeElement('div', 'items');
  for (let i = 0; i < chatCount; i++) {
    const msg = new FakeElement('yt-live-chat-text-message-renderer');
    const span = new FakeElement('span', 'message');
    span.textContent = `Chat message #${i}`;
    msg.appendChild(span);
    chatItems.appendChild(msg);
  }
  chatScroller.appendChild(chatItems);
  chatList.appendChild(chatScroller);
  app.appendChild(chatList);

  const doc = {
    documentElement: docEl,
    head,
    body,
    hidden: false,
    readyState: 'complete',
    fullscreenElement: null,
    _listeners: new Map(),
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    getElementById: (id) => docEl.querySelector(`#${id}`),
    querySelector: (sel) => docEl.querySelector(sel),
    querySelectorAll: (sel) => docEl.querySelectorAll(sel),
    getElementsByTagName: (tag) => docEl.getElementsByTagName(tag),
    addEventListener(type, fn) {
      let list = this._listeners.get(type);
      if (!list) { list = []; this._listeners.set(type, list); }
      list.push(fn);
    },
    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const list = this._listeners.get(ev.type);
      if (!list) return true;
      for (let i = 0; i < list.length; i++) list[i](ev);
      return true;
    },
    createRange() {
      let startNode = null;
      let endNode = null;
      return {
        setStartBefore(n) { startNode = n; },
        setEndAfter(n) { endNode = n; },
        deleteContents() {
          if (!startNode || !endNode || startNode.parentElement !== endNode.parentElement) return;
          const parent = startNode.parentElement;
          const s = parent.children.indexOf(startNode);
          const e = parent.children.indexOf(endNode);
          if (s !== -1 && e >= s) {
            const removed = parent.children.splice(s, e - s + 1);
            for (let i = 0; i < removed.length; i++) {
              removed[i].parentElement = null;
              removed[i].isConnected = false;
            }
          }
        },
      };
    },
  };

  return { doc, docEl, app, player, video, grid, imgs, comments, chatItems, chatScroller };
}

function makeFakeWin(doc) {
  let nextTimerId = 1;
  const timers = new Map();
  let lastIoCb = null;
  let lastRoCb = null;
  const win = {
    document: doc,
    location: {
      href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=dQw4w9WgXcQ&t=42s',
    },
    performance,
    innerHeight: 900,
    innerWidth: 1440,
    scrollY: 0,
    _listeners: new Map(),
    addEventListener(type, fn) {
      let list = this._listeners.get(type);
      if (!list) { list = []; this._listeners.set(type, list); }
      list.push(fn);
    },
    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const list = this._listeners.get(ev.type);
      if (!list) return true;
      for (let i = 0; i < list.length; i++) list[i](ev);
      return true;
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms, interval: false });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms, interval: true });
      return id;
    },
    clearInterval(id) { timers.delete(id); },
    requestIdleCallback(fn) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms: 0, idle: true });
      return id;
    },
    cancelIdleCallback(id) { timers.delete(id); },
    IntersectionObserver: class FakeIO {
      constructor(cb) { this.cb = cb; lastIoCb = cb; this.observed = new Set(); }
      observe(el) { this.observed.add(el); }
      unobserve(el) { this.observed.delete(el); }
      disconnect() { this.observed.clear(); }
    },
    ResizeObserver: class FakeRO {
      constructor(cb) { this.cb = cb; lastRoCb = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    MutationObserver: class FakeMO {
      constructor(cb) { this.cb = cb; }
      observe() {}
      disconnect() {}
    },
    customElements: {
      _defs: new Map(),
      define(name, ctor) { this._defs.set(name, ctor); },
      get(name) { return this._defs.get(name); },
    },
    _getLastIoCb: () => lastIoCb,
    _getLastRoCb: () => lastRoCb,
    _timers: timers,
  };
  return win;
}

function makeConfig() {
  return {
    enabled: true,
    cssContainment: true,
    instantWatchPaint: true,
    disableHeavyTransitions: true,
    disableRipples: true,
    reduceBlurFilters: true,
    disableAmbientMode: true,
    cleanMenus: true,
    offloadOffscreenImages: true,
    imageOffloadMarginPx: 600,
    pruneLiveChat: true,
    maxLiveChatMessages: 100,
    resizeLoopGuard: true,
    timerScheduler: true,
    backgroundIntervalFloorMs: 1000,
    sponsorBlock: true,
    sponsorBlockCategories: ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro'],
    flashbangDefender: true,
    flashbangBrightness: 55,
    flashbangContrast: 100,
  };
}

function makeStats() {
  return {
    imagesOffloaded: 0,
    currentlyOffloadedImages: 0,
    imagesRestored: 0,
    liveChatPruned: 0,
    dampenedResizeLoops: 0,
    backgroundTimersThrottled: 0,
    bucketedIntervalsActive: 0,
    sponsorSegmentsSkipped: 0,
    sponsorTimeSavedSec: 0,
    fbEnabled: false,
    fbBrightnessPct: 100,
    ripplesBlocked: 0,
    thumbnailsOptimized: 0,
  };
}

function makeNatives(win) {
  return {
    setTimeout: win.setTimeout.bind(win),
    clearTimeout: win.clearTimeout.bind(win),
    setInterval: win.setInterval.bind(win),
    clearInterval: win.clearInterval.bind(win),
    requestIdleCallback: win.requestIdleCallback.bind(win),
    cancelIdleCallback: win.cancelIdleCallback.bind(win),
  };
}

function measureBench(name, fn, { warmup = 15, runs = 11, opsPerRun = 200 } = {}) {
  for (let i = 0; i < warmup; i++) fn(i);
  const samples = [];
  const heapSamples = [];
  for (let r = 0; r < runs; r++) {
    const h0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    for (let o = 0; o < opsPerRun; o++) {
      fn(r * opsPerRun + o);
    }
    const dt = performance.now() - t0;
    const dh = Math.max(0, process.memoryUsage().heapUsed - h0);
    samples.push(dt / opsPerRun);
    heapSamples.push(dh / opsPerRun);
  }
  samples.sort((a, b) => a - b);
  heapSamples.sort((a, b) => a - b);
  const mid = samples.length >> 1;
  return {
    name,
    msPerOp: samples[mid],
    heapBytesPerOp: heapSamples[mid],
  };
}

// ---------------------------------------------------------------------------
// Benchmarks
// ---------------------------------------------------------------------------
export async function run() {
  const results = [];

  // 1. SponsorBlock: 30 segments, 4 Hz timeupdate ticks over a 15-min video
  {
    const segments = [];
    for (let i = 0; i < 30; i++) {
      const start = 15 + i * 28;
      segments.push({
        UUID: `seg-uuid-${i}`,
        category: i % 2 === 0 ? 'sponsor' : 'selfpromo',
        segment: [start, start + 12],
      });
    }
    const skipped = new Set(['seg-uuid-0', 'seg-uuid-1', 'seg-uuid-2']);
    const extraSkipped = new Set(['seg-uuid-5']);
    results.push(measureBench(
      'sponsorblock.findActiveSegment(30seg,4Hz)',
      (iter) => {
        // Simulate 40 ticks at 4 Hz (10 seconds of playback) per op, varying start
        const base = (iter * 17) % 800;
        let hits = 0;
        for (let t = 0; t < 40; t++) {
          const cur = base + t * 0.25;
          if (findActiveSegment(segments, cur, skipped, extraSkipped)) hits++;
        }
        return hits;
      },
      { warmup: 20, runs: 11, opsPerRun: 2500 }
    ));
  }

  // 2. MemoryReclaimer: isOffloadableImage + IO offload/restore batch (200 thumbnails)
  {
    const { doc, imgs } = buildFakeYouTubeDom(200, 40, 50);
    const win = makeFakeWin(doc);
    const config = makeConfig();
    const stats = makeStats();
    const natives = makeNatives(win);
    const reclaimer = installMemoryReclaimer({ win, doc, config, stats, natives });
    // Trigger IO setup
    reclaimer.onNavigate?.();
    const ioCb = win._getLastIoCb();
    const offEntries = imgs.map((target) => ({ target, isIntersecting: false }));
    const onEntries = imgs.map((target) => ({ target, isIntersecting: true }));

    results.push(measureBench(
      'memoryReclaimer.offloadRestore(200imgs)',
      (iter) => {
        if (ioCb) {
          ioCb(offEntries);
          ioCb(onEntries);
        } else {
          for (let i = 0; i < imgs.length; i++) isOffloadableImage(imgs[i]);
        }
        return iter;
      },
      { warmup: 10, runs: 11, opsPerRun: 2000 }
    ));
  }

  // 3. TimerScheduler: 60 intervals in background tab, master tick + clear/add churn
  {
    const { doc } = buildFakeYouTubeDom(20, 10, 10);
    doc.hidden = true;
    const win = makeFakeWin(doc);
    const config = makeConfig();
    const stats = makeStats();
    const natives = makeNatives(win);
    installTimerScheduler({ win, doc, config, stats, natives });

    const noop = () => {};
    const ids = [];
    for (let i = 0; i < 60; i++) {
      ids.push(win.setInterval(noop, 500 + (i % 10) * 200));
    }
    // Find master tick callback
    let masterTick = null;
    for (const t of win._timers.values()) {
      if (t.interval) masterTick = t.fn;
    }

    results.push(measureBench(
      'timerScheduler.burst(60intervals+ticks)',
      (iter) => {
        // Add & clear 10 intervals + fire 10 master ticks
        const tmp = [];
        for (let i = 0; i < 10; i++) {
          tmp.push(win.setInterval(noop, 300 + ((iter + i) % 8) * 150));
        }
        if (masterTick) {
          for (let k = 0; k < 10; k++) masterTick();
        }
        for (let i = 0; i < tmp.length; i++) {
          win.clearInterval(tmp[i]);
        }
      },
      { warmup: 15, runs: 11, opsPerRun: 800 }
    ));
  }

  // 4. DomWriteDedup: ResizeObserver burst (20 rapid callbacks -> dampened coalescing)
  {
    const { doc, imgs } = buildFakeYouTubeDom(40, 10, 10);
    const win = makeFakeWin(doc);
    const config = makeConfig();
    const stats = makeStats();
    const natives = makeNatives(win);
    installDomWriteDedup({ win, doc, config, stats, natives });

    let cbCount = 0;
    const ro = new win.ResizeObserver((entries) => { cbCount += entries.length; });
    const roCb = win._getLastRoCb();
    const entryBatches = [
      [{ target: imgs[0] }, { target: imgs[1] }, { target: imgs[2] }],
      [{ target: imgs[1] }, { target: imgs[3] }, { target: imgs[4] }],
    ];

    results.push(measureBench(
      'domWriteDedup.resizeBurst(20x3entries)',
      (iter) => {
        for (let i = 0; i < 20; i++) {
          roCb(entryBatches[(iter + i) & 1]);
        }
        return cbCount;
      },
      { warmup: 20, runs: 11, opsPerRun: 4000 }
    ));
  }

  // 5. FlashbangDefender: rapid brightness/contrast slider updates (syncFilterState + button visual)
  {
    const { doc } = buildFakeYouTubeDom(20, 10, 10);
    const win = makeFakeWin(doc);
    const config = makeConfig();
    const stats = makeStats();
    const natives = makeNatives(win);
    const fb = installFlashbangDefender({ win, doc, config, stats, natives });

    results.push(measureBench(
      'flashbang.filterSync(20steps)',
      (iter) => {
        for (let i = 0; i < 20; i++) {
          config.flashbangBrightness = 30 + ((iter + i) % 60);
          config.flashbangContrast = 90 + ((iter + i) % 30);
          fb.updateConfig?.(['flashbangBrightness', 'flashbangContrast']);
        }
      },
      { warmup: 20, runs: 11, opsPerRun: 1500 }
    ));
  }

  // 6. DomHelpers: URL/videoId/time/endpoint parsing hot path
  {
    const urls = [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&t=1h2m3s',
      'https://www.youtube.com/shorts/AbCdEfGhIjK?feature=share',
      'https://www.youtube.com/live/ZyXwVuTsRqP?si=xyz',
      'https://www.youtube.com/youtubei/v1/next?prettyPrint=false',
      'https://www.youtube.com/youtubei/v1/player?key=abc',
      'https://rr1---sn-4g5e6nsz.googlevideo.com/videoplayback?id=123',
      '/watch?v=9bZkp7q19f0&t=95s',
      'https://www.youtube.com/feed/subscriptions',
    ];
    const times = ['42', '120s', '2m30s', '1h5m10s', '10m', '0s', 'bad'];

    results.push(measureBench(
      'domHelpers.urlAndTimeParsing(8urls)',
      (iter) => {
        let acc = 0;
        for (let i = 0; i < urls.length; i++) {
          const u = urls[(iter + i) % urls.length];
          if (extractCurrentVideoId(u, 'https://www.youtube.com')) acc++;
          if (getUrlHostname(u)) acc++;
          if (getApiEndpoint(u)) acc++;
          if (isNonNavigableRawHref(u)) acc++;
        }
        for (let i = 0; i < times.length; i++) {
          acc += parseTimeParamSeconds(times[(iter + i) % times.length]) || 0;
        }
        return acc;
      },
      { warmup: 30, runs: 11, opsPerRun: 2000 }
    ));
  }

  // 7. PolymerOptimizer: customElements.define + thumbnail classification on 200 items
  {
    const { doc, imgs } = buildFakeYouTubeDom(200, 40, 20);
    const win = makeFakeWin(doc);
    const config = makeConfig();
    const stats = makeStats();
    const natives = makeNatives(win);
    installPolymerOptimizer({ win, doc, config, stats, natives });

    class FakeThumbEl {
      constructor(img) {
        this._img = img;
        this.parentElement = img.parentElement;
      }
      querySelector(sel) {
        return sel === 'img' ? this._img : null;
      }
      render() {}
    }
    win.customElements.define('ytd-thumbnail', FakeThumbEl);
    const PatchedThumb = win.customElements.get('ytd-thumbnail');
    const instances = imgs.map((img) => new PatchedThumb(img));

    results.push(measureBench(
      'polymerOptimizer.thumbRender(200items)',
      (iter) => {
        for (let i = 0; i < instances.length; i++) {
          const inst = instances[i];
          inst._img.__ythoImgHinted = false;
          inst.render();
        }
        return iter;
      },
      { warmup: 10, runs: 11, opsPerRun: 2000 }
    ));
  }

  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const res = await run();
  console.log('\nDOM/Runtime Benchmark Results (median):');
  console.log('------------------------------------------------------------------');
  for (const r of res) {
    console.log(
      `${r.name.padEnd(42)} | ${r.msPerOp.toFixed(4).padStart(9)} ms/op | ${Math.round(r.heapBytesPerOp).toString().padStart(8)} B/op`
    );
  }
  console.log('------------------------------------------------------------------');
}
