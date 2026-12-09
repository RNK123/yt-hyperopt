try {
  if (typeof importScripts === 'function') {
    if (!globalThis.__YTHO_CONFIG__) importScripts('config-shared.js');
    if (!globalThis.__YTHO_TELEMETRY_STORE__) importScripts('telemetry-store.js');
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
  const SB_MAX_ENTRIES = 100;

  /* @ytho-strip-start */
  function createFallbackConfigApi() {
    const CURRENT_CONFIG_VERSION = 14;
    const DEFAULT_CONFIG = Object.freeze({
      configVersion: CURRENT_CONFIG_VERSION, enabled: true, patchYtcfg: true, disableAmbientMode: true,
      disableLottieAnimations: true, timerScheduler: true,
      backgroundIntervalFloorMs: 1000, resizeLoopGuard: true, cssContainment: true, reduceBlurFilters: true,
      offloadOffscreenImages: true, imageOffloadMarginPx: 900, pruneLiveChat: true, maxLiveChatMessages: 120,
      silenceTelemetry: true, smartSpaHeapReset: true, spaNavResetThreshold: 75, domNodeResetThreshold: 55000,
      trimMediaBuffer: true, keepPastBufferSeconds: 30, codecPolicy: 'auto', autoDiscardBackgroundTabs: false,
      autoDiscardMinutes: 20, cdnPreconnect: true,
      disableRipples: true, disableHeavyTransitions: true, fastFullscreen: false, warpWatchPrefetch: true,
      warpBrowsePrefetch: true, warpHydrationBoost: true, instantWatchPaint: true, predictiveWatchUi: true, trimWatchPayload: true,
      cleanMenus: true, maxInitialSidebarItems: 12, proactiveAdShield: true, sponsorBlock: true,
      sponsorBlockCategories: Object.freeze(['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic']),
      flashbangDefender: true, flashbangBrightness: 55, flashbangContrast: 100, jsHeapResetMB: 1200,
      elementPoolCap: 40, maxInlinePreviewPlayers: 1,
    });
    const SB_CATEGORIES = new Set(['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic', 'preview', 'filler']);
    const CODEC_POLICIES = new Set(['auto', 'blockAV1', 'forceH264']);
    const INT_BOUNDS = [
      ['configVersion', 0, 1000], ['backgroundIntervalFloorMs', 250, 10000], ['imageOffloadMarginPx', 200, 4000],
      ['maxLiveChatMessages', 30, 500], ['spaNavResetThreshold', 0, 100], ['domNodeResetThreshold', 0, 100000],
      ['keepPastBufferSeconds', 20, 300], ['autoDiscardMinutes', 2, 240], ['maxInitialSidebarItems', 6, 40],
      ['flashbangBrightness', 20, 95], ['flashbangContrast', 80, 130], ['jsHeapResetMB', 0, 4096],
      ['elementPoolCap', 0, 75], ['maxInlinePreviewPlayers', 1, 12],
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
      for (const [k, maxLegacy] of [['spaNavResetThreshold', 35], ['domNodeResetThreshold', 30000], ['jsHeapResetMB', 700]]) {
        if (Number(next[k]) > 0 && Number(next[k]) <= maxLegacy) next[k] = DEFAULT_CONFIG[k];
      }
      if (Number(next.elementPoolCap) > 0 && (Number(next.elementPoolCap) <= 20 || (ver < 10 && Number(next.elementPoolCap) === 75))) next.elementPoolCap = DEFAULT_CONFIG.elementPoolCap;
      if (ver < 10 && Number(next.keepPastBufferSeconds) === 60) next.keepPastBufferSeconds = DEFAULT_CONFIG.keepPastBufferSeconds;
      if (ver < 10 && Number(next.imageOffloadMarginPx) === 1400) next.imageOffloadMarginPx = DEFAULT_CONFIG.imageOffloadMarginPx;
      if (ver === 12 && next.warpHydrationBoost === false) {
        next.warpHydrationBoost = true;
      }
      if (ver < 14) {
        next.fastFullscreen = false;
      }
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
    return (task) => {
      chain = chain.then(task, task);
      return chain;
    };
  }

  const TEXT_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;
  const sbL1Cache = new Map();
  const sbInFlight = new Map();
  let sbL2Hydrated = false;
  let sbL2HydratePromise = null;
  const enqueueSbL2 = makeQueue();

  const telemetryStore =
    globalThis.__YTHO_TELEMETRY_STORE__?.createTelemetryStore
      ? globalThis.__YTHO_TELEMETRY_STORE__.createTelemetryStore(ext)
      : null;

  function recordBackgroundError(code, err) {
    if (!telemetryStore) return;
    const msg = String(err?.message || err || '').slice(0, 120);
    telemetryStore
      .ingest({
        ts: Date.now(),
        events: [{ ts: Date.now(), mod: 'background', code: String(code || 'error').slice(0, 48), msg }],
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
      const active = Boolean(cfg && cfg.enabled && cfg.autoDiscardBackgroundTabs);
      if (!force && lastAlarmActive === active) return;
      lastAlarmActive = active;
      if (active) {
        const existing = ext.alarms.get ? await ext.alarms.get(ALARM_NAME) : null;
        if (!existing && ext.alarms.create) {
          ext.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
        }
      } else if (ext.alarms.clear) {
        await ext.alarms.clear(ALARM_NAME);
      }
    } catch {
      // Ignore alarm errors
    }
  }

  async function syncDnrRuleset(cfg, force = false) {
    try {
      if (!ext?.declarativeNetRequest?.updateEnabledRulesets) return;
      const enable = Boolean(cfg && cfg.enabled && cfg.silenceTelemetry);
      if (!force && lastDnrEnabled === enable) return;
      lastDnrEnabled = enable;
      await ext.declarativeNetRequest.updateEnabledRulesets(
        enable
          ? { enableRulesetIds: [DNR_RULESET_ID] }
          : { disableRulesetIds: [DNR_RULESET_ID] }
      );
    } catch {
      // Ignore DNR toggle errors
    }
  }

  async function syncActionBadge(cfg, force = false) {
    try {
      if (!ext?.action?.setBadgeText) return;
      const disabled = Boolean(cfg && cfg.enabled === false);
      if (!force && lastBadgeDisabled === disabled) return;
      lastBadgeDisabled = disabled;
      if (disabled) {
        await ext.action.setBadgeText({ text: 'OFF' });
        if (ext.action.setBadgeBackgroundColor) {
          await ext.action.setBadgeBackgroundColor({ color: '#ef4444' });
        }
        if (ext.action.setBadgeTextColor) {
          await ext.action.setBadgeTextColor({ color: '#ffffff' });
        }
      } else {
        await ext.action.setBadgeText({ text: '' });
      }
    } catch {
      // Ignore badge update errors
    }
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
        await syncAllFromConfig(cfg, true);
      } finally {
        initPromise = null;
      }
    })();
    return initPromise;
  }

  let hydratePromise = null;
  function hydrateOnWakeup() {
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

  let tabActTimer = null;
  let lastTabActWriteAt = 0;
  let pendingTabActMap = null;

  function flushTabActivityPersist() {
    if (tabActTimer !== null && typeof globalThis.clearTimeout === 'function') {
      globalThis.clearTimeout(tabActTimer);
      tabActTimer = null;
    }
    const map = pendingTabActMap;
    pendingTabActMap = null;
    if (!map) return Promise.resolve();
    lastTabActWriteAt = Date.now();
    return enqueueTabActivity(async () => {
      try { if (ext?.storage?.session?.set) await ext.storage.session.set({ [TAB_ACTIVITY_KEY]: { ...map } }); } catch {}
    });
  }

  function persistTabActivity(map) {
    pendingTabActMap = map;
    if (typeof globalThis.setTimeout !== 'function' || Date.now() - lastTabActWriteAt >= 1500) return flushTabActivityPersist();
    if (tabActTimer === null) tabActTimer = globalThis.setTimeout(() => { tabActTimer = null; flushTabActivityPersist().catch(() => {}); }, 1500);
    return Promise.resolve();
  }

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

  if (ext?.tabs?.onActivated?.addListener) {
    ext.tabs.onActivated.addListener((activeInfo) => {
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
    });
  }

  if (ext?.tabs?.onUpdated?.addListener) {
    ext.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (hydrated && !autoDiscardEnabled) return;
      const tabUrl = tab?.url || changeInfo?.url;
      if (tabUrl && !isSupportedYouTubeUrl(tabUrl)) return;
      if (typeof changeInfo?.audible === 'boolean' || (changeInfo?.status === 'complete' && isSupportedYouTubeUrl(tabUrl))) {
        onAutoDiscardTabEvent(tabId, () => markTabActivity(tabId));
      }
    });
  }

  if (ext?.tabs?.onRemoved?.addListener) {
    ext.tabs.onRemoved.addListener((tabId) => {
      if (typeof tabId !== 'number') return;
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
    });
  }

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
              if (
                !sbL1Cache.has(k) &&
                v &&
                typeof v === 'object' &&
                Number.isFinite(v.expiresAt) &&
                v.expiresAt > now &&
                Array.isArray(v.segments)
              ) {
                setBoundedL1(k, v);
              }
            }
          }
        }
      } catch {
        // Ignore session storage read errors
      }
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
        if (v && Number.isFinite(v.expiresAt) && v.expiresAt > now && Array.isArray(v.segments)) {
          entries.push([k, v]);
        } else {
          sbL1Cache.delete(k);
        }
      }
      if (entries.length > SB_MAX_ENTRIES) {
        entries.sort((a, b) => a[1].expiresAt - b[1].expiresAt);
        entries.splice(0, entries.length - SB_MAX_ENTRIES);
      }
      const nextStore = Object.fromEntries(entries);
      await ext.storage.session.set({ [SB_CACHE_KEY]: nextStore });
    } catch {
      // Ignore session storage errors
    }
  }

  let sbL2WriteTimer = null;
  let lastSbL2WriteAt = 0;

  function enqueueSbL2Write(now) {
    if (typeof globalThis.setTimeout !== 'function' || now - lastSbL2WriteAt >= 1500) {
      if (sbL2WriteTimer !== null && typeof globalThis.clearTimeout === 'function') {
        globalThis.clearTimeout(sbL2WriteTimer);
        sbL2WriteTimer = null;
      }
      lastSbL2WriteAt = now;
      return enqueueSbL2(() => writeSbL2(now));
    }
    if (sbL2WriteTimer === null) {
      sbL2WriteTimer = globalThis.setTimeout(() => {
        sbL2WriteTimer = null;
        lastSbL2WriteAt = Date.now();
        enqueueSbL2(() => writeSbL2(lastSbL2WriteAt)).catch(() => {});
      }, 1500);
    }
    return Promise.resolve();
  }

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

  function normalizeCategories(rawCats) {
    if (!Array.isArray(rawCats)) return [];
    const seen = new Set();
    const out = [];
    for (const c of rawCats) {
      if (typeof c === 'string' && c.length > 0 && !seen.has(c)) {
        seen.add(c);
        out.push(c);
      }
    }
    out.sort();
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

    const cacheKey = `${videoId}:${cats.join(',')}`;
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

        const encodedCats = encodeURIComponent(JSON.stringify(cats));
        const url = `https://sponsor.ajay.app/api/skipSegments/${prefix}?categories=${encodedCats}`;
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

  // --- Lifecycle & Storage Listeners ---
  if (ext?.runtime?.onInstalled?.addListener) {
    ext.runtime.onInstalled.addListener(() => {
      hydrateOnWakeup().catch(() => {});
    });
  }

  if (ext?.runtime?.onStartup?.addListener) {
    ext.runtime.onStartup.addListener(() => {
      hydrateOnWakeup().catch(() => {});
    });
  }

  if (ext?.runtime?.onSuspend?.addListener) {
    ext.runtime.onSuspend.addListener(() => {
      if (typeof telemetryStore?.flush === 'function') Promise.resolve(telemetryStore.flush()).catch(() => {});
      flushTabActivityPersist().catch(() => {});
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
      if (!telemetryStore) return undefined;
      if (msg.type === 'TELEMETRY_INGEST') return replyAsync(telemetryStore.ingest(msg.payload), sendResponse, { ok: false });
      if (msg.type === 'TELEMETRY_GET_REPORT') return replyAsync(telemetryStore.getReport(), sendResponse, { ok: false, report: null }, true);
      if (msg.type === 'TELEMETRY_RESET') return replyAsync(telemetryStore.reset(), sendResponse, { ok: false, report: null }, true);
      return undefined;
    });
  }

  function isSupportedYouTubeUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    if (
      rawUrl.startsWith('https://www.youtube.com/') ||
      rawUrl.startsWith('https://m.youtube.com/') ||
      rawUrl === 'https://www.youtube.com' ||
      rawUrl === 'https://m.youtube.com'
    ) {
      return true;
    }
    if (!rawUrl.startsWith('https://') && !rawUrl.startsWith('HTTPS://')) return false;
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

  // --- On-Demand Auto-Discard Alarm ---
  if (ext?.alarms?.onAlarm?.addListener) {
    ext.alarms.onAlarm.addListener(async (alarm) => {
      if (!alarm || alarm.name !== ALARM_NAME) return;
      try {
        const stored = await readStoredConfigRaw();
        const cfg = sanitizeConfig(stored);
        autoDiscardEnabled = Boolean(cfg.enabled && cfg.autoDiscardBackgroundTabs);
        if (!autoDiscardEnabled) {
          await syncDiscardAlarm(cfg);
          return;
        }

        const maxIdleMs = (Number(cfg.autoDiscardMinutes) || 20) * 60_000;
        const now = Date.now();
        const activityMap = await loadTabActivity();
        let activityDirty = false;

        const tabs = await ext.tabs.query({
          url: ['https://www.youtube.com/*', 'https://m.youtube.com/*'],
        });

        for (const tab of tabs) {
          if (typeof tab.id !== 'number') continue;
          if (tab.active || tab.audible) {
            activityMap[String(tab.id)] = now;
            activityDirty = true;
            continue;
          }
          if (tab.pinned || tab.discarded || tab.autoDiscardable === false) {
            continue;
          }

          const trackedTs = Number(activityMap[String(tab.id)]) || 0;
          const accessedTs = Number(tab.lastAccessed) || 0;
          const lastSeen = Math.max(trackedTs, accessedTs);

          if (lastSeen === 0) {
            activityMap[String(tab.id)] = now;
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
