import { clearTimer, extractCurrentVideoId, findActiveOrPrimaryVideo, getPrimaryPlayer, hasAnyKey, isFn, isShortsHref, isStr, onSharedEvent, runWhenDomReady, setBounded } from './dom-helpers.js';
import { SB_CONFIG_KEYS, SB_CACHE_TTL_MS, SB_NEGATIVE_CACHE_TTL_MS, CATEGORY_META, dom2GetSbSortedMeta, findActiveSegment, SB_MAX_IN_FLIGHT, filterValidSegments, sbProbeNextSegmentAndTrigger } from './sponsorblock/segment-utils.js';
import { requestSegmentsViaBridge } from './sponsorblock/bridge.js';
import { sbFetchDirectSegments } from './sponsorblock-direct-fetch.js';
export * from './sponsorblock/segment-utils.js';

export function installSponsorBlock(ctx) {
  const { win, doc, config, stats, natives } = ctx;
  const nativeFetch = natives.fetch || (isFn(win.fetch) ? win.fetch.bind(win) : null);

  const segmentCache = new Map(); // videoId -> { segments, expiresAt }
  const inFlight = new Map();

  let activeVideoId = null;
  let activeSegments = [];
  let activeMaxEnds = [];
  let activeDrawOrder = [];
  let activeSegByUuid = new Map();
  let userUnskipped = new Set();
  let autoSkippedUUIDs = new Set();
  let attachedVideo = null;
  let attachedPlayer = null;
  let cachedProgressHost = null;
  let cachedProgressHref = '';
  let cachedPlayerMatchedVid = null;
  let cachedPlayerMatchedAt = 0;
  let cachedPlayerMatchedVal = true;
  let precisionTimer = null;
  let scheduledSegUUID = null;
  let scheduledRate = 1;
  let retryTimer = null;
  let videoWaitObserver = null;
  let markerRetryTimer = null;
  let toastTimer = null;
  let lastCheckedTime = -1;
  let nextTriggerTime = -Infinity;
  let timeupdateAttached = false;
  let lastRenderedBarKey = '';
  let renderedBarEl = null;
  let renderedMarkEls = [];
  let adHiddenBar = false;
  let domReadyPromise = null;

  function invalidatePlayerCaches() {
    cachedProgressHost = null;
    cachedProgressHref = '';
    cachedPlayerMatchedVid = null;
    cachedPlayerMatchedAt = 0;
  }

  function resetTimeTracking() {
    lastCheckedTime = -1;
    nextTriggerTime = -Infinity;
  }

  function setActiveSegments(segments) {
    activeSegments = segments;
    activeSegByUuid = new Map();
    const len = segments.length;
    if (len === 0) {
      activeMaxEnds = [];
      activeDrawOrder = [];
      return;
    }
    const meta = dom2GetSbSortedMeta(segments);
    activeDrawOrder = meta.drawOrder || segments;
    if (meta.sorted && meta.prefixMaxEnds) {
      activeMaxEnds = meta.prefixMaxEnds;
    } else {
      const maxEnds = new Array(len);
      let maxEnd = -Infinity;
      for (let i = 0; i < len; i++) {
        const end = segments[i]?.segment?.[1];
        if (typeof end === 'number' && end > maxEnd) maxEnd = end;
        maxEnds[i] = maxEnd;
      }
      activeMaxEnds = maxEnds;
    }
    for (let i = 0; i < len; i++) {
      const seg = segments[i];
      if (seg?.UUID) activeSegByUuid.set(seg.UUID, seg);
    }
    if (attachedVideo) syncTimeUpdateListener(true);
  }

  function probeNextSegmentAndTrigger(currentTime) {
    return sbProbeNextSegmentAndTrigger(activeSegments, activeMaxEnds, currentTime, userUnskipped, autoSkippedUUIDs);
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
    renderedMarkEls = [];
    lastRenderedBarKey = '';
  }

  function clearVideoWait() {
    retryTimer = clearTimer(natives, retryTimer);
    if (videoWaitObserver) { videoWaitObserver.disconnect(); videoWaitObserver = null; }
  }
  function clearActiveUiAndTimers() { clearPrecisionTimer(); clearVideoWait(); clearRenderedBar(true); adHiddenBar = false; clearToast(); }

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
    if (cachedProgressHost && cachedProgressHost.isConnected !== false && cachedProgressHref === href) {
      return cachedProgressHost;
    }
    const direct = player?.querySelector?.('.ytp-progress-bar') || player?.querySelector?.('.ytp-progress-list');
    const found = direct || (isShortsHref(href) ? null : (doc.querySelector?.('.ytp-progress-bar') || doc.querySelector?.('.ytp-progress-list') || null));
    if (found) { cachedProgressHost = found; cachedProgressHref = href || ''; }
    return found;
  }

  function isPlayerMatchedForActiveId(player) {
    if (!player) return true;
    if (player.isConnected === false) {
      invalidatePlayerCaches();
      return false;
    }
    const now = Date.now();
    if (cachedPlayerMatchedVid === activeVideoId && now - cachedPlayerMatchedAt < 500) {
      return cachedPlayerMatchedVal;
    }
    let matched = true;
    try {
      const loadedId = player.getVideoData?.()?.video_id;
      if (isStr(loadedId) && loadedId.length > 0 && activeVideoId && loadedId !== activeVideoId) matched = false;
    } catch {
      matched = false;
    }
    cachedPlayerMatchedVid = activeVideoId;
    cachedPlayerMatchedAt = now;
    cachedPlayerMatchedVal = matched;
    return matched;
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

    const drawOrder = activeDrawOrder.length === activeSegments.length ? activeDrawOrder : activeSegments;
    const canReuseBar =
      existingBar &&
      existingBar.isConnected !== false &&
      (!existingBar.parentElement || existingBar.parentElement === progressHost);

    const bar = canReuseBar ? existingBar : doc.createElement('div');
    if (!canReuseBar) {
      existingBar?.remove?.();
      bar.id = 'yt-hyperopt-sb-bar';
      bar.style.cssText =
        'position:absolute;inset:0;pointer-events:none;z-index:40;overflow:hidden;border-radius:2px;';
      renderedMarkEls = [];
    }

    // Diff marker DOM nodes in place instead of rebuilding the whole bar.
    const count = drawOrder.length;
    for (let i = 0; i < count; i++) {
      const seg = drawOrder[i];
      const rawStartPct = Math.max(0, Math.min(100, (seg.segment[0] / duration) * 100));
      const endPct = Math.max(rawStartPct, Math.min(100, (seg.segment[1] / duration) * 100));
      const widthPct = Math.max(0.3, Math.min(100, endPct - rawStartPct));
      const startPct = Math.max(0, Math.min(rawStartPct, 100 - widthPct));
      const css =
        `position:absolute;top:0;bottom:0;left:${startPct.toFixed(3)}%;width:${widthPct.toFixed(3)}%;` +
        `min-width:2px;background:${CATEGORY_META[seg.category]?.[0] || '#00d400'};opacity:0.92;`;

      let mark = renderedMarkEls[i];
      if (mark && mark.style) {
        if (mark.style.cssText !== css) mark.style.cssText = css;
      } else {
        mark = doc.createElement('div');
        mark.style.cssText = css;
        bar.appendChild(mark);
        renderedMarkEls[i] = mark;
      }
    }
    if (renderedMarkEls.length > count) {
      for (let i = count; i < renderedMarkEls.length; i++) {
        renderedMarkEls[i]?.remove?.();
      }
      renderedMarkEls.length = count;
    }

    if (!canReuseBar) progressHost.appendChild(bar);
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
      invalidatePlayerCaches();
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

  function schedulePrecisionFromProbe(video, soonestSeg, soonestDelta, force = false) {
    if (!config.enabled || !config.sponsorBlock || !video || video.paused || !soonestSeg || !isVideoReadyForActiveId(video)) {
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
        nextTriggerTime = probeNextSegmentAndTrigger(postTime).triggerTime;
      }
    }, ms);
  }

  function scheduleNextPrecisionSkip(video, force = false) {
    if (!config.enabled || !config.sponsorBlock || !video || video.paused || activeSegments.length === 0 || !isVideoReadyForActiveId(video)) {
      clearPrecisionTimer();
      return;
    }
    const probe = probeNextSegmentAndTrigger(video.currentTime);
    schedulePrecisionFromProbe(video, probe.soonestSeg, probe.soonestDelta, force);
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

    // Re-arm auto-skipped segments by iterating the tiny autoSkippedUUIDs Set.
    if (autoSkippedUUIDs.size > 0 && (t < lastCheckedTime - 0.5 || force)) {
      for (const uuid of autoSkippedUUIDs) {
        const seg = activeSegByUuid.get(uuid);
        if (!seg) continue;
        const start = seg.segment[0];
        if (
          t < start - 1.5 ||
          (start < 1.5 && t <= start + 0.25 && lastCheckedTime > start + 1.5)
        ) {
          autoSkippedUUIDs.delete(uuid);
        }
      }
    }

    const active = findActiveSegment(activeSegments, t, userUnskipped, autoSkippedUUIDs);
    if (active) {
      skipSegment(active, attachedVideo);
    }
    const postTime = attachedVideo.currentTime;
    lastCheckedTime = postTime;
    const probe = probeNextSegmentAndTrigger(postTime);
    nextTriggerTime = probe.triggerTime;
    schedulePrecisionFromProbe(attachedVideo, probe.soonestSeg, probe.soonestDelta, force);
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
    clearPrecisionTimer();
    clearVideoWait();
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
    invalidatePlayerCaches();
    resetTimeTracking();
  }

  function attachVideo(video) {
    if (!video || attachedVideo === video) return;
    detachVideo();
    attachedVideo = video;
    attachedPlayer = getPrimaryPlayer(doc, win.location?.href);
    invalidatePlayerCaches();
    for (let i = 0; i < videoEvents.length; i++) {
      video.addEventListener(videoEvents[i][0], videoEvents[i][1]);
    }
    syncTimeUpdateListener();
  }

  function ensureVideoAttached(expectedVid, attempt = 0) {
    clearVideoWait();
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
    } else if (typeof MutationObserver === 'function') {
      const observeRoot =
        getOrRefreshPlayer() ||
        doc.querySelector?.('#movie_player, #player-container, ytd-player, ytd-shorts');
      if (!observeRoot) return;
      const stopMo = () => { if (videoWaitObserver === mo) videoWaitObserver = null; mo.disconnect(); };
      const mo = new MutationObserver(() => {
        if (activeVideoId !== expectedVid || attachedVideo) { stopMo(); return; }
        const found = findActiveOrPrimaryVideo(doc, win.location?.href);
        if (!found) return;
        stopMo();
        attachVideo(found);
        syncMarkersAndCheck(found);
      });
      videoWaitObserver = mo;
      mo.observe(observeRoot, { childList: true, subtree: true });
      retryTimer = natives.setTimeout(() => { retryTimer = null; stopMo(); }, 10000);
    }
  }

  function setCache(key, segments, ttlMs = SB_CACHE_TTL_MS) {
    setBounded(segmentCache, key, { segments, expiresAt: Date.now() + ttlMs }, 15);
  }

  function waitForDomContentLoaded() {
    if (!doc || doc.readyState !== 'loading' || !isFn(doc.addEventListener)) return Promise.resolve();
    if (!domReadyPromise) {
      domReadyPromise = new Promise((resolve) => {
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
    return domReadyPromise;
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
    let cachedP = null;
    const catsArr = Array.isArray(config.sponsorBlockCategories) ? config.sponsorBlockCategories : [];
    const cacheKey = `${videoId}:${getSortedCatsKey(catsArr)}`;
    const now = Date.now();
    const cached = segmentCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) return cached.segments;
      segmentCache.delete(cacheKey);
    }
    cachedP = inFlight.get(cacheKey);
    if (cachedP) return cachedP;

    let p = null;
    p = (async () => {
      try {
        // Prefer MV3 extension bridge -> background.js cross-tab cache (no DOMContentLoaded delay)
        let bridgePromise = null;
        try {
          bridgePromise = requestSegmentsViaBridge(win, doc, natives, videoId, catsArr);
        } catch {
          bridgePromise = null;
        }
        if (bridgePromise) {
          const res = await bridgePromise;
          if (res && res.ok) {
            const segments = filterValidSegments(res.segments);
            setCache(cacheKey, segments, segments.length === 0 ? SB_NEGATIVE_CACHE_TTL_MS : SB_CACHE_TTL_MS);
            return segments;
          }
          // Fall through to direct fetch fallback when bridge reports { ok: false }.
        }

        // Direct fallback (e.g., Node unit tests without extension bridge)
        if (!nativeFetch) {
          setCache(cacheKey, [], SB_NEGATIVE_CACHE_TTL_MS);
          return [];
        }
        if (!isPrefetch && doc?.readyState === 'loading') {
          await waitForDomContentLoaded();
          if (!config.enabled || !config.sponsorBlock) return [];
        }
        const result = await sbFetchDirectSegments({ videoId, catsArr, nativeFetch, win, natives });
        if (result.status === 'notFound' || result.status === 'failed') {
          setCache(cacheKey, [], SB_NEGATIVE_CACHE_TTL_MS);
          return [];
        }
        setCache(cacheKey, result.segments);
        return result.segments;
      } catch {
        setCache(cacheKey, [], SB_NEGATIVE_CACHE_TTL_MS);
        return [];
      } finally {
        if (inFlight.get(cacheKey) === p) inFlight.delete(cacheKey);
      }
    })();

    if (inFlight.size >= SB_MAX_IN_FLIGHT) {
      const oldestKey = inFlight.keys().next().value;
      if (oldestKey !== undefined) inFlight.delete(oldestKey);
    }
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
    activeVideoId = null;
    lastNavHandledVid = null;
    lastNavHandledAt = 0;
    invalidatePlayerCaches();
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
