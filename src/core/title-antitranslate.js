import { clearTimer, dispatchJsonEvent, extractCurrentVideoId, hasAnyKey, isFn, isObj, isStr, onSharedEvent, runWhenDomReady, setBounded } from './dom-helpers.js';

const TAT_CONFIG_KEYS = new Set(['enabled', 'disableAutoTranslateTitles']);
const TAT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const TAT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const TAT_NEG_TTL_MS = 10 * 60 * 1000;
const TAT_MAX_CACHE = 300;
const TAT_MAX_CONCURRENT = 4;
const TAT_SCAN_DEBOUNCE_MS = 120;
const TAT_BRIDGE_TIMEOUT_MS = 5000;
const TAT_MAX_TRACKED = 600;
const TAT_MAX_WAIT_QUEUE = 64;
const TAT_MAX_PENDING_ROOTS = 64;
const TAT_SCROLL_DEFER_MS = 150;
const TAT_IGNORED_MUTATION_SELECTOR = '#movie_player, #shorts-player, ytd-popup-container, yt-live-chat-renderer';
const TAT_ACTIVE_TITLE_CONTAINER_SELECTOR = 'ytd-watch-metadata, #above-the-fold, ytd-video-primary-info-renderer, ytd-reel-video-renderer, ytd-reel-video-renderer-cow, .slim-video-information-title';
const TAT_ACTIVE_TITLE_TAGS = new Set(['YTD-WATCH-METADATA', 'YTD-VIDEO-PRIMARY-INFO-RENDERER', 'YTD-REEL-VIDEO-RENDERER', 'YTD-REEL-VIDEO-RENDERER-COW', 'H1', 'YT-FORMATTED-STRING']);

function tatIsIgnoredMutationTarget(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.id === 'movie_player' || node.id === 'shorts-player' || node.tagName === 'YTD-POPUP-CONTAINER' || node.tagName === 'YT-LIVE-CHAT-RENDERER') return true;
  try { return isFn(node.closest) && Boolean(node.closest(TAT_IGNORED_MUTATION_SELECTOR)); } catch { return false; }
}

function tatIsActiveTitleMutation(target, addedNodes) {
  if (target?.nodeType === 1) {
    if (TAT_ACTIVE_TITLE_TAGS.has(target.tagName)) return true;
    try { if (isFn(target.closest) && target.closest(TAT_ACTIVE_TITLE_CONTAINER_SELECTOR)) return true; } catch {}
  }
  for (let i = 0; addedNodes && i < addedNodes.length; i++) {
    const n = addedNodes[i];
    if (!n || n.nodeType !== 1) continue;
    if (TAT_ACTIVE_TITLE_TAGS.has(n.tagName)) return true;
    try { if (isFn(n.matches) && n.matches(TAT_ACTIVE_TITLE_CONTAINER_SELECTOR)) return true; } catch {}
  }
  return false;
}

const TAT_WATCH_TITLE_SELECTOR = [
  'ytd-watch-metadata #title h1 yt-formatted-string',
  'ytd-watch-metadata h1 yt-formatted-string',
  '#above-the-fold #title h1 yt-formatted-string',
  '#title h1.ytd-video-primary-info-renderer yt-formatted-string',
  '.slim-video-information-title .yt-core-attributed-string',
  'h2.slim-video-information-title',
].join(', ');

const TAT_SHORTS_TITLE_SELECTOR = [
  ':is(ytd-reel-video-renderer, ytd-reel-video-renderer-cow)[is-active] h2.ytShortsVideoTitleViewModelShortsVideoTitle span',
  ':is(ytd-reel-video-renderer, ytd-reel-video-renderer-cow)[is-active] yt-shorts-video-title-view-model span',
  ':is(ytd-reel-video-renderer, ytd-reel-video-renderer-cow)[is-active] #overlay yt-formatted-string.ytd-reel-player-header-renderer',
  ':is(ytd-reel-video-renderer, ytd-reel-video-renderer-cow)[is-active] h2.title yt-formatted-string',
].join(', ');

const TAT_FEED_CARD_SELECTOR_BASE = [
  'a.ytLockupMetadataViewModelTitle[href]',
  'a.yt-lockup-metadata-view-model__title[href]',
  'a.yt-lockup-metadata-view-model-wiz__title[href]',
  'a#video-title-link[href]',
  'a#video-title[href]',
  'ytd-compact-video-renderer #video-title',
  'ytd-rich-item-renderer #video-title',
  'ytd-video-renderer #video-title',
  'ytd-grid-video-renderer #video-title',
  'ytd-playlist-video-renderer #video-title',
  'ytd-playlist-panel-video-renderer #video-title',
  'ytd-reel-item-renderer #video-title',
  'ytm-shorts-lockup-view-model h3 a[href*="/shorts/"]',
  'ytm-shorts-lockup-view-model-v2 h3 a[href*="/shorts/"]',
  'ytm-shorts-lockup-view-model .shortsLockupViewModelHostMetadataTitle a[href*="/shorts/"]',
  'ytm-shorts-lockup-view-model-v2 .shortsLockupViewModelHostMetadataTitle a[href*="/shorts/"]',
  'ytm-shorts-lockup-view-model .shorts-lockup-view-model-wiz__metadata-title a[href*="/shorts/"]',
  'ytm-shorts-lockup-view-model-v2 .shorts-lockup-view-model-wiz__metadata-title a[href*="/shorts/"]',
  'ytm-shorts-lockup-view-model h3',
  'ytm-shorts-lockup-view-model-v2 h3',
];

const TAT_FEED_CARD_SELECTOR_DESKTOP = TAT_FEED_CARD_SELECTOR_BASE.join(', ');
const TAT_FEED_CARD_SELECTOR_MOBILE = [
  ...TAT_FEED_CARD_SELECTOR_BASE,
  'ytm-video-with-context-renderer h3.media-item-headline',
  'ytm-compact-video-renderer h3.media-item-headline',
].join(', ');

const TAT_CARD_CONTAINER_SELECTOR = [
  'yt-lockup-view-model',
  'ytd-rich-item-renderer',
  'ytd-video-renderer',
  'ytd-compact-video-renderer',
  'ytd-grid-video-renderer',
  'ytd-playlist-video-renderer',
  'ytd-playlist-panel-video-renderer',
  'ytd-reel-item-renderer',
  'ytm-shorts-lockup-view-model',
  'ytm-shorts-lockup-view-model-v2',
  'ytm-video-with-context-renderer',
  'ytm-compact-video-renderer',
].join(', ');

const TAT_MEDIA_WRAPPER_SELECTOR =
  'yt-image, ytd-thumbnail, yt-thumbnail-view-model, yt-img-shadow, picture, video, canvas';

export function extractVideoIdFromHref(href) {
  if (!isStr(href) || !href) return null;
  const trimmed = href.trim();
  if (!trimmed) return null;

  // Fast-path regex for watch?v=, /shorts/, /live/, /embed/, youtu.be/
  const vMatch = trimmed.match(/[?&]v=([A-Za-z0-9_-]{11})(?:[&#]|$)/);
  if (vMatch && TAT_VIDEO_ID_RE.test(vMatch[1])) return vMatch[1];

  const pathMatch = trimmed.match(/(?:\/shorts\/|\/live\/|\/embed\/|youtu\.be\/)([A-Za-z0-9_-]{11})(?:[/?#&]|$)/);
  if (pathMatch && TAT_VIDEO_ID_RE.test(pathMatch[1])) return pathMatch[1];

  return null;
}

export function buildRestoredDocumentTitle(currentDocTitle, originalTitle) {
  if (!isStr(originalTitle)) return currentDocTitle;
  const cleanOrig = originalTitle.trim();
  if (!cleanOrig) return currentDocTitle;

  const cur = isStr(currentDocTitle) ? currentDocTitle : '';
  const prefixMatch = cur.match(/^(\(\d+\)\s+)/);
  const prefix = prefixMatch ? prefixMatch[1] : '';
  const hasSuffix = cur.endsWith(' - YouTube');
  return hasSuffix ? `${prefix}${cleanOrig} - YouTube` : `${prefix}${cleanOrig}`;
}

function tatSafeQueryAll(root, selector) {
  if (!root || !isFn(root.querySelectorAll)) return [];
  try { return root.querySelectorAll(selector) || []; } catch { return []; }
}

function tatSafeQueryOne(root, selector) {
  if (!root || !isFn(root.querySelector)) return null;
  try { return root.querySelector(selector); } catch { return null; }
}

function tatGetAttrOrProp(el, attr, prop = attr) {
  return (isFn(el?.getAttribute) ? el.getAttribute(attr) : null) || el?.[prop] || '';
}

function tatIsNonEmojiImg(img) {
  const cls = tatGetAttrOrProp(img, 'class', 'className');
  return !isStr(cls) || (!cls.includes('yt-core-attributed-string__image-element') && !cls.includes('emoji'));
}

function tatHasNonEmojiImage(el) {
  if (!el) return false;
  if (isFn(el.querySelectorAll)) {
    const imgs = tatSafeQueryAll(el, 'img');
    for (let i = 0; i < imgs.length; i++) if (tatIsNonEmojiImg(imgs[i])) return true;
    return false;
  }
  const img = tatSafeQueryOne(el, 'img');
  return Boolean(img && tatIsNonEmojiImg(img));
}

function tatIsThumbnailOrMediaElement(el) {
  if (!el) return true;
  if (tatGetAttrOrProp(el, 'id') === 'thumbnail') return true;
  if (isFn(el.getAttribute) && el.getAttribute('aria-hidden') === 'true') return true;
  const cls = tatGetAttrOrProp(el, 'class', 'className');
  if (
    isStr(cls) &&
    (cls.includes('reel-item-endpoint') || cls.includes('ThumbnailContainer') ||
      cls.includes('thumbnail-container') || cls.includes('yt-thumbnail'))
  ) return true;
  return Boolean(tatSafeQueryOne(el, TAT_MEDIA_WRAPPER_SELECTOR)) || tatHasNonEmojiImage(el);
}

function tatWriteText(textEl, text) {
  if (!textEl || !isStr(text)) return;
  const isFormatted = String(textEl.tagName || '').toUpperCase() === 'YT-FORMATTED-STRING';
  // Mutate an existing single Text child's nodeValue in-place so Polymer <yt-formatted-string>
  // ShadyDOM logical children stay intact (direct .textContent assignment desyncs ShadyDOM and
  // causes yt-formatted-string.textChanged_ to flip is-empty="" / display:none on the next SPA nav).
  const children = textEl.childNodes;
  if (children && children.length === 1 && children[0]?.nodeType === 3) {
    children[0].nodeValue = text;
  } else if (isFormatted) {
    const ctrl = textEl.polymerController || textEl.inst || null;
    if ('text' in textEl) textEl.text = { simpleText: text };
    else if (ctrl && 'text' in ctrl) ctrl.text = { simpleText: text };
    else textEl.textContent = text;
  } else {
    textEl.textContent = text;
  }
  if (isFormatted && text.trim()) {
    if (isFn(textEl.hasAttribute) && textEl.hasAttribute('is-empty')) {
      try { textEl.removeAttribute?.('is-empty'); } catch {}
    }
    const ctrl = textEl.polymerController || textEl.inst || null;
    if (ctrl && ctrl.isEmpty === true) {
      try { ctrl.isEmpty = false; } catch {}
    }
  }
}

function tatFindTextTarget(el) {
  if (!el) return null;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'A' || tag === 'H3') {
    const inner = tatSafeQueryOne(
      el,
      '.yt-core-attributed-string, yt-formatted-string, .shortsLockupViewModelHostMetadataTitle span, h3 span'
    );
    if (inner) return tatIsThumbnailOrMediaElement(inner) ? null : inner;
  }
  return tatIsThumbnailOrMediaElement(el) ? null : el;
}

function tatResolveCardVideoId(el) {
  if (!el) return null;
  const fromEl = (node) => (node ? extractVideoIdFromHref(tatGetAttrOrProp(node, 'href')) : null);
  const direct = fromEl(el) || fromEl(tatSafeQueryOne(el, 'a[href]'));
  if (direct) return direct;
  if (isFn(el.closest)) {
    const fromAnchor = fromEl(el.closest('a[href]'));
    if (fromAnchor) return fromAnchor;
    const card = el.closest(TAT_CARD_CONTAINER_SELECTOR);
    if (card) return fromEl(tatSafeQueryOne(card, 'a[href*="/watch?v="], a[href*="/shorts/"], a[href*="/live/"]'));
  }
  return null;
}

export function installTitleAntiTranslate(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  const titleCache = new Map(); // videoId -> { title: string|null, expiresAt: number }
  const inFlight = new Map(); // videoId -> Promise<string|null>
  const waitQueue = []; // { videoId, priority, run }
  let activeFetches = 0;

  const elementState = new WeakMap(); // textEl -> { videoId, originalTitle, savedText, attrEl, savedAttrTitle, countedKey }
  let rejectedNodes = new WeakSet();
  const trackedElements = new Set(); // Set<textEl>
  const pendingRoots = new Set();
  const docTitleState = { videoId: null, originalTitle: null, savedDocTitle: null };

  const isDesktopHost = win.location?.hostname === 'www.youtube.com';
  const feedCardSelector = isDesktopHost ? TAT_FEED_CARD_SELECTOR_DESKTOP : TAT_FEED_CARD_SELECTOR_MOBILE;

  let observer = null;
  let titleObserver = null;
  let scanTimer = null;
  let watchNavTimer = null;
  let watchNavPending = false;
  let titleReqSeq = 0;
  let isApplying = false;
  let destroyed = false;
  let listenersAttached = false;
  let domReadyHooked = false;
  let fullScanNeeded = true;
  let activeVideoScanNeeded = true;
  let pendingHiddenScan = false;
  let observerBoundToPageManager = false;
  let scrollActiveUntil = 0;

  const isActive = () => !destroyed && Boolean(config.enabled && config.disableAutoTranslateTitles);

  function pruneTrackedElements(force = false) {
    if (!force && trackedElements.size <= TAT_MAX_TRACKED) return;
    for (const el of trackedElements) {
      if (el.isConnected === false) trackedElements.delete(el);
      if (!force && trackedElements.size <= TAT_MAX_TRACKED) break;
    }
  }

  function drainStaleWaitQueue() {
    if (waitQueue.length === 0) return;
    const kept = [];
    for (let i = 0; i < waitQueue.length; i++) {
      const task = waitQueue[i];
      if (task?.priority) kept.push(task);
      else if (isFn(task?.cancel)) task.cancel();
    }
    waitQueue.length = 0;
    for (let i = 0; i < kept.length; i++) waitQueue.push(kept[i]);
  }

  function getCachedTitle(videoId) {
    const entry = titleCache.get(videoId);
    if (!entry) return undefined;
    if (entry.expiresAt > Date.now()) return entry.title;
    titleCache.delete(videoId);
    return undefined;
  }

  function cacheTitle(videoId, title) {
    const ttl = title ? TAT_CACHE_TTL_MS : TAT_NEG_TTL_MS;
    setBounded(titleCache, videoId, { title: title || null, expiresAt: Date.now() + ttl }, TAT_MAX_CACHE);
  }

  function pumpQueue() {
    while (activeFetches < TAT_MAX_CONCURRENT && waitQueue.length > 0) {
      const task = waitQueue.shift();
      if (!task) break;
      activeFetches += 1;
      Promise.resolve().then(() => task.run()).finally(() => {
        activeFetches = Math.max(0, activeFetches - 1);
        pumpQueue();
      });
    }
  }

  function enqueueFetch(videoId, priority, fn) {
    return new Promise((resolve) => {
      if (!priority && waitQueue.length >= TAT_MAX_WAIT_QUEUE) { resolve(null); return; }
      const task = {
        videoId,
        priority,
        cancel: () => resolve(null),
        run: () => Promise.resolve().then(fn).then(resolve, () => resolve(null)),
      };
      if (priority) waitQueue.unshift(task);
      else waitQueue.push(task);
      pumpQueue();
    });
  }

  function requestTitleViaBridge(videoId) {
    if (
      !isFn(win.CustomEvent) ||
      !isFn(win.dispatchEvent) ||
      !isFn(win.addEventListener) ||
      !isFn(win.removeEventListener)
    ) {
      return null;
    }

    const id = `tat_${++titleReqSeq}`;
    const parseDetail = (d) => (isStr(d) ? JSON.parse(d) : d);
    let acked = false;
    let timer = null;
    let settled = false;
    let resolvePromise = null;

    const onAck = (ev) => {
      if (ev?.detail != null) {
        try {
          const msg = parseDetail(ev.detail);
          if (msg?.id && msg.id !== id) return;
        } catch {
          return;
        }
      }
      acked = true;
    };

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      timer = clearTimer(natives, timer);
      try { win.removeEventListener('yt-hyperopt:title-res', onRes); } catch {}
      resolvePromise?.(payload);
    };

    const onRes = (ev) => {
      let msg;
      try { msg = parseDetail(ev.detail); } catch { return; }
      if (!msg || msg.id !== id) return;
      const payload = isObj(msg.result) ? msg.result : msg;
      finish({
        ok: Boolean(payload.ok),
        title: isStr(payload.title) && payload.title.trim() ? payload.title.trim() : null,
        notFound: Boolean(payload.notFound),
      });
    };

    const promise = new Promise((resolve) => { resolvePromise = resolve; });
    win.addEventListener('yt-hyperopt:title-ack', onAck);
    win.addEventListener('yt-hyperopt:title-res', onRes);
    if (!dispatchJsonEvent(win, 'yt-hyperopt:title-req', { id, videoId })) acked = false;
    try { win.removeEventListener('yt-hyperopt:title-ack', onAck); } catch {}

    if (!acked) {
      try { win.removeEventListener('yt-hyperopt:title-res', onRes); } catch {}
      return null;
    }

    if (!settled && isFn(natives.setTimeout)) {
      timer = natives.setTimeout(() => finish({ ok: false, title: null, notFound: false }), TAT_BRIDGE_TIMEOUT_MS);
    }
    return promise;
  }

  async function fetchTitleDirect(videoId) {
    if (!isFn(natives.fetch)) return { ok: false, title: null, notFound: false };
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
    let ctrl = null;
    let timeoutId = null;
    try {
      if (typeof win.AbortController === 'function' && isFn(natives.setTimeout)) {
        ctrl = new win.AbortController();
        timeoutId = natives.setTimeout(() => {
          try { ctrl.abort(); } catch {}
        }, 6000);
      }
      const opts = { credentials: 'omit', priority: 'low' };
      if (ctrl) opts.signal = ctrl.signal;
      const res = await natives.fetch(url, opts);
      if (!res) return { ok: false, title: null, notFound: false };
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        return { ok: true, title: null, notFound: true };
      }
      if (!res.ok) return { ok: false, title: null, notFound: false };
      const data = await res.json();
      const title = isStr(data?.title) && data.title.trim() ? data.title.trim() : null;
      return { ok: true, title, notFound: !title };
    } catch {
      return { ok: false, title: null, notFound: false };
    } finally {
      timeoutId = clearTimer(natives, timeoutId);
    }
  }

  function fetchOriginalTitle(videoId, priority = false) {
    if (!isActive() || !isStr(videoId) || !TAT_VIDEO_ID_RE.test(videoId)) {
      return Promise.resolve(null);
    }
    const cached = getCachedTitle(videoId);
    if (cached !== undefined) return Promise.resolve(cached);
    if (inFlight.has(videoId)) return inFlight.get(videoId);

    const p = enqueueFetch(videoId, priority, async () => {
      if (!isActive()) return null;
      const bridgePromise = requestTitleViaBridge(videoId);
      let result = null;
      if (bridgePromise) {
        result = await bridgePromise;
      }
      if (!result || (!result.ok && !result.notFound)) {
        result = await fetchTitleDirect(videoId);
      }
      if (result?.title) {
        cacheTitle(videoId, result.title);
        return result.title;
      }
      if (result?.notFound) {
        cacheTitle(videoId, null);
      }
      return null;
    }).finally(() => {
      inFlight.delete(videoId);
    });

    inFlight.set(videoId, p);
    return p;
  }

  function applyTitleToElement(rawEl, videoId, originalTitle, attrEl = null) {
    if (!rawEl || !isStr(originalTitle) || !originalTitle) return false;
    const textEl = tatFindTextTarget(rawEl);
    if (!textEl) return false;
    const targetAttrEl = attrEl || rawEl;

    const curText = isStr(textEl.textContent) ? textEl.textContent : '';
    if (!curText.trim()) return false;
    let state = elementState.get(textEl);

    if (!state || state.videoId !== videoId) {
      const savedAttrTitle =
        targetAttrEl && isFn(targetAttrEl.getAttribute) && targetAttrEl.hasAttribute?.('title')
          ? targetAttrEl.getAttribute('title')
          : null;
      state = {
        videoId,
        originalTitle,
        savedText: curText,
        attrEl: targetAttrEl,
        savedAttrTitle,
        countedKey: null,
      };
      elementState.set(textEl, state);
      trackedElements.add(textEl);
      pruneTrackedElements();
    } else {
      state.originalTitle = originalTitle;
      // If YouTube overwrote the text back to something other than originalTitle, keep latest translated text
      if (curText.trim() && curText.trim() !== originalTitle.trim()) {
        state.savedText = curText;
      }
    }

    const changedText = curText.trim() !== originalTitle.trim();
    const hasTitleAttr =
      targetAttrEl && isFn(targetAttrEl.getAttribute) && isFn(targetAttrEl.setAttribute) && targetAttrEl.hasAttribute?.('title');
    const curAttrTitle = hasTitleAttr ? targetAttrEl.getAttribute('title') : null;
    const changedAttr = Boolean(hasTitleAttr && curAttrTitle !== originalTitle);

    if (!changedText && !changedAttr) return false;

    isApplying = true;
    try {
      if (changedText) {
        tatWriteText(textEl, originalTitle);
      }
      if (changedAttr) {
        targetAttrEl.setAttribute('title', originalTitle);
      }
    } finally {
      isApplying = false;
    }

    const countKey = `${videoId}:${originalTitle}`;
    if (state.countedKey !== countKey && state.savedText.trim() !== originalTitle.trim()) {
      state.countedKey = countKey;
      stats.titlesRestored = (stats.titlesRestored || 0) + 1;
    }
    return true;
  }

  function applyDocumentTitle(videoId, originalTitle) {
    if (!doc || !isStr(doc.title) || !isStr(originalTitle) || !originalTitle) return;
    const nextTitle = buildRestoredDocumentTitle(doc.title, originalTitle);
    if (docTitleState.videoId !== videoId) {
      docTitleState.videoId = videoId;
      docTitleState.originalTitle = originalTitle;
      docTitleState.savedDocTitle = doc.title;
    } else if (doc.title !== nextTitle) {
      docTitleState.savedDocTitle = doc.title;
      docTitleState.originalTitle = originalTitle;
    }
    if (doc.title !== nextTitle) {
      isApplying = true;
      try {
        doc.title = nextTitle;
      } finally {
        isApplying = false;
      }
    }
  }

  function restoreElementIfReady(rawEl, videoId, priority, attrEl = null) {
    if (!rawEl || !videoId || !TAT_VIDEO_ID_RE.test(videoId)) return;
    const cached = getCachedTitle(videoId);
    if (cached !== undefined) {
      if (cached) applyTitleToElement(rawEl, videoId, cached, attrEl);
      return;
    }
    fetchOriginalTitle(videoId, priority).then((orig) => {
      if (!orig || !isActive()) return;
      if (rawEl.isConnected === false) return;
      // Re-verify videoId for recycled feed cards before writing
      if (!priority) {
        const currentCardId = tatResolveCardVideoId(rawEl);
        if (currentCardId && currentCardId !== videoId) return;
      } else {
        const activeId = extractCurrentVideoId(win.location?.href);
        if (activeId && activeId !== videoId) return;
      }
      applyTitleToElement(rawEl, videoId, orig, attrEl);
    });
  }

  function scanActiveVideo() {
    const pathname = win.location?.pathname || '';
    const isWatch = pathname === '/watch' || pathname.startsWith('/live/');
    const isShorts = pathname === '/shorts' || pathname.startsWith('/shorts/');
    if (!isWatch && !isShorts) {
      docTitleState.videoId = null;
      docTitleState.originalTitle = null;
      docTitleState.savedDocTitle = null;
      return;
    }

    const videoId = extractCurrentVideoId(win.location?.href);
    if (!videoId || !TAT_VIDEO_ID_RE.test(videoId)) return;

    // While a SPA navigation is in progress (between yt-navigate-start and yt-page-data-updated),
    // prefetch the new video's original title into cache without mutating the previous video's
    // still-mounted title DOM.
    if (watchNavPending) {
      if (getCachedTitle(videoId) === undefined) {
        fetchOriginalTitle(videoId, true);
      }
      return;
    }

    const selector = isShorts ? TAT_SHORTS_TITLE_SELECTOR : TAT_WATCH_TITLE_SELECTOR;
    const titleNodes = tatSafeQueryAll(doc, selector);
    const playerTitleLink = isWatch ? tatSafeQueryOne(doc, '.ytp-title-link') : null;

    const applyActive = (orig) => {
      if (!orig || !isActive()) return;
      const curId = extractCurrentVideoId(win.location?.href);
      if (curId && curId !== videoId) return;
      for (let i = 0; i < titleNodes.length; i++) {
        if (titleNodes[i]?.isConnected !== false) {
          applyTitleToElement(titleNodes[i], videoId, orig);
        }
      }
      if (playerTitleLink && playerTitleLink.isConnected !== false) {
        applyTitleToElement(playerTitleLink, videoId, orig, playerTitleLink);
      }
      applyDocumentTitle(videoId, orig);
    };

    const cached = getCachedTitle(videoId);
    if (cached !== undefined) {
      if (cached) applyActive(cached);
      return;
    }

    fetchOriginalTitle(videoId, true).then((orig) => {
      if (orig) applyActive(orig);
    });
  }

  function processFeedCard(el, seen) {
    if (!el || seen.has(el) || rejectedNodes.has(el)) return;
    seen.add(el);
    if (el.tagName === 'H3' && isFn(el.querySelector) && el.querySelector('a')) {
      rejectedNodes.add(el);
      return;
    }
    const existingSelf = elementState.get(el);
    if (existingSelf) {
      const href = isFn(el.getAttribute) ? el.getAttribute('href') : null;
      const curId = href ? extractVideoIdFromHref(href) : null;
      if (curId && curId === existingSelf.videoId && el.textContent === existingSelf.originalTitle) {
        return;
      }
    }
    const textTarget = tatFindTextTarget(el);
    if (!textTarget) {
      if (!(isFn(el.getAttribute) && el.getAttribute('aria-hidden') === 'true')) {
        rejectedNodes.add(el);
      }
      return;
    }
    if (textTarget !== el) {
      const existingTarget = elementState.get(textTarget);
      if (existingTarget) {
        const href = isFn(el.getAttribute) ? el.getAttribute('href') : null;
        const curId = href ? extractVideoIdFromHref(href) : null;
        if (curId && curId === existingTarget.videoId && textTarget.textContent === existingTarget.originalTitle) {
          return;
        }
      }
    }
    const videoId = tatResolveCardVideoId(el);
    if (!videoId) return;
    const attrEl =
      isFn(el.hasAttribute) && el.hasAttribute('title')
        ? el
        : isFn(el.closest)
          ? el.closest('a[title]') || el
          : el;
    restoreElementIfReady(el, videoId, false, attrEl);
  }

  function scanFeedCards() {
    const seen = new Set();
    if (fullScanNeeded || pendingRoots.size === 0) {
      fullScanNeeded = false;
      pendingRoots.clear();
      const cards = tatSafeQueryAll(doc, feedCardSelector);
      if (!cards || cards.length === 0) return;
      for (let i = 0; i < cards.length; i++) {
        processFeedCard(cards[i], seen);
      }
      return;
    }

    const roots = Array.from(pendingRoots);
    pendingRoots.clear();
    for (let r = 0; r < roots.length; r++) {
      const root = roots[r];
      if (!root || root.isConnected === false) continue;
      if (isFn(root.matches)) {
        try {
          if (root.matches(feedCardSelector)) processFeedCard(root, seen);
        } catch {}
      }
      const cards = tatSafeQueryAll(root, feedCardSelector);
      for (let i = 0; i < cards.length; i++) {
        processFeedCard(cards[i], seen);
      }
    }
  }

  function scanNow(includeActive = true) {
    scanTimer = clearTimer(natives, scanTimer);
    if (!isActive() || !doc) return;
    if (doc.hidden) {
      pendingHiddenScan = true;
      return;
    }
    const scrollRemaining = scrollActiveUntil - Date.now();
    if (scrollRemaining > 0 && isFn(natives.setTimeout)) {
      if (includeActive) activeVideoScanNeeded = true;
      scanTimer = natives.setTimeout(() => {
        scanTimer = null;
        scanNow(false);
      }, scrollRemaining + 20);
      return;
    }
    if (includeActive || activeVideoScanNeeded) {
      activeVideoScanNeeded = false;
      scanActiveVideo();
    }
    if (includeActive && pendingRoots.size === 0) {
      fullScanNeeded = true;
    }
    if (fullScanNeeded || pendingRoots.size > 0) {
      scanFeedCards();
    }
  }

  function scheduleScan(delayMs = TAT_SCAN_DEBOUNCE_MS) {
    if (!isActive()) return;
    if (doc?.hidden) {
      pendingHiddenScan = true;
      return;
    }
    if (scanTimer !== null) return;
    if (isFn(natives.setTimeout)) {
      const scrollRemaining = scrollActiveUntil - Date.now();
      const effectiveDelay = scrollRemaining > 0 ? Math.max(delayMs, scrollRemaining + 20) : delayMs;
      scanTimer = natives.setTimeout(() => {
        scanTimer = null;
        scanNow(false);
      }, effectiveDelay);
    } else {
      scanNow(false);
    }
  }

  function stopObservers() {
    scanTimer = clearTimer(natives, scanTimer);
    watchNavTimer = clearTimer(natives, watchNavTimer);
    watchNavPending = false;
    observerBoundToPageManager = false;
    if (observer) {
      try { observer.disconnect(); } catch {}
      observer = null;
    }
    if (titleObserver) {
      try { titleObserver.disconnect(); } catch {}
      titleObserver = null;
    }
  }

  function revertAll() {
    stopObservers();
    waitQueue.length = 0;

    isApplying = true;
    try {
      for (const textEl of trackedElements) {
        const state = elementState.get(textEl);
        if (!state) continue;
        if (textEl.isConnected !== false && isStr(state.savedText)) {
          tatWriteText(textEl, state.savedText);
        }
        if (
          state.attrEl &&
          state.attrEl.isConnected !== false &&
          state.savedAttrTitle !== null &&
          isFn(state.attrEl.setAttribute)
        ) {
          state.attrEl.setAttribute('title', state.savedAttrTitle);
        }
        elementState.delete(textEl);
      }
      trackedElements.clear();

      if (doc && docTitleState.savedDocTitle !== null && docTitleState.originalTitle) {
        const expected = buildRestoredDocumentTitle(docTitleState.savedDocTitle, docTitleState.originalTitle);
        if (doc.title === expected) {
          doc.title = docTitleState.savedDocTitle;
        }
      }
      docTitleState.videoId = null;
      docTitleState.originalTitle = null;
      docTitleState.savedDocTitle = null;
    } finally {
      isApplying = false;
    }
  }

  function attachObservers() {
    if (!isActive() || !doc || !isFn(win.MutationObserver)) return;
    const pageManager = tatSafeQueryOne(doc, 'ytd-page-manager');
    const root = pageManager || tatSafeQueryOne(doc, 'ytd-app') || doc.body || doc.documentElement;
    if (root && !observer) {
      observerBoundToPageManager = Boolean(pageManager);
      observer = new win.MutationObserver((mutations) => {
        if (isApplying || !isActive()) return;
        if (!observerBoundToPageManager) {
          const pm = tatSafeQueryOne(doc, 'ytd-page-manager');
          if (pm) {
            try {
              observer.disconnect();
              observer.observe(pm, { childList: true, subtree: true });
              observerBoundToPageManager = true;
            } catch {}
          }
        }
        if (doc.hidden) {
          pendingHiddenScan = true;
          fullScanNeeded = true;
          activeVideoScanNeeded = true;
          pendingRoots.clear();
          return;
        }
        let sawAdded = false;
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          if (tatIsIgnoredMutationTarget(m.target)) continue;
          const added = m.addedNodes;
          if (!added || added.length === 0) continue;
          if (!activeVideoScanNeeded && tatIsActiveTitleMutation(m.target, added)) {
            activeVideoScanNeeded = true;
          }
          for (let j = 0; j < added.length; j++) {
            const node = added[j];
            if (node && node.nodeType === 1) {
              if (tatIsIgnoredMutationTarget(node)) continue;
              sawAdded = true;
              if (fullScanNeeded) break;
              if (pendingRoots.size >= TAT_MAX_PENDING_ROOTS) {
                fullScanNeeded = true;
                pendingRoots.clear();
                break;
              }
              pendingRoots.add(node);
            }
          }
        }
        if (sawAdded || activeVideoScanNeeded) scheduleScan();
      });
      try {
        observer.observe(root, { childList: true, subtree: true });
      } catch {
        observer = null;
        observerBoundToPageManager = false;
      }
    }

    const titleEl = tatSafeQueryOne(doc, 'title');
    if (titleEl && !titleObserver) {
      titleObserver = new win.MutationObserver(() => {
        if (isApplying || !isActive()) return;
        const videoId = extractCurrentVideoId(win.location?.href);
        if (!videoId) return;
        const cached = getCachedTitle(videoId);
        if (cached) applyDocumentTitle(videoId, cached);
      });
      try {
        titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
      } catch {
        titleObserver = null;
      }
    }
  }

  function start() {
    if (!isActive()) return;
    if (!listenersAttached && isFn(win?.addEventListener)) {
      listenersAttached = true;
      const clearWatchNavPending = () => {
        watchNavTimer = clearTimer(natives, watchNavTimer);
        watchNavPending = false;
      };
      const armWatchNavFallback = (delayMs) => {
        watchNavTimer = clearTimer(natives, watchNavTimer);
        if (isFn(natives.setTimeout)) {
          watchNavTimer = natives.setTimeout(() => {
            watchNavTimer = null;
            watchNavPending = false;
            activeVideoScanNeeded = true;
            if (isActive()) scheduleScan(40);
          }, delayMs);
        } else {
          watchNavPending = false;
        }
      };
      const onNavStart = () => {
        drainStaleWaitQueue();
        if (isActive()) {
          watchNavPending = true;
          armWatchNavFallback(4000);
        }
      };
      const onNav = (isDataUpdated = false) => {
        if (isDataUpdated) {
          clearWatchNavPending();
        } else if (watchNavPending) {
          armWatchNavFallback(600);
        }
        pruneTrackedElements(true);
        drainStaleWaitQueue();
        rejectedNodes = new WeakSet();
        fullScanNeeded = true;
        activeVideoScanNeeded = true;
        pendingRoots.clear();
        if (isActive()) {
          if (doc?.hidden) pendingHiddenScan = true;
          else scheduleScan(40);
        }
      };
      onSharedEvent(win, 'scroll', () => {
        scrollActiveUntil = Date.now() + TAT_SCROLL_DEFER_MS;
      }, { passive: true, capture: true });
      onSharedEvent(win, 'yt-navigate-start', onNavStart, { passive: true });
      onSharedEvent(win, 'yt-navigate-finish', () => onNav(false), { passive: true });
      onSharedEvent(win, 'yt-page-data-updated', () => onNav(true), { passive: true });
      onSharedEvent(win, 'popstate', () => onNav(true), { passive: true });
      if (isFn(doc?.addEventListener)) {
        onSharedEvent(doc, 'visibilitychange', () => {
          if (isActive() && !doc.hidden && pendingHiddenScan) {
            pendingHiddenScan = false;
            fullScanNeeded = true;
            activeVideoScanNeeded = true;
            pendingRoots.clear();
            scheduleScan(40);
          }
        }, { passive: true });
      }
    }
    const bootDom = () => {
      if (!isActive()) return;
      attachObservers();
      scanNow();
    };
    if (doc?.readyState && doc.readyState !== 'loading') {
      bootDom();
    } else if (!domReadyHooked) {
      domReadyHooked = true;
      runWhenDomReady(ctx, bootDom);
    } else {
      bootDom();
    }
  }

  function updateConfig(changedKeys) {
    if (changedKeys && !hasAnyKey(changedKeys, TAT_CONFIG_KEYS)) return;
    if (isActive()) {
      start();
    } else {
      revertAll();
    }
  }

  function destroy() {
    destroyed = true;
    revertAll();
  }

  if (isActive()) {
    start();
  }

  return {
    updateConfig,
    scanNow,
    revertAll,
    destroy,
    fetchOriginalTitle,
    getCacheSize: () => titleCache.size,
  };
}
