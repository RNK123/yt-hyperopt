(() => {
  'use strict';

  const TEXT_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;
  const IS_CHROMIUM_SW =
    typeof globalThis.ServiceWorkerGlobalScope === 'function' ||
    !globalThis.browser?.runtime?.onSuspend;

  function makeQueue() {
    let chain = Promise.resolve();
    return (task) => (chain = chain.then(task, task));
  }

  function makeThrottledWriter(delayMs, writeFn) {
    let timer = null, lastWriteAt = 0, pending = null;
    const clear = () => { if (timer !== null && typeof globalThis.clearTimeout === 'function') { globalThis.clearTimeout(timer); timer = null; } };
    const flush = (now = Date.now()) => {
      clear();
      if (pending === null) return Promise.resolve();
      const val = pending; pending = null; lastWriteAt = now;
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

  function createSessionCache(...args) {
    let ext, storageKey, maxEntries, normalizeStored, toResult, sortEvict = false;
    if (typeof args[0] === 'string') {
      ext = globalThis.browser || globalThis.chrome;
      [storageKey, maxEntries, normalizeStored, toResult, sortEvict = false] = args;
    } else {
      ext = args[0];
      [storageKey, maxEntries, normalizeStored, toResult, sortEvict = false] = args.slice(1);
    }

    const l1 = new Map();
    const enqueue = makeQueue();
    let hydratedFlag = false;
    let hydratePromise = null;
    const setL1 = (k, v) => {
      if (l1.has(k)) l1.delete(k);
      l1.set(k, v);
      while (l1.size > maxEntries) {
        const oldest = l1.keys().next().value;
        if (oldest === undefined) break;
        l1.delete(oldest);
      }
    };
    const ensureHydrated = () => {
      if (hydratedFlag) return Promise.resolve();
      if (hydratePromise) return hydratePromise;
      return (hydratePromise = (async () => {
        try {
          const store = (await ext?.storage?.session?.get?.(storageKey))?.[storageKey];
          if (store && typeof store === 'object') {
            const now = Date.now();
            for (const [k, v] of Object.entries(store)) {
              if (!l1.has(k)) {
                const norm = normalizeStored(k, v, now);
                if (norm) setL1(k, norm);
              }
            }
          }
        } catch {}
        hydratedFlag = true;
        hydratePromise = null;
      })());
    };
    let dirty = false;
    const writerDelay = IS_CHROMIUM_SW ? 500 : 1500;
    const writer = makeThrottledWriter(writerDelay, (_v, now) =>
      enqueue(async () => {
        if (!dirty || !ext?.storage?.session?.set) return;
        try {
          if (!hydratedFlag) await ensureHydrated();
          if (!dirty) return;
          const entries = [];
          for (const [k, v] of l1.entries()) {
            if (v && Number.isFinite(v.expiresAt) && v.expiresAt > now) entries.push([k, v]);
            else l1.delete(k);
          }
          if (sortEvict && entries.length > maxEntries) {
            entries.sort((a, b) => a[1].expiresAt - b[1].expiresAt);
            entries.splice(0, entries.length - maxEntries);
          }
          dirty = false;
          await ext.storage.session.set({ [storageKey]: Object.fromEntries(entries) });
        } catch {
          dirty = true;
        }
      })
    );
    const getFresh = (k, now) => {
      const e = l1.get(k);
      if (!e) return null;
      if (e.expiresAt > now) return toResult(e);
      l1.delete(k);
      return null;
    };
    const put = (k, entry, now) => {
      setL1(k, entry);
      dirty = true;
      writer.schedule(true, now).catch(() => {});
    };
    return { isHydrated: () => hydratedFlag, ensureHydrated, getFresh, put, flush: () => writer.flush() };
  }

  async function fetchWithTimeout(url, timeoutMs) {
    const ac = typeof globalThis.AbortController === 'function' ? new globalThis.AbortController() : null;
    const tid =
      ac && typeof globalThis.setTimeout === 'function'
        ? globalThis.setTimeout(() => { try { ac.abort(); } catch {} }, timeoutMs)
        : null;
    try {
      return await globalThis.fetch(url, ac ? { credentials: 'omit', signal: ac.signal } : { credentials: 'omit' });
    } finally {
      if (tid !== null && typeof globalThis.clearTimeout === 'function') globalThis.clearTimeout(tid);
    }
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

  const CAT_CACHE_MAX = 8;
  const encodedCatCache = new Map();
  function getEncodedCategories(catsKey, cats) {
    let encoded = encodedCatCache.get(catsKey);
    if (encoded !== undefined) {
      encodedCatCache.delete(catsKey);
      encodedCatCache.set(catsKey, encoded);
      return encoded;
    }
    encoded = encodeURIComponent(JSON.stringify(cats));
    if (encodedCatCache.size >= CAT_CACHE_MAX) {
      const oldest = encodedCatCache.keys().next().value;
      if (oldest !== undefined) encodedCatCache.delete(oldest);
    }
    encodedCatCache.set(catsKey, encoded);
    return encoded;
  }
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

  function createBackgroundCaches(ext, deps) {
    const d = (deps && typeof deps === 'object') ? deps : {};
    const out = {
      IS_CHROMIUM_SW,
      makeQueue,
      makeThrottledWriter,
      createSessionCache,
      fetchWithTimeout,
      computeSha256Prefix4,
      getEncodedCategories,
      normalizeCategories,
    };
    if (d.sb && typeof d.sb === 'object') {
      const s = d.sb;
      out.sbCache = createSessionCache(
        ext,
        s.key ?? s.storageKey,
        s.maxEntries,
        s.normalizeStored,
        s.toResult,
        s.sortEvict ?? false
      );
    }
    if (d.title && typeof d.title === 'object') {
      const t = d.title;
      out.titleCache = createSessionCache(
        ext,
        t.key ?? t.storageKey,
        t.maxEntries,
        t.normalizeStored,
        t.toResult,
        t.sortEvict ?? false
      );
    }
    if (d.caches && typeof d.caches === 'object') {
      out.caches = {};
      for (const [name, cfg] of Object.entries(d.caches)) {
        out.caches[name] = createSessionCache(
          ext,
          cfg.key ?? cfg.storageKey,
          cfg.maxEntries,
          cfg.normalizeStored,
          cfg.toResult,
          cfg.sortEvict ?? false
        );
      }
    }
    return out;
  }

  globalThis.__YTHO_BG_CACHES__ = Object.freeze({
    IS_CHROMIUM_SW,
    makeQueue,
    makeThrottledWriter,
    createSessionCache,
    fetchWithTimeout,
    computeSha256Prefix4,
    getEncodedCategories,
    normalizeCategories,
    createBackgroundCaches,
  });
})();
