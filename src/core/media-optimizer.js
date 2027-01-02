import { attachFullscreenListeners, bumpDeadline, clearTimer, findActiveOrPrimaryVideo, findPlayingVideo, getPrimaryPlayer, isFn, isStr, onSharedEvent, readJsonStorage, runWhenDomReady, writeJsonStorage } from './dom-helpers.js';

const MO_RE_AV1 = /av0?1/i;
const MO_RE_AV1_VP = /av0?1|vp0?[89]/i;

function getSafeLocalStorage(win) {
  try {
    return win.localStorage || null;
  } catch {
    return null;
  }
}

export function installMediaOptimizer(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  const trackedBuffers = new Set(); // holds { ref: WeakRef<SourceBuffer>, msRef: WeakRef<MediaSource> }
  const errorCounts = new WeakMap();
  const msBlobUrls = new WeakMap();
  let fullscreenPauseUntil = 0;
  let seekCooldownUntil = 0;
  let trimTimer = null;
  let hiddenTrimTimer = null;
  let activeVideo = null;
  let lastTrimVideo = null;
  let lastTrimVideoSrc = '';
  let lastTrimCurrentTime = -1;
  let lastMaxFreedSec = 0;

  function getCachedPlayingVideo() {
    if (activeVideo && activeVideo.isConnected !== false && !activeVideo.paused && !activeVideo.ended) {
      return activeVideo;
    }
    activeVideo = null;
    const found = findPlayingVideo(doc);
    if (found) activeVideo = found;
    return found;
  }

  function resetTrimGate() {
    lastTrimVideo = null;
    lastTrimVideoSrc = '';
    lastTrimCurrentTime = -1;
    lastMaxFreedSec = 0;
  }

  function hasTrimmableBufferCandidate(safeBackMargin, minFreedSec) {
    for (const item of trackedBuffers) {
      const sb = item.ref.deref();
      const ms = item.msRef.deref();
      if (!sb || isBufferDetached(sb, ms) || sb.updating) continue;
      if ((errorCounts.get(sb) || 0) >= 3) continue;
      if (ms && ms.readyState && ms.readyState !== 'open') continue;
      try {
        const buffered = sb.buffered;
        const bLen = buffered ? buffered.length : 0;
        if (bLen > 0 && buffered.end(bLen - 1) - buffered.start(0) >= safeBackMargin + minFreedSec) {
          return true;
        }
      } catch {}
    }
    return false;
  }

  function isBufferDetached(sb, ms) {
    if (!sb) return true;
    if (!ms) return false;
    if (ms.readyState === 'closed') return true;
    try {
      const list = ms.sourceBuffers;
      if (list && typeof list.length === 'number' && !Array.prototype.includes.call(list, sb)) return true;
    } catch {}
    return false;
  }

  function stopTrimTimer() {
    if (trimTimer !== null) {
      natives.clearInterval?.call(win, trimTimer);
      trimTimer = null;
    }
    hiddenTrimTimer = clearTimer(natives, hiddenTrimTimer, win);
  }

  function ensureTrimTimer() {
    if (trimTimer !== null || doc.hidden) return;
    if (!config.enabled || !config.trimMediaBuffer || trackedBuffers.size === 0) return;
    trimTimer = natives.setInterval.call(win, trimPastBuffers, 30000);
  }

  function pruneDeadBuffers() {
    for (const item of trackedBuffers) {
      const sb = item.ref.deref();
      const ms = item.msRef.deref();
      if (isBufferDetached(sb, ms)) {
        trackedBuffers.delete(item);
      }
    }
    if (trackedBuffers.size === 0) {
      stopTrimTimer();
    }
  }

  const pauseForFullscreen = (ms) => { fullscreenPauseUntil = bumpDeadline(fullscreenPauseUntil, ms); };
  attachFullscreenListeners(doc, config, pauseForFullscreen, pauseForFullscreen);

  let autoBlockAv1 = false;
  let hwAv1Cached = false;
  const uaSig = String(win.navigator?.userAgent || '').slice(0, 80);
  if (config.enabled && config.codecPolicy === 'auto') {
    const parsedAv1 = readJsonStorage(getSafeLocalStorage(win), 'ytho:hw_av1_v2');
    if (parsedAv1 && parsedAv1.ua === uaSig && Date.now() - (parsedAv1.ts || 0) < 7 * 86_400_000) {
      hwAv1Cached = true;
      if (parsedAv1.status === 'sw_only') autoBlockAv1 = true;
    }
    if (!hwAv1Cached) {
      try {
        const rawSs = win.sessionStorage?.getItem?.('ytho:hw_av1_v1');
        if (rawSs != null) {
          hwAv1Cached = true;
          if (rawSs === 'sw_only') autoBlockAv1 = true;
        }
      } catch {}
    }
  }

  function isCodecAllowed(mime) {
    if (!config.enabled || (config.codecPolicy === 'auto' && !autoBlockAv1) || !isStr(mime)) return true;
    if (config.codecPolicy === 'auto' || config.codecPolicy === 'blockAV1') return !MO_RE_AV1.test(mime);
    if (config.codecPolicy === 'forceH264') return !MO_RE_AV1_VP.test(mime);
    return true;
  }

  let codecWrappersInstalled = false;

  function ensureCodecWrappers() {
    if (codecWrappersInstalled || !config.enabled) {
      return;
    }
    if (config.codecPolicy === 'auto' && !autoBlockAv1 && !isFn(win.navigator?.mediaCapabilities?.decodingInfo)) {
      return;
    }
    codecWrappersInstalled = true;

    const mc = win.navigator?.mediaCapabilities;
    if (mc && isFn(mc.decodingInfo)) {
      const nativeDecodingInfo = mc.decodingInfo.bind(mc);
      if (config.codecPolicy === 'auto' && !autoBlockAv1 && !hwAv1Cached) {
        try {
          const probeCodec = (contentType) =>
            nativeDecodingInfo({
              type: 'media-source',
              video: { contentType, width: 1920, height: 1080, bitrate: 4000000, framerate: 60 },
            }).catch(() => null);
          Promise.all([
            probeCodec('video/mp4; codecs="av01.0.08M.08"'),
            probeCodec('video/webm; codecs="vp09.00.41.08"'),
          ]).then(([av1, vp9]) => {
            const swOnly = Boolean(av1 && av1.powerEfficient === false && vp9 && vp9.supported && vp9.powerEfficient);
            if (swOnly) autoBlockAv1 = true;
            hwAv1Cached = true;
            const status = swOnly ? 'sw_only' : 'hw';
            writeJsonStorage(getSafeLocalStorage(win), 'ytho:hw_av1_v2', { status, ua: uaSig, ts: Date.now() });
            try {
              win.sessionStorage?.setItem?.('ytho:hw_av1_v1', status);
            } catch {}
          });
        } catch {}
      }
      mc.decodingInfo = function hyperDecodingInfo(mediaCfg) {
        const ct = mediaCfg?.video?.contentType;
        if (ct && !isCodecAllowed(ct)) {
          return Promise.resolve({ supported: false, smooth: false, powerEfficient: false });
        }
        return nativeDecodingInfo(mediaCfg);
      };
    }

    if (win.MediaSource && isFn(win.MediaSource.isTypeSupported)) {
      const nativeIsTypeSupported = win.MediaSource.isTypeSupported;
      win.MediaSource.isTypeSupported = function hyperIsTypeSupported(mime) {
        if (!isCodecAllowed(mime)) return false;
        return nativeIsTypeSupported.call(this, mime);
      };
    }

    if (win.HTMLMediaElement && win.HTMLMediaElement.prototype) {
      const mediaProto = win.HTMLMediaElement.prototype;
      const nativeCanPlayType = mediaProto.canPlayType;
      if (isFn(nativeCanPlayType)) {
        mediaProto.canPlayType = function hyperCanPlayType(mime) {
          if (!isCodecAllowed(mime)) return '';
          return nativeCanPlayType.call(this, mime);
        };
      }
    }
  }

  ensureCodecWrappers();

  if (win.URL && isFn(win.URL.createObjectURL) && win.MediaSource) {
    const nativeCreateObjectURL = win.URL.createObjectURL;
    win.URL.createObjectURL = function hyperCreateObjectURL(obj) {
      const url = nativeCreateObjectURL.apply(this, arguments);
      if (isStr(url) && obj && obj instanceof win.MediaSource) {
        msBlobUrls.set(obj, url);
      }
      return url;
    };
  }

  if (win.MediaSource && win.MediaSource.prototype && isFn(win.WeakRef)) {
    const msProto = win.MediaSource.prototype;
    const nativeAddSourceBuffer = msProto.addSourceBuffer;
    if (isFn(nativeAddSourceBuffer)) {
      msProto.addSourceBuffer = function hyperAddSourceBuffer() {
        const sb = nativeAddSourceBuffer.apply(this, arguments);
        if (sb && config.enabled && config.trimMediaBuffer) {
          if (trackedBuffers.size > 8) {
            pruneDeadBuffers();
          }
          trackedBuffers.add({ ref: new win.WeakRef(sb), msRef: new win.WeakRef(this) });
          ensureTrimTimer();
        }
        return sb;
      };
    }
  }

  function trimPastBuffers(allowPausedHidden = false, force = false) {
    if (!config.enabled || !config.trimMediaBuffer) {
      stopTrimTimer();
      return;
    }
    if ((win.location?.pathname || '').startsWith('/shorts/')) return;
    const now = Date.now();
    if (now < fullscreenPauseUntil || now < seekCooldownUntil) return;
    if (trackedBuffers.size === 0) {
      stopTrimTimer();
      return;
    }

    const player = getPrimaryPlayer(doc, win.location?.href);
    if (player?.classList?.contains?.('ad-showing')) return;

    let video = getCachedPlayingVideo();
    const minReadyState = video ? 4 : 2;
    if (!video && allowPausedHidden && doc.hidden) {
      video = findActiveOrPrimaryVideo(doc, win.location?.href);
    }
    if (!video) {
      stopTrimTimer();
      return;
    }
    if (video.seeking || video.readyState < minReadyState || (video.duration !== Infinity && (!Number.isFinite(video.duration) || video.duration <= 0))) return;

    const currentTime = video.currentTime;
    const safeBackMargin = Math.max(config.keepPastBufferSeconds || 25, 10);
    const safeCutoff = currentTime - safeBackMargin;
    if (safeCutoff <= 0) return;
    const videoSrc = video.currentSrc || video.src || '';
    const videoSrcObject = video.srcObject || null;
    if (video === lastTrimVideo && videoSrc !== lastTrimVideoSrc) {
      resetTrimGate();
    }
    const minFreedSec = allowPausedHidden && doc.hidden ? 10 : 60;
    if (!force && !allowPausedHidden && video === lastTrimVideo && lastTrimCurrentTime >= 0 && currentTime >= lastTrimCurrentTime) {
      if ((currentTime - lastTrimCurrentTime) + lastMaxFreedSec < minFreedSec) return;
    }
    const minForwardBufferSec = allowPausedHidden && doc.hidden ? 8 : 15;
    let maxFreedThisPass = 0;
    let trimmedThisPass = false;

    for (const item of trackedBuffers) {
      const sb = item.ref.deref();
      const ms = item.msRef.deref();
      if (isBufferDetached(sb, ms)) {
        trackedBuffers.delete(item);
        continue;
      }
      if (ms) {
        if (videoSrcObject && videoSrcObject !== ms) continue;
        const msUrl = msBlobUrls.get(ms);
        if (videoSrc && msUrl && msUrl !== videoSrc) continue;
      }
      if (sb.updating) continue;
      if ((errorCounts.get(sb) || 0) >= 3) {
        trackedBuffers.delete(item);
        continue;
      }
      if (ms && ms.readyState && ms.readyState !== 'open') continue;
      try {
        const buffered = sb.buffered;
        const bLen = buffered ? buffered.length : 0;
        if (bLen === 0) continue;
        const start = buffered.start(0);
        const end = buffered.end(bLen - 1);
        if (start > currentTime || end - currentTime < minForwardBufferSec || safeCutoff >= end - 5) continue;
        let freedSec = 0;
        for (let r = 0; r < bLen; r++) {
          const rStart = buffered.start(r);
          if (rStart >= safeCutoff) break;
          const rEnd = Math.min(buffered.end(r), safeCutoff);
          if (rEnd > rStart) freedSec += rEnd - rStart;
        }
        if (freedSec > maxFreedThisPass) maxFreedThisPass = freedSec;
        if (freedSec >= minFreedSec) {
          sb.remove(start, safeCutoff);
          errorCounts.delete(sb);
          stats.mseTrimsPerformed += 1;
          stats.mseSecondsFreed += Math.round(freedSec);
          trimmedThisPass = true;
        }
      } catch {
        const nextErrCount = (errorCounts.get(sb) || 0) + 1;
        errorCounts.set(sb, nextErrCount);
        if (nextErrCount >= 3) trackedBuffers.delete(item);
      }
    }
    lastTrimVideo = video;
    lastTrimVideoSrc = videoSrc;
    lastTrimCurrentTime = currentTime;
    lastMaxFreedSec = trimmedThisPass ? 0 : maxFreedThisPass;
    if (trackedBuffers.size === 0) {
      stopTrimTimer();
      resetTrimGate();
    }
  }

  let deferredMediaStarted = false;
  const unsubs = [];
  function startDeferredMediaHooks() {
    if (deferredMediaStarted) return;
    deferredMediaStarted = true;
    unsubs.push(onSharedEvent(win, 'yt-navigate-start', () => {
      activeVideo = null;
      resetTrimGate();
      pruneDeadBuffers();
    }, { passive: true }));
    unsubs.push(onSharedEvent(win, 'yt-navigate-finish', pruneDeadBuffers, { passive: true }));
    unsubs.push(onSharedEvent(doc, 'playing', (ev) => {
      const target = ev?.target;
      if (target && (target.tagName === 'VIDEO' || typeof target.currentTime === 'number')) {
        if (activeVideo !== target) resetTrimGate();
        activeVideo = target;
      }
      ensureTrimTimer();
    }, { capture: true, passive: true }));
    const bumpSeekCooldown = () => {
      seekCooldownUntil = bumpDeadline(seekCooldownUntil, 15000);
      resetTrimGate();
    };
    unsubs.push(onSharedEvent(doc, 'seeking', bumpSeekCooldown, { capture: true, passive: true }));
    unsubs.push(onSharedEvent(doc, 'seeked', bumpSeekCooldown, { capture: true, passive: true }));

    const onPlaybackStopped = (ev) => {
      if (ev?.target && ev.target === activeVideo) activeVideo = null;
      if (trimTimer === null) return;
      if (!getCachedPlayingVideo()) {
        stopTrimTimer();
      }
    };
    unsubs.push(onSharedEvent(doc, 'pause', onPlaybackStopped, { capture: true, passive: true }));
    unsubs.push(onSharedEvent(doc, 'ended', onPlaybackStopped, { capture: true, passive: true }));

    unsubs.push(onSharedEvent(doc, 'visibilitychange', () => {
      hiddenTrimTimer = clearTimer(natives, hiddenTrimTimer, win);
      if (doc.hidden) {
        stopTrimTimer();
        if (config.enabled && config.trimMediaBuffer) {
          pruneDeadBuffers();
          const safeBackMargin = Math.max(config.keepPastBufferSeconds || 25, 10);
          if (trackedBuffers.size > 0 && hasTrimmableBufferCandidate(safeBackMargin, 10)) {
            const sched = natives.setTimeout || setTimeout;
            hiddenTrimTimer = sched.call(win, () => {
              hiddenTrimTimer = null;
              if (doc.hidden) trimPastBuffers(true);
            }, 10000);
          }
        }
      } else if (config.enabled && config.trimMediaBuffer && trackedBuffers.size > 0 && getCachedPlayingVideo()) {
        ensureTrimTimer();
      }
    }, { passive: true }));
  }

  runWhenDomReady(ctx, startDeferredMediaHooks);

  function destroy() {
    stopTrimTimer();
    activeVideo = null;
    resetTrimGate();
    trackedBuffers.clear();
    for (let i = 0; i < unsubs.length; i++) {
      try { unsubs[i]?.(); } catch {}
    }
    unsubs.length = 0;
  }

  return {
    trimNow: (allowPausedHidden = false) => trimPastBuffers(allowPausedHidden, true),
    destroy,
    updateConfig(changedKeys) {
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('codecPolicy')) {
        ensureCodecWrappers();
      }
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('trimMediaBuffer')) {
        if (!config.enabled || !config.trimMediaBuffer) {
          stopTrimTimer();
        } else if (trackedBuffers.size > 0 && getCachedPlayingVideo()) {
          ensureTrimTimer();
        }
      }
    },
  };
}
