import { isObj, isStr } from '../dom-helpers.js';

const cachedOverridePlans = new WeakMap();
const charBit = (c) => (c >= 97 && c <= 122 ? 1 << (c - 97) : 1 << 26);

function compileOverridePlan(source) {
  const map = new Map();
  let minLen = Infinity;
  let maxLen = 0;

  const addEntry = (k, rawVal) => {
    map.set(k, String(rawVal));
    const kl = k.length;
    if (kl < minLen) minLen = kl;
    if (kl > maxLen) maxLen = kl;
  };

  if (source instanceof Map) {
    for (const [k, v] of source) addEntry(k, v);
  } else if (Array.isArray(source)) {
    for (let i = 0; i < source.length; i++) addEntry(source[i][0], source[i][1]);
  } else {
    const keys = Object.keys(source);
    for (let i = 0; i < keys.length; i++) addEntry(keys[i], source[keys[i]]);
  }

  // Exact-length 3-position char bitmasks (first, mid, last): bit 0..25 = 'a'..'z', bit 26 = other
  const lenMask = maxLen > 0 ? new Uint32Array(maxLen + 1) : null;
  const lenLastMask = maxLen > 0 ? new Uint32Array(maxLen + 1) : null;
  const lenMidMask = maxLen > 0 ? new Uint32Array(maxLen + 1) : null;
  if (lenMask) {
    for (const k of map.keys()) {
      const kl = k.length;
      if (kl === 0) {
        lenMask[0] |= 1 << 26;
        lenLastMask[0] |= 1 << 26;
        lenMidMask[0] |= 1 << 26;
      } else {
        lenMask[kl] |= charBit(k.charCodeAt(0));
        lenLastMask[kl] |= charBit(k.charCodeAt(kl - 1));
        lenMidMask[kl] |= charBit(k.charCodeAt(kl >>> 1));
      }
    }
  }

  return { map, minLen, maxLen, lenMask, lenLastMask, lenMidMask };
}

export function patchSerializedPlayerFlags(serialized, overrides) {
  if (!serialized || !isStr(serialized) || !overrides) {
    return { text: serialized, changed: 0 };
  }

  let plan;
  if (isObj(overrides)) {
    plan = cachedOverridePlans.get(overrides);
    if (!plan) {
      plan = compileOverridePlan(overrides);
      cachedOverridePlans.set(overrides, plan);
    }
  } else {
    plan = compileOverridePlan(overrides);
  }

  const { map: overrideMap, minLen, maxLen, lenMask, lenLastMask, lenMidMask } = plan;
  if (overrideMap.size === 0) {
    return { text: serialized, changed: 0 };
  }

  const len = serialized.length;
  const matched = new Set();
  const changedKeys = new Set();
  const replacements = [];
  let pos = 0;

  while (pos < len) {
    let segEnd = serialized.indexOf('&', pos);
    if (segEnd === -1) segEnd = len;

    if (segEnd > pos) {
      const eq = serialized.indexOf('=', pos);
      const isValued = eq !== -1 && eq < segEnd;
      const keyEnd = isValued ? eq : segEnd;
      const kLen = keyEnd - pos;

      if (kLen >= minLen && kLen <= maxLen) {
        const mask = lenMask[kLen];
        if (
          mask !== 0 &&
          (mask & charBit(serialized.charCodeAt(pos))) !== 0 &&
          (lenLastMask[kLen] & charBit(serialized.charCodeAt(keyEnd - 1))) !== 0 &&
          (lenMidMask[kLen] & charBit(serialized.charCodeAt(pos + (kLen >>> 1)))) !== 0
        ) {
          const k = serialized.slice(pos, keyEnd);
          const targetVal = overrideMap.get(k);
          if (targetVal !== undefined) {
            matched.add(k);
            if (isValued) {
              const valStart = eq + 1;
              if (segEnd - valStart !== targetVal.length || !serialized.startsWith(targetVal, valStart)) {
                replacements.push({ start: valStart, end: segEnd, val: targetVal });
                changedKeys.add(k);
              }
            } else if (targetVal !== '') {
              replacements.push({ start: pos, end: segEnd, val: `${k}=${targetVal}` });
              changedKeys.add(k);
            }
          }
        }
      }
    }

    pos = segEnd + 1;
  }

  const appends = [];
  if (matched.size < overrideMap.size) {
    for (const [k, v] of overrideMap) {
      if (!matched.has(k)) {
        appends.push(`${k}=${v}`);
        changedKeys.add(k);
      }
    }
  }

  const changed = changedKeys.size;
  if (changed === 0) {
    return { text: serialized, changed: 0 };
  }

  let out;
  if (replacements.length > 0) {
    let built = '';
    let cursor = 0;
    for (let i = 0; i < replacements.length; i++) {
      const r = replacements[i];
      built += serialized.slice(cursor, r.start) + r.val;
      cursor = r.end;
    }
    out = built + serialized.slice(cursor);
  } else {
    out = serialized;
  }

  if (appends.length > 0) {
    const joined = appends.join('&');
    if (out.length === 0) {
      out = joined;
    } else if (out.charCodeAt(out.length - 1) === 38) {
      out += joined;
    } else {
      out += `&${joined}`;
    }
  }

  return { text: out, changed };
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
