import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY, isObj, isStr } from '../dom-helpers.js';

export function ptTrimJsonPayload(raw, cfg, flagKey, precheck, trimFn, emptyExtra = null) {
  if (!cfg?.enabled || !cfg[flagKey] || !raw || !isStr(raw) || raw.length > 2097152 || (precheck && !precheck(raw))) {
    return emptyExtra ? { text: raw, trimmedItems: 0, ...emptyExtra } : { text: raw, trimmedItems: 0 };
  }
  let data = null;
  try { data = NATIVE_JSON_PARSE(raw); } catch { data = null; }
  if (data === null) {
    return emptyExtra ? { text: raw, trimmedItems: 0, ...emptyExtra } : { text: raw, trimmedItems: 0 };
  }
  const res = trimFn(data);
  if (!res || !(res.uiTrimmed > 0)) {
    return emptyExtra
      ? { text: raw, trimmedItems: 0, menuStyle: res?.menuStyle ?? null, estimatedHeight: res?.estimatedHeight ?? null }
      : { text: raw, trimmedItems: 0 };
  }
  const text = NATIVE_JSON_STRINGIFY(data);
  return emptyExtra
    ? { text, trimmedItems: res.trimmedItems, menuStyle: res.menuStyle ?? null, estimatedHeight: res.estimatedHeight ?? null }
    : { text, trimmedItems: res.trimmedItems };
}

export const COMMERCIAL_SHELF_KEY_SET = new Set(
  'merchandiseShelfRenderer ticketShelfRenderer brandVideoShelfRenderer mealbarPromoRenderer inlineSurveyRenderer feedNudgeRenderer'.split(' ')
);
export const SIDEBAR_STRUCTURAL_KEY_SET = new Set(
  'relatedChipCloudRenderer chipCloudRenderer feedFilterChipBarRenderer messageRenderer'.split(' ')
);

export function extractDeferredHomeRichGridItems(data, initialKeep = 8) {
  if (!isObj(data) || initialKeep < 1) return null;
  const tabs =
    data.contents?.twoColumnBrowseResultsRenderer?.tabs ||
    data.contents?.singleColumnBrowseResultsRenderer?.tabs;
  if (!Array.isArray(tabs)) return null;
  let richGrid = null;
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i]?.tabRenderer;
    const rg = tab?.content?.richGridRenderer;
    if (!isObj(rg)) continue;
    if (tab.selected === true) {
      richGrid = rg;
      break;
    }
    if (!richGrid) richGrid = rg;
  }
  const contents = richGrid?.contents;
  if (!Array.isArray(contents) || contents.length <= initialKeep) return null;

  const deferred = [];
  let continuations = null;
  let nonContCount = 0;
  let w = 0;
  const len = contents.length;
  for (let i = 0; i < len; i++) {
    const item = contents[i];
    if (item?.continuationItemRenderer !== undefined) {
      if (!continuations) continuations = [item];
      else continuations.push(item);
    } else {
      nonContCount += 1;
      if (w < initialKeep && item?.richSectionRenderer === undefined) {
        if (w !== i) contents[w] = item;
        w += 1;
      } else {
        deferred.push(item);
      }
    }
  }
  if (nonContCount <= initialKeep || deferred.length === 0) {
    // Restore original order if we aborted without trimming.
    if (w !== len) {
      // Only reached when nonContCount <= initialKeep or deferred.length === 0, meaning
      // we can't return partial mutation; fall back cleanly.
      const savedConts = continuations;
      let restoreIdx = w;
      for (let i = 0; i < deferred.length; i++) contents[restoreIdx++] = deferred[i];
      if (savedConts) {
        for (let i = 0; i < savedConts.length; i++) contents[restoreIdx++] = savedConts[i];
      }
    }
    return null;
  }

  if (continuations) {
    for (let i = 0; i < continuations.length; i++) contents[w++] = continuations[i];
  }
  contents.length = w;
  return { richGrid, contents, deferred };
}

function ptSliceArrayLossless(arr, initialKeep, isSkippedForInitial = null) {
  if (!Array.isArray(arr) || arr.length <= initialKeep) return null;
  let kept = 0;
  let nonContCount = 0;
  let firstDeferred = -1;
  const len = arr.length;
  for (let i = 0; i < len; i++) {
    const item = arr[i];
    if (item?.continuationItemRenderer !== undefined) continue;
    nonContCount += 1;
    if (kept < initialKeep && !(isSkippedForInitial && isSkippedForInitial(item))) {
      kept += 1;
    } else if (firstDeferred === -1) {
      firstDeferred = i;
    }
  }
  if (nonContCount <= initialKeep || kept === 0 || firstDeferred === -1) return null;

  const deferred = [];
  let continuations = null;
  let w = 0;
  let keptNow = 0;
  for (let i = 0; i < len; i++) {
    const item = arr[i];
    if (item?.continuationItemRenderer !== undefined) {
      if (!continuations) continuations = [item];
      else continuations.push(item);
    } else if (keptNow < initialKeep && !(isSkippedForInitial && isSkippedForInitial(item))) {
      if (w !== i) arr[w] = item;
      w += 1;
      keptNow += 1;
    } else {
      deferred.push(item);
    }
  }
  if (continuations) {
    for (let i = 0; i < continuations.length; i++) deferred.push(continuations[i]);
  }
  arr.length = w;
  return deferred;
}

function ptExtractFromSectionList(slr, initialItems, initialSections) {
  const sections = slr?.contents;
  if (!Array.isArray(sections) || sections.length === 0) return null;

  // 1. Playlist pages (/playlist?list=...): slice playlistVideoListRenderer.contents (often 50-200 items)
  for (let i = 0; i < sections.length; i++) {
    const isrContents = sections[i]?.itemSectionRenderer?.contents;
    if (!Array.isArray(isrContents)) continue;
    for (let j = 0; j < isrContents.length; j++) {
      const pvlr = isrContents[j]?.playlistVideoListRenderer;
      if (isObj(pvlr) && Array.isArray(pvlr.contents) && pvlr.contents.length > initialItems + 2) {
        const deferred = ptSliceArrayLossless(pvlr.contents, initialItems + 2);
        if (deferred) {
          return {
            kind: 'playlist',
            container: pvlr,
            contents: pvlr.contents,
            deferred,
            targetId: pvlr.targetId || null,
          };
        }
      }
    }
  }

  // 2. Primary itemSectionRenderer with many items (Search results, History day list, Subscriptions list, Channel lists)
  for (let i = 0; i < sections.length; i++) {
    const isr = sections[i]?.itemSectionRenderer;
    const isrContents = isr?.contents;
    if (!Array.isArray(isrContents) || isrContents.length <= initialItems + 2) continue;
    let renderableCards = 0;
    for (let j = 0; j < isrContents.length; j++) {
      const it = isrContents[j];
      if (
        it?.videoRenderer !== undefined ||
        it?.lockupViewModel !== undefined ||
        it?.channelRenderer !== undefined ||
        it?.playlistRenderer !== undefined ||
        it?.gridVideoRenderer !== undefined ||
        it?.radioRenderer !== undefined ||
        it?.movieRenderer !== undefined ||
        it?.reelShelfRenderer !== undefined ||
        it?.shelfRenderer !== undefined
      ) {
        renderableCards += 1;
      }
    }
    if (renderableCards > initialItems + 2) {
      const deferred = ptSliceArrayLossless(isrContents, initialItems);
      if (deferred) {
        return {
          kind: 'itemSection',
          container: isr,
          contents: isrContents,
          deferred,
          targetId: isr.targetId || null,
        };
      }
    }
  }

  // 3. Multi-section feeds / Channel Home shelves / multi-day History / Explore / Trending
  const deferredSections = ptSliceArrayLossless(sections, initialSections);
  if (deferredSections) {
    return {
      kind: 'sectionList',
      container: slr,
      contents: sections,
      deferred: deferredSections,
      targetId: slr.targetId || null,
    };
  }
  return null;
}

export function extractDeferredColdPageItems(data, initialItems = 6, initialSections = 3) {
  if (!isObj(data) || initialItems < 1) return null;

  // 1. RichGrid browse routes (Home, Subscriptions grid, Channel Videos/Shorts/Live tabs)
  const rgPlan = extractDeferredHomeRichGridItems(data, initialItems);
  if (rgPlan && rgPlan.deferred.length > 0) {
    const contents = rgPlan.contents;
    let contStart = contents.length;
    while (contStart > 0 && contents[contStart - 1]?.continuationItemRenderer !== undefined) {
      contStart -= 1;
    }
    if (contStart < contents.length) {
      for (let i = contStart; i < contents.length; i++) {
        rgPlan.deferred.push(contents[i]);
      }
      contents.length = contStart;
    }
    return {
      kind: 'richGrid',
      richGrid: rgPlan.richGrid,
      container: rgPlan.richGrid,
      contents,
      deferred: rgPlan.deferred,
      targetId: rgPlan.richGrid?.targetId || null,
    };
  }

  // 2. Search results (/results)
  const searchSlr = data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer;
  if (isObj(searchSlr)) {
    const plan = ptExtractFromSectionList(searchSlr, initialItems, initialSections);
    if (plan) return plan;
  }

  // 3. Browse sectionListRenderer tabs (Channel Home, Playlists, History, Library, You, Trending, Explore, Gaming)
  const tabs =
    data.contents?.twoColumnBrowseResultsRenderer?.tabs ||
    data.contents?.singleColumnBrowseResultsRenderer?.tabs;
  if (Array.isArray(tabs)) {
    let selectedSlr = null;
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i]?.tabRenderer;
      const slr = tab?.content?.sectionListRenderer;
      if (!isObj(slr)) continue;
      if (tab.selected === true) {
        selectedSlr = slr;
        break;
      }
      if (!selectedSlr) selectedSlr = slr;
    }
    if (selectedSlr) {
      const plan = ptExtractFromSectionList(selectedSlr, initialItems, initialSections);
      if (plan) return plan;
    }
  }

  // 4. Top-level sectionListRenderer fallback
  if (isObj(data.contents?.sectionListRenderer)) {
    return ptExtractFromSectionList(data.contents.sectionListRenderer, initialItems, initialSections);
  }

  return null;
}
