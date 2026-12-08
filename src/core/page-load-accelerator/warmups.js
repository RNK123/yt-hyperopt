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

export function createPageLoadWarmups(ctx, attachPreconnect, preloadThumbs = null) {
  const { win, doc, config, stats, natives } = ctx;

  // Safe Player Bundle Warmup (base.js + www-player.css)
  const prefetchedAssets = new Set();
  const preloadedAssets = new Set();
  const cacheWarmedAssets = new Set();
  const loadedAssetCache = new Set();
  let playerWarmupScheduled = false;
  let discoveredJsUrl = null;
  let discoveredCssUrl = null;

  function warmAssetIntoHttpCache(url) {
    if (!natives?.fetch || !url || cacheWarmedAssets.has(url)) return;
    if (!config.enabled || !config.cdnPreconnect) return;
    if (win.navigator?.connection?.saveData === true) return;
    if (doc?.hidden === true) return;
    if (!win.location?.origin || !win.location.origin.startsWith('http')) return;
    cacheWarmedAssets.add(url);
    try {
      Promise.resolve(
        natives.fetch(url, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'force-cache',
          priority: 'low',
        })
      )
        .then((res) => (res && res.ok && typeof res.arrayBuffer === 'function' ? res.arrayBuffer() : null))
        .catch(() => {});
    } catch {
      // Ignore fetch warmup failure in sandbox/test environments
    }
  }

  function isMediaPathname(p) {
    return p === '/watch' || (typeof p === 'string' && (p.startsWith('/shorts/') || p.startsWith('/live/')));
  }

  function resolvePlayerAssetUrls(hintJsUrl = null, hintCssUrl = null) {
    const wpcc = getYtcfgValue(win, 'WEB_PLAYER_CONTEXT_CONFIGS');
    let watchCfg =
      wpcc?.WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH ||
      wpcc?.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH ||
      wpcc?.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_SHORTS;
    if (!watchCfg && wpcc && typeof wpcc === 'object') {
      const vals = Object.values(wpcc);
      for (let i = 0; i < vals.length; i++) {
        if (vals[i] && typeof vals[i].jsUrl === 'string') {
          watchCfg = vals[i];
          break;
        }
      }
    }
    const jsUrl = hintJsUrl || watchCfg?.jsUrl || getYtcfgValue(win, 'PLAYER_JS_URL') || discoveredJsUrl;
    const cssUrl = hintCssUrl || watchCfg?.cssUrl || getYtcfgValue(win, 'PLAYER_CSS_URL') || discoveredCssUrl;
    if (typeof jsUrl === 'string' && jsUrl) discoveredJsUrl = jsUrl;
    if (typeof cssUrl === 'string' && cssUrl) discoveredCssUrl = cssUrl;
    return { jsUrl, cssUrl };
  }

  function injectAssetLink(head, rel, asType, url, highPriority = false) {
    const link = doc.createElement('link');
    link.rel = rel;
    link.as = asType;
    link.href = url;
    if (highPriority) {
      link.fetchPriority = 'high';
      link.setAttribute?.('fetchpriority', 'high');
    }
    head.appendChild(link);
  }

  function preloadPlayerScript(jsUrl, { highPriority = true } = {}) {
    if (!config.enabled || !config.cdnPreconnect) return false;
    if (win.navigator?.connection?.saveData === true) return false;
    const head = doc.head || doc.documentElement;
    if (!head || typeof doc.createElement !== 'function') return false;
    if (!isSafePlayerAssetUrl(jsUrl, '.js') || preloadedAssets.has(jsUrl)) return false;
    if (isAssetAlreadyLoaded(jsUrl, '.js')) {
      preloadedAssets.add(jsUrl);
      prefetchedAssets.add(jsUrl);
      return false;
    }
    preloadedAssets.add(jsUrl);
    prefetchedAssets.add(jsUrl);
    injectAssetLink(head, 'preload', 'script', jsUrl, highPriority);
    return true;
  }

  function preloadPlayerStylesheet(cssUrl, { highPriority = true } = {}) {
    if (!config.enabled || !config.cdnPreconnect) return false;
    if (win.navigator?.connection?.saveData === true) return false;
    const head = doc.head || doc.documentElement;
    if (!head || typeof doc.createElement !== 'function') return false;
    if (!isSafePlayerAssetUrl(cssUrl, '.css') || preloadedAssets.has(cssUrl)) return false;
    if (isAssetAlreadyLoaded(cssUrl, '.css')) {
      preloadedAssets.add(cssUrl);
      prefetchedAssets.add(cssUrl);
      return false;
    }
    preloadedAssets.add(cssUrl);
    prefetchedAssets.add(cssUrl);
    injectAssetLink(head, 'preload', 'style', cssUrl, highPriority);
    return true;
  }

  function onPlayerAssetsDiscovered(jsUrl, cssUrl) {
    if (typeof jsUrl === 'string' && jsUrl) discoveredJsUrl = jsUrl;
    if (typeof cssUrl === 'string' && cssUrl) discoveredCssUrl = cssUrl;
    if (!config.enabled || !config.cdnPreconnect) return;
    if (win.navigator?.connection?.saveData === true) return;
    const p = win.location?.pathname;
    if (isMediaPathname(p)) {
      // Cold /watch, /shorts/, /live/: base.js & www-player.css URLs appear in <head> ytcfg
      // ~700-1100ms BEFORE the tail of the streamed HTML. Preload immediately at high priority!
      if (discoveredJsUrl) {
        preloadPlayerScript(discoveredJsUrl, { highPriority: true });
      }
      if (discoveredCssUrl) {
        preloadPlayerStylesheet(discoveredCssUrl, { highPriority: true });
      }
      return;
    }
    // Non-media routes (Home, Search, Subscriptions, Channel): defer low-priority warmup
    // while document is still loading to avoid contending with critical CSS/JS/thumbnails.
    if (doc.readyState && doc.readyState !== 'loading') {
      warmPlayerAssets();
    }
  }

  function warmPlayerAssetsForIntent() {
    if (!config.enabled || !config.cdnPreconnect) return;
    if (win.navigator?.connection?.saveData === true) return;
    const { jsUrl } = resolvePlayerAssetUrls();
    if (jsUrl) {
      preloadPlayerScript(jsUrl, { highPriority: true });
    }
    warmPlayerAssets();
  }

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

    const { jsUrl, cssUrl } = resolvePlayerAssetUrls();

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
      injectAssetLink(head, 'prefetch', asType, url, false);
      if (ext === '.js' || ext === '.css') {
        const runWarm = () => {
          if (typeof natives.requestIdleCallback === 'function') {
            natives.requestIdleCallback(() => warmAssetIntoHttpCache(url), { timeout: 2500 });
          } else {
            warmAssetIntoHttpCache(url);
          }
        };
        if (doc?.readyState === 'loading' && typeof ctx.onDomReady === 'function') {
          ctx.onDomReady(runWarm);
        } else {
          warmAssetIntoHttpCache(url);
        }
      }
    }
  }

  function schedulePlayerWarmup() {
    if (playerWarmupScheduled) return;
    playerWarmupScheduled = true;
    const p = win.location?.pathname;
    if (isMediaPathname(p)) {
      const runEarly = () => {
        const { jsUrl } = resolvePlayerAssetUrls();
        if (jsUrl) preloadPlayerScript(jsUrl, { highPriority: true });
      };
      if (doc?.readyState === 'complete' || doc?.readyState === 'interactive') {
        runEarly();
      } else if (typeof ctx.onDomReady === 'function') {
        ctx.onDomReady(runEarly);
      } else if (typeof doc?.addEventListener === 'function') {
        doc.addEventListener('DOMContentLoaded', runEarly, { once: true, passive: true });
      } else if (typeof win.addEventListener === 'function') {
        win.addEventListener('load', runEarly, { once: true, passive: true });
      } else {
        runEarly();
      }
      return;
    }

    if (doc?.readyState === 'complete' || doc?.readyState === 'interactive') {
      warmPlayerAssets();
      return;
    }

    let fired = false;
    const scheduleIdleWarm = () => {
      if (fired) return;
      fired = true;
      win.removeEventListener?.('yt-navigate-finish', scheduleIdleWarm, false);
      win.removeEventListener?.('load', scheduleIdleWarm, false);
      if (typeof natives.requestIdleCallback === 'function') {
        natives.requestIdleCallback(warmPlayerAssets, { timeout: 1500 });
      } else if (typeof natives.setTimeout === 'function') {
        natives.setTimeout(warmPlayerAssets, 350);
      } else {
        warmPlayerAssets();
      }
    };
    if (typeof win.addEventListener === 'function') {
      win.addEventListener('yt-navigate-finish', scheduleIdleWarm, { once: true, passive: true });
      win.addEventListener('load', scheduleIdleWarm, { once: true, passive: true });
    } else {
      scheduleIdleWarm();
    }
  }

  const warmedPlayerResps = new WeakSet();
  let lastWarmedInitialPr = null;

  function warmMediaOriginFromResp(playerResp, fromSpa = false) {
    if (!config.enabled || !config.cdnPreconnect) return;
    if (!playerResp || typeof playerResp !== 'object' || warmedPlayerResps.has(playerResp)) return;
    warmedPlayerResps.add(playerResp);
    if (playerResp === win.ytInitialPlayerResponse) {
      lastWarmedInitialPr = playerResp;
    }
    if (!fromSpa) {
      const p = win.location?.pathname;
      if (p !== '/watch' && !(typeof p === 'string' && (p.startsWith('/shorts/') || p.startsWith('/live/')))) {
        return;
      }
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
      win.removeEventListener?.('yt-navigate-finish', stagedLoadHandler, false);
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
      win.removeEventListener?.('yt-navigate-finish', armIdle, false);
      win.removeEventListener?.('load', armIdle, false);
      stagedLoadHandler = null;
      if (!activeStagedGrid) return;
      if (typeof natives.requestIdleCallback === 'function') {
        stagedIdleId = natives.requestIdleCallback(flushStagedGrid, { timeout: 800 });
      } else if (typeof natives.setTimeout === 'function') {
        stagedTimerId = natives.setTimeout(flushStagedGrid, 800);
      } else {
        flushStagedGrid();
      }
    };
    if (doc?.readyState === 'complete') {
      armIdle();
    } else if (typeof win.addEventListener === 'function') {
      stagedLoadHandler = armIdle;
      win.addEventListener('yt-navigate-finish', armIdle, { once: true, passive: true });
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
      p === '/feed/subscriptions' ||
      ((p.startsWith('/@') || p.startsWith('/channel/') || p.startsWith('/c/') || p.startsWith('/user/')) &&
        !p.endsWith('/playlists'));
    const canScheduleRestore = Boolean(
      doc && (typeof natives.requestIdleCallback === 'function' || typeof natives.setTimeout === 'function')
    );
    const iw = Number(win.innerWidth) || 0;
    const stageInitialCount = iw >= 2300 ? 12 : iw >= 1800 ? 10 : 8;
    const res = trimInitialDataObject(val, config, {
      stageGrid: isGridRoute && canScheduleRestore,
      stageInitialCount,
    });
    if (res.trimmedItems > 0) {
      stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
    }
    if (res.stashedGrid) {
      scheduleStagedGridRestore(res.stashedGrid);
    }
    if (res.commentsToken) {
      ctx.onInitialCommentsToken?.(res.commentsToken);
    }
    if (!isMediaPathname(p)) {
      preloadThumbs?.(val);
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

  function stageSpaHomeData(pageData) {
    if (!config.enabled || !pageData || typeof pageData !== 'object') return false;
    const resp = pageData.response;
    if (!resp || typeof resp !== 'object' || trimmedInitialData.has(resp)) return false;
    const isHome =
      pageData.url === '/' ||
      pageData.endpoint?.browseEndpoint?.browseId === 'FEwhat_to_watch';
    if (!isHome) return false;
    trimmedInitialData.add(resp);
    const canScheduleRestore = Boolean(
      doc && (typeof natives.requestIdleCallback === 'function' || typeof natives.setTimeout === 'function')
    );
    const res = trimInitialDataObject(resp, config, { stageGrid: canScheduleRestore });
    if (res.trimmedItems > 0) {
      stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + res.trimmedItems;
    }
    if (!res.stashedGrid) return false;
    clearStagedRestoreTriggers();
    activeStagedGrid = res.stashedGrid;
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
    if (typeof natives.setTimeout === 'function') {
      stagedTimerId = natives.setTimeout(flushStagedGrid, 2500);
    }
    return true;
  }

  function flushGridAfterNav() {
    if (!activeStagedGrid) return;
    const runIdle = () => {
      if (!activeStagedGrid) return;
      if (typeof natives.requestIdleCallback === 'function') {
        stagedIdleId = natives.requestIdleCallback(flushStagedGrid, { timeout: 500 });
      } else {
        flushStagedGrid();
      }
    };
    if (typeof natives.requestAnimationFrame === 'function') {
      natives.requestAnimationFrame(runIdle);
    } else {
      runIdle();
    }
  }

  function resetStagedGrid() {
    clearStagedRestoreTriggers();
    activeStagedGrid = null;
  }

  return {
    warmAssets: warmPlayerAssets,
    warmAssetsForIntent: warmPlayerAssetsForIntent,
    onAssetsDiscovered: onPlayerAssetsDiscovered,
    scheduleAssets: schedulePlayerWarmup,
    warmMedia: warmInitialMediaOrigin,
    warmMediaFromResp: warmMediaOriginFromResp,
    warmMediaIfChanged: warmInitialMediaIfChanged,
    hookPr: hookInitialPlayerResponseForWarmup,
    hookData: hookInitialDataForTrimming,
    warmAvatar: warmChannelAvatarOrigin,
    stageSpaHome: stageSpaHomeData,
    flushAfterNav: flushGridAfterNav,
    resetGrid: resetStagedGrid,
  };
}
