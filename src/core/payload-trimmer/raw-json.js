import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY, isObj, isStr } from '../dom-helpers.js';
import {
  AD_PANEL_RE,
  FEED_AD_KEY_SET,
  getWatchNextContainer,
  stripAdsFromFeedData,
  trimWatchNextObject,
} from './feed-ads.js';

const FEED_AD_SUBSTRING_SRC =
  'adSlotRenderer|promotedSparkles|displayAdRenderer|bannerPromoRenderer|statementBannerRenderer|brandVideoSingletonRenderer|primetimePromoRenderer|mealbarPromoRenderer|compactPromotedVideoRenderer|compactPromotedItemRenderer|inFeedAdLayoutRenderer|inlineSurveyRenderer|searchPyvRenderer|promotedVideoRenderer|merchandiseShelfRenderer|ticketShelfRenderer|brandVideoShelfRenderer|actionCompanionAdRenderer|imageCompanionAdRenderer|feedNudgeRenderer';
export const FEED_AD_SUBSTRING_RE = new RegExp(FEED_AD_SUBSTRING_SRC);
export const FEED_AD_OR_AMBIENT_SUBSTRING_RE = new RegExp(`${FEED_AD_SUBSTRING_SRC}|cinematicContainerRenderer`);

const hasWatchNextMarker = (s) => s.includes('twoColumnWatchNextResults') || s.includes('singleColumnWatchNextResults');

export function parseJsonSafe(rawText) {
  try { return NATIVE_JSON_PARSE(rawText); } catch { return null; }
}

function ptFindJsonClose(raw, openIdx, openCh, closeCh) {
  const len = raw.length;
  let depth = 0;
  let inStr = false;
  for (let i = openIdx; i < len; i++) {
    const c = raw.charCodeAt(i);
    if (inStr) {
      if (c === 92) { i += 1; continue; } // '\\'
      if (c === 34) inStr = false; // '"'
      continue;
    }
    if (c === 34) { inStr = true; continue; }
    if (c === openCh) depth += 1;
    else if (c === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function ptExpandCommaRange(raw, start, end, openContainerCh, closeContainerCh) {
  const len = raw.length;
  let before = start - 1;
  while (before >= 0 && raw.charCodeAt(before) <= 32) before -= 1;
  let after = end;
  while (after < len && raw.charCodeAt(after) <= 32) after += 1;
  if (before >= 0 && raw.charCodeAt(before) === 44) {
    return { start: before, end, emptied: false };
  }
  if (after < len && raw.charCodeAt(after) === 44) {
    return { start, end: after + 1, emptied: false };
  }
  if (before >= 0 && raw.charCodeAt(before) === openContainerCh && after < len && raw.charCodeAt(after) === closeContainerCh) {
    return { start, end, emptied: true };
  }
  return null;
}

const FEED_SPLICE_SPECIAL_G_RE = /"(?:onResponseReceived|overlay"|playerAds"|adSlots"|adPlacements"|engagementPanels"|pageVisualEffects")/g;

export function ptTrySpliceFeedAds(raw, config) {
  let hasEngagementPanels = false;
  FEED_SPLICE_SPECIAL_G_RE.lastIndex = 0;
  let spec;
  while ((spec = FEED_SPLICE_SPECIAL_G_RE.exec(raw)) !== null) {
    const ch1 = spec[0].charCodeAt(1);
    if (ch1 === 101) { // 'e' -> "engagementPanels"
      hasEngagementPanels = true;
    } else if (ch1 === 112 && spec[0].charCodeAt(2) === 97) { // "pageVisualEffects"
      if (config?.disableAmbientMode) return null;
    } else {
      return null;
    }
  }

  const ranges = [];
  let uiTrimmed = 0;

  // Single-pass SIMD scan for `Renderer"` (every key in FEED_AD_KEY_SET ends with "Renderer")
  let pos = raw.indexOf('Renderer"');
  while (pos !== -1) {
    // Fast-skip the two most frequent benign keys in YouTube feeds
    const prevCh = pos > 0 ? raw.charCodeAt(pos - 1) : 0;
    if (
      (prevCh === 111 && pos >= 6 && raw.startsWith('"video', pos - 6)) ||
      (prevCh === 109 && pos >= 9 && raw.startsWith('"richItem', pos - 9))
    ) {
      pos = raw.indexOf('Renderer"', pos + 9);
      continue;
    }

    // Walk back to opening quote of the key (max 40 chars)
    const minQ = pos > 40 ? pos - 40 : 0;
    let keyStart = pos - 1;
    while (keyStart >= minQ && raw.charCodeAt(keyStart) !== 34) keyStart -= 1;
    if (keyStart >= minQ && raw.charCodeAt(keyStart) === 34) {
      // Ensure it is a JSON property key (followed by optional whitespace + ':')
      let afterQ = pos + 9;
      while (afterQ < raw.length && raw.charCodeAt(afterQ) <= 32) afterQ += 1;
      if (afterQ < raw.length && raw.charCodeAt(afterQ) === 58) {
        const keyName = raw.slice(keyStart + 1, pos + 8);
        if (FEED_AD_KEY_SET.has(keyName)) {
          const prefix32 = keyStart >= 32 ? raw.slice(keyStart - 32, keyStart) : '';
          const prefix35 = keyStart >= 35 ? raw.slice(keyStart - 35, keyStart) : '';
          const prefix12 = keyStart >= 12 ? raw.slice(keyStart - 12, keyStart) : '';

          if (prefix32 === '{"richItemRenderer":{"content":{') {
            const objStart = keyStart - 32;
            const objEnd = ptFindJsonClose(raw, objStart, 123, 125);
            if (objEnd === -1) return null;
            const exp = ptExpandCommaRange(raw, objStart, objEnd + 1, 91, 93);
            if (!exp || exp.emptied) return null;
            ranges.push(exp);
            uiTrimmed += 1;
            pos = raw.indexOf('Renderer"', objEnd + 1);
            continue;
          } else if (prefix35 === '{"richSectionRenderer":{"content":{') {
            const objStart = keyStart - 35;
            const objEnd = ptFindJsonClose(raw, objStart, 123, 125);
            if (objEnd === -1) return null;
            const exp = ptExpandCommaRange(raw, objStart, objEnd + 1, 91, 93);
            if (!exp || exp.emptied) return null;
            ranges.push(exp);
            uiTrimmed += 1;
            pos = raw.indexOf('Renderer"', objEnd + 1);
            continue;
          } else if (prefix12 === '"masthead":{') {
            const propStart = keyStart - 12;
            const valEnd = ptFindJsonClose(raw, keyStart - 1, 123, 125);
            if (valEnd === -1) return null;
            const exp = ptExpandCommaRange(raw, propStart, valEnd + 1, 123, 125);
            if (!exp) return null;
            ranges.push(exp);
            uiTrimmed += 1;
            pos = raw.indexOf('Renderer"', valEnd + 1);
            continue;
          } else {
            return null;
          }
        }
      }
    }
    pos = raw.indexOf('Renderer"', pos + 9);
  }

  // 2. Strip ad engagement panels if present
  if (hasEngagementPanels) {
    const epIdx = raw.indexOf('"engagementPanels":[');
    if (epIdx !== -1) {
      const arrStart = epIdx + 19;
      const arrEnd = ptFindJsonClose(raw, arrStart, 91, 93);
      if (arrEnd === -1) return null;
      const slice = raw.slice(arrStart, arrEnd + 1);
      if (AD_PANEL_RE.test(slice)) {
        const panels = parseJsonSafe(slice);
        if (!Array.isArray(panels)) return null;
        let w = 0;
        for (let i = 0; i < panels.length; i++) {
          const r = panels[i]?.engagementPanelSectionListRenderer;
          const id = r ? r.panelIdentifier || r.targetId || '' : '';
          if (!(id && AD_PANEL_RE.test(id))) {
            if (w !== i) panels[w] = panels[i];
            w += 1;
          }
        }
        if (w !== panels.length) {
          uiTrimmed += panels.length - w;
          panels.length = w;
          ranges.push({ start: arrStart, end: arrEnd + 1, replacement: NATIVE_JSON_STRINGIFY(panels) });
        }
      }
    }
  }

  if (uiTrimmed === 0) return { text: raw, trimmedItems: 0 };

  // 3. Strip serviceTrackingParams when uiTrimmed > 0
  let stpTrimmed = 0;
  if (config?.silenceTelemetry !== false) {
    const stpIdx = raw.indexOf('"serviceTrackingParams":[');
    if (stpIdx !== -1) {
      const arrStart = stpIdx + 24;
      const arrEnd = ptFindJsonClose(raw, arrStart, 91, 93);
      if (arrEnd !== -1 && arrEnd > arrStart + 1) {
        const exp = ptExpandCommaRange(raw, stpIdx, arrEnd + 1, 123, 125);
        if (exp) {
          ranges.push(exp);
          stpTrimmed = 1;
        }
      }
    }
  }

  ranges.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (r.start < cursor) return null;
    out += raw.slice(cursor, r.start);
    if (r.replacement !== undefined) out += r.replacement;
    cursor = r.end;
  }
  out += raw.slice(cursor);
  return { text: out, trimmedItems: uiTrimmed + stpTrimmed };
}

export function ptTrimJsonPayload(raw, cfg, flagKey, precheck, trimFn, emptyExtra = null) {
  if (!cfg?.enabled || !cfg[flagKey] || !raw || !isStr(raw) || !precheck(raw)) {
    return emptyExtra ? { text: raw, trimmedItems: 0, ...emptyExtra } : { text: raw, trimmedItems: 0 };
  }
  const data = parseJsonSafe(raw);
  const res = trimFn(data);
  const changed = Boolean(res && res.uiTrimmed > 0);
  const text = changed ? NATIVE_JSON_STRINGIFY(data) : raw;
  const trimmedItems = changed ? res.trimmedItems : 0;
  return emptyExtra
    ? { text, trimmedItems, menuStyle: res?.menuStyle ?? null, estimatedHeight: res?.estimatedHeight ?? null }
    : { text, trimmedItems };
}

export function trimWatchNextPayload(rawJsonText, config) {
  return ptTrimJsonPayload(
    rawJsonText,
    config,
    'trimWatchPayload',
    hasWatchNextMarker,
    (data) => (isObj(data) ? trimWatchNextObject(data, config) : null)
  );
}

export function trimGetWatchPayload(rawJsonText, config) {
  return ptTrimJsonPayload(rawJsonText, config, 'trimWatchPayload', hasWatchNextMarker, (parsed) => {
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    let totalTrimmed = 0;
    let totalUiTrimmed = 0;
    for (let i = 0; i < parsed.length; i++) {
      const wn = parsed[i]?.watchNextResponse;
      if (isObj(wn) && getWatchNextContainer(wn)) {
        const res = trimWatchNextObject(wn, config);
        totalTrimmed += res.trimmedItems;
        totalUiTrimmed += res.uiTrimmed;
      }
    }
    return { trimmedItems: totalTrimmed, uiTrimmed: totalUiTrimmed };
  });
}

export function trimBrowseOrSearchPayload(rawJsonText, config) {
  if (!config?.enabled || !config.trimWatchPayload || !rawJsonText || !isStr(rawJsonText)) {
    return { text: rawJsonText, trimmedItems: 0 };
  }
  const spliced = ptTrySpliceFeedAds(rawJsonText, config);
  if (spliced !== null) return spliced;
  const re = config.disableAmbientMode ? FEED_AD_OR_AMBIENT_SUBSTRING_RE : FEED_AD_SUBSTRING_RE;
  return ptTrimJsonPayload(
    rawJsonText,
    config,
    'trimWatchPayload',
    (s) => re.test(s),
    (data) => (isObj(data) ? stripAdsFromFeedData(data, config) : null)
  );
}
