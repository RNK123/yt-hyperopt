import { isFn, isMediaPath, isObj, isStr, setBounded } from './dom-helpers.js';
import {
  EMPTY_PING_URLS,
  getCachedExperimentFlagEntries,
  getCachedPlayerFlagOverrideMap,
  getCachedTopLevelPlan,
} from './ytcfg-patcher/flags.js';

const ytcfgOverridePlans = new WeakMap();
const YTCFG_RE_ESC = /[.*+?^${}()|[\]\\]/g;
let ytcfgStateScratch = new Uint8Array(128);

function ytcfgBuildKeyMatcher(keys) {
  if (keys.length === 0) return null;
  const groups = new Map();
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!k) return null;
    const u = k.indexOf('_');
    const p = u > 0 ? k.slice(0, u + 1) : '';
    let list = groups.get(p);
    if (!list) { list = []; groups.set(p, list); }
    list.push(k.slice(p.length).replace(YTCFG_RE_ESC, '\\$&'));
  }
  const parts = [];
  for (const [p, suffixes] of groups) {
    const ep = p.replace(YTCFG_RE_ESC, '\\$&');
    if (suffixes.length === 1) parts.push(ep + suffixes[0]);
    else parts.push(`${ep}(?:${suffixes.join('|')})`);
  }
  return new RegExp(`&(${parts.join('|')})(?==|&|$)`, 'g');
}

function ytcfgCompileOverridePlan(source) {
  const map = new Map();
  const vals = [];
  const kvPairs = [];
  const keysList = [];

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
    keysList.push(k);
    vals.push(v);
    kvPairs.push(`${k}=${v}`);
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
    matcher: ytcfgBuildKeyMatcher(keysList),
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

  const { map: overrideMap, vals, kvPairs, allKvJoined, count, matcher } = plan;
  if (count === 0) return { text: serialized, changed: 0 };

  const len = serialized.length;
  if (ytcfgStateScratch.length < count) ytcfgStateScratch = new Uint8Array(count);
  const state = ytcfgStateScratch;
  state.fill(0, 0, count);
  let matchedCount = 0;
  let changedCount = 0;
  const replacements = [];

  if (matcher) {
    const firstAmp = serialized.indexOf('&');
    const firstSegEnd = firstAmp === -1 ? len : firstAmp;
    if (firstSegEnd > 0) {
      const eq = serialized.indexOf('=');
      const isValued = eq !== -1 && eq < firstSegEnd;
      const keyEnd = isValued ? eq : firstSegEnd;
      const idx = overrideMap.get(serialized.slice(0, keyEnd));
      if (idx !== undefined) {
        state[idx] |= 1;
        matchedCount += 1;
        const targetVal = vals[idx];
        if (isValued) {
          const valStart = keyEnd + 1;
          if (firstSegEnd - valStart !== targetVal.length || !serialized.startsWith(targetVal, valStart)) {
            replacements.push(valStart, firstSegEnd, targetVal);
            state[idx] |= 2;
            changedCount += 1;
          }
        } else if (targetVal !== '') {
          replacements.push(0, firstSegEnd, kvPairs[idx]);
          state[idx] |= 2;
          changedCount += 1;
        }
      }
    }
    if (firstAmp !== -1) {
      matcher.lastIndex = firstAmp;
      let m;
      while ((m = matcher.exec(serialized)) !== null) {
        const idx = overrideMap.get(m[1]);
        if (idx === undefined) continue;
        if ((state[idx] & 1) === 0) {
          state[idx] |= 1;
          matchedCount += 1;
        }
        const keyEnd = matcher.lastIndex;
        const targetVal = vals[idx];
        if (keyEnd < len && serialized.charCodeAt(keyEnd) === 61) {
          const valStart = keyEnd + 1;
          let segEnd = serialized.indexOf('&', valStart);
          if (segEnd === -1) segEnd = len;
          matcher.lastIndex = segEnd;
          if (segEnd - valStart !== targetVal.length || !serialized.startsWith(targetVal, valStart)) {
            replacements.push(valStart, segEnd, targetVal);
            if ((state[idx] & 2) === 0) {
              state[idx] |= 2;
              changedCount += 1;
            }
          }
        } else if (targetVal !== '') {
          replacements.push(m.index + 1, keyEnd, kvPairs[idx]);
          if ((state[idx] & 2) === 0) {
            state[idx] |= 2;
            changedCount += 1;
          }
        }
      }
    }
  } else {
    let pos = 0;
    while (pos < len) {
      let segEnd = serialized.indexOf('&', pos);
      if (segEnd === -1) segEnd = len;
      if (segEnd > pos) {
        const eq = serialized.indexOf('=', pos);
        const isValued = eq !== -1 && eq < segEnd;
        const keyEnd = isValued ? eq : segEnd;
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
      pos = segEnd + 1;
    }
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
    let built = '';
    let cursor = 0;
    for (let i = 0; i < replacements.length; i += 3) {
      built += serialized.slice(cursor, replacements[i]) + replacements[i + 2];
      cursor = replacements[i + 1];
    }
    out = built + serialized.slice(cursor);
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
      for (i += 1; i < len; i++) {
        const entry = entries[i];
        if (target[entry[0]] !== entry[1] && trySetFlag(target, entry[0], entry[1], 0)) {
          patched += 1;
        }
      }
    }
    if (patched > 0) stats.ytcfgFlagsPatched += patched;
  }

  function applyPlayerContextOverrides(wpcc, forced = false) {
    if (!isObj(wpcc) || !config.enabled || !config.patchYtcfg) return;
    if (!forced && doc?.readyState === 'loading' && !isMediaPath(win.location?.pathname || '') && isFn(doc.addEventListener)) {
      // Cold non-media page: defer the 1000+ flag string scan out of <head> boot.
      let run = false;
      const go = () => { if (!run) { run = true; applyPlayerContextOverrides(wpcc, true); } };
      doc.addEventListener('DOMContentLoaded', go, { once: true });
      if (isFn(win.addEventListener)) win.addEventListener('yt-navigate-start', go, { once: true, capture: true });
      return;
    }
    let playerMap = null;
    let lastRaw = null;
    let lastRes = null;
    for (const key in wpcc) {
      const cfg = wpcc[key];
      if (!isObj(cfg)) continue;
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
    if (obj.EXPERIMENT_FLAGS) applyOverrideEntriesToObject(obj.EXPERIMENT_FLAGS, getFlagEntries());
    if (obj.WEB_PLAYER_CONTEXT_CONFIGS) applyPlayerContextOverrides(obj.WEB_PLAYER_CONTEXT_CONFIGS);
    const wpccAssets = obj.WEB_PLAYER_CONTEXT_CONFIGS ? extractPlayerAssetsFromWpcc(obj.WEB_PLAYER_CONTEXT_CONFIGS) : null;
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
            const wpccAssets = extractPlayerAssetsFromWpcc(arg2);
            if (wpccAssets.jsUrl || wpccAssets.cssUrl) notifyPlayerAssets(wpccAssets.jsUrl, wpccAssets.cssUrl);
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
