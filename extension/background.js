try {
  if (typeof importScripts === 'function') {
    if (!globalThis.__YTHO_CONFIG__) importScripts('config-shared.js');
    if (!globalThis.__YTHO_TELEMETRY_STORE__) importScripts('telemetry-store.js');
    if (!globalThis.__YTHO_UPDATER__) importScripts('updater.js');
  }
} catch {
  // Standalone VM test or environment without importScripts
}

(() => {
  'use strict';

  const ext = globalThis.browser || globalThis.chrome;
  const ALARM_NAME = 'yt-hyperopt-discard-check';
  const DNR_RULESET_ID = 'telemetry_rules';
  const CONFIG_STORAGE_KEY = 'ytHyperOptConfig';
  const TAB_ACTIVITY_KEY = 'ytHyperOptTabActivity';
  const INIT_SESSION_KEY = 'ytHyperOptBgInit';
  const SB_CACHE_KEY = 'ytHyperOptSbCache';
  const SB_TTL_MS = 600_000;
  const SB_MAX_ENTRIES = 40;
  const TITLE_CACHE_KEY = 'ytHyperOptTitleCache';
  const TITLE_TTL_MS = 24 * 60 * 60 * 1000;
  const TITLE_NEG_TTL_MS = 10 * 60 * 1000;
  const TITLE_MAX_ENTRIES = 400;
  const TITLE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

  /* @ytho-strip-start */
  function createFallbackConfigApi() {
    const CURRENT_CONFIG_VERSION = 17;
    const DEFAULT_CONFIG = Object.freeze({
      configVersion: CURRENT_CONFIG_VERSION, enabled: true, patchYtcfg: true, disableAmbientMode: true,
      disableLottieAnimations: true, timerScheduler: true,
      backgroundIntervalFloorMs: 1000, resizeLoopGuard: true, cssContainment: true, reduceBlurFilters: true,
      offloadOffscreenImages: true, imageOffloadMarginPx: 600, pruneLiveChat: true, maxLiveChatMessages: 80,
      silenceTelemetry: true, smartSpaHeapReset: true, spaNavResetThreshold: 55, domNodeResetThreshold: 38000,
      trimMediaBuffer: true, keepPastBufferSeconds: 15, codecPolicy: 'auto', autoDiscardBackgroundTabs: false,
      autoDiscardMinutes: 20, cdnPreconnect: true,
      disableRipples: true, disableHeavyTransitions: true, warpWatchPrefetch: true,
      warpBrowsePrefetch: true, warpHydrationBoost: true, instantWatchPaint: true, predictiveWatchUi: false, trimWatchPayload: true,
      cleanMenus: true, maxInitialSidebarItems: 10, proactiveAdShield: true, sponsorBlock: true,
      sponsorBlockCategories: Object.freeze(['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic']),
      flashbangDefender: true, flashbangBrightness: 55, flashbangContrast: 100, disableAutoTranslateTitles: true,
      jsHeapResetMB: 850, elementPoolCap: 16, maxInlinePreviewPlayers: 0,
    });
    const SB_CATEGORIES = new Set(['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic', 'preview', 'filler']);
    const CODEC_POLICIES = new Set(['auto', 'blockAV1', 'forceH264']);
    const INT_BOUNDS = [
      ['configVersion', 0, 1000], ['backgroundIntervalFloorMs', 250, 10000], ['imageOffloadMarginPx', 200, 4000],
      ['maxLiveChatMessages', 30, 500], ['spaNavResetThreshold', 0, 100], ['domNodeResetThreshold', 0, 100000],
      ['keepPastBufferSeconds', 10, 300], ['autoDiscardMinutes', 2, 240], ['maxInitialSidebarItems', 6, 40],
      ['flashbangBrightness', 20, 95], ['flashbangContrast', 80, 130], ['jsHeapResetMB', 0, 4096],
      ['elementPoolCap', 0, 75], ['maxInlinePreviewPlayers', 0, 12],
    ];
    const clampInt = (val, min, max, fallback) => {
      const n = Number(val);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
    };
    const sanitizeConfig = (raw) => {
      const src = raw && typeof raw === 'object' ? raw : {};
      const out = { ...DEFAULT_CONFIG, sponsorBlockCategories: [...DEFAULT_CONFIG.sponsorBlockCategories] };
      for (const k of Object.keys(DEFAULT_CONFIG)) {
        if (typeof DEFAULT_CONFIG[k] === 'boolean' && typeof src[k] === 'boolean') out[k] = src[k];
      }
      for (const [k, min, max] of INT_BOUNDS) out[k] = clampInt(src[k], min, max, DEFAULT_CONFIG[k]);
      if (Array.isArray(src.sponsorBlockCategories)) {
        const f = src.sponsorBlockCategories.filter((c) => typeof c === 'string' && SB_CATEGORIES.has(c));
        if (f.length > 0) out.sponsorBlockCategories = f;
      }
      if (CODEC_POLICIES.has(src.codecPolicy)) out.codecPolicy = src.codecPolicy;
      return out;
    };
    const migrateConfig = (raw) => {
      if (!raw || typeof raw !== 'object') return sanitizeConfig(raw);
      const ver = Number(raw.configVersion) || 0;
      if (ver >= CURRENT_CONFIG_VERSION) return sanitizeConfig(raw);
      const next = { ...raw };
      for (const [k, maxLegacy, prevDef] of [['spaNavResetThreshold', 35, 75], ['domNodeResetThreshold', 30000, 55000], ['jsHeapResetMB', 700, 1200]]) {
        const v = Number(next[k]);
        if ((v > 0 && v <= maxLegacy) || v === prevDef) next[k] = DEFAULT_CONFIG[k];
      }
      const poolCap = Number(next.elementPoolCap);
      if (poolCap > 0 && (poolCap <= 20 || poolCap === 40 || (ver < 10 && poolCap === 75))) next.elementPoolCap = DEFAULT_CONFIG.elementPoolCap;
      const keepBuf = Number(next.keepPastBufferSeconds);
      if (keepBuf === 30 || (ver < 10 && keepBuf === 60)) next.keepPastBufferSeconds = DEFAULT_CONFIG.keepPastBufferSeconds;
      const imgMargin = Number(next.imageOffloadMarginPx);
      if (imgMargin === 900 || (ver < 10 && imgMargin === 1400)) next.imageOffloadMarginPx = DEFAULT_CONFIG.imageOffloadMarginPx;
      if (Number(next.maxLiveChatMessages) === 120) next.maxLiveChatMessages = DEFAULT_CONFIG.maxLiveChatMessages;
      if (Number(next.maxInitialSidebarItems) === 12) next.maxInitialSidebarItems = DEFAULT_CONFIG.maxInitialSidebarItems;
      if (Number(next.maxInlinePreviewPlayers) === 1) next.maxInlinePreviewPlayers = DEFAULT_CONFIG.maxInlinePreviewPlayers;
      if (ver === 12 && next.warpHydrationBoost === false) {
        next.warpHydrationBoost = true;
      }
      if (ver < 17) {
        if (next.warpWatchPrefetch === false) next.warpWatchPrefetch = true;
        if (next.warpBrowsePrefetch === false) next.warpBrowsePrefetch = true;
      }
      if (next.predictiveWatchUi === true) next.predictiveWatchUi = false;
      next.configVersion = CURRENT_CONFIG_VERSION;
      return sanitizeConfig(next);
    };
    return { CURRENT_CONFIG_VERSION, DEFAULT_CONFIG, sanitizeConfig, migrateConfig };
  }
  /* @ytho-strip-end */

  const configApi =
    globalThis.__YTHO_CONFIG__ ||
    (typeof createFallbackConfigApi === 'function' ? createFallbackConfigApi() : null);
  const { CURRENT_CONFIG_VERSION, sanitizeConfig, migrateConfig } = configApi;

  function makeQueue() {
    let chain = Promise.resolve();
    return (task) => (chain = chain.then(task, task));
  }

  function makeThrottledWriter(delayMs, writeFn) {
    let timer = null;
    let lastWriteAt = 0;
    let pending = null;
    const clear = () => {
      if (timer !== null && typeof globalThis.clearTimeout === 'function') {
        globalThis.clearTimeout(timer);
        timer = null;
      }
    };
    const flush = (now = Date.now()) => {
      clear();
      if (pending === null) return Promise.resolve();
      const val = pending;
      pending = null;
      lastWriteAt = now;
      return writeFn(val, now);
    };
    const schedule = (val, now = Date.now()) => {
      pending = val;
      if (typeof globalThis.setTimeout !== 'function' || now - lastWriteAt >= delayMs) return flush(now);
      if (timer === null) timer = globalThis.setTimeout(() => { timer = null; flush().catch(() => {}); }, delayMs);
      return Promise.resolve();
    };
    return { schedule, flush };
  }

  const TEXT_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;
  const sbL1Cache = new Map();
  const sbInFlight = new Map();
  let sbL2Hydrated = false;
  let sbL2HydratePromise = null;
  const enqueueSbL2 = makeQueue();

  const titleL1Cache = new Map();
  const titleInFlight = new Map();
  let titleL2Hydrated = false;
  let titleL2HydratePromise = null;
  const enqueueTitleL2 = makeQueue();

  const telemetryStore =
    globalThis.__YTHO_TELEMETRY_STORE__?.createTelemetryStore
      ? globalThis.__YTHO_TELEMETRY_STORE__.createTelemetryStore(ext)
      : null;

  let lastBadgeMode = null;
  const updateChecker =
    globalThis.__YTHO_UPDATER__?.createUpdateChecker
      ? globalThis.__YTHO_UPDATER__.createUpdateChecker(ext, {
          onStatusChange: async () => {
            const cfg = sanitizeConfig(await readStoredConfigRaw());
            await syncActionBadge(cfg, true);
          },
        })
      : null;

  function recordBackgroundError(code, err) {
    if (!telemetryStore) return;
    const now = Date.now();
    const msg = String(err?.message || err || '').slice(0, 120);
    telemetryStore
      .ingest({
        ts: now,
        events: [{ ts: now, mod: 'background', code: String(code || 'error').slice(0, 48), msg }],
      })
      .catch(() => {});
  }

  try {
    if (typeof globalThis.addEventListener === 'function') {
      for (const [evName, code, fallback] of [
        ['error', 'sw_error', 'Unknown error'],
        ['unhandledrejection', 'sw_unhandledrejection', 'Unhandled rejection'],
      ]) {
        globalThis.addEventListener(evName, (ev) => {
          recordBackgroundError(code, ev?.error || ev?.reason || ev?.message || fallback);
        });
      }
    }
  } catch {}

  let initPromise = null;
  let lastAlarmActive = null;
  let lastAlarmPeriod = null;
  let lastDnrEnabled = null;
  let lastBadgeDisabled = null;
  let hydrated = false;
  let autoDiscardEnabled = false;
  let tabActivityCache = null;
  let tabActivityLoadPromise = null;
  const enqueueTabActivity = makeQueue();
  const activeTabByWindow = new Map();

  async function readStoredConfigRaw() {
    try {
      if (!ext?.storage?.local?.get) return null;
      const data = await ext.storage.local.get(CONFIG_STORAGE_KEY);
      return data && typeof data[CONFIG_STORAGE_KEY] === 'object' && data[CONFIG_STORAGE_KEY]
        ? data[CONFIG_STORAGE_KEY]
        : null;
    } catch {
      return null;
    }
  }

  async function migrateStoredConfigIfNeeded() {
    const stored = await readStoredConfigRaw();
    if (!stored) {
      return sanitizeConfig(null);
    }
    const ver = Number(stored.configVersion) || 0;
    if (ver < CURRENT_CONFIG_VERSION) {
      const migrated = migrateConfig(stored);
      try {
        if (ext?.storage?.local?.set) {
          await ext.storage.local.set({ [CONFIG_STORAGE_KEY]: migrated });
        }
      } catch {
        // Ignore storage migration write failure
      }
      return migrated;
    }
    return sanitizeConfig(stored);
  }

  async function syncDiscardAlarm(cfg, force = false) {
    try {
      if (!ext?.alarms) return;
      const active = Boolean(cfg?.enabled && cfg.autoDiscardBackgroundTabs);
      const periodInMinutes = active ? Math.max(1, Math.min(5, Math.floor((Number(cfg?.autoDiscardMinutes) || 20) / 4))) : null;
      if (!force && lastAlarmActive === active && (!active || lastAlarmPeriod === periodInMinutes)) return;
      lastAlarmActive = active;
      lastAlarmPeriod = periodInMinutes;
      if (!active) return void (await ext.alarms.clear?.(ALARM_NAME));
      const existing = ext.alarms.get ? await ext.alarms.get(ALARM_NAME) : null;
      if (!existing || existing.periodInMinutes !== periodInMinutes) {
        if (existing && ext.alarms.clear) await ext.alarms.clear(ALARM_NAME);
        ext.alarms.create?.(ALARM_NAME, { periodInMinutes });
      }
    } catch {}
  }

  async function syncDnrRuleset(cfg, force = false) {
    try {
      if (!ext?.declarativeNetRequest?.updateEnabledRulesets) return;
      const enable = Boolean(cfg?.enabled && cfg.silenceTelemetry);
      if (!force && lastDnrEnabled === enable) return;
      lastDnrEnabled = enable;
      await ext.declarativeNetRequest.updateEnabledRulesets(
        enable ? { enableRulesetIds: [DNR_RULESET_ID] } : { disableRulesetIds: [DNR_RULESET_ID] }
      );
    } catch {}
  }

  async function syncActionBadge(cfg, force = false) {
    try {
      if (!ext?.action?.setBadgeText) return;
      const disabled = cfg?.enabled === false;
      const hasUpdate = !disabled && Boolean(updateChecker?.hasUpdateAvailable?.());
      const nextMode = disabled ? 'off' : hasUpdate ? 'update' : 'clear';
      if (!force && lastBadgeDisabled === disabled && lastBadgeMode === nextMode) return;
      lastBadgeDisabled = disabled;
      lastBadgeMode = nextMode;
      if (nextMode === 'off') {
        await ext.action.setBadgeText({ text: 'OFF' });
        await ext.action.setBadgeBackgroundColor?.({ color: '#ef4444' });
        await ext.action.setBadgeTextColor?.({ color: '#ffffff' });
      } else if (nextMode === 'update') {
        await ext.action.setBadgeText({ text: 'MAJ' });
        await ext.action.setBadgeBackgroundColor?.({ color: '#16a34a' });
        await ext.action.setBadgeTextColor?.({ color: '#ffffff' });
      } else {
        await ext.action.setBadgeText({ text: '' });
      }
    } catch {}
  }

  function persistInitSessionMarker() {
    try {
      if (ext?.storage?.session?.set) {
        Promise.resolve(
          ext.storage.session.set({ [INIT_SESSION_KEY]: { autoDiscardEnabled } })
        ).catch(() => {});
      }
    } catch {
      // Ignore session storage errors
    }
  }

  async function syncAllFromConfig(cfg, force = false) {
    const clean = sanitizeConfig(cfg);
    const prevAutoDiscard = autoDiscardEnabled;
    autoDiscardEnabled = Boolean(clean.enabled && clean.autoDiscardBackgroundTabs);
    hydrated = true;
    syncTabListeners();
    await Promise.all([
      syncDiscardAlarm(clean, force),
      syncDnrRuleset(clean, force),
      syncActionBadge(clean, force),
    ]);
    if (force || autoDiscardEnabled !== prevAutoDiscard) {
      persistInitSessionMarker();
    }
  }

  function initBackgroundState() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      try {
        const cfg = await migrateStoredConfigIfNeeded();
        if (updateChecker) {
          await updateChecker.getState().catch(() => {});
          await updateChecker.syncAlarm().catch(() => {});
        }
        await syncAllFromConfig(cfg, true);
      } finally {
        initPromise = null;
      }
    })();
    return initPromise;
  }

  let hydratePromise = null;
  function hydrateOnWakeup() {
    if (hydrated) return Promise.resolve();
    if (hydratePromise) return hydratePromise;
    hydratePromise = (async () => {
      try {
        if (ext?.storage?.session?.get) {
          try {
            const data = await ext.storage.session.get(INIT_SESSION_KEY);
            const marker = data?.[INIT_SESSION_KEY];
            if (marker && typeof marker === 'object') {
              autoDiscardEnabled = Boolean(marker.autoDiscardEnabled);
              hydrated = true;
              syncTabListeners();
              return;
            }
          } catch {
            // Fall through to full initialization
          }
        }
        await initBackgroundState();
      } finally {
        hydratePromise = null;
      }
    })();
    return hydratePromise;
  }

  // --- Tab activity tracking for auto-discard ---
  function loadTabActivity() {
    if (tabActivityCache) return Promise.resolve(tabActivityCache);
    if (tabActivityLoadPromise) return tabActivityLoadPromise;
    tabActivityLoadPromise = (async () => {
      let map = {};
      try {
        if (ext?.storage?.session?.get) {
          const data = await ext.storage.session.get(TAB_ACTIVITY_KEY);
          if (data && typeof data[TAB_ACTIVITY_KEY] === 'object' && data[TAB_ACTIVITY_KEY]) {
            map = { ...data[TAB_ACTIVITY_KEY] };
          }
        }
      } catch {
        // Ignore session storage read failure
      }
      tabActivityCache = map;
      tabActivityLoadPromise = null;
      return tabActivityCache;
    })();
    return tabActivityLoadPromise;
  }

  const tabActivityWriter = makeThrottledWriter(1500, (map) =>
    enqueueTabActivity(async () => {
      try { if (ext?.storage?.session?.set) await ext.storage.session.set({ [TAB_ACTIVITY_KEY]: { ...map } }); } catch {}
    })
  );
  const flushTabActivityPersist = () => tabActivityWriter.flush();
  const persistTabActivity = (map) => tabActivityWriter.schedule(map);

  async function markTabActivity(tabId, ts = Date.now()) {
    if (typeof tabId !== 'number') return;
    const map = await loadTabActivity();
    map[String(tabId)] = ts;
    await persistTabActivity(map);
  }

  async function ensureAutoDiscardReady() {
    if (!hydrated) {
      await hydrateOnWakeup();
    }
    return autoDiscardEnabled;
  }

  function onAutoDiscardTabEvent(tabId, fn) {
    if ((hydrated && !autoDiscardEnabled) || typeof tabId !== 'number') return;
    ensureAutoDiscardReady()
      .then((enabled) => (enabled ? fn() : undefined))
      .catch(() => {});
  }

  let tabListenersAttached = false;

  function onTabActivated(activeInfo) {
    const tabId = activeInfo?.tabId;
    onAutoDiscardTabEvent(tabId, () => {
      const now = Date.now();
      const winKey = activeInfo.windowId ?? 'default';
      const prevTabId = activeTabByWindow.get(winKey);
      activeTabByWindow.set(winKey, tabId);
      return loadTabActivity().then((map) => {
        if (typeof prevTabId === 'number' && prevTabId !== tabId) map[String(prevTabId)] = now;
        map[String(tabId)] = now;
        return persistTabActivity(map);
      });
    });
  }

  function onTabUpdated(tabId, changeInfo, tab) {
    if (hydrated && !autoDiscardEnabled) return;
    const isAudibleChange = typeof changeInfo?.audible === 'boolean';
    const isComplete = changeInfo?.status === 'complete';
    if (!isAudibleChange && !isComplete) return;
    const tabUrl = tab?.url || changeInfo?.url;
    if (tabUrl && !isSupportedYouTubeUrl(tabUrl)) return;
    if (isAudibleChange || isSupportedYouTubeUrl(tabUrl)) {
      onAutoDiscardTabEvent(tabId, () => markTabActivity(tabId));
    }
  }

  function onTabRemoved(tabId) {
    if (typeof tabId !== 'number') return;
    if (hydrated && !autoDiscardEnabled && activeTabByWindow.size === 0 && !tabActivityCache) return;
    for (const [winKey, activeId] of activeTabByWindow.entries()) {
      if (activeId === tabId) activeTabByWindow.delete(winKey);
    }
    let removedFromCache = false;
    if (tabActivityCache && Object.hasOwn(tabActivityCache, String(tabId))) {
      delete tabActivityCache[String(tabId)];
      removedFromCache = true;
    }
    onAutoDiscardTabEvent(tabId, () =>
      loadTabActivity().then((map) => {
        if (Object.hasOwn(map, String(tabId))) {
          delete map[String(tabId)];
          return persistTabActivity(map);
        }
        return removedFromCache ? persistTabActivity(map) : undefined;
      })
    );
  }

  function attachTabListeners() {
    if (tabListenersAttached) return;
    tabListenersAttached = true;
    if (ext?.tabs?.onActivated?.addListener) {
      ext.tabs.onActivated.addListener(onTabActivated);
    }
    if (ext?.tabs?.onUpdated?.addListener) {
      let attachedWithFilter = false;
      if (ext?.runtime?.getBrowserInfo) {
        try {
          ext.tabs.onUpdated.addListener(onTabUpdated, { properties: ['status', 'audible'] });
          attachedWithFilter = true;
        } catch {
          attachedWithFilter = false;
        }
      }
      if (!attachedWithFilter) {
        ext.tabs.onUpdated.addListener(onTabUpdated);
      }
    }
    if (ext?.tabs?.onRemoved?.addListener) {
      ext.tabs.onRemoved.addListener(onTabRemoved);
    }
  }

  function detachTabListeners() {
    if (!tabListenersAttached) return;
    tabListenersAttached = false;
    try { ext?.tabs?.onActivated?.removeListener?.(onTabActivated); } catch {}
    try { ext?.tabs?.onUpdated?.removeListener?.(onTabUpdated); } catch {}
    try { ext?.tabs?.onRemoved?.removeListener?.(onTabRemoved); } catch {}
  }

  function syncTabListeners() {
    if (autoDiscardEnabled) attachTabListeners();
    else detachTabListeners();
  }

  // Register synchronously at top level per MV3 spec; detached in syncAllFromConfig/hydrateOnWakeup when disabled.
  attachTabListeners();

  // --- SponsorBlock cross-tab proxy + L1/L2 cache ---
  function setBoundedL1(key, entry) {
    if (sbL1Cache.has(key)) sbL1Cache.delete(key);
    sbL1Cache.set(key, entry);
    while (sbL1Cache.size > SB_MAX_ENTRIES) {
      const oldest = sbL1Cache.keys().next().value;
      if (oldest === undefined) break;
      sbL1Cache.delete(oldest);
    }
  }

  const isFreshSbEntry = (v, now) =>
    Boolean(v && typeof v === 'object' && Number.isFinite(v.expiresAt) && v.expiresAt > now && Array.isArray(v.segments));

  function ensureSbL2Hydrated() {
    if (sbL2Hydrated) return Promise.resolve();
    if (sbL2HydratePromise) return sbL2HydratePromise;
    sbL2HydratePromise = (async () => {
      try {
        if (ext?.storage?.session?.get) {
          const data = await ext.storage.session.get(SB_CACHE_KEY);
          const store = data?.[SB_CACHE_KEY];
          if (store && typeof store === 'object') {
            const now = Date.now();
            for (const [k, v] of Object.entries(store)) {
              if (!sbL1Cache.has(k) && isFreshSbEntry(v, now)) setBoundedL1(k, v);
            }
          }
        }
      } catch {}
      sbL2Hydrated = true;
      sbL2HydratePromise = null;
    })();
    return sbL2HydratePromise;
  }

  async function writeSbL2(now) {
    try {
      if (!ext?.storage?.session?.set) return;
      if (!sbL2Hydrated) await ensureSbL2Hydrated();
      const entries = [];
      for (const [k, v] of sbL1Cache.entries()) {
        if (isFreshSbEntry(v, now)) entries.push([k, v]);
        else sbL1Cache.delete(k);
      }
      if (entries.length > SB_MAX_ENTRIES) {
        entries.sort((a, b) => a[1].expiresAt - b[1].expiresAt);
        entries.splice(0, entries.length - SB_MAX_ENTRIES);
      }
      await ext.storage.session.set({ [SB_CACHE_KEY]: Object.fromEntries(entries) });
    } catch {}
  }

  const sbL2Writer = makeThrottledWriter(1500, (_val, now) => enqueueSbL2(() => writeSbL2(now)));
  const enqueueSbL2Write = (now) => sbL2Writer.schedule(true, now);

  function getFreshSbL1(cacheKey, now) {
    const entry = sbL1Cache.get(cacheKey);
    if (!entry) return null;
    if (entry.expiresAt > now) return { ok: true, segments: entry.segments };
    sbL1Cache.delete(cacheKey);
    return null;
  }

  async function computeSha256Prefix4(videoId) {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || typeof subtle.digest !== 'function' || !TEXT_ENCODER) return null;
    const bytes = TEXT_ENCODER.encode(String(videoId));
    const buf = await subtle.digest('SHA-256', bytes);
    const arr = new Uint8Array(buf);
    if (arr.length < 2) return '';
    return ((arr[0] << 8) | arr[1]).toString(16).padStart(4, '0');
  }

  let cachedCatKey = '';
  let cachedCatEncoded = '';
  function normalizeCategories(rawCats) {
    if (!Array.isArray(rawCats) || rawCats.length === 0) return [];
    const out = [];
    for (let i = 0; i < rawCats.length; i++) {
      const c = rawCats[i];
      if (typeof c === 'string' && c.length > 0 && !out.includes(c)) out.push(c);
    }
    if (out.length > 1) out.sort();
    return out;
  }

  async function fetchSponsorBlockSegments(videoId, rawCategories) {
    if (!videoId || typeof videoId !== 'string' || videoId.length > 64) {
      return { ok: false };
    }
    const cats = normalizeCategories(rawCategories);
    if (cats.length === 0) {
      return { ok: true, segments: [] };
    }

    const catsKey = cats.join(',');
    const cacheKey = `${videoId}:${catsKey}`;
    const l1Hit = getFreshSbL1(cacheKey, Date.now());
    if (l1Hit) return l1Hit;

    if (sbInFlight.has(cacheKey)) {
      return sbInFlight.get(cacheKey);
    }

    const task = (async () => {
      try {
        if (!sbL2Hydrated) {
          await ensureSbL2Hydrated();
          const l2Hit = getFreshSbL1(cacheKey, Date.now());
          if (l2Hit) return l2Hit;
        }

        const prefix = await computeSha256Prefix4(videoId);
        if (!prefix || typeof globalThis.fetch !== 'function') {
          return { ok: false };
        }

        if (catsKey !== cachedCatKey) {
          cachedCatKey = catsKey;
          cachedCatEncoded = encodeURIComponent(JSON.stringify(cats));
        }
        const url = `https://sponsor.ajay.app/api/skipSegments/${prefix}?categories=${cachedCatEncoded}`;
        const ac = typeof globalThis.AbortController === 'function' ? new globalThis.AbortController() : null;
        const timeoutId =
          ac && typeof globalThis.setTimeout === 'function'
            ? globalThis.setTimeout(() => {
                try {
                  ac.abort();
                } catch {}
              }, 8_000)
            : null;
        let res;
        try {
          res = await globalThis.fetch(
            url,
            ac ? { credentials: 'omit', signal: ac.signal } : { credentials: 'omit' }
          );
        } finally {
          if (timeoutId !== null && typeof globalThis.clearTimeout === 'function') {
            globalThis.clearTimeout(timeoutId);
          }
        }
        const fetchedAt = Date.now();
        const cacheSegments = (segments) => {
          const entry = { segments, expiresAt: fetchedAt + SB_TTL_MS };
          setBoundedL1(cacheKey, entry);
          enqueueSbL2Write(fetchedAt).catch(() => {});
          return { ok: true, segments };
        };

        if (res.status === 404) {
          return cacheSegments([]);
        }
        if (!res.ok) {
          return { ok: false };
        }

        const json = await res.json();
        const match = Array.isArray(json) ? json.find((x) => x && x.videoID === videoId) : null;
        const segments = (match && Array.isArray(match.segments) ? match.segments : []).filter(
          (s) =>
            s &&
            Array.isArray(s.segment) &&
            s.segment.length >= 2 &&
            (!s.actionType || s.actionType === 'skip') &&
            Number.isFinite(s.segment[0]) &&
            Number.isFinite(s.segment[1]) &&
            s.segment[1] > s.segment[0] + 0.2
        );

        return cacheSegments(segments);
      } catch {
        return { ok: false };
      } finally {
        sbInFlight.delete(cacheKey);
      }
    })();

    sbInFlight.set(cacheKey, task);
    return task;
  }

  // --- Original Video Title Cross-Tab Cache (oEmbed) ---
  function setBoundedTitleL1(videoId, entry) {
    if (titleL1Cache.has(videoId)) titleL1Cache.delete(videoId);
    titleL1Cache.set(videoId, entry);
    while (titleL1Cache.size > TITLE_MAX_ENTRIES) titleL1Cache.delete(titleL1Cache.keys().next().value);
  }
  function ensureTitleL2Hydrated() {
    if (titleL2Hydrated) return Promise.resolve();
    if (titleL2HydratePromise) return titleL2HydratePromise;
    return (titleL2HydratePromise = (async () => {
      try {
        const raw = (await ext?.storage?.session?.get?.(TITLE_CACHE_KEY))?.[TITLE_CACHE_KEY];
        if (raw && typeof raw === 'object') {
          const now = Date.now();
          for (const [k, v] of Object.entries(raw)) {
            const exp = Number(v?.expiresAt) || 0;
            if (TITLE_VIDEO_ID_RE.test(k) && exp > now && !titleL1Cache.has(k)) {
              setBoundedTitleL1(k, { title: typeof v.title === 'string' && v.title ? v.title : null, notFound: Boolean(v.notFound), expiresAt: exp });
            }
          }
        }
      } catch {}
      titleL2Hydrated = true;
      titleL2HydratePromise = null;
    })());
  }
  const titleL2Writer = makeThrottledWriter(1500, (_v, now) => enqueueTitleL2(async () => {
    if (!ext?.storage?.session?.set) return;
    const obj = {};
    for (const [k, v] of titleL1Cache.entries()) if (v && v.expiresAt > now) obj[k] = v;
    try { await ext.storage.session.set({ [TITLE_CACHE_KEY]: obj }); } catch {}
  }));
  function getFreshTitleL1(videoId, now) {
    const e = titleL1Cache.get(videoId);
    if (!e) return null;
    if (e.expiresAt > now) return { ok: true, title: e.title, notFound: Boolean(e.notFound) };
    titleL1Cache.delete(videoId);
    return null;
  }
  async function fetchOriginalVideoTitle(videoId) {
    if (typeof videoId !== 'string' || !TITLE_VIDEO_ID_RE.test(videoId)) return { ok: false, title: null, notFound: false };
    const l1 = getFreshTitleL1(videoId, Date.now());
    if (l1) return l1;
    if (titleInFlight.has(videoId)) return titleInFlight.get(videoId);
    const task = (async () => {
      try {
        if (!titleL2Hydrated) {
          await ensureTitleL2Hydrated();
          const l2 = getFreshTitleL1(videoId, Date.now());
          if (l2) return l2;
        }
        if (typeof globalThis.fetch !== 'function') return { ok: false, title: null, notFound: false };
        const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
        const ac = typeof globalThis.AbortController === 'function' ? new globalThis.AbortController() : null;
        const tid = ac && typeof globalThis.setTimeout === 'function' ? globalThis.setTimeout(() => { try { ac.abort(); } catch {} }, 6_000) : null;
        let res;
        try {
          res = await globalThis.fetch(url, ac ? { credentials: 'omit', signal: ac.signal } : { credentials: 'omit' });
        } finally {
          if (tid !== null && typeof globalThis.clearTimeout === 'function') globalThis.clearTimeout(tid);
        }
        const now = Date.now();
        const store = (title, notFound) => {
          setBoundedTitleL1(videoId, { title, notFound, expiresAt: now + (title ? TITLE_TTL_MS : TITLE_NEG_TTL_MS) });
          titleL2Writer.schedule(true, now).catch(() => {});
          return { ok: true, title, notFound };
        };
        if (res.status === 401 || res.status === 403 || res.status === 404) return store(null, true);
        if (!res.ok) return { ok: false, title: null, notFound: false };
        const json = await res.json();
        const title = typeof json?.title === 'string' && json.title.trim() ? json.title.trim() : null;
        return store(title, !title);
      } catch {
        return { ok: false, title: null, notFound: false };
      } finally {
        titleInFlight.delete(videoId);
      }
    })();
    titleInFlight.set(videoId, task);
    return task;
  }

  // --- Lifecycle & Storage Listeners ---
  ext?.runtime?.onInstalled?.addListener?.((details) => {
    if (details?.reason === 'update') {
      updateChecker?.onExtensionUpdated?.().catch(() => {});
    }
    hydrateOnWakeup().catch(() => {});
  });
  ext?.runtime?.onStartup?.addListener?.(() => {
    hydrateOnWakeup().catch(() => {});
  });

  if (ext?.runtime?.onSuspend?.addListener) {
    ext.runtime.onSuspend.addListener(() => {
      if (typeof telemetryStore?.flush === 'function') Promise.resolve(telemetryStore.flush()).catch(() => {});
      flushTabActivityPersist().catch(() => {});
      sbL2Writer.flush().catch(() => {});
      titleL2Writer.flush().catch(() => {});
    });
  }

  if (ext?.storage?.onChanged?.addListener) {
    ext.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes?.[CONFIG_STORAGE_KEY]) return;
      syncAllFromConfig(changes[CONFIG_STORAGE_KEY].newValue).catch(() => {});
    });
  }

  function replyAsync(promise, sendResponse, fallback, wrapReport = false) {
    promise
      .then((res) => {
        if (typeof sendResponse === 'function') sendResponse(wrapReport ? { ok: true, report: res } : res);
      })
      .catch(() => {
        if (typeof sendResponse === 'function') sendResponse(fallback);
      });
    return true;
  }

  if (ext?.runtime?.onMessage?.addListener) {
    ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg.type !== 'string') return undefined;
      if (msg.type === 'SB_FETCH_SEGMENTS') return replyAsync(fetchSponsorBlockSegments(msg.videoId, msg.categories), sendResponse, { ok: false });
      if (msg.type === 'TITLE_FETCH_ORIGINAL') return replyAsync(fetchOriginalVideoTitle(msg.videoId), sendResponse, { ok: false, title: null, notFound: false });
      if (updateChecker) {
        if (msg.type === 'UPDATE_GET_STATE') return replyAsync(updateChecker.getState().then((state) => ({ ok: true, state })), sendResponse, { ok: false, state: null });
        if (msg.type === 'UPDATE_SET_CONFIG') return replyAsync(updateChecker.setConfig(msg.payload || {}), sendResponse, { ok: false });
        if (msg.type === 'UPDATE_CHECK_NOW') return replyAsync(updateChecker.checkForUpdate(msg.source), sendResponse, { ok: false });
        if (msg.type === 'UPDATE_APPLY_NOW') return replyAsync(updateChecker.applyNativeUpdate(), sendResponse, { ok: false });
        if (msg.type === 'UPDATE_OPEN_DOWNLOAD') return replyAsync(updateChecker.openDownload(msg.url), sendResponse, { ok: false });
      }
      if (!telemetryStore) return undefined;
      if (msg.type === 'TELEMETRY_INGEST') return replyAsync(telemetryStore.ingest(msg.payload), sendResponse, { ok: false });
      if (msg.type === 'TELEMETRY_GET_REPORT') return replyAsync(telemetryStore.getReport(), sendResponse, { ok: false, report: null }, true);
      if (msg.type === 'TELEMETRY_RESET') return replyAsync(telemetryStore.reset(), sendResponse, { ok: false, report: null }, true);
      return undefined;
    });
  }

  function isSupportedYouTubeUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    if (/^https:\/\/(?:www|m)\.youtube\.com(?:\/|$)/i.test(rawUrl)) return true;
    try {
      const u = new URL(rawUrl);
      return u.protocol === 'https:' && (u.hostname === 'www.youtube.com' || u.hostname === 'm.youtube.com');
    } catch {
      return false;
    }
  }

  // --- Native Keyboard Commands ---
  if (ext?.commands?.onCommand?.addListener) {
    ext.commands.onCommand.addListener(async (command) => {
      try {
        if (command === 'toggle-enabled' || command === 'toggle-flashbang') {
          const stored = await readStoredConfigRaw();
          const current = migrateConfig(stored);
          const next =
            command === 'toggle-enabled'
              ? { ...current, enabled: !current.enabled }
              : { ...current, flashbangDefender: !current.flashbangDefender };
          if (ext?.storage?.local?.set) {
            await ext.storage.local.set({ [CONFIG_STORAGE_KEY]: next });
          }
          await syncAllFromConfig(next);
        } else if (command === 'purge-ram') {
          if (!ext?.tabs?.query || !ext?.tabs?.sendMessage) return;
          const tabs = await ext.tabs.query({ active: true, currentWindow: true });
          const activeTab = Array.isArray(tabs) ? tabs[0] : null;
          if (activeTab && typeof activeTab.id === 'number' && isSupportedYouTubeUrl(activeTab.url)) {
            await Promise.resolve(ext.tabs.sendMessage(activeTab.id, { type: 'PURGE_NOW' })).catch(() => {});
          }
        }
      } catch {
        // Ignore command handler errors
      }
    });
  }

  // --- On-Demand Auto-Discard & Auto-Update Alarms ---
  if (ext?.alarms?.onAlarm?.addListener) {
    ext.alarms.onAlarm.addListener(async (alarm) => {
      if (!alarm) return;
      if (updateChecker && alarm.name === updateChecker.ALARM_NAME) {
        try {
          await updateChecker.checkForUpdate();
        } catch {}
        return;
      }
      if (alarm.name !== ALARM_NAME) return;
      try {
        const stored = await readStoredConfigRaw();
        const cfg = sanitizeConfig(stored);
        autoDiscardEnabled = Boolean(cfg.enabled && cfg.autoDiscardBackgroundTabs);
        if (!autoDiscardEnabled) return void (await syncDiscardAlarm(cfg));

        const maxIdleMs = (Number(cfg.autoDiscardMinutes) || 20) * 60_000;
        const now = Date.now();
        const activityMap = await loadTabActivity();
        let activityDirty = false;

        const tabs = await ext.tabs.query({ url: ['https://www.youtube.com/*', 'https://m.youtube.com/*'] });
        const hasCandidateTab = tabs.some((t) => typeof t.id === 'number' && !t.active && !t.audible && !t.pinned && !t.discarded && t.autoDiscardable !== false);

        for (const tab of tabs) {
          if (typeof tab.id !== 'number') continue;
          const tabKey = String(tab.id);
          if (tab.active || tab.audible) {
            if (hasCandidateTab && now - (Number(activityMap[tabKey]) || 0) >= 60_000) {
              activityMap[tabKey] = now;
              activityDirty = true;
            }
            continue;
          }
          if (tab.pinned || tab.discarded || tab.autoDiscardable === false) continue;

          const trackedTs = Number(activityMap[tabKey]) || 0;
          const accessedTs = Number(tab.lastAccessed) || 0;
          const lastSeen = Math.max(trackedTs, accessedTs);

          if (lastSeen === 0) {
            activityMap[tabKey] = now;
            activityDirty = true;
            continue;
          }

          if (now - lastSeen >= maxIdleMs && typeof ext.tabs?.discard === 'function') {
            Promise.resolve(ext.tabs.discard(tab.id)).catch(() => {});
          }
        }

        if (activityDirty) {
          await persistTabActivity(activityMap);
        }
      } catch {
        // Ignore alarm errors
      }
    });
  }

  hydrateOnWakeup().catch(() => {});
})();
