import { extractCommentsTokenFromData } from '../payload-trimmer.js';
import { extractCurrentVideoId, setBounded } from '../dom-helpers.js';
import { MAX_GET_WATCH_SCAN_BYTES, STARTUP_CLONE_SCAN_BYTES } from './constants.js';
import {
  extractCommentsContinuation,
  extractGooglevideoOrigins,
  extractPrewarmImageUrls,
} from './extractors.js';
import {
  cancelReader,
  getFreshCache,
  hasLinkedCommentParam,
  makeTextRecord,
  toUint8Array,
} from './body-utils.js';

export function createCommentsAndScanner(ctx, rt) {
  const { win, doc, config, stats, natives } = ctx;

  let coldWatchVid =
    win.location?.pathname === '/watch' ? extractCurrentVideoId(win.location?.href) : null;
  let lastWatchCommentsVid = null;
  let pendingWatchComments = null;
  let scheduledWatchCommentsKey = null;
  const currentWatchCommentTokens = new Set();

  const prewarmRefs = [];
  let prewarmRefIdx = 0;

  function trackWatchCommentToken(token) {
    if (!token) return;
    if (currentWatchCommentTokens.size >= 16) currentWatchCommentTokens.clear();
    currentWatchCommentTokens.add(token);
  }

  function resetWatchCommentsState() {
    coldWatchVid = null;
    lastWatchCommentsVid = null;
    pendingWatchComments = null;
    scheduledWatchCommentsKey = null;
    currentWatchCommentTokens.clear();
  }

  function prewarmImages(bodyText) {
    if (!config.enabled || !config.warpImagePrewarm || typeof win.Image !== 'function') return;
    const urls = extractPrewarmImageUrls(bodyText, 6);
    if (rt.pwU.size > 64) rt.pwU.clear();
    for (let i = 0; i < urls.length; i++) {
      const u = urls[i];
      if (rt.pwU.has(u)) continue;
      rt.pwU.add(u);
      const im = new win.Image();
      im.decoding = 'async';
      im.src = u;
      prewarmRefs[prewarmRefIdx] = im;
      prewarmRefIdx = (prewarmRefIdx + 1) % 12;
      stats.imagesPrewarmed += 1;
    }
  }

  function prefetchComments(token, opts = null) {
    if (!config.enabled || !config.warpCommentsPrefetch || !token) return false;
    if (getFreshCache(rt.ctC, token) || rt.ctF.has(token)) {
      trackWatchCommentToken(token);
      return true;
    }
    if (!rt.canStart(2)) return false;

    trackWatchCommentToken(token);
    const startGen = rt.cGen;
    const context = rt.ctx();
    const apiUrl = rt.apiUrl('next', rt.cap.apiUrl);
    rt.actPf += 1;

    const fetchOpts = {
      method: 'POST',
      credentials: 'include',
      headers: rt.authHdr(),
      body: JSON.stringify({ context, continuation: token }),
    };
    if (opts && opts.priority) {
      fetchOpts.priority = opts.priority;
    }

    const p = rt.nf(apiUrl, fetchOpts)
      .then(async (res) => {
        if (!res || res.status !== 200) return null;
        const bodyText = await res.text();
        if (!config.enabled || !config.warpCommentsPrefetch || rt.cGen !== startGen) {
          return null;
        }
        const rec = makeTextRecord(res, bodyText, 90_000);
        setBounded(rt.ctC, token, rec, 4);
        stats.commentsPrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (rt.ctF.get(token) === p) rt.ctF.delete(token);
      });

    rt.ctF.set(token, p);
    return true;
  }

  function isCurrentLocationLinkedComment() {
    const href = win.location?.href;
    if (typeof href === 'string' && href) {
      if (hasLinkedCommentParam(win, href)) return true;
      const search = win.location?.search;
      if (typeof search === 'string' && hasLinkedCommentParam(win, search)) {
        try {
          const hrefSearch = new URL(href, win.location?.origin || 'https://www.youtube.com').search;
          if (!hrefSearch) return true;
        } catch {
          // Ignore malformed href
        }
      }
      return false;
    }
    return hasLinkedCommentParam(win, win.location?.search);
  }

  function isLinkedCommentForTarget(targetVideoId = null) {
    const nav = rt.getPend();
    if (nav && nav.url) {
      if (!targetVideoId || !nav.videoId || nav.videoId === targetVideoId) {
        return nav.hasLc;
      }
    }
    return isCurrentLocationLinkedComment();
  }

  function canPrefetchCommentsForNav(targetVideoId = null) {
    if (!config.enabled || !config.warpCommentsPrefetch) return false;
    const nav = rt.getPend();
    if (nav && nav.videoId && targetVideoId && nav.videoId !== targetVideoId) {
      return false;
    }
    return !isLinkedCommentForTarget(targetVideoId);
  }

  function isCommentTokenKnown(token) {
    return Boolean(
      currentWatchCommentTokens.has(token) || getFreshCache(rt.ctC, token) || rt.ctF.has(token)
    );
  }

  function runDeferredCommentsPrefetch(vid, token, priority = null) {
    if (!config.enabled || !config.warpCommentsPrefetch || !vid || !token) return;
    if (isCurrentLocationLinkedComment()) return;
    if (vid === lastWatchCommentsVid) return;
    if (isCommentTokenKnown(token)) {
      lastWatchCommentsVid = vid;
      pendingWatchComments = null;
      return;
    }
    if (!rt.canPf()) {
      pendingWatchComments = { vid, token, awaitingPlay: false, priority };
      return;
    }
    const schedKey = `${vid}:${token}`;
    if (scheduledWatchCommentsKey === schedKey) return;
    pendingWatchComments = null;
    scheduledWatchCommentsKey = schedKey;
    const fire = () => {
      if (scheduledWatchCommentsKey === schedKey) scheduledWatchCommentsKey = null;
      if (!config.enabled || !config.warpCommentsPrefetch) return;
      if (win.location?.pathname !== '/watch' || isCurrentLocationLinkedComment()) return;
      if (extractCurrentVideoId(win.location?.href) !== vid) return;
      if (currentWatchCommentTokens.has(token)) {
        lastWatchCommentsVid = vid;
        return;
      }
      if (prefetchComments(token, priority ? { priority } : null)) {
        lastWatchCommentsVid = vid;
      } else if (!win.navigator?.connection?.saveData) {
        pendingWatchComments = { vid, token, awaitingPlay: false, priority };
      }
    };
    if (typeof natives.requestIdleCallback === 'function') {
      natives.requestIdleCallback(fire, { timeout: 1000 });
    } else {
      natives.setTimeout.call(win, fire, 200);
    }
  }

  function handleInitialCommentsToken(token) {
    if (!config.enabled || !config.warpCommentsPrefetch || !token) return;
    if (win.location?.pathname !== '/watch' || isCurrentLocationLinkedComment()) return;
    const vid = extractCurrentVideoId(win.location?.href);
    if (!vid || vid === lastWatchCommentsVid) return;
    if (isCommentTokenKnown(token)) {
      lastWatchCommentsVid = vid;
      pendingWatchComments = null;
      return;
    }
    const v = doc?.querySelector?.('#movie_player video');
    if ((doc?.readyState === 'loading' && !v) || (v && (v.readyState < 2 || v.paused))) {
      deferCommentsUntilPlay(vid, token);
      return;
    }
    if (!rt.canPf()) {
      pendingWatchComments = { vid, token, awaitingPlay: false, priority: 'low' };
      return;
    }
    if (prefetchComments(token, { priority: 'low' })) {
      lastWatchCommentsVid = vid;
      pendingWatchComments = null;
    } else if (!win.navigator?.connection?.saveData) {
      pendingWatchComments = { vid, token, awaitingPlay: false, priority: 'low' };
    }
  }

  function flushPendingWatchComments() {
    if (!pendingWatchComments) return;
    const { vid, token, priority } = pendingWatchComments;
    if (
      !config.enabled ||
      !config.warpCommentsPrefetch ||
      win.location?.pathname !== '/watch' ||
      isCurrentLocationLinkedComment() ||
      extractCurrentVideoId(win.location?.href) !== vid
    ) {
      pendingWatchComments = null;
      return;
    }
    if (priority === 'low') {
      handleInitialCommentsToken(token);
      return;
    }
    runDeferredCommentsPrefetch(vid, token, priority);
  }

  function tryPrefetchWatchCommentsFromData(dataObj) {
    if (!config.enabled || !config.warpCommentsPrefetch || !dataObj || typeof dataObj !== 'object') return;
    if (win.location?.pathname !== '/watch' || isCurrentLocationLinkedComment()) return;
    const vid = extractCurrentVideoId(win.location?.href);
    if (!vid || vid === lastWatchCommentsVid) return;
    const token = extractCommentsTokenFromData(dataObj);
    if (token) {
      runDeferredCommentsPrefetch(vid, token);
    }
  }

  function handleWatchPageData(resp, pageUrl = null, endpointVid = null) {
    if (!config.enabled || !config.warpCommentsPrefetch || !resp || typeof resp !== 'object') return;
    const hasPageUrl = typeof pageUrl === 'string' && pageUrl.length > 0;
    if (hasPageUrl) {
      try {
        if (new URL(pageUrl, win.location?.origin || 'https://www.youtube.com').pathname !== '/watch') {
          return;
        }
      } catch {
        if (!pageUrl.startsWith('/watch')) return;
      }
    } else if (win.location?.pathname !== '/watch') {
      return;
    }
    const effectiveUrl = hasPageUrl ? pageUrl : win.location?.href;
    const curLocVid = extractCurrentVideoId(win.location?.href);
    const vid =
      (typeof endpointVid === 'string' && endpointVid) ||
      rt.navVid(effectiveUrl) ||
      curLocVid;
    if (hasLinkedCommentParam(win, effectiveUrl)) return;
    const activeNav = rt.getPend();
    if (activeNav && activeNav.url && (!vid || !activeNav.videoId || activeNav.videoId === vid)) {
      if (activeNav.hasLc) return;
    } else if ((!hasPageUrl || (vid && vid === curLocVid)) && isCurrentLocationLinkedComment()) {
      return;
    }
    if (!vid || vid === lastWatchCommentsVid) return;
    if (pendingWatchComments && pendingWatchComments.vid === vid) return;
    const token = extractCommentsTokenFromData(resp);
    if (!token) return;
    if (isCommentTokenKnown(token)) {
      lastWatchCommentsVid = vid;
      pendingWatchComments = null;
      return;
    }
    const video = doc.querySelector?.('#movie_player video');
    if (video && video.readyState >= 2 && !video.paused && (!curLocVid || curLocVid === vid)) {
      runDeferredCommentsPrefetch(vid, token);
    } else {
      pendingWatchComments = { vid, token, awaitingPlay: true };
    }
  }

  function emitGooglevideoOrigins(origins) {
    if (!origins || !ctx.onPreconnectOrigin) return;
    for (const origin of origins) {
      if (origin) ctx.onPreconnectOrigin(origin);
    }
  }

  function createGetWatchScanner(
    onOrigin,
    onComments,
    wantComments = true,
    maxScanBytes = MAX_GET_WATCH_SCAN_BYTES
  ) {
    const TD = win.TextDecoder || globalThis.TextDecoder;
    let decoder = null;
    if (typeof TD === 'function') {
      try {
        decoder = new TD();
      } catch {
        decoder = null;
      }
    }
    const shouldScanComments =
      typeof wantComments === 'function' ? wantComments : () => Boolean(wantComments);
    const gvOrigins = new Set();
    let commentsToken = null;
    let gvTail = '';
    let comTail = '';
    let totalBytes = 0;

    const originsComplete = () => !onOrigin || gvOrigins.size >= 2 || (gvOrigins.size >= 1 && totalBytes > 262_144);
    const allComplete = () =>
      !decoder ||
      totalBytes >= maxScanBytes ||
      ((!shouldScanComments() || commentsToken !== null) && originsComplete());

    const inspectText = (text) => {
      if (!text) return;
      if (!originsComplete()) {
        const gvBuf = gvTail + text;
        const found = extractGooglevideoOrigins(gvBuf, 2);
        for (let i = 0; i < found.length && gvOrigins.size < 2; i++) {
          if (!gvOrigins.has(found[i])) {
            gvOrigins.add(found[i]);
            onOrigin?.(found[i]);
          }
        }
        gvTail = !originsComplete() ? gvBuf.slice(-96) : '';
      } else if (gvTail) {
        gvTail = '';
      }
      if (commentsToken === null && shouldScanComments()) {
        const comBuf = comTail + text;
        const tok = extractCommentsContinuation(comBuf);
        if (tok) {
          commentsToken = tok;
          comTail = '';
          onComments?.(tok);
        } else {
          comTail = comBuf.slice(-3000);
        }
      } else if (comTail) {
        comTail = '';
      }
    };

    return {
      gvOrigins,
      getCommentsToken: () => commentsToken,
      isDone: allComplete,
      feed(chunk) {
        if (!chunk || !chunk.byteLength) return;
        if (allComplete()) return;
        const u8 = toUint8Array(chunk);
        const remaining = maxScanBytes - totalBytes;
        const slice = u8.byteLength > remaining ? u8.subarray(0, remaining) : u8;
        totalBytes += slice.byteLength;
        try {
          inspectText(decoder.decode(slice, { stream: true }));
        } catch {
          decoder = null;
        }
        if (totalBytes >= maxScanBytes) {
          gvTail = '';
          comTail = '';
          decoder = null;
        }
      },
      finish() {
        if (
          decoder &&
          totalBytes < maxScanBytes &&
          ((shouldScanComments() && commentsToken === null) || !originsComplete())
        ) {
          try {
            inspectText(decoder.decode());
          } catch {
            // Ignore malformed trailing UTF-8
          }
        }
        gvTail = '';
        comTail = '';
      },
    };
  }

  function deferCommentsUntilPlay(vid, token) {
    if (!config.enabled || !config.warpCommentsPrefetch || !vid || !token) return false;
    if (isLinkedCommentForTarget(vid) || isCommentTokenKnown(token)) return false;
    pendingWatchComments = { vid, token, awaitingPlay: true, priority: 'low' };
    return true;
  }

  function tapGetWatchClone(res, targetVideoId = null) {
    if (!res || typeof res.clone !== 'function') return;
    const startWatchGen = rt.wGen;
    const startComGen = rt.cGen;
    const startupLoading = Boolean(rt.isVideoLoading?.());
    const canComment = () =>
      rt.cGen === startComGen && canPrefetchCommentsForNav(targetVideoId);
    const wantComments = !startupLoading && canComment();
    if (!ctx.onPreconnectOrigin && !wantComments) return;
    if (
      res.body &&
      typeof res.body.getReader === 'function' &&
      typeof (win.TextDecoder || globalThis.TextDecoder) !== 'function'
    ) {
      return;
    }
    let cloned;
    try {
      cloned = res.clone();
    } catch {
      return;
    }
    if (cloned?.body && typeof cloned.body.getReader === 'function') {
      const reader = cloned.body.getReader();
      const maxScan = startupLoading ? STARTUP_CLONE_SCAN_BYTES : MAX_GET_WATCH_SCAN_BYTES;
      const scanner = createGetWatchScanner(
        ctx.onPreconnectOrigin
          ? (origin) => {
              if (config.enabled && rt.wGen === startWatchGen) ctx.onPreconnectOrigin?.(origin);
            }
          : null,
        (token) => {
          if (canComment()) {
            if (rt.isVideoLoading?.()) {
              deferCommentsUntilPlay(targetVideoId, token);
            } else {
              prefetchComments(token, { priority: 'low' });
            }
          }
        },
        wantComments ? canComment : false,
        maxScan
      );
      if (scanner.isDone()) {
        cancelReader(reader);
        return;
      }
      (async () => {
        try {
          while (true) {
            if (!config.enabled || rt.wGen !== startWatchGen || scanner.isDone()) {
              cancelReader(reader);
              return;
            }
            const { value, done } = await reader.read();
            if (done) break;
            if (!config.enabled || rt.wGen !== startWatchGen || scanner.isDone()) {
              cancelReader(reader);
              return;
            }
            if (value) scanner.feed(value);
            if (scanner.isDone()) {
              cancelReader(reader);
              return;
            }
          }
          if (config.enabled && rt.wGen === startWatchGen) {
            scanner.finish();
          }
        } catch {
          // Ignore clone read failures
        }
      })();
      return;
    }
    cloned
      .text()
      .then((text) => {
        if (!config.enabled || rt.wGen !== startWatchGen) return;
        const scanText = text.length > MAX_GET_WATCH_SCAN_BYTES ? text.slice(0, MAX_GET_WATCH_SCAN_BYTES) : text;
        emitGooglevideoOrigins(extractGooglevideoOrigins(scanText, 2));
        if (wantComments && canComment()) {
          const token = extractCommentsContinuation(scanText);
          if (token) prefetchComments(token, { priority: 'low' });
        }
      })
      .catch(() => {});
  }

  return {
    prewarm: prewarmImages,
    prefetch: prefetchComments,
    defer: deferCommentsUntilPlay,
    isLcFor: isLinkedCommentForTarget,
    canFor: canPrefetchCommentsForNav,
    handleInit: handleInitialCommentsToken,
    flushIfReady() {
      if (pendingWatchComments && !pendingWatchComments.awaitingPlay) {
        flushPendingWatchComments();
      }
    },
    onPlay() {
      if (pendingWatchComments) {
        pendingWatchComments.awaitingPlay = false;
        flushPendingWatchComments();
        return;
      }
      if (coldWatchVid && win.ytInitialData && extractCurrentVideoId(win.location?.href) === coldWatchVid) {
        tryPrefetchWatchCommentsFromData(win.ytInitialData);
      }
    },
    handlePageData: handleWatchPageData,
    emitGv: emitGooglevideoOrigins,
    makeScanner: createGetWatchScanner,
    tapClone: tapGetWatchClone,
    trackTok: trackWatchCommentToken,
    reset: resetWatchCommentsState,
    clearPending() {
      pendingWatchComments = null;
      scheduledWatchCommentsKey = null;
    },
    clearPrewarm() {
      prewarmRefs.length = 0;
      prewarmRefIdx = 0;
    },
  };
}
