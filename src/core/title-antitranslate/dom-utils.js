import { clearTimer, dispatchJsonEvent, isFn, isObj, isStr } from '../dom-helpers.js';

export const TAT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const TAT_IGNORED_MUTATION_SELECTOR = '#movie_player, #shorts-player, ytd-popup-container, yt-live-chat-renderer';
const TAT_ACTIVE_TITLE_CONTAINER_SELECTOR = 'ytd-watch-metadata, #above-the-fold, ytd-video-primary-info-renderer, yt-shorts-video-title-view-model, yt-reel-metapanel-view-model, ytd-reel-player-header-renderer, .slim-video-information-title';
const TAT_ACTIVE_TITLE_TAGS = new Set([
  'YTD-WATCH-METADATA',
  'YTD-VIDEO-PRIMARY-INFO-RENDERER',
  'YTD-REEL-VIDEO-RENDERER',
  'YTD-REEL-VIDEO-RENDERER-COW',
  'YT-SHORTS-VIDEO-TITLE-VIEW-MODEL',
  'YT-REEL-METAPANEL-VIEW-MODEL',
  'YTD-REEL-PLAYER-HEADER-RENDERER',
  'H1',
  'H2',
  'YT-FORMATTED-STRING',
]);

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

export function tatIsDirectIgnoredMutationNode(node) {
  return Boolean(
    node &&
    node.nodeType === 1 &&
    (node.id === 'movie_player' || node.id === 'shorts-player' || node.tagName === 'YTD-POPUP-CONTAINER' || node.tagName === 'YT-LIVE-CHAT-RENDERER')
  );
}

export function tatIsIgnoredMutationTarget(node) {
  if (!node || node.nodeType !== 1) return false;
  if (tatIsDirectIgnoredMutationNode(node)) return true;
  try { return isFn(node.closest) && Boolean(node.closest(TAT_IGNORED_MUTATION_SELECTOR)); } catch { return false; }
}

const TAT_NON_TITLE_PARENT_TAGS = new Set([
  'YTD-PAGE-MANAGER', 'YTD-BROWSE', 'YTD-RICH-GRID-RENDERER', 'YTD-RICH-GRID-ROW',
  'YTD-RICH-ITEM-RENDERER', 'YTD-VIDEO-RENDERER', 'YTD-COMPACT-VIDEO-RENDERER',
  'YTD-GRID-VIDEO-RENDERER', 'YTD-COMMENT-THREAD-RENDERER', 'YTD-COMMENTS',
  'YTD-WATCH-NEXT-SECONDARY-RESULTS-RENDERER', 'YT-LOCKUP-VIEW-MODEL', 'YTD-SEARCH',
]);

export function tatIsActiveTitleMutation(target, addedNodes) {
  if (target?.nodeType === 1) {
    if (TAT_ACTIVE_TITLE_TAGS.has(target.tagName)) return true;
    if (!TAT_NON_TITLE_PARENT_TAGS.has(target.tagName)) {
      try { if (isFn(target.closest) && target.closest(TAT_ACTIVE_TITLE_CONTAINER_SELECTOR)) return true; } catch {}
    }
  }
  for (let i = 0; addedNodes && i < addedNodes.length; i++) {
    const n = addedNodes[i];
    if (!n || n.nodeType !== 1) continue;
    if (TAT_ACTIVE_TITLE_TAGS.has(n.tagName)) return true;
    if (!TAT_NON_TITLE_PARENT_TAGS.has(n.tagName)) {
      try { if (isFn(n.matches) && n.matches(TAT_ACTIVE_TITLE_CONTAINER_SELECTOR)) return true; } catch {}
    }
  }
  return false;
}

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

export function tatNormalizeDocTitleWs(str) {
  return isStr(str) ? str.replace(/[\t\n\f\r ]+/g, ' ').trim() : '';
}

export function buildRestoredDocumentTitle(currentDocTitle, originalTitle) {
  if (!isStr(originalTitle)) return currentDocTitle;
  const cleanOrig = tatNormalizeDocTitleWs(originalTitle);
  if (!cleanOrig) return currentDocTitle;

  const cur = isStr(currentDocTitle) ? currentDocTitle : '';
  const prefixMatch = cur.match(/^(\(\d+\))\s+/);
  const prefix = prefixMatch ? `${prefixMatch[1]} ` : '';
  const hasSuffix = cur.trimEnd().endsWith(' - YouTube');
  return hasSuffix ? `${prefix}${cleanOrig} - YouTube` : `${prefix}${cleanOrig}`;
}

export function tatSafeQueryAll(root, selector) {
  if (!root || !isFn(root.querySelectorAll)) return [];
  try { return root.querySelectorAll(selector) || []; } catch { return []; }
}

export function tatSafeQueryOne(root, selector) {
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

export function tatWriteText(textEl, text) {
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

export function tatFindTextTarget(el) {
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

export function tatResolveCardVideoId(el) {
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

export function tatDedupOutermostNodes(nodes) {
  if (!nodes || nodes.length <= 1) return nodes || [];
  const nodeSet = new Set();
  let allHaveParentProp = true;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n) continue;
    nodeSet.add(n);
    if (n.parentNode === undefined) allHaveParentProp = false;
  }
  if (nodeSet.size <= 1) return Array.from(nodeSet);

  const out = [];
  if (allHaveParentProp) {
    for (const cand of nodeSet) {
      let nested = false;
      let p = cand.parentNode;
      while (p) {
        if (nodeSet.has(p)) {
          nested = true;
          break;
        }
        p = p.parentNode;
      }
      if (!nested) out.push(cand);
    }
    return out;
  }

  // Fallback for mock DOM nodes without parentNode
  const unique = Array.from(nodeSet);
  for (let i = 0; i < unique.length; i++) {
    const cand = unique[i];
    let nested = false;
    for (let j = 0; j < unique.length; j++) {
      if (i !== j && isFn(unique[j].contains) && unique[j].contains(cand)) {
        nested = true;
        break;
      }
    }
    if (!nested) out.push(cand);
  }
  return out;
}

export function tatRequestTitleViaBridge(win, natives, videoId, reqId, timeoutMs) {
  if (
    !isFn(win.CustomEvent) ||
    !isFn(win.dispatchEvent) ||
    !isFn(win.addEventListener) ||
    !isFn(win.removeEventListener)
  ) {
    return null;
  }
  const parseDetail = (d) => (isStr(d) ? JSON.parse(d) : d);
  let acked = false;
  let timer = null;
  let settled = false;
  let resolvePromise = null;

  const onAck = (ev) => {
    if (ev?.detail != null) {
      try {
        const msg = parseDetail(ev.detail);
        if (msg?.id && msg.id !== reqId) return;
      } catch {
        return;
      }
    }
    acked = true;
  };

  const hasAbortCtrl = isFn(win.AbortController);
  const ackAc = hasAbortCtrl ? new win.AbortController() : null;
  const resAc = hasAbortCtrl ? new win.AbortController() : null;

  const finish = (payload) => {
    if (settled) return;
    settled = true;
    timer = clearTimer(natives, timer);
    if (resAc) {
      try { resAc.abort(); } catch {}
    } else {
      try { win.removeEventListener('yt-hyperopt:title-res', onRes); } catch {}
    }
    resolvePromise?.(payload);
  };

  const onRes = (ev) => {
    let msg;
    try { msg = parseDetail(ev.detail); } catch { return; }
    if (!msg || msg.id !== reqId) return;
    const payload = isObj(msg.result) ? msg.result : msg;
    finish({
      ok: Boolean(payload.ok),
      title: isStr(payload.title) && payload.title.trim() ? payload.title.trim() : null,
      notFound: Boolean(payload.notFound),
    });
  };

  const promise = new Promise((resolve) => { resolvePromise = resolve; });
  if (ackAc && resAc) {
    win.addEventListener('yt-hyperopt:title-ack', onAck, { signal: ackAc.signal });
    win.addEventListener('yt-hyperopt:title-res', onRes, { signal: resAc.signal });
  } else {
    win.addEventListener('yt-hyperopt:title-ack', onAck);
    win.addEventListener('yt-hyperopt:title-res', onRes);
  }
  if (!dispatchJsonEvent(win, 'yt-hyperopt:title-req', { id: reqId, videoId })) acked = false;
  if (ackAc) {
    try { ackAc.abort(); } catch {}
  } else {
    try { win.removeEventListener('yt-hyperopt:title-ack', onAck); } catch {}
  }

  if (!acked) {
    if (resAc) {
      try { resAc.abort(); } catch {}
    } else {
      try { win.removeEventListener('yt-hyperopt:title-res', onRes); } catch {}
    }
    return null;
  }

  if (!settled && isFn(natives.setTimeout)) {
    timer = natives.setTimeout(() => finish({ ok: false, title: null, notFound: false }), timeoutMs);
  }
  return promise;
}

const TAT_DIRECT_FETCH_TIMEOUT_MS = 5000;

function tatCancelBodySafe(res) {
  if (!res) return;
  try {
    const maybePromise = res.body?.cancel?.();
    if (maybePromise && isFn(maybePromise.catch)) maybePromise.catch(() => {});
  } catch {}
}

export async function tatFetchTitleDirect(win, natives, videoId, navSignal = null) {
  if (!isFn(natives.fetch) || navSignal?.aborted) return { ok: false, title: null, notFound: false };
  const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
  let ctrl = null;
  let timeoutId = null;
  let onNavAbort = null;
  let timeoutReject = null;
  let res = null;
  let bodyConsumed = false;
  let timedOut = false;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutReject = reject;
  });
  timeoutPromise.catch(() => {});
  const cancelBody = () => {
    if (!res || bodyConsumed) return;
    bodyConsumed = true;
    tatCancelBodySafe(res);
  };
  const raceTimeout = (promise) => (timeoutId !== null ? Promise.race([promise, timeoutPromise]) : promise);
  try {
    if (typeof win.AbortController === 'function' && isFn(natives.setTimeout)) {
      ctrl = new win.AbortController();
      timeoutId = natives.setTimeout(() => {
        timeoutId = null;
        timedOut = true;
        try { ctrl.abort(); } catch {}
        cancelBody();
        try { timeoutReject?.(new Error('tat-direct-timeout')); } catch {}
      }, TAT_DIRECT_FETCH_TIMEOUT_MS);
      if (navSignal && isFn(navSignal.addEventListener)) {
        onNavAbort = () => {
          timedOut = true;
          try { ctrl.abort(); } catch {}
          cancelBody();
          try { timeoutReject?.(new Error('tat-nav-abort')); } catch {}
        };
        navSignal.addEventListener('abort', onNavAbort, { once: true });
      }
    }
    const opts = { credentials: 'omit', priority: 'low' };
    if (ctrl) opts.signal = ctrl.signal;
    else if (navSignal) opts.signal = navSignal;
    const fetchPromise = natives.fetch(url, opts);
    fetchPromise.then((lateRes) => {
      if (timedOut) tatCancelBodySafe(lateRes);
    }, () => {});
    res = await raceTimeout(fetchPromise);
    if (!res) return { ok: false, title: null, notFound: false };
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      cancelBody();
      return { ok: true, title: null, notFound: true };
    }
    if (!res.ok) {
      cancelBody();
      return { ok: false, title: null, notFound: false };
    }
    if (!isFn(res.json)) {
      cancelBody();
      return { ok: false, title: null, notFound: false };
    }
    bodyConsumed = true;
    let data;
    try {
      data = await raceTimeout(res.json());
    } catch {
      tatCancelBodySafe(res);
      return { ok: false, title: null, notFound: false };
    }
    const title = isStr(data?.title) && data.title.trim() ? data.title.trim() : null;
    return { ok: true, title, notFound: !title };
  } catch {
    cancelBody();
    return { ok: false, title: null, notFound: false };
  } finally {
    if (onNavAbort && navSignal && isFn(navSignal.removeEventListener)) {
      try { navSignal.removeEventListener('abort', onNavAbort); } catch {}
    }
    timeoutId = clearTimer(natives, timeoutId);
  }
}
