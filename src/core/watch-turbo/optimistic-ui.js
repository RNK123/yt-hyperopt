import { clearTimer, isFn, isStr } from '../dom-helpers.js';
import { WT_VIDEO_CARD_SELECTOR } from './constants.js';
const OPT_UI_TITLE_SELECTORS =
  '.yt-lockup-metadata-view-model__title, a.ytLockupMetadataViewModelTitle, a#video-title, a#video-title-link, span#video-title, h3 a[href*="/watch?v="], h3, a[title]';
const OPT_UI_CHANNEL_SELECTORS =
  'yt-content-metadata-view-model span, .yt-lockup-metadata-view-model__metadata span, ytd-channel-name #text, ytd-channel-name a, #channel-name yt-formatted-string, #byline-container #text, a[href^="/@"]';
const OPT_UI_DURATION_RE = /^\d{1,2}(?::\d{2}){1,2}$/;
const OPT_UI_META_STATS_RE = /^\d[\d\s.,]*[KMBkmb]?\s*(views?|vues?|ago|il y a)/i;
const OPT_UI_CAPTURE_TTL_MS = 3000;
const OPT_UI_FAILSAFE_MS = 4500;
const OPT_UI_POST_NAV_FAILSAFE_MS = 700;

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
        const t =
          optUiCleanText(el.getAttribute?.('title')) ||
          optUiCleanText(el.textContent) ||
          optUiCleanText(el.getAttribute?.('aria-label'));
        if (t && t.length >= 2) {
          title = t;
          break;
        }
      }
    }
  }
  if (!title) {
    title =
      optUiCleanText(anchor.getAttribute?.('title')) ||
      optUiCleanText(anchor.textContent) ||
      optUiCleanText(anchor.getAttribute?.('aria-label'));
  }
  if (!title && anchor.parentElement) {
    let anc = anchor.parentElement;
    for (let depth = 0; anc && depth < 6 && !title; depth++) {
      if (isFn(anc.querySelector)) {
        const h3 = anc.querySelector('h3');
        if (h3) {
          const t =
            optUiCleanText(h3.getAttribute?.('title')) ||
            optUiCleanText(h3.textContent) ||
            optUiCleanText(h3.getAttribute?.('aria-label'));
          if (t && t.length >= 2) {
            title = t;
            break;
          }
        }
        if (isFn(anc.querySelectorAll)) {
          const peers = anc.querySelectorAll(`a[href*="${videoId}"]`);
          for (let j = 0; j < peers.length; j++) {
            const p = peers[j];
            if (p === anchor) continue;
            const t =
              optUiCleanText(p.getAttribute?.('title')) ||
              optUiCleanText(p.textContent) ||
              optUiCleanText(p.getAttribute?.('aria-label'));
            if (t && t.length >= 2) {
              title = t;
              break;
            }
          }
        }
      }
      anc = anc.parentElement;
    }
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
  let pendingActivationVid = null;
  let active = false;
  let activeTitle = '';
  let prevTitle = '';
  let failsafeTimer = null;
  let postNavTimer = null;
  let postNavRaf = null;
  let pendingMountRaf = null;
  let pendingMountTimer = null;
  let titleObserver = null;
  let cachedH1 = null;
  let cachedChBox = null;

  function cancelPendingMountRetry() {
    if (pendingMountRaf !== null) {
      try { (natives?.cancelAnimationFrame || win.cancelAnimationFrame)?.(pendingMountRaf); } catch {}
      pendingMountRaf = null;
    }
    pendingMountTimer = clearTimer(natives, pendingMountTimer);
  }

  function disconnectTitleWatch() {
    if (titleObserver) {
      try { titleObserver.disconnect(); } catch {}
      titleObserver = null;
    }
    postNavTimer = clearTimer(natives, postNavTimer);
    if (postNavRaf !== null) {
      try { (natives?.cancelAnimationFrame || win.cancelAnimationFrame)?.(postNavRaf); } catch {}
      postNavRaf = null;
    }
  }

  function getWatchH1() {
    if (cachedH1 && cachedH1.isConnected !== false) return cachedH1;
    cachedH1 = doc?.querySelector?.('ytd-watch-metadata #title h1, ytd-watch-metadata h1, #title h1') || null;
    return cachedH1;
  }

  function isRealTitleStamped(h1) {
    const fs = h1?.querySelector?.('yt-formatted-string');
    if (!fs) return !win?.customElements; // In real DOM wait for Polymer to mount yt-formatted-string; in minimal mock safe to clear
    const cur = optUiCleanText(fs.textContent);
    if (!cur) return false;
    return cur !== prevTitle || (activeTitle !== '' && cur === activeTitle);
  }

  function armPostNavTitleWatch(h1) {
    if (titleObserver || postNavTimer !== null) return;
    const checkAndClear = () => {
      if (!active) {
        disconnectTitleWatch();
        return true;
      }
      if (isRealTitleStamped(h1)) {
        clear();
        return true;
      }
      return false;
    };
    if (checkAndClear()) return;

    const MO = win.MutationObserver || globalThis.MutationObserver;
    if (isFn(MO)) {
      try {
        titleObserver = new MO(() => {
          checkAndClear();
        });
        titleObserver.observe(h1, { childList: true, subtree: true, characterData: true });
      } catch {
        titleObserver = null;
      }
    }
    const raf = natives?.requestAnimationFrame || win.requestAnimationFrame;
    if (isFn(raf)) {
      const tick = () => {
        postNavRaf = null;
        if (!active || postNavTimer === null) return;
        if (!checkAndClear()) {
          postNavRaf = raf(tick);
        }
      };
      postNavRaf = raf(tick);
    }
    postNavTimer = schedTimeout(() => {
      postNavTimer = null;
      clear();
    }, OPT_UI_POST_NAV_FAILSAFE_MS);
  }

  function removeOptNode(id) {
    const existing = doc?.getElementById?.(id);
    if (existing && isFn(existing.remove)) {
      existing.remove();
    } else if (existing?.parentNode && isFn(existing.parentNode.removeChild)) {
      existing.parentNode.removeChild(existing);
    }
  }

  function clear() {
    pendingActivationVid = null;
    activeTitle = '';
    prevTitle = '';
    cancelPendingMountRetry();
    disconnectTitleWatch();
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

  function activate(destVideoId, opts = null) {
    if (!config.enabled || !config.predictiveWatchUi || !destVideoId) {
      clear();
      return false;
    }
    if (active && activeTitle && !captured && opts?.fromNavStart) {
      // Already activated on pointerdown: extend failsafe to full nav window
      failsafeTimer = clearTimer(natives, failsafeTimer);
      failsafeTimer = schedTimeout(() => {
        failsafeTimer = null;
        clear();
      }, OPT_UI_FAILSAFE_MS);
      return true;
    }
    if (!captured || captured.videoId !== destVideoId || Date.now() - captured.ts > OPT_UI_CAPTURE_TTL_MS) {
      clear();
      return false;
    }
    if (!doc || !isFn(doc.querySelector) || !isFn(doc.createElement)) {
      return false;
    }
    const h1 = win.location?.pathname === '/watch' ? getWatchH1() : null;
    const html = doc.documentElement;
    if (!h1 || !html || !isFn(html.setAttribute)) {
      // Home/Search -> Watch: defer activation until /watch mounts ytd-watch-metadata #title h1
      pendingActivationVid = destVideoId;
      scheduleEarlyPendingMountWatch();
      return false;
    }

    const fs = h1.querySelector?.('yt-formatted-string');
    const curRealTitle = fs ? optUiCleanText(fs.textContent) : '';
    const meta = captured;
    captured = null;
    pendingActivationVid = null;
    if (curRealTitle && curRealTitle === meta.title) {
      return false;
    }
    prevTitle = curRealTitle;
    activeTitle = meta.title;
    disconnectTitleWatch();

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
    const timeoutMs = typeof opts?.failsafeMs === 'number' && opts.failsafeMs > 0 ? opts.failsafeMs : OPT_UI_FAILSAFE_MS;
    failsafeTimer = clearTimer(natives, failsafeTimer);
    failsafeTimer = schedTimeout(() => {
      failsafeTimer = null;
      clear();
    }, timeoutMs);
    return true;
  }

  function tryPendingMountActivate() {
    const vid = pendingActivationVid;
    if (!vid) {
      cancelPendingMountRetry();
      return true;
    }
    if (win.location?.pathname !== '/watch') return false;
    const activated = activate(vid);
    if (activated) {
      cancelPendingMountRetry();
      const h1 = getWatchH1();
      if (!h1 || isRealTitleStamped(h1)) clear();
      else armPostNavTitleWatch(h1);
      return true;
    }
    return false;
  }

  function scheduleEarlyPendingMountWatch(maxFrames = 36, capMs = 600) {
    if (!pendingActivationVid || pendingMountRaf !== null) return;
    const raf = natives?.requestAnimationFrame || win.requestAnimationFrame;
    if (!isFn(raf)) return;
    let frames = 0;
    const retryTick = () => {
      pendingMountRaf = null;
      frames += 1;
      if (tryPendingMountActivate() || !pendingActivationVid || frames >= maxFrames) {
        cancelPendingMountRetry();
        return;
      }
      pendingMountRaf = raf(retryTick);
    };
    pendingMountRaf = raf(retryTick);
    pendingMountTimer = schedTimeout(() => {
      pendingMountTimer = null;
      cancelPendingMountRetry();
    }, capMs);
  }

  function onNavReady() {
    if (!active) {
      if (pendingActivationVid && win.location?.pathname === '/watch') {
        if (!tryPendingMountActivate() && pendingActivationVid) {
          scheduleEarlyPendingMountWatch(25, 450);
        }
      }
      return;
    }
    const h1 = getWatchH1();
    if (!h1 || isRealTitleStamped(h1)) {
      clear();
      return;
    }
    armPostNavTitleWatch(h1);
  }

  return {
    captureFromCard,
    activate,
    onNavReady,
    clear,
    isActive: () => active,
  };
}
