import { clearTimer, isFn, isStr } from '../dom-helpers.js';

const OPT_UI_CARD_SELECTOR =
  'yt-lockup-view-model, ytd-compact-video-renderer, ytd-video-renderer, ytd-rich-item-renderer, ytd-grid-video-renderer, ytd-playlist-panel-video-renderer';
const OPT_UI_TITLE_SELECTORS =
  'a#video-title, a#video-title-link, span#video-title, h3 a[href*="/watch?v="], h3, a[title]';
const OPT_UI_CHANNEL_SELECTORS =
  'yt-content-metadata-view-model span, ytd-channel-name #text, ytd-channel-name a, #channel-name yt-formatted-string, #byline-container #text';
const OPT_UI_DURATION_RE = /^\d{1,2}(?::\d{2}){1,2}$/;
const OPT_UI_CAPTURE_TTL_MS = 3000;
const OPT_UI_FAILSAFE_MS = 4500;

function optUiCleanText(raw) {
  if (!isStr(raw)) return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || OPT_UI_DURATION_RE.test(cleaned)) return '';
  return cleaned;
}

function optUiExtractCardMeta(anchor, videoId) {
  if (!anchor || !videoId) return null;
  const card = isFn(anchor.closest) ? anchor.closest(OPT_UI_CARD_SELECTOR) : null;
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
      if (t && t !== title && !/^\d[\d\s.,]*[KMBkmb]?\s*(views?|vues?|ago|il y a)/i.test(t) && t !== '•') {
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
    const h1 = doc.querySelector('ytd-watch-metadata #title h1');
    const html = doc.documentElement;
    if (!h1 || !html || !isFn(html.setAttribute)) return false;

    const meta = captured;
    captured = null;

    let titleSpan = doc.getElementById?.('ytho-opt-title');
    if (!titleSpan) {
      titleSpan = doc.createElement('span');
      titleSpan.id = 'ytho-opt-title';
      titleSpan.setAttribute?.('aria-hidden', 'true');
      h1.appendChild?.(titleSpan);
    }
    titleSpan.textContent = meta.title;

    let hasChannel = false;
    if (meta.channel) {
      const chBox = doc.querySelector('ytd-watch-metadata ytd-video-owner-renderer #channel-name #text-container');
      if (chBox) {
        let chSpan = doc.getElementById?.('ytho-opt-channel');
        if (!chSpan) {
          chSpan = doc.createElement('span');
          chSpan.id = 'ytho-opt-channel';
          chSpan.setAttribute?.('aria-hidden', 'true');
          chBox.appendChild?.(chSpan);
        }
        chSpan.textContent = meta.channel;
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
