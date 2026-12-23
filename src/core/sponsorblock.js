import { clearTimer, dispatchJsonEvent, extractCurrentVideoId, findActiveOrPrimaryVideo, getPrimaryPlayer, hasAnyKey, isFn, isObj, isShortsHref, isStr, onSharedEvent, runWhenDomReady, setBounded } from './dom-helpers.js';

const SB_CONFIG_KEYS = new Set(['enabled', 'sponsorBlock', 'sponsorBlockCategories']);
const SB_CACHE_TTL_MS = 600_000;

const CATEGORY_META = {
  sponsor: ['#00d400', 'Sponsor'],
  selfpromo: ['#ffff00', 'Auto-promo'],
  interaction: ['#cc00ff', 'Rappel abo/like'],
  intro: ['#00ffff', 'Intro'],
  outro: ['#0202ed', 'Outro'],
  music_offtopic: ['#ff9900', 'Hors-sujet'],
  preview: ['#008fd6', 'Aperçu'],
  filler: ['#7300ff', 'Remplissage'],
};

const TEXT_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;

export async function computeHashPrefix(videoId, subtle) {
  if (!videoId || !subtle || !isFn(subtle.digest) || !TEXT_ENCODER) return null;
  const bytes = TEXT_ENCODER.encode(String(videoId));
  const buf = await subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < 2 && i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

const dom2SbSortedMeta = new WeakMap();

function dom2GetSbSortedMeta(segments) {
  const len = segments.length;
  let meta = dom2SbSortedMeta.get(segments);
  if (meta && meta.len === len) return meta;
  let sorted = true;
  let prevStart = -Infinity;
  let maxDur = 0;
  for (let i = 0; i < len; i++) {
    const seg = segments[i];
    const bounds = seg && seg.segment;
    if (!Array.isArray(bounds)) {
      sorted = false;
      break;
    }
    const start = bounds[0];
    const end = bounds[1];
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < prevStart) {
      sorted = false;
      break;
    }
    prevStart = start;
    const dur = end - start;
    if (dur > maxDur) maxDur = dur;
  }
  meta = { len, sorted, maxDur };
  dom2SbSortedMeta.set(segments, meta);
  return meta;
}

export function findActiveSegment(segments, currentTime, skippedSet, extraSkipped = null) {
  if (!Array.isArray(segments) || !Number.isFinite(currentTime)) return null;
  const len = segments.length;
  if (len === 0) return null;

  if (len >= 8) {
    const meta = dom2GetSbSortedMeta(segments);
    if (meta.sorted) {
      // Binary search for rightmost segment with start <= currentTime
      let lo = 0;
      let hi = len - 1;
      let right = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (segments[mid].segment[0] <= currentTime) {
          right = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (right === -1) return null;
      // Walk back only while a segment could still reach currentTime (exact linear-scan order)
      const minStart = currentTime - meta.maxDur;
      let left = right;
      while (left > 0 && segments[left - 1].segment[0] >= minStart) {
        left--;
      }
      for (let i = left; i <= right; i++) {
        const seg = segments[i];
        const bounds = seg.segment;
        if (currentTime < bounds[1] - 0.15) {
          const uuid = seg.UUID;
          if (!uuid || ((!skippedSet || !skippedSet.has(uuid)) && (!extraSkipped || !extraSkipped.has(uuid)))) {
            return seg;
          }
        }
      }
      return null;
    }
  }

  for (let i = 0; i < len; i++) {
    const seg = segments[i];
    if (!seg || !Array.isArray(seg.segment)) continue;
    const uuid = seg.UUID;
    if (uuid && ((skippedSet && skippedSet.has(uuid)) || (extraSkipped && extraSkipped.has(uuid)))) continue;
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
  const nativeFetch = natives.fetch || (isFn(win.fetch) ? win.fetch.bind(win) : null);

  const segmentCache = new Map(); // videoId -> { segments, expiresAt }
  const inFlight = new Map();

  let activeVideoId = null;
  let activeSegments = [];
  let activeMaxEnds = [];
  let userUnskipped = new Set();
  let autoSkippedUUIDs = new Set();
  let attachedVideo = null;
  let attachedPlayer = null;
  let precisionTimer = null;
  let scheduledSegUUID = null;
  let scheduledRate = 1;
  let retryTimer = null;
  let markerRetryTimer = null;
  let toastTimer = null;
  let sbReqSeq = 0;
  let lastCheckedTime = -1;
  let nextTriggerTime = -Infinity;
  let timeupdateAttached = false;
  let lastRenderedBarKey = '';
  let renderedBarEl = null;
  let adHiddenBar = false;

  function resetTimeTracking() {
    lastCheckedTime = -1;
    nextTriggerTime = -Infinity;
  }

  function setActiveSegments(segments) {
    activeSegments = segments;
    const len = segments.length;
    if (len === 0) {
      activeMaxEnds = [];
      return;
    }
    const maxEnds = new Array(len);
    let maxEnd = -Infinity;
    for (let i = 0; i < len; i++) {
      const end = segments[i]?.segment?.[1];
      if (typeof end === 'number' && end > maxEnd) maxEnd = end;
      maxEnds[i] = maxEnd;
    }
    activeMaxEnds = maxEnds;
    if (attachedVideo) syncTimeUpdateListener(true);
  }

  function computeNextTriggerTime(currentTime) {
    const len = activeSegments.length;
    if (len === 0) return Infinity;
    const threshold = currentTime + 0.15;
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (activeMaxEnds[mid] > threshold) hi = mid;
      else lo = mid + 1;
    }
    for (let i = lo; i < len; i++) {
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
    precisionTimer = clearTimer(natives, precisionTimer);
    scheduledSegUUID = null;
  }

  function clearToast() {
    toastTimer = clearTimer(natives, toastTimer);
    doc.getElementById?.('yt-hyperopt-sb-toast')?.remove();
  }

  function clearRenderedBar(forceQuery = false) {
    markerRetryTimer = clearTimer(natives, markerRetryTimer);
    if (renderedBarEl) {
      renderedBarEl.remove?.();
      renderedBarEl = null;
    } else if (forceQuery || lastRenderedBarKey) {
      doc.getElementById?.('yt-hyperopt-sb-bar')?.remove();
    }
    lastRenderedBarKey = '';
  }

  function clearActiveUiAndTimers() {
    clearPrecisionTimer();
    retryTimer = clearTimer(natives, retryTimer);
    clearRenderedBar(true);
    adHiddenBar = false;
    clearToast();
  }

  function showUndoToast(seg, video) {
    clearToast();
    const player = getOrRefreshPlayer();
    if (!player) return;

    const toast = doc.createElement('div');
    toast.id = 'yt-hyperopt-sb-toast';
    toast.style.cssText =
      'position:absolute;bottom:64px;right:16px;z-index:2000;display:flex;align-items:center;gap:10px;' +
      'padding:8px 12px;border-radius:8px;background:rgba(20,20,24,0.92);color:#fff;' +
      'border:1px solid rgba(255,255,255,0.16);font:12px/1.3 system-ui,sans-serif;';

    const dur = Math.max(1, Math.round(seg.segment[1] - seg.segment[0]));
    const label = CATEGORY_META[seg.category]?.[1] || 'Segment';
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

  function getMarkerDuration(video, player) {
    if (video && Number.isFinite(video.duration) && video.duration > 0) return video.duration;
    try {
      const d = player?.getDuration?.();
      if (Number.isFinite(d) && d > 0) return d;
    } catch {}
    return 0;
  }

  function findProgressBarHost(player, href) {
    const direct = player?.querySelector?.('.ytp-progress-bar') || player?.querySelector?.('.ytp-progress-list');
    if (direct) return direct;
    if (isShortsHref(href)) return null;
    return doc.querySelector?.('.ytp-progress-bar') || doc.querySelector?.('.ytp-progress-list') || null;
  }

  function isPlayerMatchedForActiveId(player) {
    if (!player || player.isConnected === false) return false;
    try {
      const loadedId = player.getVideoData?.()?.video_id;
      if (isStr(loadedId) && loadedId.length > 0 && activeVideoId && loadedId !== activeVideoId) return false;
    } catch {
      return false;
    }
    return true;
  }

  function renderMarkers(video) {
    markerRetryTimer = clearTimer(natives, markerRetryTimer);
    if (!config.enabled || !config.sponsorBlock || !video || activeSegments.length === 0) {
      if (renderedBarEl || lastRenderedBarKey) clearRenderedBar();
      adHiddenBar = false;
      return false;
    }
    if (isAdShowing()) {
      if (renderedBarEl || lastRenderedBarKey) clearRenderedBar();
      adHiddenBar = true;
      return false;
    }

    const player = getOrRefreshPlayer();
    if (!isPlayerMatchedForActiveId(player)) return false;

    const duration = getMarkerDuration(video, player);
    if (!(duration > 0)) return false;

    const href = win.location?.href;
    const progressHost = findProgressBarHost(player, href);
    if (!progressHost) return false;

    const barKey = `${activeVideoId || ''}:${Math.round(duration)}:${activeSegments.length}`;
    const existingBar =
      (renderedBarEl && renderedBarEl.isConnected !== false ? renderedBarEl : null) ||
      doc.getElementById?.('yt-hyperopt-sb-bar');
    if (
      existingBar &&
      existingBar.isConnected !== false &&
      lastRenderedBarKey === barKey &&
      (!existingBar.parentElement || existingBar.parentElement === progressHost)
    ) {
      renderedBarEl = existingBar;
      return true;
    }
    existingBar?.remove?.();
    renderedBarEl = null;
    lastRenderedBarKey = '';

    const bar = doc.createElement('div');
    bar.id = 'yt-hyperopt-sb-bar';
    bar.style.cssText =
      'position:absolute;inset:0;pointer-events:none;z-index:40;overflow:hidden;border-radius:2px;';

    const drawOrder =
      activeSegments.length > 1
        ? activeSegments.slice().sort((a, b) => (b.segment[1] - b.segment[0]) - (a.segment[1] - a.segment[0]))
        : activeSegments;

    for (let i = 0; i < drawOrder.length; i++) {
      const seg = drawOrder[i];
      const rawStartPct = Math.max(0, Math.min(100, (seg.segment[0] / duration) * 100));
      const endPct = Math.max(rawStartPct, Math.min(100, (seg.segment[1] / duration) * 100));
      const widthPct = Math.max(0.3, Math.min(100, endPct - rawStartPct));
      const startPct = Math.max(0, Math.min(rawStartPct, 100 - widthPct));

      const mark = doc.createElement('div');
      mark.style.cssText =
        `position:absolute;top:0;bottom:0;left:${startPct.toFixed(3)}%;width:${widthPct.toFixed(3)}%;` +
        `min-width:2px;background:${CATEGORY_META[seg.category]?.[0] || '#00d400'};opacity:0.92;`;
      bar.appendChild(mark);
    }

    progressHost.appendChild(bar);
    renderedBarEl = bar;
    adHiddenBar = false;
    lastRenderedBarKey = barKey;
    return true;
  }

  function scheduleMarkerRetry(expectedVid, attempt = 0) {
    markerRetryTimer = clearTimer(natives, markerRetryTimer);
    if (attempt >= 12 || activeVideoId !== expectedVid || !config.enabled || !config.sponsorBlock || activeSegments.length === 0) return;
    markerRetryTimer = natives.setTimeout(() => {
      markerRetryTimer = null;
      if (activeVideoId !== expectedVid || !config.enabled || !config.sponsorBlock || activeSegments.length === 0) return;
      const v = findActiveOrPrimaryVideo(doc, win.location?.href);
      if (v) {
        if (v !== attachedVideo) attachVideo(v);
        if (renderMarkers(v)) return;
      }
      scheduleMarkerRetry(expectedVid, attempt + 1);
    }, attempt < 2 ? 250 : attempt < 5 ? 500 : 1000);
  }

  function isSkipped(seg) {
    if (!seg || !seg.UUID) return false;
    return userUnskipped.has(seg.UUID) || autoSkippedUUIDs.has(seg.UUID);
  }

  function isVideoReadyForActiveId(video) {
    if (!video) return false;
    if (typeof video.readyState === 'number' && video.readyState < 1) return false;
    return isPlayerMatchedForActiveId(getOrRefreshPlayer());
  }

  function getOrRefreshPlayer() {
    if (!attachedPlayer || attachedPlayer.isConnected === false) {
      attachedPlayer = getPrimaryPlayer(doc, win.location?.href);
    }
    return attachedPlayer;
  }

  function isAdShowing() {
    return Boolean(getOrRefreshPlayer()?.classList?.contains?.('ad-showing'));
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
    // Binary-search sorted activeSegments for the first segment starting after nowTime
    let lo = 0;
    let hi = activeSegments.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (activeSegments[mid].segment[0] <= nowTime) lo = mid + 1;
      else hi = mid;
    }
    let soonestSeg = null;
    let soonestDelta = Infinity;
    for (let i = lo; i < activeSegments.length; i++) {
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
      if (!config.enabled || !config.sponsorBlock || video !== attachedVideo || video.isConnected === false || video.paused) return;
      if (isAdShowing()) return;
      const active = findActiveSegment(activeSegments, video.currentTime, userUnskipped, autoSkippedUUIDs);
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
    const barNeedsRestore = adHiddenBar || Boolean(renderedBarEl && renderedBarEl.isConnected === false);
    if (!force && !barNeedsRestore && t >= lastCheckedTime && t < nextTriggerTime) {
      lastCheckedTime = t;
      if (nextTriggerTime === Infinity && !isAdShowing()) {
        syncTimeUpdateListener(false);
      }
      return;
    }
    if (!isVideoReadyForActiveId(attachedVideo)) return;
    if (isAdShowing()) {
      clearPrecisionTimer();
      if (renderedBarEl || lastRenderedBarKey) {
        clearRenderedBar();
        adHiddenBar = true;
      }
      lastCheckedTime = t;
      return;
    }
    if (barNeedsRestore) renderMarkers(attachedVideo);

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

    const active = findActiveSegment(activeSegments, t, userUnskipped, autoSkippedUUIDs);
    if (active) {
      skipSegment(active, attachedVideo);
    }
    const postTime = attachedVideo.currentTime;
    lastCheckedTime = postTime;
    nextTriggerTime = computeNextTriggerTime(postTime);
    scheduleNextPrecisionSkip(attachedVideo, force);
    if (nextTriggerTime === Infinity && !barNeedsRestore && !isAdShowing()) {
      syncTimeUpdateListener(false);
    } else if (!timeupdateAttached) {
      syncTimeUpdateListener(true);
    }
  }

  function onEnded() {
    clearPrecisionTimer();
    autoSkippedUUIDs.clear();
    resetTimeTracking();
    syncTimeUpdateListener(true);
  }

  function onSeeking() {
    syncTimeUpdateListener(true);
    onTimeCheck(true);
  }

  function onPlaying() {
    if (attachedVideo && activeSegments.length > 0 && (!renderedBarEl || renderedBarEl.isConnected === false)) {
      renderMarkers(attachedVideo);
    }
    syncTimeUpdateListener(true);
    onTimeCheck(true);
  }

  function onRateChange() {
    if (attachedVideo && !isAdShowing()) scheduleNextPrecisionSkip(attachedVideo, true);
  }

  function syncMarkersAndCheck(video, force = false) {
    renderMarkers(video);
    onTimeCheck(force);
  }

  function onMetadataOrDuration() {
    if (attachedVideo) {
      syncTimeUpdateListener(true);
      syncMarkersAndCheck(attachedVideo, true);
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

  function syncTimeUpdateListener(forceState) {
    if (!attachedVideo) {
      timeupdateAttached = false;
      return;
    }
    const baseAllowed = config.enabled && config.sponsorBlock && activeSegments.length > 0;
    const shouldAttach = forceState === false ? false : baseAllowed;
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
    retryTimer = clearTimer(natives, retryTimer);
    if (activeVideoId !== expectedVid) return;
    const v = findActiveOrPrimaryVideo(doc, win.location?.href);
    if (v) {
      attachVideo(v);
      syncMarkersAndCheck(v);
      return;
    }
    if (attempt === 0 && doc?.readyState === 'loading') {
      runWhenDomReady(ctx, () => {
        if (activeVideoId === expectedVid && !attachedVideo) {
          ensureVideoAttached(expectedVid, 1);
        }
      });
      return;
    }
    if (attempt < 5) {
      retryTimer = natives.setTimeout(() => {
        retryTimer = null;
        ensureVideoAttached(expectedVid, attempt + 1);
      }, attempt < 2 ? 200 : 400);
    } else if (typeof MutationObserver === 'function' && doc?.body) {
      const mo = new MutationObserver(() => {
        if (activeVideoId !== expectedVid || attachedVideo) {
          mo.disconnect();
          return;
        }
        const found = findActiveOrPrimaryVideo(doc, win.location?.href);
        if (found) {
          mo.disconnect();
          attachVideo(found);
          syncMarkersAndCheck(found);
        }
      });
      mo.observe(doc.body, { childList: true, subtree: true });
      retryTimer = natives.setTimeout(() => {
        retryTimer = null;
        mo.disconnect();
      }, 10000);
    }
  }

  const SB_NEGATIVE_CACHE_TTL_MS = 45000;

  function setCache(key, segments, ttlMs = SB_CACHE_TTL_MS) {
    setBounded(segmentCache, key, { segments, expiresAt: Date.now() + ttlMs }, 15);
  }

  function waitForDomContentLoaded() {
    if (!doc || doc.readyState !== 'loading' || !isFn(doc.addEventListener)) return Promise.resolve();
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        if (timer === false) return;
        clearTimer(natives, timer);
        timer = false;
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
    if (!isFn(win.CustomEvent) || !isFn(win.dispatchEvent) || !isFn(win.addEventListener) || !isFn(win.removeEventListener)) {
      return null;
    }

    const id = `sb_${++sbReqSeq}`;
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
      win.removeEventListener('yt-hyperopt:sb-res', onRes);
      resolvePromise?.(payload);
    };

    const onRes = (ev) => {
      let msg;
      try { msg = parseDetail(ev.detail); } catch { return; }
      if (!msg || msg.id !== id) return;
      const payload = isObj(msg.result) ? msg.result : msg;
      finish({ ok: Boolean(payload.ok), segments: Array.isArray(payload.segments) ? payload.segments : [] });
    };

    const promise = new Promise((resolve) => { resolvePromise = resolve; });
    win.addEventListener('yt-hyperopt:sb-ack', onAck);
    win.addEventListener('yt-hyperopt:sb-res', onRes);
    if (!dispatchJsonEvent(win, 'yt-hyperopt:sb-req', { id, videoId, categories })) acked = false;
    win.removeEventListener('yt-hyperopt:sb-ack', onAck);

    if (!acked) {
      win.removeEventListener('yt-hyperopt:sb-res', onRes);
      return null;
    }
    if (!settled) timer = natives.setTimeout(() => finish({ ok: false, segments: [] }), 4000);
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
          setCache(cacheKey, segments, segments.length === 0 ? SB_NEGATIVE_CACHE_TTL_MS : SB_CACHE_TTL_MS);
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
          setCache(cacheKey, [], SB_NEGATIVE_CACHE_TTL_MS);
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

  let lastNavHandledVid = null;
  let lastNavHandledAt = 0;

  function resetActivePlayback() {
    clearActiveUiAndTimers();
    activeVideoId = null;
    setActiveSegments([]);
    lastNavHandledVid = null;
    lastNavHandledAt = 0;
    resetTimeTracking();
    detachVideo();
  }

  async function onNavigate() {
    const href = win.location?.href;
    const vid = extractCurrentVideoId(href);
    if (!vid || !config.enabled || !config.sponsorBlock) {
      resetActivePlayback();
      return;
    }

    if (vid === activeVideoId && attachedVideo && attachedVideo.isConnected !== false) {
      if (isShortsHref(href)) {
        const activeShortVideo = findActiveOrPrimaryVideo(doc, href);
        if (activeShortVideo && activeShortVideo !== attachedVideo) {
          attachVideo(activeShortVideo);
          syncMarkersAndCheck(activeShortVideo, true);
          lastNavHandledVid = vid;
          lastNavHandledAt = Date.now();
          return;
        }
      }
      const now = Date.now();
      const hasBar = activeSegments.length === 0 || Boolean(doc.getElementById?.('yt-hyperopt-sb-bar'));
      if (lastNavHandledVid === vid && now - lastNavHandledAt < 500 && hasBar) {
        return;
      }
      lastNavHandledVid = vid;
      lastNavHandledAt = now;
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
      setActiveSegments([]);
      userUnskipped = new Set();
      autoSkippedUUIDs = new Set();
      resetTimeTracking();
      syncTimeUpdateListener();
    }

    lastNavHandledVid = vid;
    lastNavHandledAt = Date.now();
    ensureVideoAttached(vid, 0);

    const segments = await fetchSegments(vid);
    if (!config.enabled || !config.sponsorBlock || activeVideoId !== vid) return;
    if (attachedVideo && attachedVideo.isConnected === false) {
      detachVideo();
      ensureVideoAttached(vid, 0);
    }
    setActiveSegments(segments);
    lastNavHandledVid = vid;
    lastNavHandledAt = Date.now();
    resetTimeTracking();
    syncTimeUpdateListener();
    if (attachedVideo) {
      if (!renderMarkers(attachedVideo) && segments.length > 0) {
        scheduleMarkerRetry(vid, 0);
      }
      if (isVideoReadyForActiveId(attachedVideo)) {
        onTimeCheck(false);
      }
    } else if (segments.length > 0) {
      scheduleMarkerRetry(vid, 0);
    }
  }

  onSharedEvent(win, 'yt-navigate-start', () => {
    lastNavHandledVid = null;
    lastNavHandledAt = 0;
    clearActiveUiAndTimers();
  }, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', onNavigate, { passive: true });
  onSharedEvent(win, 'yt-page-data-updated', onNavigate, { passive: true });
  onSharedEvent(win, 'popstate', onNavigate, { passive: true });
  if (extractCurrentVideoId(win.location?.href)) {
    onNavigate();
  }

  return {
    prefetchForVideo(videoId) {
      if (
        config.enabled &&
        config.sponsorBlock &&
        videoId &&
        videoId === extractCurrentVideoId(win.location?.href)
      ) {
        fetchSegments(videoId, true);
      }
    },
    updateConfig(changedKeys) {
      if (!hasAnyKey(changedKeys, SB_CONFIG_KEYS)) return;
      if (!config.enabled || !config.sponsorBlock) {
        resetActivePlayback();
      } else {
        activeVideoId = null;
        onNavigate();
      }
    },
  };
}
