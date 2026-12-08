import { getYtcfgValue, hookWindowObjectProp, isGooglevideoHost } from '../dom-helpers.js';
import { restoreStagedGrid, trimInitialDataObject } from '../payload-trimmer.js';

const PLAYER_BASE_JS_RE = /\/s\/player\/[^/]+\/.*base\.js/;
const PLAYER_CSS_RE = /www-player\.css/;
const STAGED_INTENT_EVENTS = ['scroll', 'wheel', 'touchstart', 'keydown'];

function isSafePlayerAssetUrl(rawUrl, expectedExt) {
  if (typeof rawUrl !== 'string') return false;
  if (!/^\/s\/player\/[A-Za-z0-9._/@~-]+(?:\?[A-Za-z0-9._=&%-]*)?$/.test(rawUrl)) return false;
  const pathOnly = rawUrl.split('?', 1)[0];
  return pathOnly.endsWith(expectedExt);
}

export function createPageLoadWarmups(ctx, attachPreconnect) {
  const { win, doc, config, stats, natives } = ctx;

  // Safe Player Bundle Warmup (base.js + www-player.css) on non-/watch pages
  const prefetchedAssets = new Set();
  const loadedAssetCache = new Set();
  let playerWarmupScheduled = false;

  function isAssetAlreadyLoaded(url, ext, sharedScan = null) {
    const pathOnly = url.split('?', 1)[0];
    if (loadedAssetCache.has(pathOnly)) return true;
    const matchesAssetPath = (raw) => {
      if (typeof raw !== 'string' || !raw) return false;
      const rawPath = raw.split('?', 1)[0];
      if (rawPath === pathOnly || rawPath.endsWith(pathOnly)) return true;
      if (ext === '.js' && PLAYER_BASE_JS_RE.test(rawPath)) return true;
      if (ext === '.css' && PLAYER_CSS_RE.test(rawPath)) return true;
      return false;
    };

    if (ext === '.js' && doc.scripts && typeof doc.scripts.length === 'number') {
      try {
        for (let i = 0; i < doc.scripts.length; i++) {
          const s = doc.scripts[i];
          const raw = s?.getAttribute?.('src') || s?.src || '';
          if (matchesAssetPath(raw)) {
            loadedAssetCache.add(pathOnly);
            return true;
          }
        }
      } catch {
        // Ignore document.scripts edge cases
      }
    }

    if (typeof doc.querySelector === 'function') {
      try {
        if (ext === '.js' && matchesAssetPath(doc.querySelector('script[src*="/s/player/"]')?.src)) {
          loadedAssetCache.add(pathOnly);
          return true;
        }
        if (ext === '.css' && matchesAssetPath(doc.querySelector('link[href*="/s/player/"]')?.href)) {
          loadedAssetCache.add(pathOnly);
          return true;
        }
        if (doc.querySelector(`script[src="${url}"], link[href="${url}"]`)) {
          loadedAssetCache.add(pathOnly);
          return true;
        }
      } catch {
        // Ignore selector edge cases
      }
    }

    if (typeof doc.querySelectorAll === 'function') {
      try {
        let nodes = sharedScan?.domNodes;
        if (nodes === undefined) {
          nodes = doc.querySelectorAll('script[src], link[href]');
          if (sharedScan) sharedScan.domNodes = nodes;
        }
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const raw = el.getAttribute?.('src') || el.getAttribute?.('href') || el.src || el.href || '';
          if (matchesAssetPath(raw)) {
            loadedAssetCache.add(pathOnly);
            return true;
          }
        }
      } catch {
        // Ignore selector edge cases
      }
    }

    if (typeof win.performance?.getEntriesByType === 'function') {
      try {
        let entries = sharedScan?.perfEntries;
        if (entries === undefined) {
          entries = win.performance.getEntriesByType('resource');
          if (sharedScan) sharedScan.perfEntries = entries;
        }
        if (Array.isArray(entries)) {
          for (let i = 0; i < entries.length; i++) {
            if (matchesAssetPath(entries[i]?.name)) {
              loadedAssetCache.add(pathOnly);
              return true;
            }
          }
        }
      } catch {
        // Ignore performance API edge cases
      }
    }
    return false;
  }

  function warmPlayerAssets() {
    if (!config.enabled || !config.cdnPreconnect) return;
    const p = win.location?.pathname;
    if (p === '/watch' || (typeof p === 'string' && p.startsWith('/live/'))) return;
    if (win.navigator?.connection?.saveData === true) return;
    const head = doc.head || doc.documentElement;
    if (!head || typeof doc.createElement !== 'function') return;

    const wpcc = getYtcfgValue(win, 'WEB_PLAYER_CONTEXT_CONFIGS');
    const watchCfg = wpcc?.WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH || wpcc?.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH;
    const jsUrl = watchCfg?.jsUrl || getYtcfgValue(win, 'PLAYER_JS_URL');
    const cssUrl = watchCfg?.cssUrl;

    const candidates = [
      [jsUrl, 'script', '.js'],
      [cssUrl, 'style', '.css'],
    ];
    const sharedScan = {};
    for (let i = 0; i < candidates.length; i++) {
      const [url, asType, ext] = candidates[i];
      if (!isSafePlayerAssetUrl(url, ext) || prefetchedAssets.has(url)) continue;
      if (isAssetAlreadyLoaded(url, ext, sharedScan)) {
        prefetchedAssets.add(url);
        continue;
      }
      prefetchedAssets.add(url);
      const link = doc.createElement('link');
      link.rel = 'prefetch';
      link.as = asType;
      link.href = url;
      head.appendChild(link);
    }
  }

  function schedulePlayerWarmup() {
    if (playerWarmupScheduled) return;
    playerWarmupScheduled = true;
    const armIdle = () => {
      if (typeof natives.requestIdleCallback === 'function') {
        natives.requestIdleCallback(warmPlayerAssets, { timeout: 2000 });
      } else if (typeof natives.setTimeout === 'function') {
        natives.setTimeout(warmPlayerAssets, 2000);
      }
    };
    if (doc?.readyState === 'complete') {
      armIdle();
    } else if (typeof win.addEventListener === 'function') {
      win.addEventListener('load', armIdle, { once: true, passive: true });
    } else {
      armIdle();
    }
  }

  const warmedPlayerResps = new WeakSet();
  let lastWarmedInitialPr = null;

  function warmMediaOriginFromResp(playerResp) {
    if (!config.enabled || !config.cdnPreconnect) return;
    if (!playerResp || typeof playerResp !== 'object' || warmedPlayerResps.has(playerResp)) return;
    warmedPlayerResps.add(playerResp);
    if (playerResp === win.ytInitialPlayerResponse) {
      lastWarmedInitialPr = playerResp;
    }
    const p = win.location?.pathname;
    if (p !== '/watch' && !(typeof p === 'string' && (p.startsWith('/shorts/') || p.startsWith('/live/')))) {
      return;
    }
    const sd = playerResp.streamingData;
    if (!sd || typeof sd !== 'object') return;
    const rawUrls = [];
    if (typeof sd.serverAbrStreamingUrl === 'string' && sd.serverAbrStreamingUrl) {
      rawUrls.push(sd.serverAbrStreamingUrl);
    }
    if (Array.isArray(sd.adaptiveFormats) && sd.adaptiveFormats.length > 0) {
      const firstUrl = sd.adaptiveFormats[0]?.url;
      if (typeof firstUrl === 'string' && firstUrl) rawUrls.push(firstUrl);
      let lastAudioUrl = null;
      for (let i = sd.adaptiveFormats.length - 1; i >= 0; i--) {
        const fmt = sd.adaptiveFormats[i];
        if (typeof fmt?.url === 'string' && fmt.url && typeof fmt.mimeType === 'string' && fmt.mimeType.startsWith('audio/')) {
          lastAudioUrl = fmt.url;
          break;
        }
      }
      if (!lastAudioUrl) {
        const tailUrl = sd.adaptiveFormats[sd.adaptiveFormats.length - 1]?.url;
        if (typeof tailUrl === 'string' && tailUrl) lastAudioUrl = tailUrl;
      }
      if (lastAudioUrl) rawUrls.push(lastAudioUrl);
    }
    const warmedOrigins = new Set();
    for (let i = 0; i < rawUrls.length && warmedOrigins.size < 2; i++) {
      try {
        const u = new URL(rawUrls[i]);
        if (u.protocol !== 'https:') continue;
        if (isGooglevideoHost(u.hostname) && !warmedOrigins.has(u.origin)) {
          warmedOrigins.add(u.origin);
          attachPreconnect(u.origin, true, true);
        }
      } catch {
        // Ignore malformed URL
      }
    }
  }

  function warmInitialMediaOrigin() {
    warmMediaOriginFromResp(win.ytInitialPlayerResponse);
  }

  function warmInitialMediaIfChanged() {
    const pr = win.ytInitialPlayerResponse;
    if (pr && pr !== lastWarmedInitialPr) {
      warmMediaOriginFromResp(pr);
    }
  }

  function hookInitialPlayerResponseForWarmup() {
    const p = win.location?.pathname || '';
    if (p !== '/watch' && !p.startsWith('/shorts/') && !p.startsWith('/live/')) return;
    if (win.ytInitialPlayerResponse !== undefined) return;
    hookWindowObjectProp(
      win,
      'ytInitialPlayerResponse',
      (val) => {
        warmMediaOriginFromResp(val);
      },
      { onExisting: false }
    );
  }

  // One-Shot window.ytInitialData SSR Trimmer + Guarded Staged Grid Hydration + Early Comments Hook
  const trimmedInitialData = new WeakSet();
  let activeStagedGrid = null;
  let stagedIdleId = null;
  let stagedTimerId = null;
  let stagedListenersAttached = false;
  let stagedLoadHandler = null;

  function clearStagedRestoreTriggers() {
    if (stagedIdleId !== null) {
      natives.cancelIdleCallback?.(stagedIdleId);
      stagedIdleId = null;
    }
    if (stagedTimerId !== null) {
      natives.clearTimeout?.(stagedTimerId);
      stagedTimerId = null;
    }
    if (stagedLoadHandler) {
      win.removeEventListener?.('load', stagedLoadHandler, false);
      stagedLoadHandler = null;
    }
    if (stagedListenersAttached) {
      stagedListenersAttached = false;
      for (let i = 0; i < STAGED_INTENT_EVENTS.length; i++) {
        win.removeEventListener?.(STAGED_INTENT_EVENTS[i], flushStagedGrid, true);
      }
    }
  }

  function flushStagedGrid() {
    clearStagedRestoreTriggers();
    if (!activeStagedGrid) return;
    const sg = activeStagedGrid;
    activeStagedGrid = null;
    restoreStagedGrid(sg, doc);
  }

  function scheduleStagedGridRestore(stashedGrid) {
    clearStagedRestoreTriggers();
    activeStagedGrid = stashedGrid;
    if (typeof win.addEventListener === 'function') {
      stagedListenersAttached = true;
      for (let i = 0; i < STAGED_INTENT_EVENTS.length; i++) {
        win.addEventListener(STAGED_INTENT_EVENTS[i], flushStagedGrid, {
          once: true,
          passive: true,
          capture: true,
        });
      }
    }
    const armIdle = () => {
      stagedLoadHandler = null;
      if (!activeStagedGrid) return;
      if (typeof natives.requestIdleCallback === 'function') {
        stagedIdleId = natives.requestIdleCallback(flushStagedGrid, { timeout: 1500 });
      } else if (typeof natives.setTimeout === 'function') {
        stagedTimerId = natives.setTimeout(flushStagedGrid, 1500);
      } else {
        flushStagedGrid();
      }
    };
    if (doc?.readyState === 'complete') {
      armIdle();
    } else if (typeof win.addEventListener === 'function') {
      stagedLoadHandler = armIdle;
      win.addEventListener('load', armIdle, { once: true, passive: true });
    } else {
      armIdle();
    }
  }

  function processInitialData(val) {
    if (!config.enabled || !val || typeof val !== 'object' || trimmedInitialData.has(val)) return;
    trimmedInitialData.add(val);
    const p = win.location?.pathname || '';
    const isGridRoute =
      p === '/' ||
      ((p.startsWith('/@') || p.startsWith('/channel/') || p.startsWith('/c/') || p.startsWith('/user/')) &&
        !p.endsWith('/playlists'));
    const canScheduleRestore = Boolean(
      doc && (typeof natives.requestIdleCallback === 'function' || typeof natives.setTimeout === 'function')
    );
    const res = trimInitialDataObject(val, config, { stageGrid: isGridRoute && canScheduleRestore });
    if (res.trimmedItems > 0) {
      stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
    }
    if (res.stashedGrid) {
      scheduleStagedGridRestore(res.stashedGrid);
    }
    if (res.commentsToken) {
      ctx.onInitialCommentsToken?.(res.commentsToken);
    }
  }

  function hookInitialDataForTrimming() {
    hookWindowObjectProp(win, 'ytInitialData', processInitialData, { onExisting: true });
  }

  function warmChannelAvatarOrigin() {
    if (!config.enabled || !config.cdnPreconnect) return;
    const p = win.location?.pathname || '';
    if (p.startsWith('/@') || p.startsWith('/channel/') || p.startsWith('/c/') || p.startsWith('/user/')) {
      attachPreconnect('https://yt3.googleusercontent.com', false, true);
    }
  }

  function resetStagedGrid() {
    clearStagedRestoreTriggers();
    activeStagedGrid = null;
  }

  return {
    warmAssets: warmPlayerAssets,
    scheduleAssets: schedulePlayerWarmup,
    warmMedia: warmInitialMediaOrigin,
    warmMediaIfChanged: warmInitialMediaIfChanged,
    hookPr: hookInitialPlayerResponseForWarmup,
    hookData: hookInitialDataForTrimming,
    warmAvatar: warmChannelAvatarOrigin,
    resetGrid: resetStagedGrid,
  };
}
