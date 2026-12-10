import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY, isObj, isStr } from '../dom-helpers.js';

export const ptMkSet = (s) => new Set(s.split(' '));

const WATCH_NEXT_AD_KEYS = ['playerAds', 'adSlots', 'adPlacements'];
const AD_PANEL_RE = /shopping_panel|product-item|engagement-panel-ads|ad-slot|PAproduct_list|merchandise/i;

const FEED_AD_SUBSTRING_SRC =
  'adSlotRenderer|promotedSparkles|displayAdRenderer|bannerPromoRenderer|statementBannerRenderer|brandVideoSingletonRenderer|primetimePromoRenderer|mealbarPromoRenderer|compactPromotedVideoRenderer|compactPromotedItemRenderer|inFeedAdLayoutRenderer|inlineSurveyRenderer|searchPyvRenderer|promotedVideoRenderer|merchandiseShelfRenderer|ticketShelfRenderer|brandVideoShelfRenderer|actionCompanionAdRenderer|imageCompanionAdRenderer|feedNudgeRenderer';
export const FEED_AD_SUBSTRING_RE = new RegExp(FEED_AD_SUBSTRING_SRC);
export const FEED_AD_OR_AMBIENT_SUBSTRING_RE = new RegExp(`${FEED_AD_SUBSTRING_SRC}|cinematicContainerRenderer`);

const FEED_AD_KEY_SET = ptMkSet(
  'adSlotRenderer promotedSparklesWebRenderer displayAdRenderer bannerPromoRenderer statementBannerRenderer brandVideoSingletonRenderer primetimePromoRenderer mealbarPromoRenderer compactPromotedVideoRenderer compactPromotedItemRenderer inFeedAdLayoutRenderer inlineSurveyRenderer searchPyvRenderer promotedVideoRenderer promotedSparklesTextSearchRenderer brandVideoShelfRenderer merchandiseShelfRenderer ticketShelfRenderer actionCompanionAdRenderer imageCompanionAdRenderer feedNudgeRenderer'
);

export function hasAnyProp(obj, keys) {
  if (!isObj(obj)) return false;
  for (let i = 0; i < keys.length; i++) {
    if (obj[keys[i]] !== undefined) return true;
  }
  return false;
}

function hasFeedAdKey(obj) {
  if (!isObj(obj)) return false;
  if (
    obj.videoRenderer !== undefined ||
    obj.richItemRenderer !== undefined ||
    obj.continuationItemRenderer !== undefined ||
    obj.lockupViewModel !== undefined
  ) {
    return false;
  }
  for (const k in obj) {
    if (FEED_AD_KEY_SET.has(k) && obj[k] !== undefined) return true;
  }
  return false;
}

function isFeedAdItem(item) {
  if (!isObj(item)) return false;
  const rich = item.richItemRenderer;
  if (rich !== undefined) return Boolean(rich?.content && hasFeedAdKey(rich.content));
  if (hasFeedAdKey(item)) return true;
  const sec = item.richSectionRenderer;
  if (sec !== undefined) return Boolean(sec?.content && hasFeedAdKey(sec.content));
  const itemSecContents = item.itemSectionRenderer?.contents;
  return Array.isArray(itemSecContents) && itemSecContents.length === 1 && hasFeedAdKey(itemSecContents[0]);
}

function stripAdsFromArrayInPlace(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return 0;
  let w = 0;
  const len = arr.length;
  for (let i = 0; i < len; i++) {
    const item = arr[i];
    if (!isFeedAdItem(item)) {
      if (w !== i) arr[w] = item;
      w += 1;
    }
  }
  if (w === len) return 0;
  arr.length = w;
  return len - w;
}

function stripAdsFromSectionListInPlace(sections) {
  if (!Array.isArray(sections) || sections.length === 0) return 0;
  let w = 0;
  let totalRemoved = 0;
  const len = sections.length;
  for (let i = 0; i < len; i++) {
    const item = sections[i];
    if (isFeedAdItem(item)) {
      totalRemoved += 1;
      continue;
    }
    const sec = item?.itemSectionRenderer;
    if (sec && Array.isArray(sec.contents)) {
      totalRemoved += stripAdsFromArrayInPlace(sec.contents);
    }
    if (w !== i) sections[w] = item;
    w += 1;
  }
  if (w !== len) sections.length = w;
  return totalRemoved;
}

function stripAdsFromRichGrid(richGrid) {
  if (!isObj(richGrid)) return 0;
  let removed = 0;
  if (richGrid.masthead && hasFeedAdKey(richGrid.masthead)) {
    delete richGrid.masthead;
    removed += 1;
  }
  const contents = richGrid.contents;
  if (Array.isArray(contents) && contents.length > 0) {
    let w = 0;
    const len = contents.length;
    for (let i = 0; i < len; i++) {
      const entry = contents[i];
      if (isFeedAdItem(entry)) {
        removed += 1;
        continue;
      }
      const row = entry?.richGridRow;
      if (row && Array.isArray(row.contents)) {
        const rowRemoved = stripAdsFromArrayInPlace(row.contents);
        if (rowRemoved > 0) {
          removed += rowRemoved;
          if (row.contents.length === 0) continue;
        }
      }
      const shelf = entry?.richSectionRenderer?.content?.richShelfRenderer;
      if (shelf && Array.isArray(shelf.contents)) {
        removed += stripAdsFromArrayInPlace(shelf.contents);
      }
      if (w !== i) contents[w] = entry;
      w += 1;
    }
    if (w !== len) contents.length = w;
  }
  return removed;
}

export function stripCinematicEffects(data, config) {
  const fxList = config?.disableAmbientMode && Array.isArray(data.pageVisualEffects) ? data.pageVisualEffects : null;
  if (!fxList || fxList.length === 0) return 0;
  let w = 0;
  const len = fxList.length;
  for (let i = 0; i < len; i++) {
    const fx = fxList[i];
    if (!(isObj(fx) && fx.cinematicContainerRenderer !== undefined)) {
      if (w !== i) fxList[w] = fx;
      w += 1;
    }
  }
  const removed = len - w;
  if (removed > 0) {
    if (w === 0) delete data.pageVisualEffects;
    else fxList.length = w;
  }
  return removed;
}

export function stripServiceTrackingParams(data, config) {
  if (
    config?.silenceTelemetry !== false &&
    Array.isArray(data.responseContext?.serviceTrackingParams) &&
    data.responseContext.serviceTrackingParams.length > 0
  ) {
    delete data.responseContext.serviceTrackingParams;
    return 1;
  }
  return 0;
}

export function stripAdEngagementPanels(data) {
  const panels = data?.engagementPanels;
  if (!Array.isArray(panels) || panels.length === 0) return 0;
  let w = 0;
  const len = panels.length;
  for (let i = 0; i < len; i++) {
    const panel = panels[i];
    const r = panel?.engagementPanelSectionListRenderer;
    const id = r ? r.panelIdentifier || r.targetId || '' : '';
    if (!(id && AD_PANEL_RE.test(id))) {
      if (w !== i) panels[w] = panel;
      w += 1;
    }
  }
  if (w === len) return 0;
  panels.length = w;
  return len - w;
}

export function stripTopLevelAds(data) {
  let removed = 0;
  for (let i = 0; i < WATCH_NEXT_AD_KEYS.length; i++) {
    const key = WATCH_NEXT_AD_KEYS[i];
    if (key in data) {
      delete data[key];
      removed += 1;
    }
  }
  if (data.overlay && hasFeedAdKey(data.overlay)) {
    delete data.overlay;
    removed += 1;
  }
  return removed;
}

function stripPromoActionsInPlace(actions) {
  if (!Array.isArray(actions) || actions.length === 0) return 0;
  let w = 0;
  let removed = 0;
  const len = actions.length;
  for (let i = 0; i < len; i++) {
    const act = actions[i];
    const popup = act?.openPopupAction?.popup;
    if (popup && hasFeedAdKey(popup)) {
      removed += 1;
      continue;
    }
    const contItems = act?.appendContinuationItemsAction?.continuationItems;
    if (Array.isArray(contItems)) {
      removed += stripAdsFromArrayInPlace(contItems);
    }
    if (w !== i) actions[w] = act;
    w += 1;
  }
  if (w !== len) actions.length = w;
  return removed;
}

export function stripAdsFromFeedData(data, config) {
  let uiTrimmed = stripTopLevelAds(data) + stripCinematicEffects(data, config) + stripAdEngagementPanels(data);

  if (Array.isArray(data.onResponseReceivedActions)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedActions);
  }
  if (Array.isArray(data.onResponseReceivedEndpoints)) {
    uiTrimmed += stripPromoActionsInPlace(data.onResponseReceivedEndpoints);
  }

  const browseTabs =
    data.contents?.twoColumnBrowseResultsRenderer?.tabs ||
    data.contents?.singleColumnBrowseResultsRenderer?.tabs;
  if (Array.isArray(browseTabs)) {
    for (let i = 0; i < browseTabs.length; i++) {
      const content = browseTabs[i]?.tabRenderer?.content;
      if (!isObj(content)) continue;
      if (content.richGridRenderer) uiTrimmed += stripAdsFromRichGrid(content.richGridRenderer);
      const slr = content.sectionListRenderer;
      if (slr && Array.isArray(slr.contents)) uiTrimmed += stripAdsFromSectionListInPlace(slr.contents);
    }
  }

  const searchRes = data.contents?.twoColumnSearchResultsRenderer;
  if (isObj(searchRes)) {
    const primarySlr = searchRes.primaryContents?.sectionListRenderer;
    if (primarySlr && Array.isArray(primarySlr.contents)) {
      uiTrimmed += stripAdsFromSectionListInPlace(primarySlr.contents);
    }
    const secondaryScr = searchRes.secondaryContents?.secondarySearchContainerRenderer;
    if (secondaryScr && Array.isArray(secondaryScr.contents)) {
      uiTrimmed += stripAdsFromArrayInPlace(secondaryScr.contents);
    }
  }

  const topSlr = data.contents?.sectionListRenderer;
  if (topSlr && Array.isArray(topSlr.contents)) {
    uiTrimmed += stripAdsFromSectionListInPlace(topSlr.contents);
  }

  const stpTrimmed = stripServiceTrackingParams(data, config);
  return { trimmedItems: uiTrimmed + stpTrimmed, uiTrimmed };
}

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
