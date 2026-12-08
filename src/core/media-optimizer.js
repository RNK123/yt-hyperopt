import { attachFullscreenListeners, findActiveOrPrimaryVideo, findPlayingVideo, getPrimaryPlayer, onSharedEvent, runWhenDomReady } from './dom-helpers.js';

export function installMediaOptimizer(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  const trackedBuffers = new Set(); // holds { ref: WeakRef<SourceBuffer>, msRef: WeakRef<MediaSource> }
  const errorCounts = new WeakMap();
  const msBlobUrls = new WeakMap();
  let fullscreenPauseUntil = 0;
  let trimTimer = null;

  function isBufferDetached(sb, ms) {
    if (!sb) return true;
    if (ms) {
      if (ms.readyState === 'closed') return true;
      try {
        const list = ms.sourceBuffers;
        if (list && typeof list.length === 'number') {
          let found = false;
          for (let i = 0; i < list.length; i++) {
            if (list[i] === sb) {
              found = true;
              break;
            }
          }
          if (!found) return true;
        }
      } catch {
        // Ignore mock sourceBuffers access errors
      }
    }
    return false;
  }

  function stopTrimTimer() {
    if (trimTimer !== null) {
      natives.clearInterval?.call(win, trimTimer);
      trimTimer = null;
    }
  }

  function ensureTrimTimer() {
    if (trimTimer !== null) return;
    if (!config.enabled || !config.trimMediaBuffer || trackedBuffers.size === 0) return;
    trimTimer = natives.setInterval.call(win, trimPastBuffers, 15000);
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

  const pauseForFullscreen = (ms) => {
    const until = Date.now() + ms;
    if (until > fullscreenPauseUntil) fullscreenPauseUntil = until;
  };
  attachFullscreenListeners(
    doc,
    config,
    (ms) => {
      fullscreenPauseUntil = Date.now() + ms;
    },
    pauseForFullscreen
  );

  let autoBlockAv1 = false;
  try {
    if (win.sessionStorage?.getItem?.('ytho:hw_av1_v1') === 'sw_only') {
      autoBlockAv1 = true;
    }
  } catch {}

  function isCodecAllowed(mime) {
    if (!config.enabled || typeof mime !== 'string') {
      return true;
    }
    const lower = mime.toLowerCase();
    if (config.codecPolicy === 'auto') {
      if (autoBlockAv1 && (lower.includes('av01') || lower.includes('av1'))) return false;
      return true;
    }
    if (config.codecPolicy === 'blockAV1') {
      return !lower.includes('av01') && !lower.includes('av1');
    }
    if (config.codecPolicy === 'forceH264') {
      if (
        lower.includes('av01') ||
        lower.includes('av1') ||
        lower.includes('vp9') ||
        lower.includes('vp09') ||
        lower.includes('vp8')
      ) {
        return false;
      }
    }
    return true;
  }

  let codecWrappersInstalled = false;

  function ensureCodecWrappers() {
    if (codecWrappersInstalled || !config.enabled) {
      return;
    }
    if (config.codecPolicy === 'auto' && !autoBlockAv1 && typeof win.navigator?.mediaCapabilities?.decodingInfo !== 'function') {
      return;
    }
    codecWrappersInstalled = true;

    const mc = win.navigator?.mediaCapabilities;
    if (mc && typeof mc.decodingInfo === 'function') {
      const nativeDecodingInfo = mc.decodingInfo.bind(mc);
      if (config.codecPolicy === 'auto' && !autoBlockAv1) {
        try {
          if (win.sessionStorage?.getItem?.('ytho:hw_av1_v1') == null) {
            Promise.all([
              nativeDecodingInfo({
                type: 'media-source',
                video: { contentType: 'video/mp4; codecs="av01.0.08M.08"', width: 1920, height: 1080, bitrate: 4000000, framerate: 60 },
              }).catch(() => null),
              nativeDecodingInfo({
                type: 'media-source',
                video: { contentType: 'video/webm; codecs="vp09.00.41.08"', width: 1920, height: 1080, bitrate: 4000000, framerate: 60 },
              }).catch(() => null),
            ]).then(([av1, vp9]) => {
              const swOnly = Boolean(av1 && av1.powerEfficient === false && vp9 && vp9.supported && vp9.powerEfficient);
              if (swOnly) autoBlockAv1 = true;
              try {
                win.sessionStorage?.setItem?.('ytho:hw_av1_v1', swOnly ? 'sw_only' : 'hw');
              } catch {}
            });
          }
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

    if (win.MediaSource && typeof win.MediaSource.isTypeSupported === 'function') {
      const nativeIsTypeSupported = win.MediaSource.isTypeSupported;
      win.MediaSource.isTypeSupported = function hyperIsTypeSupported(mime) {
        if (!isCodecAllowed(mime)) return false;
        return nativeIsTypeSupported.call(this, mime);
      };
    }

    if (win.HTMLMediaElement && win.HTMLMediaElement.prototype) {
      const mediaProto = win.HTMLMediaElement.prototype;
      const nativeCanPlayType = mediaProto.canPlayType;
      if (typeof nativeCanPlayType === 'function') {
        mediaProto.canPlayType = function hyperCanPlayType(mime) {
          if (!isCodecAllowed(mime)) return '';
          return nativeCanPlayType.call(this, mime);
        };
      }
    }
  }

  ensureCodecWrappers();

  if (win.URL && typeof win.URL.createObjectURL === 'function' && win.MediaSource) {
    const nativeCreateObjectURL = win.URL.createObjectURL;
    win.URL.createObjectURL = function hyperCreateObjectURL(obj) {
      const url = nativeCreateObjectURL.apply(this, arguments);
      if (typeof url === 'string' && obj && obj instanceof win.MediaSource) {
        msBlobUrls.set(obj, url);
      }
      return url;
    };
  }

  if (win.MediaSource && win.MediaSource.prototype && typeof win.WeakRef === 'function') {
    const msProto = win.MediaSource.prototype;
    const nativeAddSourceBuffer = msProto.addSourceBuffer;
    if (typeof nativeAddSourceBuffer === 'function') {
      msProto.addSourceBuffer = function hyperAddSourceBuffer(mime) {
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

  function trimPastBuffers(allowPausedHidden = false) {
    if (!config.enabled || !config.trimMediaBuffer) {
      stopTrimTimer();
      return;
    }
    if (Date.now() < fullscreenPauseUntil) return;
    if (trackedBuffers.size === 0) {
      stopTrimTimer();
      return;
    }

    const player = getPrimaryPlayer(doc, win.location?.href);
    if (player?.classList?.contains?.('ad-showing')) return;

    let video = findPlayingVideo(doc);
    const minReadyState = video ? 3 : 2;
    if (!video && allowPausedHidden && doc.hidden) {
      video = findActiveOrPrimaryVideo(doc, win.location?.href);
    }
    if (!video) {
      stopTrimTimer();
      return;
    }
    if (video.seeking || video.readyState < minReadyState || (video.duration !== Infinity && (!Number.isFinite(video.duration) || video.duration <= 0))) return;

    const currentTime = video.currentTime;
    const safeCutoff = currentTime - config.keepPastBufferSeconds;
    if (safeCutoff <= 0) return;
    const videoSrc = video.currentSrc || video.src || '';
    const videoSrcObject = video.srcObject || null;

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
      if (sb.updating || (errorCounts.get(sb) || 0) >= 3) continue;
      if (ms && ms.readyState && ms.readyState !== 'open') continue;
      try {
        if (!sb.buffered || sb.buffered.length === 0) continue;
        const start = sb.buffered.start(0);
        const end = sb.buffered.end(sb.buffered.length - 1);
        if (start > currentTime || end < currentTime - 5 || safeCutoff >= end - 5) continue;
        let freedSec = 0;
        for (let r = 0; r < sb.buffered.length; r++) {
          const rStart = sb.buffered.start(r);
          if (rStart >= safeCutoff) break;
          const rEnd = Math.min(sb.buffered.end(r), safeCutoff);
          if (rEnd > rStart) freedSec += rEnd - rStart;
        }
        if (freedSec >= 10) {
          sb.remove(start, safeCutoff);
          errorCounts.delete(sb);
          stats.mseTrimsPerformed += 1;
          stats.mseSecondsFreed += Math.round(freedSec);
        } else if (sb.buffered.length > 1) {
          for (let r = 1; r < sb.buffered.length; r++) {
            const rStart = sb.buffered.start(r);
            const prevEnd = sb.buffered.end(r - 1);
            if (rStart > currentTime + 120 && rStart - prevEnd > 30) {
              sb.remove(rStart, sb.buffered.end(r));
              errorCounts.delete(sb);
              stats.mseTrimsPerformed += 1;
              break;
            }
          }
        }
      } catch {
        errorCounts.set(sb, (errorCounts.get(sb) || 0) + 1);
      }
    }
    if (trackedBuffers.size === 0) {
      stopTrimTimer();
    }
  }

  const prewarmedOrigins = new Map();
  let lastPrewarmScanAt = 0;

  function prewarmActiveMediaOrigin() {
    if (!config.enabled || typeof ctx.onPreconnectOrigin !== 'function') return;
    const now = Date.now();
    if (now - lastPrewarmScanAt < 5000) return;
    lastPrewarmScanAt = now;
    const entries = win.performance?.getEntriesByType?.('resource');
    if (!entries || entries.length === 0) return;
    for (let i = entries.length - 1; i >= 0; i--) {
      const name = entries[i]?.name;
      if (typeof name !== 'string' || !name.includes('googlevideo.com') || !name.includes('/videoplayback')) {
        continue;
      }
      let origin = null;
      if (name.startsWith('https://')) {
        const slash = name.indexOf('/', 8);
        origin = slash !== -1 ? name.slice(0, slash) : name;
      } else {
        try {
          origin = new URL(name).origin;
        } catch {
          origin = null;
        }
      }
      if (origin) {
        const last = prewarmedOrigins.get(origin) || 0;
        if (now - last >= 20000) {
          if (prewarmedOrigins.size >= 32) prewarmedOrigins.clear();
          prewarmedOrigins.set(origin, now);
          ctx.onPreconnectOrigin(origin);
        }
      }
      break;
    }
  }

  const scrubBarSelector = '.ytp-progress-bar-container, .ytp-progress-bar';

  function onScrubHover(ev) {
    if (!config.enabled) return;
    if (Date.now() - lastPrewarmScanAt < 5000) return;
    const target = ev?.target;
    const cls = target?.className;
    const clsStr = typeof cls === 'string' ? cls : typeof cls?.baseVal === 'string' ? cls.baseVal : null;
    if (clsStr !== null && !clsStr.includes('ytp-')) return;
    if (target?.closest?.(scrubBarSelector)) {
      prewarmActiveMediaOrigin();
    }
  }

  function onScrubIntent(ev) {
    if (!config.enabled) return;
    if (ev?.target?.closest?.(scrubBarSelector)) {
      prewarmActiveMediaOrigin();
    }
  }

  let deferredMediaStarted = false;
  function startDeferredMediaHooks() {
    if (deferredMediaStarted) return;
    deferredMediaStarted = true;
    onSharedEvent(doc, 'pointerover', onScrubHover, { capture: true, passive: true });
    onSharedEvent(doc, 'pointerdown', onScrubIntent, { capture: true, passive: true });
    onSharedEvent(doc, 'seeking', () => {
      if (!config.enabled) return;
      prewarmActiveMediaOrigin();
    }, { capture: true, passive: true });

    onSharedEvent(win, 'yt-navigate-start', pruneDeadBuffers, { passive: true });

    onSharedEvent(win, 'yt-navigate-finish', () => {
      lastPrewarmScanAt = 0;
    }, { passive: true });

    onSharedEvent(doc, 'playing', ensureTrimTimer, { capture: true, passive: true });

    const onPlaybackStopped = () => {
      if (!findPlayingVideo(doc)) {
        stopTrimTimer();
      }
    };
    onSharedEvent(doc, 'pause', onPlaybackStopped, { capture: true, passive: true });
    onSharedEvent(doc, 'ended', onPlaybackStopped, { capture: true, passive: true });

    onSharedEvent(doc, 'visibilitychange', () => {
      if (doc.hidden) trimPastBuffers(true);
    }, { passive: true });
  }

  runWhenDomReady(ctx, startDeferredMediaHooks);

  return {
    trimNow: trimPastBuffers,
    updateConfig(changedKeys) {
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('codecPolicy')) {
        ensureCodecWrappers();
      }
      if (!changedKeys || changedKeys.has('enabled') || changedKeys.has('trimMediaBuffer')) {
        if (!config.enabled || !config.trimMediaBuffer) {
          stopTrimTimer();
        } else if (trackedBuffers.size > 0 && findPlayingVideo(doc)) {
          ensureTrimTimer();
        }
      }
    },
  };
}
