import { clearTimer, isFn, isStr } from '../dom-helpers.js';
import { WT_VIDEO_CARD_SELECTOR } from './constants.js';
const OPT_UI_TITLE_SELECTORS =
  'a#video-title, a#video-title-link, span#video-title, h3 a[href*="/watch?v="], h3, a[title]';
const OPT_UI_CHANNEL_SELECTORS =
  'yt-content-metadata-view-model span, ytd-channel-name #text, ytd-channel-name a, #channel-name yt-formatted-string, #byline-container #text';
const OPT_UI_DURATION_RE = /^\d{1,2}(?::\d{2}){1,2}$/;
const OPT_UI_META_STATS_RE = /^\d[\d\s.,]*[KMBkmb]?\s*(views?|vues?|ago|il y a)/i;
const OPT_UI_CAPTURE_TTL_MS = 3000;
const OPT_UI_FAILSAFE_MS = 4500;

function optUiCleanText(raw) {
  if (!isStr(raw) || raw.length === 0) return '';
  let cleaned = raw;
  if (
    raw.charCodeAt(0) <= 32 ||
    raw.charCodeAt(raw.length - 1) <= 32 ||
    raw.includes('  ') ||
    raw.includes('\n') ||
    raw.includes('\t')
  ) {
    cleaned = raw.replace(/\s+/g, ' ').trim();
  }
  if (!cleaned) return '';
  const c0 = cleaned.charCodeAt(0);
  if (c0 >= 48 && c0 <= 57 && OPT_UI_DURATION_RE.test(cleaned)) return '';
  return cleaned;
}

function optUiExtractCardMeta(anchor, videoId) {
  if (!anchor || !videoId) return null;
  const card = isFn(anchor.closest) ? anchor.closest(WT_VIDEO_CARD_SELECTOR) : null;
  const root = card || anchor;

  let title = '';
  if (isFn(root.querySelectorAll)) {
    const h3 = root.querySelector?.('h3[title]');
    if (h3) title = optUiCleanText(h3.getAttribute?.('title'));
    if (!title) {
      const candidates = root.querySelectorAll(OPT_UI_TITLE_SELECTORS);
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        const t = optUiCleanText(el.getAttribute?.('title')) || optUiCleanText(el.textContent);
        if (t && t.length >= 2) {
          title = t;
          break;
        }
      }
    }
  }
  if (!title) {
    title = optUiCleanText(anchor.getAttribute?.('title')) || optUiCleanText(anchor.textContent);
  }
  if (!title) return null;

  let channel = '';
  if (card && isFn(card.querySelectorAll)) {
    const chCandidates = card.querySelectorAll(OPT_UI_CHANNEL_SELECTORS);
    for (let i = 0; i < chCandidates.length; i++) {
      const el = chCandidates[i];
      if (isFn(el.closest) && el.closest('h3, #video-title, .yt-badge-shape, badge-shape')) continue;
      const t = optUiCleanText(el.textContent);
      if (t && t !== title && !OPT_UI_META_STATS_RE.test(t) && t !== '•') {
        channel = t;
        break;
      }
    }
  }

  return { videoId, title, channel, ts: Date.now() };
}

export function createOptimisticWatchUi(ctx) {
  const { win, doc, config, natives } = ctx;
  const schedTimeout = natives?.setTimeout || setTimeout;

  let captured = null;
  let active = false;
  let failsafeTimer = null;
  let cachedH1 = null;
  let cachedChBox = null;

  function removeOptNode(id) {
    const existing = doc?.getElementById?.(id);
    if (existing && isFn(existing.remove)) {
      existing.remove();
    } else if (existing?.parentNode && isFn(existing.parentNode.removeChild)) {
      existing.parentNode.removeChild(existing);
    }
  }

  function clear() {
    failsafeTimer = clearTimer(natives, failsafeTimer);
    if (!active) return;
    active = false;
    const html = doc?.documentElement;
    if (html && isFn(html.removeAttribute)) {
      html.removeAttribute('data-ytho-opt-pending');
      html.removeAttribute('data-ytho-opt-ch');
    }
    removeOptNode('ytho-opt-title');
    removeOptNode('ytho-opt-channel');
  }

  function captureFromCard(anchor, target) {
    if (!config.enabled || !config.predictiveWatchUi) return;
    const vid = target?.videoId;
    if (!vid || !anchor) return;
    const meta = optUiExtractCardMeta(anchor, vid);
    if (meta) captured = meta;
  }

  function activate(destVideoId) {
    if (!config.enabled || !config.predictiveWatchUi || !destVideoId) {
      clear();
      return false;
    }
    if (!captured || captured.videoId !== destVideoId || Date.now() - captured.ts > OPT_UI_CAPTURE_TTL_MS) {
      clear();
      return false;
    }
    if (win.location?.pathname !== '/watch' || !doc || !isFn(doc.querySelector) || !isFn(doc.createElement)) {
      return false;
    }
    const h1 =
      cachedH1 && cachedH1.isConnected !== false
        ? cachedH1
        : (cachedH1 = doc.querySelector('ytd-watch-metadata #title h1'));
    const html = doc.documentElement;
    if (!h1 || !html || !isFn(html.setAttribute)) return false;

    const meta = captured;
    captured = null;

    const ensureOptSpan = (parent, id, text) => {
      let span = doc.getElementById?.(id);
      if (!span) {
        span = doc.createElement('span');
        span.id = id;
        span.setAttribute?.('aria-hidden', 'true');
        parent.appendChild?.(span);
      }
      span.textContent = text;
    };

    ensureOptSpan(h1, 'ytho-opt-title', meta.title);

    let hasChannel = false;
    if (meta.channel) {
      const chBox =
        cachedChBox && cachedChBox.isConnected !== false
          ? cachedChBox
          : (cachedChBox = doc.querySelector('ytd-watch-metadata ytd-video-owner-renderer #channel-name #text-container'));
      if (chBox) {
        ensureOptSpan(chBox, 'ytho-opt-channel', meta.channel);
        hasChannel = true;
      }
    }
    if (!hasChannel) {
      removeOptNode('ytho-opt-channel');
      html.removeAttribute?.('data-ytho-opt-ch');
    } else {
      html.setAttribute('data-ytho-opt-ch', '1');
    }

    html.setAttribute('data-ytho-opt-pending', '1');
    active = true;
    failsafeTimer = clearTimer(natives, failsafeTimer);
    failsafeTimer = schedTimeout(() => {
      failsafeTimer = null;
      clear();
    }, OPT_UI_FAILSAFE_MS);
    return true;
  }

  return {
    captureFromCard,
    activate,
    clear,
    isActive: () => active,
  };
}
