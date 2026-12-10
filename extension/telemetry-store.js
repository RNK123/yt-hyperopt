(() => {
  'use strict';

  const TELEMETRY_STORAGE_KEY = 'ytHyperOptTelemetry';
  const SCHEMA_VERSION = 1;
  const MAX_TIMING_SAMPLES = 200;
  const MAX_DAILY_DAYS = 14;
  const MAX_RECENT_EVENTS = 40;
  const TIMING_BUCKETS = [
    'coldLoadFcpMs',
    'coldLoadToFinishMs',
    'coldLoadToPlayingMs',
    'spaNavToFinishMs',
    'spaNavToWatchPlayingMs',
    'spaNavToShortsPlayingMs',
    'fullscreenEnterMs',
    'fullscreenExitMs',
  ];
  const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const DAILY_FIELDS = ['sessions', 'spaNavs', 'boostHits', 'sponsorsSkipped', 'recoveries', 'longTasks'];
  const ALLOWED_TOTAL_KEYS = new Set([
    'sessions',
    'flushes',
    'longTasks',
    'ytcfgFlagsPatched',
    'backgroundTimersThrottled',
    'dampenedResizeLoops',
    'ripplesNeutralized',
    'preconnectsInjected',
    'imagesOffloaded',
    'imagesRestored',
    'liveChatPruned',
    'previewPlayersCleaned',
    'telemetrySilenced',
    'mseTrimsPerformed',
    'mseSecondsFreed',
    'spaNavCount',
    'hardResetsTriggered',
    'watchNextPrefetched',
    'watchNextHits',
    'getWatchPrefetched',
    'getWatchHits',
    'getWatchCacheHits',
    'getWatchSplitFastPaths',
    'getWatchMisses',
    'browsePrefetched',
    'browseHits',
    'payloadItemsTrimmed',
    'sponsorsSkipped',
    'sponsorSecondsSaved',
    'schedulerJobsPromoted',
    'playerShieldPatched',
    'playerShieldRecoveries',
    'playerShieldToastsHidden',
  ]);

  function detectBrowser(ext) {
    try {
      const ua = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
        ? navigator.userAgent
        : '';
      if (/Firefox\//i.test(ua)) return 'firefox';
      if (ext?.runtime?.getBrowserInfo) return 'firefox';
    } catch {
      // Ignore UA detection errors
    }
    return 'chromium';
  }

  function getExtensionVersion(ext) {
    try {
      const ver = ext?.runtime?.getManifest?.()?.version;
      if (typeof ver === 'string' && ver.length > 0) return ver;
    } catch {
      // Ignore manifest read errors
    }
    return 'unknown';
  }

  const isNonNegNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const isPosNum = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
  const capArray = (arr, max) => { if (arr.length > max) arr.splice(0, arr.length - max); };

  function toDayKey(ts) {
    let d = new Date(Number.isFinite(ts) ? ts : Date.now());
    if (Number.isNaN(d.getTime())) d = new Date();
    return d.toISOString().slice(0, 10);
  }

  const RESOURCE_KEYS = ['peakJsHeapMB', 'lastJsHeapMB', 'peakDomNodes', 'lastDomNodes', 'maxLongTaskMs'];
  const HIT_RATE_SPECS = [
    ['getWatchPct', 'getWatchHits', 'getWatchPrefetched'],
    ['watchNextPct', 'watchNextHits', 'watchNextPrefetched'],
    ['browsePct', 'browseHits', 'browsePrefetched'],
  ];

  function createEmptyState(ext) {
    const now = Date.now();
    const timings = {};
    for (const bucket of TIMING_BUCKETS) timings[bucket] = [];
    return {
      schemaVersion: SCHEMA_VERSION,
      extensionVersion: getExtensionVersion(ext),
      browser: detectBrowser(ext),
      createdAt: now,
      updatedAt: now,
      totals: { sessions: 0, flushes: 0, longTasks: 0 },
      timings,
      resources: { peakJsHeapMB: null, lastJsHeapMB: null, peakDomNodes: 0, lastDomNodes: 0, maxLongTaskMs: 0 },
      daily: {},
      recentEvents: [],
    };
  }

  function sanitizeState(raw, ext) {
    const base = createEmptyState(ext);
    if (!raw || typeof raw !== 'object') return base;

    base.extensionVersion = getExtensionVersion(ext) || raw.extensionVersion || base.extensionVersion;
    base.browser = typeof raw.browser === 'string' ? raw.browser : base.browser;
    base.createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : base.createdAt;
    base.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : base.updatedAt;

    if (raw.totals && typeof raw.totals === 'object') {
      for (const [k, v] of Object.entries(raw.totals)) {
        if (ALLOWED_TOTAL_KEYS.has(k) && isNonNegNum(v)) base.totals[k] = Math.round(v);
      }
    }

    if (raw.timings && typeof raw.timings === 'object') {
      for (const bucket of TIMING_BUCKETS) {
        const arr = raw.timings[bucket];
        if (Array.isArray(arr)) base.timings[bucket] = arr.filter(isNonNegNum).slice(-MAX_TIMING_SAMPLES);
      }
    }

    if (raw.resources && typeof raw.resources === 'object') {
      const r = raw.resources;
      for (const k of RESOURCE_KEYS) {
        if (typeof r[k] === 'number' && Number.isFinite(r[k])) base.resources[k] = r[k];
      }
    }

    if (raw.daily && typeof raw.daily === 'object') {
      const cleanDaily = {};
      for (const [dayKey, entry] of Object.entries(raw.daily)) {
        if (!DAY_KEY_RE.test(dayKey) || !entry || typeof entry !== 'object') continue;
        const cleanEntry = {};
        for (const field of DAILY_FIELDS) {
          const val = Number(entry[field]);
          cleanEntry[field] = Number.isFinite(val) && val >= 0 ? Math.round(val) : 0;
        }
        cleanDaily[dayKey] = cleanEntry;
      }
      base.daily = cleanDaily;
      pruneDailyMap(base.daily);
    }

    if (Array.isArray(raw.recentEvents)) {
      base.recentEvents = raw.recentEvents.slice(-MAX_RECENT_EVENTS);
    }

    return base;
  }

  function pruneDailyMap(daily) {
    const keys = Object.keys(daily).sort();
    while (keys.length > MAX_DAILY_DAYS) {
      const oldest = keys.shift();
      delete daily[oldest];
    }
  }

  function computePercentiles(samples) {
    if (!Array.isArray(samples) || samples.length === 0) return null;
    const sorted = [...samples].sort((a, b) => a - b);
    const n = sorted.length;
    let sum = 0;
    for (let i = 0; i < n; i += 1) sum += sorted[i];
    const at = (p) => sorted[Math.min(n - 1, Math.max(0, Math.ceil(n * p) - 1))];
    return {
      count: n,
      avgMs: Math.round(sum / n),
      p50Ms: Math.round(at(0.5)),
      p95Ms: Math.round(at(0.95)),
      minMs: Math.round(sorted[0]),
      maxMs: Math.round(sorted[n - 1]),
    };
  }

  function computeHitRate(hits, prefetched) {
    const h = Number(hits) || 0;
    const p = Number(prefetched) || 0;
    if (p <= 0) return null;
    return Math.min(100, Math.round((h / p) * 100));
  }

  function buildReport(state) {
    const t = state.totals || {};
    const timingSummary = {};
    for (const bucket of TIMING_BUCKETS) {
      timingSummary[bucket] = computePercentiles(state.timings?.[bucket]);
    }

    let totalPrefetched = 0;
    let totalHits = 0;
    const prefetchHitRates = {};
    for (const [outKey, hitKey, prefKey] of HIT_RATE_SPECS) {
      const h = t[hitKey] || 0;
      const p = t[prefKey] || 0;
      totalHits += h;
      totalPrefetched += p;
      prefetchHitRates[outKey] = computeHitRate(h, p);
    }
    prefetchHitRates.overallPct = computeHitRate(totalHits, totalPrefetched);

    return {
      schemaVersion: state.schemaVersion,
      generatedAt: new Date().toISOString(),
      extensionVersion: state.extensionVersion,
      browser: state.browser,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      daysTracked: Object.keys(state.daily || {}).length,
      sessions: t.sessions || 0,
      flushes: t.flushes || 0,
      timings: timingSummary,
      prefetchHitRates,
      resources: { ...state.resources },
      totals: { ...t },
      daily: { ...state.daily },
      recentEvents: [...(state.recentEvents || [])],
    };
  }

  function mergeBatchIntoState(state, batch, ext) {
    if (!batch || typeof batch !== 'object') return false;
    const ts = Number.isFinite(batch.ts) ? batch.ts : Date.now();
    const dayKey = toDayKey(ts);
    const ver = getExtensionVersion(ext);

    state.extensionVersion = ver;
    state.updatedAt = ts;
    state.totals.flushes = (state.totals.flushes || 0) + 1;
    if (batch.newSession) {
      state.totals.sessions = (state.totals.sessions || 0) + 1;
    }

    if (!state.daily[dayKey]) {
      const emptyDay = {};
      for (const f of DAILY_FIELDS) emptyDay[f] = 0;
      state.daily[dayKey] = emptyDay;
    }
    const day = state.daily[dayKey];
    if (batch.newSession) day.sessions += 1;

    if (batch.deltas && typeof batch.deltas === 'object') {
      const posInt = (k) => Math.max(0, Math.round(Number(batch.deltas[k]) || 0));
      for (const [key, rawVal] of Object.entries(batch.deltas)) {
        if (!ALLOWED_TOTAL_KEYS.has(key)) continue;
        const val = Number(rawVal);
        if (!Number.isFinite(val) || val <= 0) continue;
        const rounded = Math.round(val);
        const prev = Object.hasOwn(state.totals, key) ? state.totals[key] : 0;
        state.totals[key] = prev + rounded;
      }
      day.spaNavs += posInt('spaNavCount');
      day.boostHits += posInt('getWatchHits') + posInt('browseHits');
      day.sponsorsSkipped += posInt('sponsorsSkipped');
      day.recoveries += posInt('playerShieldRecoveries');
    }

    if (batch.timings && typeof batch.timings === 'object') {
      for (const bucket of TIMING_BUCKETS) {
        const incoming = batch.timings[bucket];
        if (!Array.isArray(incoming) || incoming.length === 0) continue;
        const target = state.timings[bucket];
        for (let i = 0; i < incoming.length; i += 1) {
          const v = Number(incoming[i]);
          if (Number.isFinite(v) && v >= 0) target.push(Math.round(v));
        }
        capArray(target, MAX_TIMING_SAMPLES);
      }
    }

    if (batch.resources && typeof batch.resources === 'object') {
      const r = batch.resources;
      if (isPosNum(r.jsHeapMB)) {
        const heap = Math.round(r.jsHeapMB);
        state.resources.lastJsHeapMB = heap;
        if (state.resources.peakJsHeapMB === null || r.jsHeapMB > state.resources.peakJsHeapMB) state.resources.peakJsHeapMB = heap;
      }
      if (isPosNum(r.domNodes)) {
        const dom = Math.round(r.domNodes);
        state.resources.lastDomNodes = dom;
        if (r.domNodes > state.resources.peakDomNodes) state.resources.peakDomNodes = dom;
      }
      if (isPosNum(r.longTasks)) {
        const lt = Math.round(r.longTasks);
        state.totals.longTasks = (state.totals.longTasks || 0) + lt;
        day.longTasks += lt;
      }
      if (isPosNum(r.maxLongTaskMs) && r.maxLongTaskMs > state.resources.maxLongTaskMs) {
        state.resources.maxLongTaskMs = Math.round(r.maxLongTaskMs);
      }
    }

    if (Array.isArray(batch.events) && batch.events.length > 0) {
      for (let i = 0; i < batch.events.length; i += 1) {
        const ev = batch.events[i];
        if (!ev || typeof ev !== 'object') continue;
        state.recentEvents.push({
          ts: Number.isFinite(ev.ts) ? ev.ts : ts,
          mod: typeof ev.mod === 'string' ? ev.mod.slice(0, 32) : 'core',
          code: typeof ev.code === 'string' ? ev.code.slice(0, 48) : 'event',
          msg: typeof ev.msg === 'string' ? ev.msg.slice(0, 120) : '',
          ver,
        });
      }
      capArray(state.recentEvents, MAX_RECENT_EVENTS);
    }

    pruneDailyMap(state.daily);
    return true;
  }

  const PERSIST_DEBOUNCE_MS = 6000;

  function createTelemetryStore(ext) {
    let cachedState = null;
    let loadPromise = null;
    let writeChain = Promise.resolve();
    let dirty = false;
    let persistTimer = null;

    async function ensureLoaded() {
      if (cachedState) return cachedState;
      if (loadPromise) return loadPromise;
      loadPromise = (async () => {
        try {
          if (ext?.storage?.local?.get) {
            const data = await ext.storage.local.get(TELEMETRY_STORAGE_KEY);
            cachedState = sanitizeState(data?.[TELEMETRY_STORAGE_KEY], ext);
          } else {
            cachedState = createEmptyState(ext);
          }
        } catch {
          cachedState = createEmptyState(ext);
        } finally {
          loadPromise = null;
        }
        return cachedState;
      })();
      return loadPromise;
    }

    async function persistState(state) {
      try {
        if (ext?.storage?.local?.set) {
          await ext.storage.local.set({ [TELEMETRY_STORAGE_KEY]: state });
        }
      } catch {
        // Ignore storage quota or write errors
      }
    }

    function clearPersistTimer() {
      if (persistTimer !== null && typeof globalThis.clearTimeout === 'function') {
        globalThis.clearTimeout(persistTimer);
        persistTimer = null;
      }
    }

    async function flushDirty() {
      clearPersistTimer();
      if (!dirty || !cachedState) return;
      dirty = false;
      await persistState(cachedState);
    }

    function schedulePersist() {
      dirty = true;
      if (typeof globalThis.setTimeout !== 'function') {
        return flushDirty();
      }
      if (persistTimer !== null) return Promise.resolve();
      persistTimer = globalThis.setTimeout(() => {
        persistTimer = null;
        enqueue(() => flushDirty()).catch(() => {});
      }, PERSIST_DEBOUNCE_MS);
      persistTimer?.unref?.();
      return Promise.resolve();
    }

    function enqueue(task) {
      const next = writeChain.then(task, task);
      writeChain = next.catch(() => {});
      return next;
    }

    return {
      ingest(batch) {
        return enqueue(async () => {
          const state = await ensureLoaded();
          if (!mergeBatchIntoState(state, batch, ext)) {
            return { ok: false };
          }
          await schedulePersist();
          return { ok: true };
        });
      },
      flush() {
        return enqueue(async () => {
          await flushDirty();
        });
      },
      getReport() {
        return enqueue(async () => {
          const state = await ensureLoaded();
          if (dirty) await flushDirty();
          return buildReport(state);
        });
      },
      reset() {
        return enqueue(async () => {
          clearPersistTimer();
          dirty = false;
          cachedState = createEmptyState(ext);
          await persistState(cachedState);
          return buildReport(cachedState);
        });
      },
    };
  }

  globalThis.__YTHO_TELEMETRY_STORE__ = Object.freeze({
    TELEMETRY_STORAGE_KEY,
    createTelemetryStore,
    computePercentiles,
    buildReport,
  });
})();
