import { isFn, isStr } from '../dom-helpers.js';

export const TAT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const TAT_IGNORED_MUTATION_SELECTOR = '#movie_player, #shorts-player, ytd-popup-container, yt-live-chat-renderer';
const TAT_ACTIVE_TITLE_CONTAINER_SELECTOR = 'ytd-watch-metadata, #above-the-fold, ytd-video-primary-info-renderer, ytd-reel-video-renderer, ytd-reel-video-renderer-cow, .slim-video-information-title';
const TAT_ACTIVE_TITLE_TAGS = new Set(['YTD-WATCH-METADATA', 'YTD-VIDEO-PRIMARY-INFO-RENDERER', 'YTD-REEL-VIDEO-RENDERER', 'YTD-REEL-VIDEO-RENDERER-COW', 'H1', 'YT-FORMATTED-STRING']);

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

export function tatIsIgnoredMutationTarget(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.id === 'movie_player' || node.id === 'shorts-player' || node.tagName === 'YTD-POPUP-CONTAINER' || node.tagName === 'YT-LIVE-CHAT-RENDERER') return true;
  try { return isFn(node.closest) && Boolean(node.closest(TAT_IGNORED_MUTATION_SELECTOR)); } catch { return false; }
}

export function tatIsActiveTitleMutation(target, addedNodes) {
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

export function tatGetAttrOrProp(el, attr, prop = attr) {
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

export function tatIsThumbnailOrMediaElement(el) {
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
