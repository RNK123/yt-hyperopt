(() => {
  'use strict';

  const ext = globalThis.browser || globalThis.chrome;
  const CONFIG_STORAGE_KEY = 'ytHyperOptConfig';
  const MAX_CONFIG_PAYLOAD_BYTES = 16384;
  const MAX_CONFIG_KEYS = 80;
  const CONFIG_BOOL_KEYS = new Set([
    'enabled', 'patchYtcfg', 'disableAmbientMode', 'disableLottieAnimations', 'timerScheduler',
    'resizeLoopGuard', 'cssContainment', 'reduceBlurFilters', 'offloadOffscreenImages', 'pruneLiveChat',
    'silenceTelemetry', 'smartSpaHeapReset', 'trimMediaBuffer', 'autoDiscardBackgroundTabs', 'cdnPreconnect',
    'disableRipples', 'disableHeavyTransitions', 'warpWatchPrefetch', 'warpBrowsePrefetch', 'warpHydrationBoost',
    'instantWatchPaint', 'predictiveWatchUi', 'trimWatchPayload', 'cleanMenus', 'proactiveAdShield',
    'sponsorBlock', 'flashbangDefender', 'disableAutoTranslateTitles', 'hideLowViewRecs',
  ]);
  const CONFIG_INT_BOUNDS = Object.assign(Object.create(null), {
    configVersion: [0, 1000],
    backgroundIntervalFloorMs: [250, 10000],
    imageOffloadMarginPx: [200, 4000],
    maxLiveChatMessages: [30, 500],
    spaNavResetThreshold: [0, 100],
    domNodeResetThreshold: [0, 100000],
    keepPastBufferSeconds: [10, 300],
    autoDiscardMinutes: [2, 240],
    maxInitialSidebarItems: [6, 40],
    flashbangBrightness: [20, 95],
    flashbangContrast: [80, 130],
    jsHeapResetMB: [0, 4096],
    elementPoolCap: [0, 75],
    maxInlinePreviewPlayers: [0, 12],
    minRecViews: [50, 100000],
  });
  const VALID_SB_CATS = new Set([
    'sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic', 'preview', 'filler',
  ]);
  const VALID_CODEC_POLICIES = new Set(['auto', 'blockAV1', 'forceH264']);
  const isPlainObject = (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    if (proto === null || proto === Object.prototype) return true;
    return Object.getPrototypeOf(proto) === null;
  };
  const clampInt = (val, min, max) => {
    const n = typeof val === 'number' ? val : Number(val);
    if (!Number.isFinite(n)) return null;
    const r = Math.round(n);
    return r < min ? min : r > max ? max : r;
  };
  const sanitizeConfigSubset = (raw) => {
    if (!isPlainObject(raw)) return null;
    const keys = Object.keys(raw);
    if (keys.length === 0 || keys.length > MAX_CONFIG_KEYS) return null;
    const out = {};
    let count = 0;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = raw[k];
      if (CONFIG_BOOL_KEYS.has(k)) {
        if (typeof v === 'boolean') {
          out[k] = v;
          count += 1;
        }
      } else if (CONFIG_INT_BOUNDS[k]) {
        if (v !== undefined && v !== null) {
          const clamped = clampInt(v, CONFIG_INT_BOUNDS[k][0], CONFIG_INT_BOUNDS[k][1]);
          if (clamped !== null) {
            out[k] = clamped;
            count += 1;
          }
        }
      } else if (k === 'codecPolicy') {
        if (VALID_CODEC_POLICIES.has(v)) {
          out[k] = v;
          count += 1;
        }
      } else if (k === 'sponsorBlockCategories' && Array.isArray(v) && v.length <= 16) {
        const seen = new Set();
        const filtered = [];
        for (let j = 0; j < v.length; j++) {
          const c = v[j];
          if (typeof c === 'string' && VALID_SB_CATS.has(c) && !seen.has(c)) {
            seen.add(c);
            filtered.push(c);
          }
        }
        if (filtered.length > 0) {
          out[k] = filtered;
          count += 1;
        }
      }
    }
    return count > 0 ? out : null;
  };
  const pending = new Map();
  let nextId = 1;
  let applyingDepth = 0;
  let storageWriteChain = Promise.resolve();
  let lastAppliedConfig = null;
  let cachedStoredConfig = null;
  const CONFIG_WRITE_COALESCE_MS = 100;
  let coalesceTimer = null;
  let pendingConfigWrite = null;
  let pendingConfigFullFallback = null;
  let pendingConfigIsPartial = false;
  let pendingConfigNeedsRead = false;
  const cloneCfg = (c) => (Array.isArray(c.sponsorBlockCategories) ? { ...c, sponsorBlockCategories: [...c.sponsorBlockCategories] } : { ...c });

  let cachedDigestKeys = null;

  function getSortedCfgKeys(cfg) {
    if (cachedDigestKeys) {
      let ownCount = 0;
      let match = true;
      for (const k in cfg) {
        if (Object.hasOwn(cfg, k)) ownCount += 1;
      }
      if (ownCount === cachedDigestKeys.length) {
        for (let i = 0; i < cachedDigestKeys.length; i++) {
          if (!Object.hasOwn(cfg, cachedDigestKeys[i])) {
            match = false;
            break;
          }
        }
        if (match) return cachedDigestKeys;
      }
    }
    const keys = Object.keys(cfg).sort();
    cachedDigestKeys = keys;
    return keys;
  }

  function fnvMixStr(h, s) {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h;
  }

  function computeCfgDigest(cfg) {
    if (!cfg || typeof cfg !== 'object') return '';
    const keys = getSortedCfgKeys(cfg);
    let h = 2166136261;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = cfg[k];
      h = fnvMixStr(h, k);
      h = Math.imul(h ^ 61, 16777619);
      if (Array.isArray(v)) {
        for (let j = 0; j < v.length; j++) {
          if (j > 0) h = Math.imul(h ^ 44, 16777619);
          const elem = v[j];
          if (elem !== null && elem !== undefined) h = fnvMixStr(h, String(elem));
        }
      } else {
        h = fnvMixStr(h, String(v));
      }
      h = Math.imul(h ^ 59, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function sameCfg(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    let na = 0;
    let nb = 0;
    for (const k in a) {
      if (!Object.hasOwn(a, k)) continue;
      na += 1;
      if (!Object.hasOwn(b, k)) return false;
      const va = a[k];
      const vb = b[k];
      if (va !== vb && (!Array.isArray(va) || !Array.isArray(vb) || va.length !== vb.length || va.some((x, i) => x !== vb[i]))) return false;
    }
    for (const k in b) if (Object.hasOwn(b, k)) nb += 1;
    return na === nb;
  }

  const parseDetail = (detail) => {
    if (typeof detail === 'string') {
      try { return JSON.parse(detail); } catch { return null; }
    }
    return detail && typeof detail === 'object' ? detail : null;
  };
  const emitEvent = (name, payload) => window.dispatchEvent(new CustomEvent(name, { detail: JSON.stringify(payload) }));
  const enqueueStorageMutation = (task) => (storageWriteChain = storageWriteChain.then(task, task));

  function flushPendingConfigWrite() {
    if (coalesceTimer !== null) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
    if (!pendingConfigWrite || !ext?.storage?.local?.set) return;
    const patch = pendingConfigWrite;
    const fallback = pendingConfigFullFallback;
    const isPartial = pendingConfigIsPartial;
    const needsRead = pendingConfigNeedsRead;
    pendingConfigWrite = null;
    pendingConfigFullFallback = null;
    pendingConfigIsPartial = false;
    pendingConfigNeedsRead = false;

    enqueueStorageMutation(async () => {
      try {
        if (isPartial) {
          let latest = cachedStoredConfig;
          if (needsRead && ext.storage.local.get) {
            const data = await ext.storage.local.get(CONFIG_STORAGE_KEY);
            if (isPlainObject(data?.[CONFIG_STORAGE_KEY])) {
              latest = data[CONFIG_STORAGE_KEY];
              cachedStoredConfig = cloneCfg(latest);
            }
          }
          const base = latest || (fallback !== null ? sanitizeConfigSubset(fallback) : null) || {};
          const merged = { ...base, ...patch };
          cachedStoredConfig = cloneCfg(merged);
          await ext.storage.local.set({ [CONFIG_STORAGE_KEY]: merged });
        } else {
          cachedStoredConfig = cloneCfg(patch);
          await ext.storage.local.set({ [CONFIG_STORAGE_KEY]: patch });
        }
      } catch {
        // Ignore storage write failures
      }
    });
  }

  window.addEventListener('pagehide', () => {
    if (pendingConfigWrite) flushPendingConfigWrite();
  }, { passive: true });

  window.addEventListener('yt-hyperopt:res', (ev) => {
    const msg = parseDetail(ev?.detail);
    const resolve = msg?.id && pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg.result);
    }
  });

  window.addEventListener('yt-hyperopt:config-updated', (ev) => {
    if (applyingDepth > 0) return;
    if (typeof ev?.detail === 'string' && ev.detail.length > MAX_CONFIG_PAYLOAD_BYTES) return;
    const detail = parseDetail(ev?.detail);
    if (!isPlainObject(detail)) return;
    if (!ext?.storage?.local?.set) return;

    if (detail.partial !== undefined) {
      const cleanPartial = sanitizeConfigSubset(detail.partial);
      if (!cleanPartial) return;
      const rawFull = isPlainObject(detail.full) ? detail.full : null;
      if (coalesceTimer === null) {
        // Leading edge: write immediately (preserving concurrent read-before-write safety), then coalesce burst updates
        pendingConfigWrite = cleanPartial;
        pendingConfigFullFallback = rawFull;
        pendingConfigIsPartial = true;
        pendingConfigNeedsRead = Boolean(ext.storage.local.get);
        flushPendingConfigWrite();
        if (typeof setTimeout === 'function') {
          coalesceTimer = setTimeout(() => {
            coalesceTimer = null;
            if (pendingConfigWrite) flushPendingConfigWrite();
          }, CONFIG_WRITE_COALESCE_MS);
        }
      } else {
        // Trailing burst: coalesce in memory against cachedStoredConfig with zero extra storage.local.get round-trips
        if (pendingConfigIsPartial && pendingConfigWrite) {
          pendingConfigWrite = { ...pendingConfigWrite, ...cleanPartial };
          if (rawFull) pendingConfigFullFallback = rawFull;
        } else if (pendingConfigWrite) {
          pendingConfigWrite = { ...pendingConfigWrite, ...cleanPartial };
        } else {
          pendingConfigWrite = cleanPartial;
          pendingConfigFullFallback = rawFull;
          pendingConfigIsPartial = true;
          pendingConfigNeedsRead = false;
        }
      }
      return;
    }

    const cleanFull = sanitizeConfigSubset(detail);
    if (!cleanFull) return;
    pendingConfigWrite = cleanFull;
    pendingConfigFullFallback = null;
    pendingConfigIsPartial = false;
    pendingConfigNeedsRead = false;
    flushPendingConfigWrite();
  });

  window.addEventListener('yt-hyperopt:telemetry-flush', (ev) => {
    const batch = parseDetail(ev?.detail);
    if (!batch || typeof batch !== 'object' || !ext?.runtime?.sendMessage) return;
    Promise.resolve(ext.runtime.sendMessage({ type: 'TELEMETRY_INGEST', payload: batch })).catch(() => {});
  });

  window.addEventListener('yt-hyperopt:sb-req', (ev) => {
    const req = parseDetail(ev?.detail);
    if (!req?.id || !req.videoId) return;
    emitEvent('yt-hyperopt:sb-ack', { id: req.id });
    const dispatchRes = (ok, segments) =>
      emitEvent('yt-hyperopt:sb-res', { id: req.id, ok: Boolean(ok), segments: Array.isArray(segments) ? segments : [] });
    if (!ext?.runtime?.sendMessage) return dispatchRes(false, []);
    Promise.resolve(
      ext.runtime.sendMessage({
        type: 'SB_FETCH_SEGMENTS',
        videoId: req.videoId,
        categories: Array.isArray(req.categories) ? req.categories : [],
      })
    )
      .then((res) => dispatchRes(Boolean(res?.ok), res?.segments))
      .catch(() => dispatchRes(false, []));
  });

  window.addEventListener('yt-hyperopt:title-req', (ev) => {
    const req = parseDetail(ev?.detail);
    if (!req?.id || !req.videoId) return;
    emitEvent('yt-hyperopt:title-ack', { id: req.id });
    const dispatchRes = (ok, title, notFound = false) =>
      emitEvent('yt-hyperopt:title-res', {
        id: req.id,
        ok: Boolean(ok),
        title: typeof title === 'string' && title ? title : null,
        notFound: Boolean(notFound),
      });
    if (!ext?.runtime?.sendMessage) return dispatchRes(false, null, false);
    Promise.resolve(
      ext.runtime.sendMessage({
        type: 'TITLE_FETCH_ORIGINAL',
        videoId: req.videoId,
      })
    )
      .then((res) => dispatchRes(Boolean(res?.ok), res?.title, Boolean(res?.notFound)))
      .catch(() => dispatchRes(false, null, false));
  });

  function sendToMain(type, payload) {
    return new Promise((resolve) => {
      const id = `b_${nextId++}`;
      let timer = null;
      pending.set(id, (res) => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        resolve(res);
      });
      emitEvent('yt-hyperopt:cmd', { id, type, payload });
      if (pending.has(id)) {
        timer = setTimeout(() => { pending.delete(id); resolve(null); }, 1500);
      }
    });
  }

  function waitForCoreReady() {
    if (document.documentElement?.getAttribute?.('data-ytho-ready') === '1') return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        window.removeEventListener('yt-hyperopt:ready', done);
        resolve();
      };
      window.addEventListener('yt-hyperopt:ready', done, { once: true });
      timer = setTimeout(done, 150);
    });
  }

  let configApplyQueue = Promise.resolve();
  function enqueueConfigApply(task) {
    const run = configApplyQueue.then(task, task);
    configApplyQueue = run.catch(() => {});
    return run;
  }

  function applyStoredConfigToMain(storedCfg) {
    return enqueueConfigApply(async () => {
      const sanitized = sanitizeConfigSubset(storedCfg);
      if (!sanitized || sameCfg(lastAppliedConfig, sanitized)) return null;
      applyingDepth += 1;
      try {
        const res = await sendToMain('SYNC_STORED_CONFIG', sanitized);
        if (res !== null) {
          lastAppliedConfig = cloneCfg(sanitized);
        }
        return res;
      } finally {
        applyingDepth -= 1;
      }
    });
  }

  // Initial boot handshake + sync
  if (ext?.storage?.local?.get) {
    Promise.resolve(ext.storage.local.get(CONFIG_STORAGE_KEY))
      .catch(() => null)
      .then(async (data) => {
        const storedCfg = data?.[CONFIG_STORAGE_KEY];
        if (!storedCfg || typeof storedCfg !== 'object') return;
        cachedStoredConfig = cloneCfg(storedCfg);
        const mainDigest = document.documentElement?.getAttribute?.('data-ytho-cfg');
        if (mainDigest && mainDigest === computeCfgDigest(storedCfg)) {
          lastAppliedConfig = cloneCfg(storedCfg);
          return;
        }
        await waitForCoreReady();
        const readyDigest = document.documentElement?.getAttribute?.('data-ytho-cfg');
        if (readyDigest && readyDigest === computeCfgDigest(storedCfg)) {
          lastAppliedConfig = cloneCfg(storedCfg);
          return;
        }
        await applyStoredConfigToMain(storedCfg);
      })
      .catch(() => {});
  }

  // Cross-tab live sync on storage updates
  if (ext?.storage?.onChanged?.addListener) {
    ext.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes?.[CONFIG_STORAGE_KEY]) return;
      if (applyingDepth > 0) return;
      const nextCfg = changes[CONFIG_STORAGE_KEY].newValue;
      const sanitized = sanitizeConfigSubset(nextCfg);
      if (!sanitized) return;
      cachedStoredConfig = cloneCfg(sanitized);
      applyStoredConfigToMain(sanitized).catch(() => {});
    });
  }

  // Relay commands from popup / background without redundant storage writes
  if (ext?.runtime?.onMessage?.addListener) {
    ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return undefined;
      const isCfgUpdate = msg.type === 'UPDATE_CONFIG' && msg.payload && typeof msg.payload === 'object';
      if (!isCfgUpdate) {
        sendToMain(msg.type, msg.payload).then((res) => {
          if (typeof sendResponse === 'function') sendResponse(res);
        });
        return true;
      }
      enqueueConfigApply(async () => {
        const prevApplied = lastAppliedConfig ? cloneCfg(lastAppliedConfig) : null;
        const mergedRaw = lastAppliedConfig ? { ...lastAppliedConfig, ...msg.payload } : { ...msg.payload };
        const sanitized = sanitizeConfigSubset(mergedRaw);
        const res = await sendToMain(msg.type, msg.payload);
        if (res === null) {
          lastAppliedConfig = prevApplied;
        } else if (res?.config && typeof res.config === 'object') {
          const rSan = sanitizeConfigSubset(res.config);
          lastAppliedConfig = cloneCfg(rSan || res.config);
        } else if (sanitized) {
          lastAppliedConfig = cloneCfg(sanitized);
        }
        if (typeof sendResponse === 'function') sendResponse(res);
      }).catch(() => {
        if (typeof sendResponse === 'function') sendResponse(null);
      });
      return true;
    });
  }
})();
