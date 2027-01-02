import { isFn, isMediaPath, isObj, isStr, setBounded } from './dom-helpers.js';
import {
  EMPTY_PING_URLS,
  getCachedExperimentFlagEntries,
  getCachedPlayerFlagOverrideMap,
  getCachedTopLevelPlan,
} from './ytcfg-patcher/flags.js';

const ytcfgOverridePlans = new WeakMap();
let ytcfgStateScratch = new Uint8Array(128);

function ytcfgKeyBloomBit(str, start, len) {
  const c0 = len > 0 ? str.charCodeAt(start) : 0;
  const c1 = len > 1 ? str.charCodeAt(start + 1) : 0;
  const cMid = len > 2 ? str.charCodeAt(start + (len >>> 1)) : 0;
  const cLast = len > 0 ? str.charCodeAt(start + len - 1) : 0;
  return ((((c0 * 31 + c1) * 31 + cMid) * 31 + cLast) + len * 17) & 4095;
}

function ytcfgCompileOverridePlan(source) {
  const map = new Map();
  const vals = [];
  const kvPairs = [];
  const bloom = new Uint32Array(128);
  let minKeyLen = 0x7fffffff;
  let maxKeyLen = 0;

  const addEntry = (k, rawVal) => {
    const v = String(rawVal);
    const existing = map.get(k);
    if (existing !== undefined) {
      vals[existing] = v;
      kvPairs[existing] = `${k}=${v}`;
      return;
    }
    const idx = vals.length;
    map.set(k, idx);
    vals.push(v);
    kvPairs.push(`${k}=${v}`);
    const kl = k.length;
    if (kl < minKeyLen) minKeyLen = kl;
    if (kl > maxKeyLen) maxKeyLen = kl;
    const bit = ytcfgKeyBloomBit(k, 0, kl);
    bloom[bit >>> 5] |= 1 << (bit & 31);
  };

  if (source instanceof Map) {
    for (const [k, v] of source) addEntry(k, v);
  } else if (Array.isArray(source)) {
    for (let i = 0; i < source.length; i++) addEntry(source[i][0], source[i][1]);
  } else {
    const keys = Object.keys(source);
    for (let i = 0; i < keys.length; i++) addEntry(keys[i], source[keys[i]]);
  }

  return {
    map,
    vals,
    kvPairs,
    allKvJoined: kvPairs.join('&'),
    count: vals.length,
    bloom,
    minKeyLen,
    maxKeyLen,
  };
}

export function patchSerializedPlayerFlags(serialized, overrides) {
  if (!serialized || !isStr(serialized) || !overrides) {
    return { text: serialized, changed: 0 };
  }

  let plan;
  if (isObj(overrides)) {
    plan = ytcfgOverridePlans.get(overrides);
    if (!plan) {
      plan = ytcfgCompileOverridePlan(overrides);
      ytcfgOverridePlans.set(overrides, plan);
    }
  } else {
    plan = ytcfgCompileOverridePlan(overrides);
  }

  const { map: overrideMap, vals, kvPairs, allKvJoined, count, bloom, minKeyLen, maxKeyLen } = plan;
  if (count === 0) return { text: serialized, changed: 0 };

  const len = serialized.length;
  if (ytcfgStateScratch.length < count) ytcfgStateScratch = new Uint8Array(count);
  const state = ytcfgStateScratch;
  state.fill(0, 0, count);
  let matchedCount = 0;
  let changedCount = 0;
  const replacements = [];

  let pos = 0;
  let nextEq = serialized.indexOf('=');
  while (pos < len) {
    let segEnd = serialized.indexOf('&', pos);
    if (segEnd === -1) segEnd = len;
    if (segEnd > pos) {
      if (nextEq !== -1 && nextEq < pos) nextEq = serialized.indexOf('=', pos);
      const isValued = nextEq !== -1 && nextEq < segEnd;
      const keyEnd = isValued ? nextEq : segEnd;
      const keyLen = keyEnd - pos;
      if (keyLen >= minKeyLen && keyLen <= maxKeyLen) {
        const bit = ytcfgKeyBloomBit(serialized, pos, keyLen);
        if ((bloom[bit >>> 5] & (1 << (bit & 31))) !== 0) {
          const idx = overrideMap.get(serialized.slice(pos, keyEnd));
          if (idx !== undefined) {
            if ((state[idx] & 1) === 0) { state[idx] |= 1; matchedCount += 1; }
            const targetVal = vals[idx];
            if (isValued) {
              const valStart = keyEnd + 1;
              if (segEnd - valStart !== targetVal.length || !serialized.startsWith(targetVal, valStart)) {
                replacements.push(valStart, segEnd, targetVal);
                if ((state[idx] & 2) === 0) { state[idx] |= 2; changedCount += 1; }
              }
            } else if (targetVal !== '') {
              replacements.push(pos, segEnd, kvPairs[idx]);
              if ((state[idx] & 2) === 0) { state[idx] |= 2; changedCount += 1; }
            }
          }
        }
      }
    }
    pos = segEnd + 1;
  }

  let appendJoined = null;
  if (matchedCount === 0) {
    appendJoined = allKvJoined;
    changedCount += count;
  } else if (matchedCount < count) {
    const appends = [];
    for (let i = 0; i < count; i++) {
      if ((state[i] & 1) === 0) {
        appends.push(kvPairs[i]);
        changedCount += 1;
      }
    }
    appendJoined = appends.join('&');
  }

  if (changedCount === 0) return { text: serialized, changed: 0 };

  let out;
  if (replacements.length > 0) {
    const parts = new Array((replacements.length / 3) * 2 + 1);
    let pi = 0;
    let cursor = 0;
    for (let i = 0; i < replacements.length; i += 3) {
      parts[pi++] = serialized.slice(cursor, replacements[i]);
      parts[pi++] = replacements[i + 2];
      cursor = replacements[i + 1];
    }
    parts[pi] = serialized.slice(cursor);
    out = parts.join('');
  } else {
    out = serialized;
  }

  if (appendJoined !== null) {
    out = out.length === 0 ? appendJoined : out.charCodeAt(out.length - 1) === 38 ? out + appendJoined : `${out}&${appendJoined}`;
  }

  return { text: out, changed: changedCount };
}

export function extractPlayerAssetsFromWpcc(wpcc) {
  if (!isObj(wpcc)) return { jsUrl: null, cssUrl: null };
  const watchCfg =
    wpcc.WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH ||
    wpcc.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH ||
    wpcc.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_SHORTS;
  if (isObj(watchCfg)) {
    return {
      jsUrl: isStr(watchCfg.jsUrl) ? watchCfg.jsUrl : null,
      cssUrl: isStr(watchCfg.cssUrl) ? watchCfg.cssUrl : null,
    };
  }
  let jsUrl = null;
  let cssUrl = null;
  for (const cfg of Object.values(wpcc)) {
    if (!isObj(cfg)) continue;
    if (!jsUrl && isStr(cfg.jsUrl) && cfg.jsUrl) jsUrl = cfg.jsUrl;
    if (!cssUrl && isStr(cfg.cssUrl) && cfg.cssUrl) cssUrl = cfg.cssUrl;
    if (jsUrl && cssUrl) break;
  }
  return { jsUrl, cssUrl };
}

export function installYtcfgPatcher(ctx) {
  const { win, doc, config, stats } = ctx;

  let cache = {};
  let serializedMemo = null;
  let patchedSerialized = new WeakMap();

  const getFlagEntries = () =>
    cache.flagEntries || (cache.flagEntries = getCachedExperimentFlagEntries(config));
  const getTopPlan = () => cache.topPlan || (cache.topPlan = getCachedTopLevelPlan(config));
  const getTop = () => getTopPlan().top;
  const getTopEntries = () => getTopPlan().entries;
  const getPlayerMap = () => cache.playerMap || (cache.playerMap = getCachedPlayerFlagOverrideMap(config));

  function trySetFlag(target, key, val, delta = 1) {
    try {
      target[key] = val;
      stats.ytcfgFlagsPatched += delta;
      return true;
    } catch {
      return false;
    }
  }

  function applyOverrideEntriesToObject(target, entries) {
    if (!isObj(target) || !entries || entries.length === 0) return;
    let patched = 0;
    let i = 0;
    const len = entries.length;
    try {
      for (; i < len; i++) {
        const entry = entries[i];
        const k = entry[0];
        const v = entry[1];
        if (target[k] !== v) {
          target[k] = v;
          patched += 1;
        }
      }
    } catch {
      const nextIdx = i + 1;
      for (let j = nextIdx; j < len; j++) {
        const entry = entries[j];
        if (target[entry[0]] !== entry[1] && trySetFlag(target, entry[0], entry[1], 0)) {
          patched += 1;
        }
      }
    }
    if (patched > 0) stats.ytcfgFlagsPatched += patched;
  }

  const resolveLiveWpcc = (fallback) => {
    const store = getStore(win.ytcfg);
    return isObj(store?.WEB_PLAYER_CONTEXT_CONFIGS) ? store.WEB_PLAYER_CONTEXT_CONFIGS : fallback;
  };

  function applyPlayerContextOverrides(wpcc, forced = false) {
    if (!isObj(wpcc) || !config.enabled || !config.patchYtcfg) return;
    const pathname = win.location?.pathname || '';
    const isColdLoading = !forced && doc?.readyState === 'loading' && isFn(doc.addEventListener);
    if (isColdLoading && !isMediaPath(pathname)) {
      // Cold non-media page: defer the 1000+ flag string scan out of <head> boot.
      let run = false;
      const go = () => {
        if (run) return;
        run = true;
        doc.removeEventListener?.('DOMContentLoaded', go);
        win.removeEventListener?.('yt-navigate-start', go, true);
        applyPlayerContextOverrides(resolveLiveWpcc(wpcc), true);
      };
      doc.addEventListener('DOMContentLoaded', go, { once: true });
      if (isFn(win.addEventListener)) win.addEventListener('yt-navigate-start', go, { once: true, capture: true });
      return;
    }

    // On cold /watch or /shorts <head> boot, patch only the primary route player config
    // synchronously and defer secondary player contexts (trailer, miniplayer, embed, etc.)
    // until DOMContentLoaded / yt-navigate-start to cut pre-FCP scan cost.
    let primaryKeyOnly = null;
    if (isColdLoading) {
      const isShorts = pathname.startsWith('/shorts');
      const primaryKey = isShorts
        ? (isObj(wpcc.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_SHORTS) ? 'WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_SHORTS' : null)
        : (isObj(wpcc.WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH)
          ? 'WEB_PLAYER_CONTEXT_CONFIGS_KEVLAR_WATCH'
          : isObj(wpcc.WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH)
            ? 'WEB_PLAYER_CONTEXT_CONFIG_ID_KEVLAR_WATCH'
            : null);
      if (primaryKey) {
        let hasOther = false;
        for (const k in wpcc) {
          if (k !== primaryKey && isObj(wpcc[k])) {
            hasOther = true;
            break;
          }
        }
        if (hasOther) {
          primaryKeyOnly = primaryKey;
          let run = false;
          const go = () => {
            if (run) return;
            run = true;
            doc.removeEventListener?.('DOMContentLoaded', go);
            win.removeEventListener?.('yt-navigate-start', go, true);
            applyPlayerContextOverrides(resolveLiveWpcc(wpcc), true);
          };
          doc.addEventListener('DOMContentLoaded', go, { once: true });
          if (isFn(win.addEventListener)) win.addEventListener('yt-navigate-start', go, { once: true, capture: true });
        }
      }
    }

    let playerMap = null;
    let lastRaw = null;
    let lastRes = null;
    const patchCfg = (cfg) => {
      if (!isObj(cfg)) return;
      if (config.silenceTelemetry && cfg.enableCsiLogging !== false) trySetFlag(cfg, 'enableCsiLogging', false);
      if (config.disableAmbientMode && cfg.cinematicSettingsAvailable) trySetFlag(cfg, 'cinematicSettingsAvailable', false);
      const raw = cfg.serializedExperimentFlags;
      if (isStr(raw) && patchedSerialized.get(cfg) !== raw) {
        let res = raw === lastRaw ? lastRes : serializedMemo?.get(raw);
        if (!res) {
          if (!playerMap) playerMap = getPlayerMap();
          res = patchSerializedPlayerFlags(raw, playerMap);
          if (!serializedMemo) serializedMemo = new Map();
          setBounded(serializedMemo, raw, res, 8);
        }
        lastRaw = raw;
        lastRes = res;
        if (res.changed > 0) trySetFlag(cfg, 'serializedExperimentFlags', res.text, res.changed);
        patchedSerialized.set(cfg, cfg.serializedExperimentFlags);
      }
    };
    if (primaryKeyOnly) {
      patchCfg(wpcc[primaryKeyOnly]);
    } else {
      for (const key in wpcc) patchCfg(wpcc[key]);
    }
  }

  function clearZwiebackPings(obj) {
    if (!config.enabled || !config.patchYtcfg || !config.silenceTelemetry || !isObj(obj)) return;
    const urls = obj.ZWIEBACK_PING_URLS;
    if (Array.isArray(urls) && urls.length > 0) trySetFlag(obj, 'ZWIEBACK_PING_URLS', EMPTY_PING_URLS);
  }

  function notifyPlayerAssets(jsUrl, cssUrl) {
    if (!ctx.onPlayerAssetsDiscovered || (!jsUrl && !cssUrl)) return;
    try { ctx.onPlayerAssetsDiscovered(jsUrl || null, cssUrl || null); } catch {}
  }

  function notifyAuthIfPresent(obj) {
    if (
      ctx.onAuthConfigReady &&
      ('LOGGED_IN' in obj || 'USER_SESSION_ID' in obj || 'INNERTUBE_CONTEXT' in obj)
    ) {
      try { ctx.onAuthConfigReady(); } catch {}
    }
  }

  function patchConfigObject(obj, onlyExistingTop, notifyAuth = true) {
    if (!isObj(obj)) return;
    const topEntries = getTopEntries();
    for (let i = 0; i < topEntries.length; i++) {
      const [k, v] = topEntries[i];
      if ((!onlyExistingTop || k in obj) && obj[k] !== v) trySetFlag(obj, k, v);
    }
    if (!onlyExistingTop || 'ZWIEBACK_PING_URLS' in obj) clearZwiebackPings(obj);
    if (obj.EXPERIMENT_FLAGS) {
      const pathname = win.location?.pathname || '';
      const isColdNonMedia = doc?.readyState === 'loading' && !isMediaPath(pathname) && isFn(doc.addEventListener);
      if (isColdNonMedia) {
        let run = false;
        const go = () => {
          if (run) return;
          run = true;
          doc.removeEventListener?.('DOMContentLoaded', go);
          win.removeEventListener?.('yt-navigate-start', go, true);
          const liveFlags = getStore(win.ytcfg)?.EXPERIMENT_FLAGS || obj.EXPERIMENT_FLAGS;
          if (isObj(liveFlags)) applyOverrideEntriesToObject(liveFlags, getFlagEntries());
        };
        doc.addEventListener('DOMContentLoaded', go, { once: true });
        if (isFn(win.addEventListener)) win.addEventListener('yt-navigate-start', go, { once: true, capture: true });
      } else {
        applyOverrideEntriesToObject(obj.EXPERIMENT_FLAGS, getFlagEntries());
      }
    }
    if (obj.WEB_PLAYER_CONTEXT_CONFIGS) applyPlayerContextOverrides(obj.WEB_PLAYER_CONTEXT_CONFIGS);
    const curPath = win.location?.pathname || '';
    const wpccAssets = obj.WEB_PLAYER_CONTEXT_CONFIGS && isMediaPath(curPath)
      ? extractPlayerAssetsFromWpcc(obj.WEB_PLAYER_CONTEXT_CONFIGS)
      : null;
    const jsUrl = wpccAssets?.jsUrl || (isStr(obj.PLAYER_JS_URL) ? obj.PLAYER_JS_URL : null);
    const cssUrl = wpccAssets?.cssUrl || (isStr(obj.PLAYER_CSS_URL) ? obj.PLAYER_CSS_URL : null);
    if (jsUrl || cssUrl) notifyPlayerAssets(jsUrl, cssUrl);
    if (notifyAuth) notifyAuthIfPresent(obj);
  }

  function getStore(ytcfg) {
    if (!isObj(ytcfg)) return null;
    if (isFn(ytcfg.d)) {
      try { return ytcfg.d(); } catch { return ytcfg.data_; }
    }
    return ytcfg.data_;
  }

  function wrapYtcfg(ytcfg) {
    if (!isObj(ytcfg) || ytcfg.__ytHyperOptWrapped) return ytcfg;

    patchConfigObject(getStore(ytcfg), false);

    if (isFn(ytcfg.set)) {
      try { Object.defineProperty(ytcfg, '__ytHyperOptWrapped', { value: true, configurable: true }); } catch {}
      const origSet = ytcfg.set;
      ytcfg.set = function patchedSet(arg1, arg2) {
        if (isObj(arg1)) {
          patchConfigObject(arg1, true, false);
          const res = origSet.apply(this, arguments);
          notifyAuthIfPresent(arg1);
          ctx.wrapYtScheduler?.();
          return res;
        }

        if (isStr(arg1)) {
          if (arg1 === 'EXPERIMENT_FLAGS' && isObj(arg2)) {
            const flagEntries = getFlagEntries();
            applyOverrideEntriesToObject(arg2, flagEntries);
            const res = origSet.apply(this, arguments);
            const storeFlags = getStore(this)?.EXPERIMENT_FLAGS;
            if (storeFlags && storeFlags !== arg2) applyOverrideEntriesToObject(storeFlags, flagEntries);
            ctx.wrapYtScheduler?.();
            return res;
          }
          if (arg1 === 'WEB_PLAYER_CONTEXT_CONFIGS' && isObj(arg2)) {
            applyPlayerContextOverrides(arg2);
            if (isMediaPath(win.location?.pathname || '')) {
              const wpccAssets = extractPlayerAssetsFromWpcc(arg2);
              if (wpccAssets.jsUrl || wpccAssets.cssUrl) notifyPlayerAssets(wpccAssets.jsUrl, wpccAssets.cssUrl);
            }
            const res = origSet.apply(this, arguments);
            ctx.wrapYtScheduler?.();
            return res;
          }
          if (arg1 === 'PLAYER_JS_URL' && isStr(arg2) && arg2) notifyPlayerAssets(arg2, null);
          else if (arg1 === 'PLAYER_CSS_URL' && isStr(arg2) && arg2) notifyPlayerAssets(null, arg2);
          if (
            arg1 === 'ZWIEBACK_PING_URLS' &&
            config.enabled &&
            config.patchYtcfg &&
            config.silenceTelemetry &&
            Array.isArray(arg2) &&
            arg2.length > 0
          ) {
            arguments[1] = EMPTY_PING_URLS;
            stats.ytcfgFlagsPatched += 1;
          }
          if (
            ctx.onAuthConfigReady &&
            (arg1 === 'LOGGED_IN' || arg1 === 'USER_SESSION_ID' || arg1 === 'INNERTUBE_CONTEXT')
          ) {
            const res = origSet.apply(this, arguments);
            try { ctx.onAuthConfigReady(); } catch {}
            ctx.wrapYtScheduler?.();
            return res;
          }
          const top = getTop();
          if (arg1 in top && arg2 !== top[arg1]) {
            arguments[1] = top[arg1];
            stats.ytcfgFlagsPatched += 1;
          }
        }
        const res = origSet.apply(this, arguments);
        ctx.wrapYtScheduler?.();
        return res;
      };
    } else {
      try {
        const setDesc = Object.getOwnPropertyDescriptor(ytcfg, 'set');
        if (!setDesc || setDesc.configurable) {
          let pendingSet = undefined;
          Object.defineProperty(ytcfg, 'set', {
            configurable: true,
            enumerable: true,
            get() { return pendingSet; },
            set(fn) {
              Object.defineProperty(ytcfg, 'set', { value: fn, writable: true, configurable: true, enumerable: true });
              if (isFn(fn)) wrapYtcfg(ytcfg);
            },
          });
        }
      } catch {}
    }

    return ytcfg;
  }

  if (win.ytcfg) {
    wrapYtcfg(win.ytcfg);
  } else {
    let currentYtcfg = undefined;
    try {
      Object.defineProperty(win, 'ytcfg', {
        configurable: true,
        enumerable: true,
        get() { return currentYtcfg; },
        set(val) { currentYtcfg = wrapYtcfg(val); },
      });
    } catch {}
  }

  return {
    updateConfig() {
      cache = {};
      serializedMemo?.clear();
      patchedSerialized = new WeakMap();
      if (win.ytcfg) {
        wrapYtcfg(win.ytcfg);
        patchConfigObject(getStore(win.ytcfg), false);
      }
    },
  };
}
