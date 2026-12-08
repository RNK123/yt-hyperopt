import {
  extractCurrentVideoId,
  findActiveOrPrimaryVideo,
  getPrimaryPlayer,
  hasAnyKey,
  isShortsHref,
  onSharedEvent,
  setBounded,
} from './dom-helpers.js';

const SB_CONFIG_KEYS = new Set(['enabled', 'sponsorBlock', 'sponsorBlockCategories']);
const SB_CACHE_TTL_MS = 600_000;

const CATEGORY_COLORS = {
  sponsor: '#00d400',
  selfpromo: '#ffff00',
  interaction: '#cc00ff',
  intro: '#00ffff',
  outro: '#0202ed',
  music_offtopic: '#ff9900',
  preview: '#008fd6',
  filler: '#7300ff',
};

const CATEGORY_LABELS = {
  sponsor: 'Sponsor',
  selfpromo: 'Auto-promo',
  interaction: 'Rappel abo/like',
  intro: 'Intro',
  outro: 'Outro',
  music_offtopic: 'Hors-sujet',
  preview: 'Aperçu',
  filler: 'Remplissage',
};

const TEXT_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;

export async function computeHashPrefix(videoId, subtle) {
  if (!videoId || !subtle || typeof subtle.digest !== 'function' || !TEXT_ENCODER) return null;
  const bytes = TEXT_ENCODER.encode(String(videoId));
  const buf = await subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < 2 && i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function findActiveSegment(segments, currentTime, skippedSet) {
  if (!Array.isArray(segments) || !Number.isFinite(currentTime)) return null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || !Array.isArray(seg.segment)) continue;
    if (skippedSet && seg.UUID && skippedSet.has(seg.UUID)) continue;
    const start = seg.segment[0];
    const end = seg.segment[1];
    if (currentTime >= start && currentTime < end - 0.15) {
      return seg;
    }
  }
  return null;
}

export function installSponsorBlock(ctx) {
  const { win, doc, config, stats, natives } = ctx;
  const nativeFetch = natives.fetch || (typeof win.fetch === 'function' ? win.fetch.bind(win) : null);

  const segmentCache = new Map(); // videoId -> { segments, expiresAt }
  const inFlight = new Map();

  let activeVideoId = null;
  let activeSegments = [];
  let userUnskipped = new Set();
  let autoSkippedUUIDs = new Set();
  let attachedVideo = null;
  let attachedPlayer = null;
  let precisionTimer = null;
  let scheduledSegUUID = null;
  let scheduledRate = 1;
  let retryTimer = null;
  let toastTimer = null;
  let sbReqSeq = 0;
  let lastCheckedTime = -1;
  let nextTriggerTime = -Infinity;
  let timeupdateAttached = false;

  function resetTimeTracking() {
    lastCheckedTime = -1;
    nextTriggerTime = -Infinity;
  }

  function computeNextTriggerTime(currentTime) {
    for (let i = 0; i < activeSegments.length; i++) {
      const seg = activeSegments[i];
      if (!seg || !Array.isArray(seg.segment)) continue;
      if (isSkipped(seg)) continue;
      if (currentTime < seg.segment[1] - 0.15) {
        return seg.segment[0] - 3.0;
      }
    }
    return Infinity;
  }

  function clearPrecisionTimer() {
    if (precisionTimer !== null) {
      natives.clearTimeout(precisionTimer);
      precisionTimer = null;
    }
    scheduledSegUUID = null;
  }

  function clearRetryTimer() {
    if (retryTimer !== null) {
      natives.clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function clearMarkers() {
    const bar = doc.getElementById?.('yt-hyperopt-sb-bar');
    if (bar) bar.remove();
  }

  function clearToast() {
    if (toastTimer !== null) {
      natives.clearTimeout(toastTimer);
      toastTimer = null;
    }
    const toast = doc.getElementById?.('yt-hyperopt-sb-toast');
    if (toast) toast.remove();
  }

  function clearActiveUiAndTimers() {
    clearPrecisionTimer();
    clearRetryTimer();
    clearMarkers();
    clearToast();
  }

  function showUndoToast(seg, video) {
    clearToast();
    const player = getPrimaryPlayer(doc, win.location?.href);
    if (!player) return;

    const toast = doc.createElement('div');
    toast.id = 'yt-hyperopt-sb-toast';
    toast.style.cssText =
      'position:absolute;bottom:64px;right:16px;z-index:2000;display:flex;align-items:center;gap:10px;' +
      'padding:8px 12px;border-radius:8px;background:rgba(20,20,24,0.92);color:#fff;' +
      'border:1px solid rgba(255,255,255,0.16);font:12px/1.3 system-ui,sans-serif;';

    const dur = Math.max(1, Math.round(seg.segment[1] - seg.segment[0]));
    const label = CATEGORY_LABELS[seg.category] || 'Segment';
    const span = doc.createElement('span');
    span.textContent = `${label} sauté (${dur}s)`;

    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Annuler';
    btn.style.cssText =
      'padding:3px 8px;border-radius:4px;border:1px solid #555;background:#2a2a34;color:#fff;cursor:pointer;font-size:11px;';
    btn.addEventListener('click', (e) => {
      e?.stopPropagation?.();
      if (seg.UUID) userUnskipped.add(seg.UUID);
      resetTimeTracking();
      if (video) video.currentTime = seg.segment[0];
      clearToast();
    });

    const stopBubble = (e) => e?.stopPropagation?.();
    toast.addEventListener?.('click', stopBubble);
    toast.addEventListener?.('dblclick', stopBubble);
    toast.appendChild(span);
    toast.appendChild(btn);
    player.appendChild(toast);

    toastTimer = natives.setTimeout(clearToast, 4000);
  }

  function renderMarkers(video) {
    clearMarkers();
    if (!config.enabled || !config.sponsorBlock || !video || !Number.isFinite(video.duration) || video.duration <= 0) {
      return;
    }
    if (activeSegments.length === 0) return;

    const href = win.location?.href;
    const player = getPrimaryPlayer(doc, href);
    const progressList =
      player?.querySelector?.('.ytp-progress-list') ||
      (isShortsHref(href) ? null : doc.querySelector?.('.ytp-progress-list'));
    if (!progressList) return;

    const bar = doc.createElement('div');
    bar.id = 'yt-hyperopt-sb-bar';
    bar.style.cssText =
      'position:absolute;inset:0;pointer-events:none;z-index:35;overflow:hidden;';

    const duration = video.duration;
    for (let i = 0; i < activeSegments.length; i++) {
      const seg = activeSegments[i];
      const startPct = Math.max(0, Math.min(100, (seg.segment[0] / duration) * 100));
      const endPct = Math.max(startPct, Math.min(100, (seg.segment[1] / duration) * 100));
      const widthPct = Math.max(0.3, endPct - startPct);

      const mark = doc.createElement('div');
      mark.style.cssText =
        `position:absolute;top:0;bottom:0;left:${startPct.toFixed(3)}%;width:${widthPct.toFixed(3)}%;` +
        `background:${CATEGORY_COLORS[seg.category] || '#00d400'};opacity:0.85;`;
      bar.appendChild(mark);
    }

    progressList.appendChild(bar);
  }

  function isSkipped(seg) {
    if (!seg || !seg.UUID) return false;
    return userUnskipped.has(seg.UUID) || autoSkippedUUIDs.has(seg.UUID);
  }

  function isVideoReadyForActiveId(video) {
    if (!video) return false;
    if (typeof video.readyState === 'number' && video.readyState < 1) return false;
    if (!attachedPlayer || attachedPlayer.isConnected === false) {
      attachedPlayer = getPrimaryPlayer(doc, win.location?.href);
    }
    try {
      const loadedId = attachedPlayer?.getVideoData?.()?.video_id;
      if (typeof loadedId === 'string' && loadedId.length > 0 && activeVideoId && loadedId !== activeVideoId) {
        return false;
      }
    } catch {
      // Ignore getVideoData errors
    }
    return true;
  }

  function isAdShowing() {
    if (!attachedPlayer || attachedPlayer.isConnected === false) {
      attachedPlayer = getPrimaryPlayer(doc, win.location?.href);
    }
    return Boolean(attachedPlayer?.classList?.contains?.('ad-showing'));
  }

  function findNextActive(currentTime) {
    if (!Array.isArray(activeSegments) || !Number.isFinite(currentTime)) return null;
    for (let i = 0; i < activeSegments.length; i++) {
      const seg = activeSegments[i];
      if (!seg || !Array.isArray(seg.segment)) continue;
      if (isSkipped(seg)) continue;
      if (currentTime >= seg.segment[0] && currentTime < seg.segment[1] - 0.15) {
        return seg;
      }
    }
    return null;
  }

  function skipSegment(seg, video) {
    const start = seg.segment[0];
    const end = seg.segment[1];
    const target =
      Number.isFinite(video.duration) && video.duration > 0
        ? Math.min(end, Math.max(0, video.duration - 0.1))
        : end;
    if (seg.UUID) autoSkippedUUIDs.add(seg.UUID);
    video.currentTime = target;
    stats.sponsorsSkipped += 1;
    stats.sponsorSecondsSaved += Math.max(0, Math.round(target - start));
    showUndoToast(seg, video);
  }

  function scheduleNextPrecisionSkip(video, force = false) {
    if (!config.enabled || !config.sponsorBlock || !video || video.paused || activeSegments.length === 0 || !isVideoReadyForActiveId(video)) {
      clearPrecisionTimer();
      return;
    }

    const nowTime = video.currentTime;
    let soonestSeg = null;
    let soonestDelta = Infinity;
    for (let i = 0; i < activeSegments.length; i++) {
      const seg = activeSegments[i];
      if (isSkipped(seg)) continue;
      const delta = seg.segment[0] - nowTime;
      if (delta > 3.0) break;
      if (delta > 0 && delta < soonestDelta) {
        soonestSeg = seg;
        soonestDelta = delta;
      }
    }

    if (!soonestSeg) {
      clearPrecisionTimer();
      return;
    }

    const rate = video.playbackRate > 0 ? video.playbackRate : 1;
    if (!force && precisionTimer !== null && soonestSeg.UUID === scheduledSegUUID && rate === scheduledRate) {
      return;
    }

    clearPrecisionTimer();
    scheduledSegUUID = soonestSeg.UUID || null;
    scheduledRate = rate;
    const ms = Math.max(10, Math.round((soonestDelta / rate) * 1000) + 15);
    precisionTimer = natives.setTimeout(() => {
      precisionTimer = null;
      scheduledSegUUID = null;
      if (!config.enabled || !config.sponsorBlock || video !== attachedVideo || video.paused) return;
      if (isAdShowing()) return;
      const active = findNextActive(video.currentTime);
      if (active) {
        skipSegment(active, video);
        const postTime = video.currentTime;
        lastCheckedTime = postTime;
        nextTriggerTime = computeNextTriggerTime(postTime);
      }
    }, ms);
  }

  function onTimeCheck(forceTimer = false) {
    if (!config.enabled || !config.sponsorBlock || !attachedVideo || activeSegments.length === 0) return;
    const force = forceTimer === true;
    const t = attachedVideo.currentTime;
    if (!force && t >= lastCheckedTime && t < nextTriggerTime) {
      lastCheckedTime = t;
      return;
    }
    if (!isVideoReadyForActiveId(attachedVideo)) return;
    if (isAdShowing()) {
      clearPrecisionTimer();
      lastCheckedTime = t;
      return;
    }

    // Re-arm auto-skipped segments on rewind/loop or forced check (including segments starting < 1.5s)
    if (autoSkippedUUIDs.size > 0 && (t < lastCheckedTime - 0.5 || force)) {
      for (let i = 0; i < activeSegments.length; i++) {
        const seg = activeSegments[i];
        if (!seg.UUID || !autoSkippedUUIDs.has(seg.UUID)) continue;
        const start = seg.segment[0];
        if (
          t < start - 1.5 ||
          (start < 1.5 && t <= start + 0.25 && lastCheckedTime > start + 1.5)
        ) {
          autoSkippedUUIDs.delete(seg.UUID);
        }
      }
    }

    const active = findNextActive(t);
    if (active) {
      skipSegment(active, attachedVideo);
    }
    const postTime = attachedVideo.currentTime;
    lastCheckedTime = postTime;
    nextTriggerTime = computeNextTriggerTime(postTime);
    scheduleNextPrecisionSkip(attachedVideo, force);
  }

  function onEnded() {
    clearPrecisionTimer();
    autoSkippedUUIDs.clear();
    resetTimeTracking();
  }

  function onSeeking() {
    onTimeCheck(true);
  }

  function onPlaying() {
    if (attachedVideo && activeSegments.length > 0 && !doc.getElementById?.('yt-hyperopt-sb-bar')) {
      renderMarkers(attachedVideo);
    }
    onTimeCheck(true);
  }

  function onRateChange() {
    if (attachedVideo && !isAdShowing()) scheduleNextPrecisionSkip(attachedVideo, true);
  }

  function onMetadataOrDuration() {
    if (attachedVideo) {
      renderMarkers(attachedVideo);
      onTimeCheck(true);
    }
  }

  const videoEvents = [
    ['playing', onPlaying],
    ['seeking', onSeeking],
    ['ratechange', onRateChange],
    ['pause', clearPrecisionTimer],
    ['ended', onEnded],
    ['loadedmetadata', onMetadataOrDuration],
    ['durationchange', onMetadataOrDuration],
  ];

  function syncTimeUpdateListener() {
    if (!attachedVideo) {
      timeupdateAttached = false;
      return;
    }
    const shouldAttach = config.enabled && config.sponsorBlock && activeSegments.length > 0;
    if (shouldAttach && !timeupdateAttached) {
      attachedVideo.addEventListener('timeupdate', onTimeCheck);
      timeupdateAttached = true;
    } else if (!shouldAttach && timeupdateAttached) {
      attachedVideo.removeEventListener?.('timeupdate', onTimeCheck);
      timeupdateAttached = false;
    }
  }

  function detachVideo() {
    if (!attachedVideo) return;
    const v = attachedVideo;
    if (timeupdateAttached) {
      v.removeEventListener?.('timeupdate', onTimeCheck);
      timeupdateAttached = false;
    }
    for (let i = 0; i < videoEvents.length; i++) {
      v.removeEventListener?.(videoEvents[i][0], videoEvents[i][1]);
    }
    attachedVideo = null;
    attachedPlayer = null;
    resetTimeTracking();
  }

  function attachVideo(video) {
    if (!video || attachedVideo === video) return;
    detachVideo();
    attachedVideo = video;
    attachedPlayer = getPrimaryPlayer(doc, win.location?.href);
    for (let i = 0; i < videoEvents.length; i++) {
      video.addEventListener(videoEvents[i][0], videoEvents[i][1]);
    }
    syncTimeUpdateListener();
  }

  function ensureVideoAttached(expectedVid, attempt = 0) {
    clearRetryTimer();
    if (activeVideoId !== expectedVid) return;
    const v = findActiveOrPrimaryVideo(doc, win.location?.href);
    if (v) {
      attachVideo(v);
      renderMarkers(v);
      onTimeCheck();
      return;
    }
    if (attempt === 0 && doc?.readyState === 'loading') {
      const retryOnReady = () => {
        if (activeVideoId === expectedVid && !attachedVideo) {
          ensureVideoAttached(expectedVid, 1);
        }
      };
      if (typeof ctx.onDomReady === 'function') {
        ctx.onDomReady(retryOnReady);
      } else if (typeof doc.addEventListener === 'function') {
        doc.addEventListener('DOMContentLoaded', retryOnReady, { once: true });
      }
      return;
    }
    if (attempt < 20) {
      retryTimer = natives.setTimeout(() => {
        retryTimer = null;
        ensureVideoAttached(expectedVid, attempt + 1);
      }, 250);
    }
  }

  function setCache(key, segments, ttlMs = SB_CACHE_TTL_MS) {
    setBounded(segmentCache, key, { segments, expiresAt: Date.now() + ttlMs }, 30);
  }

  function waitForDomContentLoaded() {
    if (!doc || doc.readyState !== 'loading' || typeof doc.addEventListener !== 'function') {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          natives.clearTimeout(timer);
          timer = null;
        }
        doc.removeEventListener?.('DOMContentLoaded', done);
        resolve();
      };
      doc.addEventListener('DOMContentLoaded', done, { once: true });
      timer = natives.setTimeout(done, 1200);
    });
  }

  function filterValidSegments(raw) {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (s) =>
          s &&
          Array.isArray(s.segment) &&
          s.segment.length >= 2 &&
          (!s.actionType || s.actionType === 'skip') &&
          Number.isFinite(s.segment[0]) &&
          Number.isFinite(s.segment[1]) &&
          s.segment[1] > s.segment[0] + 0.2
      )
      .sort((a, b) => a.segment[0] - b.segment[0]);
  }

  function requestSegmentsViaBridge(videoId, categories) {
    if (
      typeof win.CustomEvent !== 'function' ||
      typeof win.dispatchEvent !== 'function' ||
      typeof win.addEventListener !== 'function' ||
      typeof win.removeEventListener !== 'function'
    ) {
      return null;
    }

    const id = `sb_${++sbReqSeq}`;
    let acked = false;

    const onAck = (ev) => {
      if (ev && ev.detail !== undefined && ev.detail !== null) {
        try {
          const msg = typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail;
          if (msg && msg.id && msg.id !== id) return;
        } catch {
          return;
        }
      }
      acked = true;
    };

    let onRes = null;
    let timer = null;
    let resolvePromise = null;
    let settled = false;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        natives.clearTimeout(timer);
        timer = null;
      }
      if (onRes) {
        win.removeEventListener('yt-hyperopt:sb-res', onRes);
        onRes = null;
      }
      resolvePromise?.(payload);
    };

    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });

    onRes = (ev) => {
      let msg;
      try {
        msg = typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail;
      } catch {
        return;
      }
      if (!msg || msg.id !== id) return;
      const payload = msg.result && typeof msg.result === 'object' ? msg.result : msg;
      finish({
        ok: Boolean(payload.ok),
        segments: Array.isArray(payload.segments) ? payload.segments : [],
      });
    };

    win.addEventListener('yt-hyperopt:sb-ack', onAck);
    win.addEventListener('yt-hyperopt:sb-res', onRes);
    try {
      win.dispatchEvent(
        new win.CustomEvent('yt-hyperopt:sb-req', {
          detail: JSON.stringify({ id, videoId, categories }),
        })
      );
    } catch {
      acked = false;
    } finally {
      win.removeEventListener('yt-hyperopt:sb-ack', onAck);
    }

    if (!acked) {
      if (onRes) {
        win.removeEventListener('yt-hyperopt:sb-res', onRes);
        onRes = null;
      }
      return null;
    }

    if (!settled) {
      timer = natives.setTimeout(() => {
        finish({ ok: false, segments: [] });
      }, 4000);
    }

    return promise;
  }

  let cachedCatsRef = null;
  let cachedCatsKey = '';

  function getSortedCatsKey(catsArr) {
    if (catsArr === cachedCatsRef) return cachedCatsKey;
    cachedCatsRef = catsArr;
    cachedCatsKey = catsArr.slice().sort().join(',');
    return cachedCatsKey;
  }

  async function fetchSegments(videoId, isPrefetch = false) {
    if (!videoId || !config.enabled || !config.sponsorBlock) return [];
    const catsArr = Array.isArray(config.sponsorBlockCategories) ? config.sponsorBlockCategories : [];
    const cacheKey = `${videoId}:${getSortedCatsKey(catsArr)}`;
    const now = Date.now();
    const cached = segmentCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) return cached.segments;
      segmentCache.delete(cacheKey);
    }
    if (inFlight.has(cacheKey)) return inFlight.get(cacheKey);

    const p = (async () => {
      try {
        // Prefer MV3 extension bridge -> background.js cross-tab cache (no DOMContentLoaded delay)
        const bridgePromise = requestSegmentsViaBridge(videoId, catsArr);
        if (bridgePromise) {
          const res = await bridgePromise;
          if (!res || !res.ok) return [];
          const segments = filterValidSegments(res.segments);
          setCache(cacheKey, segments);
          return segments;
        }

        // Direct fallback (e.g., Node unit tests without extension bridge)
        if (!nativeFetch) return [];
        if (!isPrefetch && doc?.readyState === 'loading') {
          await waitForDomContentLoaded();
          if (!config.enabled || !config.sponsorBlock) return [];
        }
        const prefix = await computeHashPrefix(videoId, win.crypto?.subtle);
        if (!prefix) return [];
        const cats = encodeURIComponent(JSON.stringify(catsArr));
        const url = `https://sponsor.ajay.app/api/skipSegments/${prefix}?categories=${cats}`;
        const res = await nativeFetch(url, { priority: 'low' });
        if (res.status === 404) {
          setCache(cacheKey, []);
          return [];
        }
        if (!res.ok) {
          return [];
        }
        const json = await res.json();
        const match = Array.isArray(json) ? json.find((x) => x && x.videoID === videoId) : null;
        const segments = filterValidSegments(match && Array.isArray(match.segments) ? match.segments : []);
        setCache(cacheKey, segments);
        return segments;
      } catch {
        return [];
      } finally {
        inFlight.delete(cacheKey);
      }
    })();

    inFlight.set(cacheKey, p);
    return p;
  }

  async function onNavigate() {
    const href = win.location?.href;
    const vid = extractCurrentVideoId(href);
    if (!vid || !config.enabled || !config.sponsorBlock) {
      clearActiveUiAndTimers();
      activeVideoId = null;
      activeSegments = [];
      resetTimeTracking();
      detachVideo();
      return;
    }

    if (vid === activeVideoId && attachedVideo && attachedVideo.isConnected !== false) {
      if (isShortsHref(href)) {
        const activeShortVideo = findActiveOrPrimaryVideo(doc, href);
        if (activeShortVideo && activeShortVideo !== attachedVideo) {
          attachVideo(activeShortVideo);
          renderMarkers(activeShortVideo);
          onTimeCheck(true);
          return;
        }
      }
      if (activeSegments.length > 0) {
        if (!doc.getElementById?.('yt-hyperopt-sb-bar')) {
          renderMarkers(attachedVideo);
        }
        onTimeCheck(true);
      }
      return;
    }

    clearActiveUiAndTimers();

    if (vid !== activeVideoId) {
      activeVideoId = vid;
      activeSegments = [];
      userUnskipped = new Set();
      autoSkippedUUIDs = new Set();
      resetTimeTracking();
      syncTimeUpdateListener();
    }

    ensureVideoAttached(vid, 0);

    const segments = await fetchSegments(vid);
    if (!config.enabled || !config.sponsorBlock || activeVideoId !== vid) return;
    activeSegments = segments;
    resetTimeTracking();
    syncTimeUpdateListener();
    if (attachedVideo) {
      if (isVideoReadyForActiveId(attachedVideo)) {
        renderMarkers(attachedVideo);
        onTimeCheck();
      }
    }
  }

  onSharedEvent(win, 'yt-navigate-start', clearActiveUiAndTimers, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', onNavigate, { passive: true });
  onSharedEvent(win, 'yt-page-data-updated', onNavigate, { passive: true });
  onSharedEvent(win, 'popstate', onNavigate, { passive: true });
  if (extractCurrentVideoId(win.location?.href)) {
    onNavigate();
  }

  return {
    prefetchForVideo(videoId) {
      if (config.enabled && config.sponsorBlock && videoId) {
        fetchSegments(videoId, true);
      }
    },
    updateConfig(changedKeys) {
      if (!hasAnyKey(changedKeys, SB_CONFIG_KEYS)) return;
      if (!config.enabled || !config.sponsorBlock) {
        clearActiveUiAndTimers();
        activeVideoId = null;
        activeSegments = [];
        resetTimeTracking();
        detachVideo();
      } else {
        activeVideoId = null;
        onNavigate();
      }
    },
  };
}
