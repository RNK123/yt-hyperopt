(() => {
  'use strict';

  const TELEMETRY_STORAGE_KEY = 'ytHyperOptTelemetry';
  const SCHEMA_VERSION = 1;
  const MAX_TIMING_SAMPLES = 200;
  const MAX_VERSION_TIMING_SAMPLES = 100;
  const MAX_VERSIONS = 5;
  const MAX_DAILY_DAYS = 14;
  const MAX_RECENT_EVENTS = 40;
  const TIMING_BUCKETS = [
    'coldLoadFcpMs',
    'coldLoadLcpMs',
    'coldLoadToFinishMs',
    'coldLoadToPlayingMs',
    'spaNavToFinishMs',
    'spaNavToWatchPlayingMs',
    'spaNavToShortsPlayingMs',
    'shortsCommentOpenMs',
    'fullscreenEnterMs',
    'fullscreenExitMs',
    'seekMs',
    'rebufferMs',
    'interactionMs',
  ];
  const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const DAILY_FIELDS = [
    'sessions',
    'spaNavs',
    'boostHits',
    'sponsorsSkipped',
    'recoveries',
    'hardResets',
    'peakDomNodes',
    'longTasks',
    'slowInteractions',
    'rebuffers',
    'coldPlaySum',
    'coldPlayN',
    'spaFinSum',
    'spaFinN',
    'fsEnterSum',
    'fsEnterN',
    'interSum',
    'interN',
  ];
  const DAILY_TIMING_ACC = [
    ['coldLoadToPlayingMs', 'coldPlaySum', 'coldPlayN'],
    ['spaNavToFinishMs', 'spaFinSum', 'spaFinN'],
    ['fullscreenEnterMs', 'fsEnterSum', 'fsEnterN'],
    ['interactionMs', 'interSum', 'interN'],
  ];
  const ALLOWED_TOTAL_KEYS = new Set([
    'sessions',
    'flushes',
    'longTasks',
    'slowInteractions',
    'rebuffers',
    'totalVideoFrames',
    'droppedVideoFrames',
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
    'titlesRestored',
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

  const RESOURCE_KEYS = ['peakJsHeapMB', 'lastJsHeapMB', 'peakDomNodes', 'lastDomNodes', 'maxLongTaskMs', 'maxInteractionMs'];
  const HIT_RATE_SPECS = [
    ['getWatchPct', 'getWatchHits', 'getWatchPrefetched'],
    ['watchNextPct', 'watchNextHits', 'watchNextPrefetched'],
    ['browsePct', 'browseHits', 'browsePrefetched'],
  ];

  function createEmptyTimings() {
    const timings = {};
    for (const bucket of TIMING_BUCKETS) timings[bucket] = [];
    return timings;
  }

  const VERSION_COUNTER_FIELDS = [
    'sessions',
    'spaNavs',
    'longTasks',
    'slowInteractions',
    'rebuffers',
    'hardResets',
    'recoveries',
    'peakDomNodes',
    'totalVideoFrames',
    'droppedVideoFrames',
    'getWatchPrefetched',
    'getWatchHits',
    'watchNextPrefetched',
    'watchNextHits',
    'browsePrefetched',
    'browseHits',
  ];

  function createEmptyVersionEntry(ts) {
    return {
      firstSeen: ts,
      lastSeen: ts,
      sessions: 0,
      spaNavs: 0,
      longTasks: 0,
      slowInteractions: 0,
      rebuffers: 0,
      hardResets: 0,
      recoveries: 0,
      peakDomNodes: 0,
      peakJsHeapMB: null,
      totalVideoFrames: 0,
      droppedVideoFrames: 0,
      getWatchPrefetched: 0,
      getWatchHits: 0,
      watchNextPrefetched: 0,
      watchNextHits: 0,
      browsePrefetched: 0,
      browseHits: 0,
      timings: createEmptyTimings(),
    };
  }

  function pruneVersionMap(byVersion) {
    const entries = Object.entries(byVersion);
    if (entries.length <= MAX_VERSIONS) return;
    entries.sort((a, b) => (a[1]?.lastSeen || 0) - (b[1]?.lastSeen || 0));
    const excess = entries.length - MAX_VERSIONS;
    for (let i = 0; i < excess; i += 1) {
      delete byVersion[entries[i][0]];
    }
  }

  function createEmptyState(ext) {
    const now = Date.now();
    return {
      schemaVersion: SCHEMA_VERSION,
      extensionVersion: getExtensionVersion(ext),
      browser: detectBrowser(ext),
      capabilities: { longTask: null, memory: null },
      createdAt: now,
      updatedAt: now,
      totals: { sessions: 0, flushes: 0, longTasks: 0, slowInteractions: 0, rebuffers: 0, totalVideoFrames: 0, droppedVideoFrames: 0 },
      timings: createEmptyTimings(),
      resources: { peakJsHeapMB: null, lastJsHeapMB: null, peakDomNodes: 0, lastDomNodes: 0, maxLongTaskMs: 0, maxInteractionMs: 0 },
      daily: {},
      byVersion: {},
      recentEvents: [],
    };
  }

  function sanitizeState(raw, ext) {
    const base = createEmptyState(ext);
    if (!raw || typeof raw !== 'object') return base;

    base.extensionVersion = getExtensionVersion(ext) || raw.extensionVersion || base.extensionVersion;
    base.browser = typeof raw.browser === 'string' ? raw.browser : base.browser;
    if (raw.capabilities && typeof raw.capabilities === 'object') {
      if (typeof raw.capabilities.longTask === 'boolean') base.capabilities.longTask = raw.capabilities.longTask;
      if (typeof raw.capabilities.memory === 'boolean') base.capabilities.memory = raw.capabilities.memory;
    }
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

    if (raw.byVersion && typeof raw.byVersion === 'object') {
      const cleanVersions = {};
      for (const [verKey, entry] of Object.entries(raw.byVersion)) {
        if (!verKey || verKey.length > 32 || !entry || typeof entry !== 'object') continue;
        const clean = createEmptyVersionEntry(Number.isFinite(entry.firstSeen) ? entry.firstSeen : base.createdAt);
        clean.lastSeen = Number.isFinite(entry.lastSeen) ? entry.lastSeen : clean.firstSeen;
        for (const f of VERSION_COUNTER_FIELDS) {
          const val = Number(entry[f]);
          clean[f] = Number.isFinite(val) && val >= 0 ? Math.round(val) : 0;
        }
        if (typeof entry.peakJsHeapMB === 'number' && Number.isFinite(entry.peakJsHeapMB) && entry.peakJsHeapMB > 0) {
          clean.peakJsHeapMB = Math.round(entry.peakJsHeapMB);
        }
        if (entry.timings && typeof entry.timings === 'object') {
          for (const bucket of TIMING_BUCKETS) {
            const arr = entry.timings[bucket];
            if (Array.isArray(arr)) clean.timings[bucket] = arr.filter(isNonNegNum).slice(-MAX_VERSION_TIMING_SAMPLES);
          }
        }
        cleanVersions[verKey] = clean;
      }
      base.byVersion = cleanVersions;
      pruneVersionMap(base.byVersion);
    }

    if (Array.isArray(raw.recentEvents)) {
      base.recentEvents = raw.recentEvents.slice(-MAX_RECENT_EVENTS);
    }

    return base;
  }

  function pruneDailyMap(daily) {
    const keys = Object.keys(daily).sort();
    const excess = keys.length - MAX_DAILY_DAYS;
    for (let i = 0; i < excess; i += 1) {
      delete daily[keys[i]];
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

    const totalFrames = t.totalVideoFrames || 0;
    const droppedFrames = t.droppedVideoFrames || 0;
    const videoQuality = {
      totalFrames,
      droppedFrames,
      droppedPct: totalFrames > 0 ? +((droppedFrames / totalFrames) * 100).toFixed(2) : null,
    };

    const byVersionSummary = {};
    for (const [verKey, entry] of Object.entries(state.byVersion || {})) {
      const verTimings = {};
      for (const bucket of TIMING_BUCKETS) {
        const p = computePercentiles(entry.timings?.[bucket]);
        if (p) verTimings[bucket] = p;
      }
      let vTotalPrefetched = 0;
      let vTotalHits = 0;
      const verPrefetchHitRates = {};
      for (const [outKey, hitKey, prefKey] of HIT_RATE_SPECS) {
        const h = entry[hitKey] || 0;
        const p = entry[prefKey] || 0;
        vTotalHits += h;
        vTotalPrefetched += p;
        verPrefetchHitRates[outKey] = computeHitRate(h, p);
      }
      verPrefetchHitRates.overallPct = computeHitRate(vTotalHits, vTotalPrefetched);
      byVersionSummary[verKey] = {
        firstSeen: entry.firstSeen,
        lastSeen: entry.lastSeen,
        sessions: entry.sessions || 0,
        spaNavs: entry.spaNavs || 0,
        longTasks: entry.longTasks || 0,
        slowInteractions: entry.slowInteractions || 0,
        rebuffers: entry.rebuffers || 0,
        hardResets: entry.hardResets || 0,
        recoveries: entry.recoveries || 0,
        peakDomNodes: entry.peakDomNodes || 0,
        peakJsHeapMB: entry.peakJsHeapMB ?? null,
        droppedPct: entry.totalVideoFrames > 0 ? +((entry.droppedVideoFrames / entry.totalVideoFrames) * 100).toFixed(2) : null,
        prefetchHitRates: verPrefetchHitRates,
        timings: verTimings,
      };
    }

    const activeVer =
      state.extensionVersion && state.byVersion && Object.prototype.hasOwnProperty.call(state.byVersion, state.extensionVersion)
        ? state.byVersion[state.extensionVersion]
        : null;
    const alertScope = activeVer ? 'currentVersion' : 'lifetime';
    const alertSource = activeVer || t;
    const alerts = [];
    const alertHardResets = activeVer ? activeVer.hardResets || 0 : t.hardResetsTriggered || 0;
    if (alertHardResets >= 5) alerts.push(`${alertHardResets} hard_resets (${alertScope})`);
    for (const [outKey, hitKey, prefKey] of HIT_RATE_SPECS) {
      const p = alertSource[prefKey] || 0;
      const hVal = computeHitRate(alertSource[hitKey] || 0, p);
      if (p >= 20 && hVal !== null && hVal < 25) {
        const label = outKey.replace(/Pct$/, '');
        alerts.push(`low ${label} prefetch hit rate (${hVal}%, n=${p})`);
      }
    }
    const alertInp = activeVer
      ? computePercentiles(activeVer.timings?.interactionMs)
      : timingSummary.interactionMs;
    if (alertInp?.p95Ms != null && alertInp.p95Ms >= 200) {
      alerts.push(`high INP p95 (${alertInp.p95Ms}ms)`);
    }

    return {
      schemaVersion: state.schemaVersion,
      generatedAt: new Date().toISOString(),
      extensionVersion: state.extensionVersion,
      browser: state.browser,
      capabilities: { ...(state.capabilities || { longTask: null, memory: null }) },
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      daysTracked: Object.keys(state.daily || {}).length,
      sessions: t.sessions || 0,
      flushes: t.flushes || 0,
      timings: timingSummary,
      prefetchHitRates,
      videoQuality,
      alertScope,
      alerts,
      resources: { ...state.resources },
      totals: { ...t },
      daily: { ...state.daily },
      byVersion: byVersionSummary,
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
    if (batch.capabilities && typeof batch.capabilities === 'object') {
      if (!state.capabilities || typeof state.capabilities !== 'object') {
        state.capabilities = { longTask: null, memory: null };
      }
      if (typeof batch.capabilities.longTask === 'boolean') state.capabilities.longTask = batch.capabilities.longTask;
      if (typeof batch.capabilities.memory === 'boolean') state.capabilities.memory = batch.capabilities.memory;
    }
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

    if (!state.byVersion || typeof state.byVersion !== 'object') state.byVersion = {};
    const hasIncomingTimings = Boolean(
      batch.timings &&
      typeof batch.timings === 'object' &&
      TIMING_BUCKETS.some((b) => Array.isArray(batch.timings[b]) && batch.timings[b].length > 0)
    );
    const hasIncomingSpa = Number(batch.deltas?.spaNavCount) > 0;
    let verEntry = state.byVersion[ver] || null;
    if (!verEntry && (batch.newSession || hasIncomingTimings || hasIncomingSpa)) {
      verEntry = createEmptyVersionEntry(ts);
      state.byVersion[ver] = verEntry;
    }
    let changed = Boolean(batch.newSession);
    if (verEntry) {
      verEntry.lastSeen = ts;
      if (batch.newSession) verEntry.sessions += 1;
    }

    if (batch.deltas && typeof batch.deltas === 'object') {
      const posInt = (k) => Math.max(0, Math.round(Number(batch.deltas[k]) || 0));
      for (const [key, rawVal] of Object.entries(batch.deltas)) {
        if (!ALLOWED_TOTAL_KEYS.has(key)) continue;
        const val = Number(rawVal);
        if (!Number.isFinite(val) || val <= 0) continue;
        const rounded = Math.round(val);
        const prev = Object.hasOwn(state.totals, key) ? state.totals[key] : 0;
        state.totals[key] = prev + rounded;
        changed = true;
      }
      const spaDelta = posInt('spaNavCount');
      const recDelta = posInt('playerShieldRecoveries');
      const hrDelta = posInt('hardResetsTriggered');
      day.spaNavs += spaDelta;
      day.boostHits += posInt('getWatchHits') + posInt('browseHits');
      day.sponsorsSkipped += posInt('sponsorsSkipped');
      day.recoveries += recDelta;
      day.hardResets = (day.hardResets || 0) + hrDelta;
      if (verEntry) {
        verEntry.spaNavs += spaDelta;
        verEntry.recoveries = (verEntry.recoveries || 0) + recDelta;
        verEntry.hardResets = (verEntry.hardResets || 0) + hrDelta;
        for (const k of ['getWatchPrefetched', 'getWatchHits', 'watchNextPrefetched', 'watchNextHits', 'browsePrefetched', 'browseHits']) {
          verEntry[k] = (verEntry[k] || 0) + posInt(k);
        }
      }
    }

    if (batch.timings && typeof batch.timings === 'object') {
      for (const bucket of TIMING_BUCKETS) {
        const incoming = batch.timings[bucket];
        if (!Array.isArray(incoming) || incoming.length === 0) continue;
        const target = state.timings[bucket];
        const verTarget = verEntry?.timings?.[bucket] || null;
        const dailyAcc = DAILY_TIMING_ACC.find((entry) => entry[0] === bucket) || null;
        const maxVal = bucket === 'coldLoadToPlayingMs' ? 20_000 : Infinity;
        for (let i = 0; i < incoming.length; i += 1) {
          const v = Number(incoming[i]);
          if (Number.isFinite(v) && v >= 0 && v <= maxVal) {
            const rounded = Math.round(v);
            target.push(rounded);
            if (verTarget) verTarget.push(rounded);
            if (dailyAcc) {
              day[dailyAcc[1]] = (day[dailyAcc[1]] || 0) + rounded;
              day[dailyAcc[2]] = (day[dailyAcc[2]] || 0) + 1;
            }
            changed = true;
          }
        }
        capArray(target, MAX_TIMING_SAMPLES);
        if (verTarget) capArray(verTarget, MAX_VERSION_TIMING_SAMPLES);
      }
    }

    if (batch.resources && typeof batch.resources === 'object') {
      const r = batch.resources;
      if (isPosNum(r.jsHeapMB)) {
        const heap = Math.round(r.jsHeapMB);
        if (state.resources.lastJsHeapMB !== heap) changed = true;
        state.resources.lastJsHeapMB = heap;
        if (state.resources.peakJsHeapMB === null || heap > state.resources.peakJsHeapMB) {
          state.resources.peakJsHeapMB = heap;
          changed = true;
        }
        if (verEntry && (verEntry.peakJsHeapMB === null || heap > verEntry.peakJsHeapMB)) {
          verEntry.peakJsHeapMB = heap;
          changed = true;
        }
      }
      if (isPosNum(r.domNodes)) {
        const dom = Math.round(r.domNodes);
        if (state.resources.lastDomNodes !== dom) changed = true;
        state.resources.lastDomNodes = dom;
        if (dom > state.resources.peakDomNodes) {
          state.resources.peakDomNodes = dom;
          changed = true;
        }
        if (dom > (day.peakDomNodes || 0)) {
          day.peakDomNodes = dom;
          changed = true;
        }
        if (verEntry && dom > (verEntry.peakDomNodes || 0)) {
          verEntry.peakDomNodes = dom;
          changed = true;
        }
      }
      if (isPosNum(r.longTasks)) {
        const lt = Math.round(r.longTasks);
        state.totals.longTasks = (state.totals.longTasks || 0) + lt;
        day.longTasks += lt;
        if (verEntry) verEntry.longTasks = (verEntry.longTasks || 0) + lt;
        changed = true;
      }
      if (isPosNum(r.maxLongTaskMs) && r.maxLongTaskMs > state.resources.maxLongTaskMs) {
        state.resources.maxLongTaskMs = Math.round(r.maxLongTaskMs);
        changed = true;
      }
      if (isPosNum(r.slowInteractions)) {
        const si = Math.round(r.slowInteractions);
        state.totals.slowInteractions = (state.totals.slowInteractions || 0) + si;
        day.slowInteractions = (day.slowInteractions || 0) + si;
        if (verEntry) verEntry.slowInteractions += si;
        changed = true;
      }
      if (isPosNum(r.maxInteractionMs) && r.maxInteractionMs > state.resources.maxInteractionMs) {
        state.resources.maxInteractionMs = Math.round(r.maxInteractionMs);
        changed = true;
      }
      if (isPosNum(r.rebuffers)) {
        const rb = Math.round(r.rebuffers);
        state.totals.rebuffers = (state.totals.rebuffers || 0) + rb;
        day.rebuffers = (day.rebuffers || 0) + rb;
        if (verEntry) verEntry.rebuffers += rb;
        changed = true;
      }
      if (isPosNum(r.totalVideoFrames)) {
        const tf = Math.round(r.totalVideoFrames);
        state.totals.totalVideoFrames = (state.totals.totalVideoFrames || 0) + tf;
        if (verEntry) verEntry.totalVideoFrames += tf;
        changed = true;
      }
      if (isPosNum(r.droppedVideoFrames)) {
        const df = Math.round(r.droppedVideoFrames);
        state.totals.droppedVideoFrames = (state.totals.droppedVideoFrames || 0) + df;
        if (verEntry) verEntry.droppedVideoFrames += df;
        changed = true;
      }
    }

    if (Array.isArray(batch.events) && batch.events.length > 0) {
      const startIdx = Math.max(0, batch.events.length - MAX_RECENT_EVENTS);
      for (let i = startIdx; i < batch.events.length; i += 1) {
        const ev = batch.events[i];
        if (!ev || typeof ev !== 'object') continue;
        if (state.recentEvents.length >= MAX_RECENT_EVENTS) {
          state.recentEvents.splice(0, state.recentEvents.length - MAX_RECENT_EVENTS + 1);
        }
        state.recentEvents.push({
          ts: Number.isFinite(ev.ts) ? ev.ts : ts,
          mod: typeof ev.mod === 'string' ? ev.mod.slice(0, 32) : 'core',
          code: typeof ev.code === 'string' ? ev.code.slice(0, 48) : 'event',
          msg: typeof ev.msg === 'string' ? ev.msg.slice(0, 120) : '',
          ver,
        });
        changed = true;
      }
    }

    if (!changed) return false;
    pruneDailyMap(state.daily);
    pruneVersionMap(state.byVersion);
    return true;
  }

  // Chromium MV3 service workers do not reliably fire runtime.onSuspend before termination;
  // use a shorter debounce there so recent telemetry is persisted promptly.
  const IS_CHROMIUM_SW =
    typeof globalThis.ServiceWorkerGlobalScope === 'function' ||
    !globalThis.browser?.runtime?.onSuspend;
  const PERSIST_DEBOUNCE_MS = IS_CHROMIUM_SW ? 1500 : 15000;

  function createTelemetryStore(ext) {
    let cachedState = null;
    let loadPromise = null;
    let writeChain = Promise.resolve();
    let dirty = false;
    let persistTimer = null;
    let lastPersistedDigest = null;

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
      const digest = JSON.stringify(state);
      if (digest === lastPersistedDigest) return;
      try {
        if (ext?.storage?.local?.set) {
          await ext.storage.local.set({ [TELEMETRY_STORAGE_KEY]: state });
          lastPersistedDigest = digest;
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
      return Promise.resolve();
    }

    function enqueue(task) {
      const next = writeChain.then(task, task);
      writeChain = next.catch(() => {});
      return next;
    }

    if (ext?.runtime?.onSuspend?.addListener) {
      try {
        ext.runtime.onSuspend.addListener(() => {
          enqueue(() => flushDirty()).catch(() => {});
        });
      } catch {
        // Ignore environments where onSuspend is unsupported
      }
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
