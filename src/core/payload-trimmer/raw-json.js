import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY, isObj, isStr } from '../dom-helpers.js';
import {
  AD_PANEL_RE,
  COMMERCIAL_SHELF_KEY_SET,
  FEED_AD_KEY_SET,
  PROMOTED_ITEM_KEY_SET,
  SIDEBAR_STRUCTURAL_KEY_SET,
  getWatchNextContainer,
  ptTrimJsonPayload,
  stripAdsFromFeedData,
  trimWatchNextObject,
} from './feed-ads.js';

const FEED_AD_SUBSTRING_SRC =
  'adSlotRenderer|adSlotViewModel|promotedSparkles|displayAdRenderer|bannerPromoRenderer|statementBannerRenderer|brandVideoSingletonRenderer|primetimePromoRenderer|mealbarPromoRenderer|compactPromotedVideoRenderer|compactPromotedItemRenderer|inFeedAdLayoutRenderer|inFeedAdLayoutViewModel|adInlinePlaybackMetaBlock|pageTopAdLayoutRenderer|carouselAdRenderer|videoMastheadAdV3Renderer|premiumSpotlightBannerRenderer|adBadgeViewModel|adButtonViewModel|adDisclosureBannerViewModel|inlineSurveyRenderer|searchPyvRenderer|promotedVideoRenderer|merchandiseShelfRenderer|ticketShelfRenderer|brandVideoShelfRenderer|actionCompanionAdRenderer|imageCompanionAdRenderer|feedNudgeRenderer|defaultPromoPanelRenderer|compactTextPromoRenderer|imageBannerViewModel|statementBannerViewModel|bannerPromoViewModel|feedNudgeViewModel|promoBannerViewModel|brandVideoSingletonViewModel';
export const FEED_AD_SUBSTRING_RE = new RegExp(FEED_AD_SUBSTRING_SRC);
export const FEED_AD_OR_AMBIENT_SUBSTRING_RE = new RegExp(`${FEED_AD_SUBSTRING_SRC}|cinematicContainerRenderer`);

const hasWatchNextMarker = (s) => s.includes('twoColumnWatchNextResults') || s.includes('singleColumnWatchNextResults');

function parseJsonSafe(rawText) {
  try { return NATIVE_JSON_PARSE(rawText); } catch { return null; }
}

function ptFindJsonStringEnd(raw, quoteIdx) {
  let q = raw.indexOf('"', quoteIdx + 1);
  while (q !== -1 && raw.charCodeAt(q - 1) === 92) {
    let bs = 1;
    while (q - 1 - bs > quoteIdx && raw.charCodeAt(q - 1 - bs) === 92) bs += 1;
    if ((bs & 1) === 0) break;
    q = raw.indexOf('"', q + 1);
  }
  return q;
}

function ptFindJsonClose(raw, openIdx, openCh, closeCh) {
  const len = raw.length;
  let depth = 0;
  for (let i = openIdx; i < len; i++) {
    const c = raw.charCodeAt(i);
    if (c === 34) {
      const q = ptFindJsonStringEnd(raw, i);
      if (q === -1) return -1;
      i = q;
      continue;
    }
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

// Bitmask of charCode - 97 for the character immediately before 'Renderer' across all FEED_AD_KEY_SET entries:
// b(1), d(3), e(4), f(5), h(7), l(11), m(12), n(13), o(14), r(17), t(19), v(21), y(24)
const FEED_AD_PREV_CH_MASK = 0x012a78ba;
// First-char bitmasks (charCode - 97) for zero-slice key classification in watch primary/secondary lists.
// COMMERCIAL_SHELF_KEY_SET: b(1), f(5), i(8), m(12), t(19); lengths 17..24
const PT_COMM_FIRST_CH_MASK = 0x81122;
// PROMOTED_ITEM_KEY_SET | SIDEBAR_STRUCTURAL_KEY_SET: a(0), b(1), c(2), f(5), i(8), m(12), p(15), r(17), s(18), t(19); lengths 14..28
const PT_SEC_FIRST_CH_MASK = 0xe9127;
const PT_TOP_AD_LENS = [12, 10, 15];

function ptJoinBounds(raw, bounds, extraBounds = null) {
  let out = '[';
  let first = true;
  for (let i = 0; i < bounds.length; i += 2) {
    if (!first) out += ',';
    first = false;
    out += raw.slice(bounds[i], bounds[i + 1]);
  }
  if (extraBounds) {
    for (let i = 0; i < extraBounds.length; i += 2) {
      if (!first) out += ',';
      first = false;
      out += raw.slice(extraBounds[i], extraBounds[i + 1]);
    }
  }
  return out + ']';
}

function ptSpliceServiceTracking(raw, config, ranges, rangeStart = 0, rangeEnd = raw.length) {
  if (config?.silenceTelemetry === false) return 0;
  const stpIdx = raw.indexOf('"serviceTrackingParams":[', rangeStart);
  if (stpIdx === -1 || stpIdx >= rangeEnd) return 0;
  const arrStart = stpIdx + 24;
  const arrEnd = ptFindJsonClose(raw, arrStart, 91, 93);
  if (arrEnd === -1 || arrEnd >= rangeEnd || arrEnd <= arrStart + 1) return 0;
  const exp = ptExpandCommaRange(raw, stpIdx, arrEnd + 1, 123, 125);
  if (!exp) return 0;
  ranges.push(exp);
  return 1;
}

const AD_PANEL_G_RE = new RegExp(AD_PANEL_RE.source, 'g');

function ptRangeMatchesAdPanel(raw, start, end) {
  AD_PANEL_G_RE.lastIndex = start;
  const m = AD_PANEL_G_RE.exec(raw);
  return m !== null && m.index < end;
}

function ptApplyRanges(raw, ranges) {
  const sorted = ranges.length > 1 ? ranges.slice().sort((a, b) => a.start - b.start) : ranges;
  let out = '';
  let cursor = 0;
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i];
    if (r.start < cursor) return null;
    out += raw.slice(cursor, r.start);
    if (r.replacement !== undefined) out += r.replacement;
    cursor = r.end;
  }
  return out + raw.slice(cursor);
}

function ptSpliceEngagementPanelsAt(raw, epIdx, len, ranges) {
  const arrStart = ptSkipWs(raw, epIdx + 19, len);
  if (raw.charCodeAt(arrStart) !== 91) return -1;
  const arrEnd = ptFindJsonClose(raw, arrStart, 91, 93);
  if (arrEnd === -1) return -1;
  if (!ptRangeMatchesAdPanel(raw, arrStart, arrEnd + 1)) return 0;

  // Zero-parse element walk: only slice & parse an individual panel if AD_PANEL_RE matches inside its bounds.
  const keptBounds = [];
  let removed = 0;
  let singleDropStart = -1;
  let singleDropEnd = -1;
  let shapeOk = true;
  let p = ptSkipWs(raw, arrStart + 1, arrEnd);

  while (p < arrEnd) {
    if (raw.charCodeAt(p) !== 123) {
      shapeOk = false;
      break;
    }
    const elStart = p;
    const elEnd = ptFindJsonClose(raw, elStart, 123, 125);
    if (elEnd === -1 || elEnd >= arrEnd) {
      shapeOk = false;
      break;
    }
    let isAd = false;
    if (ptRangeMatchesAdPanel(raw, elStart, elEnd + 1)) {
      const panel = parseJsonSafe(raw.slice(elStart, elEnd + 1));
      if (!isObj(panel)) {
        shapeOk = false;
        break;
      }
      const r = panel.engagementPanelSectionListRenderer;
      const id = r ? r.panelIdentifier || r.targetId || '' : '';
      isAd = Boolean(id && AD_PANEL_RE.test(id));
    }
    if (isAd) {
      removed += 1;
      if (removed === 1) {
        singleDropStart = elStart;
        singleDropEnd = elEnd + 1;
      }
    } else {
      keptBounds.push(elStart, elEnd + 1);
    }
    p = ptSkipWs(raw, elEnd + 1, arrEnd + 1);
    const sep = raw.charCodeAt(p);
    if (sep === 44) {
      p = ptSkipWs(raw, p + 1, arrEnd);
    } else if (sep === 93) {
      break;
    } else {
      shapeOk = false;
      break;
    }
  }

  if (shapeOk) {
    if (removed === 0) return 0;
    if (removed === 1) {
      const exp = ptExpandCommaRange(raw, singleDropStart, singleDropEnd, 91, 93);
      if (exp) {
        ranges.push(exp);
        return 1;
      }
    }
    ranges.push({ start: arrStart, end: arrEnd + 1, replacement: ptJoinBounds(raw, keptBounds) });
    return removed;
  }

  // Fallback for unexpected element shapes.
  const panels = parseJsonSafe(raw.slice(arrStart, arrEnd + 1));
  if (!Array.isArray(panels)) return -1;
  let w = 0;
  for (let i = 0; i < panels.length; i++) {
    const r = panels[i]?.engagementPanelSectionListRenderer;
    const id = r ? r.panelIdentifier || r.targetId || '' : '';
    if (!(id && AD_PANEL_RE.test(id))) {
      if (w !== i) panels[w] = panels[i];
      w += 1;
    }
  }
  if (w === panels.length) return 0;
  const fallbackRemoved = panels.length - w;
  panels.length = w;
  ranges.push({ start: arrStart, end: arrEnd + 1, replacement: NATIVE_JSON_STRINGIFY(panels) });
  return fallbackRemoved;
}

function ptTrySpliceFeedAds(raw, config) {
  if (config?.hideLowViewRecs) return null;
  const len = raw.length;
  // Minified YouTube JSON always starts with '{"'; pretty-printed JSON falls back cleanly to JSON.parse.
  if (len < 2 || raw.charCodeAt(0) !== 123 || raw.charCodeAt(1) !== 34) return null;

  const ranges = [];
  let uiTrimmed = 0;
  let epIdx = -1;
  const stripAmbient = Boolean(config?.disableAmbientMode);

  // Single-pass SIMD scan on `":` — hits only JSON keys (~0.27ms/MB vs ~1.2ms regex / ~3.1ms multi-indexOf)
  let pos = raw.indexOf('":');
  while (pos !== -1) {
    const c1 = raw.charCodeAt(pos - 1);
    if (c1 === 114) { // 'r' -> check ...Renderer"
      if (pos >= 9 && raw.charCodeAt(pos - 2) === 101 && raw.startsWith('Renderer', pos - 8)) {
        const prevCh = raw.charCodeAt(pos - 9);
        if (
          prevCh >= 98 && prevCh <= 121 && ((FEED_AD_PREV_CH_MASK >>> (prevCh - 97)) & 1) !== 0 &&
          !(prevCh === 111 && pos >= 14 && raw.startsWith('"video', pos - 14)) &&
          !(prevCh === 109 && pos >= 17 && raw.startsWith('"richItem', pos - 17)) &&
          !(prevCh === 110 && pos >= 15 && raw.startsWith('"button', pos - 15))
        ) {
          const minQ = pos > 48 ? pos - 48 : 0;
          let keyStart = pos - 9;
          while (keyStart >= minQ && raw.charCodeAt(keyStart) !== 34) keyStart -= 1;
          if (keyStart >= minQ && raw.charCodeAt(keyStart) === 34 && (keyStart === 0 || raw.charCodeAt(keyStart - 1) !== 92)) {
            const keyName = raw.slice(keyStart + 1, pos);
            if (FEED_AD_KEY_SET.has(keyName)) {
              // Whether a feed nudge is the empty-state message depends on its siblings.
              if (keyName === 'feedNudgeRenderer') return null;
              if (keyStart >= 32 && raw.startsWith('{"richItemRenderer":{"content":{', keyStart - 32)) {
                const objStart = keyStart - 32;
                const objEnd = ptFindJsonClose(raw, objStart, 123, 125);
                if (objEnd === -1) return null;
                const exp = ptExpandCommaRange(raw, objStart, objEnd + 1, 91, 93);
                if (!exp || exp.emptied) return null;
                ranges.push(exp);
                uiTrimmed += 1;
                pos = raw.indexOf('":', objEnd + 1);
                continue;
              } else if (keyStart >= 35 && raw.startsWith('{"richSectionRenderer":{"content":{', keyStart - 35)) {
                const objStart = keyStart - 35;
                const objEnd = ptFindJsonClose(raw, objStart, 123, 125);
                if (objEnd === -1) return null;
                const exp = ptExpandCommaRange(raw, objStart, objEnd + 1, 91, 93);
                if (!exp || exp.emptied) return null;
                ranges.push(exp);
                uiTrimmed += 1;
                pos = raw.indexOf('":', objEnd + 1);
                continue;
              } else if (keyStart >= 12 && raw.startsWith('"masthead":{', keyStart - 12)) {
                const propStart = keyStart - 12;
                const valEnd = ptFindJsonClose(raw, keyStart - 1, 123, 125);
                if (valEnd === -1) return null;
                const exp = ptExpandCommaRange(raw, propStart, valEnd + 1, 123, 125);
                if (!exp) return null;
                ranges.push(exp);
                uiTrimmed += 1;
                pos = raw.indexOf('":', valEnd + 1);
                continue;
              } else {
                return null;
              }
            }
          }
        }
      }
    } else if (c1 === 108) { // 'l' -> check ...ViewModel"
      if (pos >= 10 && raw.charCodeAt(pos - 2) === 101 && raw.startsWith('ViewModel', pos - 9)) {
        const minQ = pos > 48 ? pos - 48 : 0;
        let keyStart = pos - 10;
        while (keyStart >= minQ && raw.charCodeAt(keyStart) !== 34) keyStart -= 1;
        if (keyStart >= minQ && raw.charCodeAt(keyStart) === 34 && (keyStart === 0 || raw.charCodeAt(keyStart - 1) !== 92)) {
          if (FEED_AD_KEY_SET.has(raw.slice(keyStart + 1, pos))) return null;
        }
      }
    } else if (c1 === 115) { // 's' -> Actions / Endpoints / Ads / Slots / Placements / VisualEffects / Panels
      const c2 = raw.charCodeAt(pos - 2);
      if (c2 === 110) {
        if (pos >= 26 && raw.startsWith('"onResponseReceivedActions', pos - 26)) return null;
      } else if (c2 === 116) {
        if (
          (pos >= 28 && raw.startsWith('"onResponseReceivedEndpoints', pos - 28)) ||
          (pos >= 8 && raw.startsWith('"adSlots', pos - 8)) ||
          (pos >= 13 && raw.startsWith('"adPlacements', pos - 13)) ||
          (stripAmbient && pos >= 18 && raw.startsWith('"pageVisualEffects', pos - 18))
        ) {
          return null;
        }
      } else if (c2 === 100) {
        if (pos >= 10 && raw.startsWith('"playerAds', pos - 10)) return null;
      } else if (c2 === 108) {
        if (pos >= 17 && raw.startsWith('"engagementPanels', pos - 17)) {
          if (epIdx !== -1) return null;
          epIdx = pos - 17;
        }
      }
    }
    pos = raw.indexOf('":', pos + 2);
  }

  // 2. Strip ad engagement panels if present
  if (epIdx !== -1) {
    const epRemoved = ptSpliceEngagementPanelsAt(raw, epIdx, len, ranges);
    if (epRemoved === -1) return null;
    uiTrimmed += epRemoved;
  }

  if (uiTrimmed === 0) return { text: raw, trimmedItems: 0 };

  // 3. Strip serviceTrackingParams when uiTrimmed > 0
  const stpTrimmed = ptSpliceServiceTracking(raw, config, ranges);
  const out = ptApplyRanges(raw, ranges);
  return out === null ? null : { text: out, trimmedItems: uiTrimmed + stpTrimmed };
}

function ptSkipWs(raw, i, limit) {
  while (i < limit && raw.charCodeAt(i) <= 32) i += 1;
  return i;
}

const PT_OVERLAY_AD_RE = /"(?:mealbarPromoRenderer|bannerPromoRenderer|statementBannerRenderer|primetimePromoRenderer|adSlotRenderer|displayAdRenderer|inlineSurveyRenderer|feedNudgeRenderer|enforcementMessageViewModel|bkaEnforcementMessageViewModel|upsellDialogRenderer|promotedSparklesWebRenderer|brandVideoSingletonRenderer|defaultPromoPanelRenderer|compactTextPromoRenderer|imageBannerViewModel|statementBannerViewModel|bannerPromoViewModel|feedNudgeViewModel|promoBannerViewModel|brandVideoSingletonViewModel)"\s*:/;

function ptTrySpliceWatchNext(raw, config, rangeStart = 0, rangeEnd = raw.length, outRanges = null) {
  if (config?.hideLowViewRecs) return null;
  const len = rangeEnd;
  if (len - rangeStart < 2 || raw.charCodeAt(rangeStart) !== 123 || raw.charCodeAt(rangeStart + 1) !== 34) return null;
  const stripMovingThumbs = (config?.maxInlinePreviewPlayers ?? 0) === 0;
  const stripAmbient = Boolean(config?.disableAmbientMode);

  let playerAdsIdx = -1;
  let adSlotsIdx = -1;
  let adPlacementsIdx = -1;
  let pveIdx = -1;
  let epIdx = -1;
  let wnIdx = -1;
  let inlineKeys = null;

  // Single-pass SIMD scan on `":` to detect bail-out keys AND locate top-level sections
  let pos = raw.indexOf('":', rangeStart);
  while (pos !== -1 && pos < len) {
    const rel = pos - rangeStart;
    const c1 = raw.charCodeAt(pos - 1);
    if (c1 === 115) { // 's'
      const c2 = raw.charCodeAt(pos - 2);
      if (c2 === 110 && rel >= 26 && raw.startsWith('"onResponseReceivedActions', pos - 26)) return null;
      if (c2 === 116) {
        if (rel >= 28 && raw.startsWith('"onResponseReceivedEndpoints', pos - 28)) return null;
        if (rel >= 8 && raw.startsWith('"adSlots', pos - 8)) {
          if (adSlotsIdx !== -1) return null;
          adSlotsIdx = pos - 8;
        } else if (rel >= 13 && raw.startsWith('"adPlacements', pos - 13)) {
          if (adPlacementsIdx !== -1) return null;
          adPlacementsIdx = pos - 13;
        } else if (stripAmbient && rel >= 18 && raw.startsWith('"pageVisualEffects', pos - 18)) {
          if (pveIdx !== -1) return null;
          pveIdx = pos - 18;
        } else if (wnIdx === -1 && (
          (rel >= 26 && raw.startsWith('"twoColumnWatchNextResults', pos - 26)) ||
          (rel >= 29 && raw.startsWith('"singleColumnWatchNextResults', pos - 29))
        )) {
          wnIdx = pos + 2;
        }
      } else if (c2 === 100 && rel >= 10 && raw.startsWith('"playerAds', pos - 10)) {
        if (playerAdsIdx !== -1) return null;
        playerAdsIdx = pos - 10;
      } else if (c2 === 108 && rel >= 17 && raw.startsWith('"engagementPanels', pos - 17)) {
        if (epIdx !== -1) return null;
        epIdx = pos - 17;
      }
    } else if (c1 === 114) { // 'r'
      if (rel >= 13 && raw.startsWith('"hintRenderer', pos - 13)) {
        if (!inlineKeys) inlineKeys = [];
        inlineKeys.push(pos - 13, pos + 2);
      } else if (rel >= 31 && raw.startsWith('"productsInVideoOverlayRenderer', pos - 31)) {
        if (!inlineKeys) inlineKeys = [];
        inlineKeys.push(pos - 31, pos + 2);
      }
    } else if (c1 === 121) { // 'y'
      if (stripMovingThumbs && rel >= 13 && raw.startsWith('"hoverOverlay', pos - 13)) {
        if (!inlineKeys) inlineKeys = [];
        inlineKeys.push(pos - 13, pos + 2);
      }
      if (rel >= 8 && raw.startsWith('"overlay', pos - 8)) {
        const valStart = ptSkipWs(raw, pos + 2, len);
        if (raw.charCodeAt(valStart) === 123) {
          const valEnd = ptFindJsonClose(raw, valStart, 123, 125);
          if (valEnd !== -1 && valEnd < len && PT_OVERLAY_AD_RE.test(raw.slice(valStart, valEnd + 1))) return null;
        }
      }
    } else if (c1 === 116) { // 't'
      if (rel >= 5 && raw.startsWith('"hint', pos - 5)) return null;
    } else if (c1 === 97) { // 'a' -> animationData / likeAnimationData / lottieAnimationData
      if (rel >= 14 && raw.charCodeAt(pos - 2) === 116 && raw.startsWith('Data', pos - 4)) {
        if (
          raw.startsWith('"animationData', pos - 14) ||
          (rel >= 18 && raw.startsWith('"likeAnimationData', pos - 18)) ||
          (rel >= 20 && raw.startsWith('"lottieAnimationData', pos - 20))
        ) {
          return null;
        }
      }
    } else if (stripMovingThumbs && c1 === 108) { // 'l' -> richThumbnail
      if (rel >= 14 && raw.startsWith('"richThumbnail', pos - 14)) return null;
    }
    pos = raw.indexOf('":', pos + 2);
  }

  const ranges = [];
  let uiTrimmed = 0;

  // 1. Top-level playerAds / adSlots / adPlacements
  if (playerAdsIdx !== -1 || adSlotsIdx !== -1 || adPlacementsIdx !== -1) {
    const topAdIndices = [playerAdsIdx, adSlotsIdx, adPlacementsIdx];
    for (let k = 0; k < 3; k++) {
      const idx = topAdIndices[k];
      if (idx === -1) continue;
      const valStart = ptSkipWs(raw, idx + PT_TOP_AD_LENS[k], len);
      const ch = raw.charCodeAt(valStart);
      if (ch !== 91 && ch !== 123) return null;
      const valEnd = ptFindJsonClose(raw, valStart, ch, ch === 91 ? 93 : 125);
      if (valEnd === -1) return null;
      const exp = ptExpandCommaRange(raw, idx, valEnd + 1, 123, 125);
      if (!exp) return null;
      ranges.push(exp);
      uiTrimmed += 1;
    }
  }

  // 2. pageVisualEffects (only parse the small array slice when disableAmbientMode is on)
  if (pveIdx !== -1) {
    const arrStart = ptSkipWs(raw, pveIdx + 20, len);
    if (raw.charCodeAt(arrStart) !== 91) return null;
    const arrEnd = ptFindJsonClose(raw, arrStart, 91, 93);
    if (arrEnd === -1) return null;
    const fxList = parseJsonSafe(raw.slice(arrStart, arrEnd + 1));
    if (!Array.isArray(fxList)) return null;
    let w = 0;
    for (let i = 0; i < fxList.length; i++) {
      const fx = fxList[i];
      if (!(isObj(fx) && fx.cinematicContainerRenderer !== undefined)) {
        if (w !== i) fxList[w] = fx;
        w += 1;
      }
    }
    if (w !== fxList.length) {
      uiTrimmed += fxList.length - w;
      if (w === 0) {
        const exp = ptExpandCommaRange(raw, pveIdx, arrEnd + 1, 123, 125);
        if (!exp) return null;
        ranges.push(exp);
      } else {
        fxList.length = w;
        ranges.push({ start: arrStart, end: arrEnd + 1, replacement: NATIVE_JSON_STRINGIFY(fxList) });
      }
    }
  }

  // 3. engagementPanels (only parse tiny panels array if AD_PANEL_RE matches)
  if (epIdx !== -1) {
    const epRemoved = ptSpliceEngagementPanelsAt(raw, epIdx, len, ranges);
    if (epRemoved === -1) return null;
    uiTrimmed += epRemoved;
  }

  if (wnIdx !== -1) {
    const secOuterRaw = raw.indexOf('"secondaryResults":', wnIdx);
    const secOuter = secOuterRaw !== -1 && secOuterRaw < len ? secOuterRaw : -1;

    // 4a. Primary results.results.contents commercial shelf stripping (zero-parse, zero-slice when clean)
    const primLimit = secOuter !== -1 ? secOuter : len;
    const primOuter = raw.indexOf('"results":{"results":{"contents":[', wnIdx);
    if (primOuter !== -1 && primOuter < primLimit) {
      const arrStart = primOuter + 33;
      const keptPrimaryBounds = [];
      let pDropped = 0;
      let p = ptSkipWs(raw, arrStart + 1, primLimit);
      let arrEnd = -1;
      if (p < primLimit && raw.charCodeAt(p) === 93) {
        arrEnd = p;
      } else {
        while (p < primLimit) {
          if (raw.charCodeAt(p) !== 123) return null;
          const elStart = p;
          const kQuote = ptSkipWs(raw, elStart + 1, primLimit);
          if (raw.charCodeAt(kQuote) !== 34) return null;
          const kEnd = raw.indexOf('"', kQuote + 1);
          if (kEnd === -1 || kEnd >= primLimit || raw.charCodeAt(kEnd) !== 34) return null;
          const kStart = kQuote + 1;
          const kLen = kEnd - kStart;
          const c0 = raw.charCodeAt(kStart) - 97;
          const colonIdx = ptSkipWs(raw, kEnd + 1, primLimit);
          if (raw.charCodeAt(colonIdx) !== 58) return null;
          const valOpen = ptSkipWs(raw, colonIdx + 1, primLimit);
          if (raw.charCodeAt(valOpen) !== 123) return null;
          const valEnd = ptFindJsonClose(raw, valOpen, 123, 125);
          if (valEnd === -1 || valEnd >= primLimit) return null;
          const elEnd = ptSkipWs(raw, valEnd + 1, primLimit);
          if (raw.charCodeAt(elEnd) !== 125) return null;

          if (
            kLen >= 17 &&
            kLen <= 24 &&
            c0 >= 0 &&
            c0 <= 25 &&
            (PT_COMM_FIRST_CH_MASK & (1 << c0)) !== 0 &&
            COMMERCIAL_SHELF_KEY_SET.has(raw.slice(kStart, kEnd))
          ) {
            pDropped += 1;
          } else {
            keptPrimaryBounds.push(elStart, elEnd + 1);
          }

          p = ptSkipWs(raw, elEnd + 1, primLimit);
          const sep = raw.charCodeAt(p);
          if (sep === 44) {
            p = ptSkipWs(raw, p + 1, primLimit);
          } else if (sep === 93) {
            arrEnd = p;
            break;
          } else {
            return null;
          }
        }
      }
      if (arrEnd === -1) return null;
      if (pDropped > 0) {
        uiTrimmed += pDropped;
        ranges.push({ start: arrStart, end: arrEnd + 1, replacement: ptJoinBounds(raw, keptPrimaryBounds) });
      }
    }

    // 4b. secondaryResults.secondaryResults.results array trimming (zero-parse, offset-tracked)
    if (secOuter !== -1) {
      const secInner = raw.indexOf('"secondaryResults":', secOuter + 19);
      if (secInner !== -1 && secInner < len) {
        const resKey = raw.indexOf('"results":', secInner + 19);
        if (resKey !== -1 && resKey < len) {
          const arrStart = ptSkipWs(raw, resKey + 10, len);
          if (raw.charCodeAt(arrStart) === 91) {
            const maxItems = Math.max(6, Number(config.maxInitialSidebarItems) || 12);
            const keptBounds = [];
            const overflowBounds = [];
            const contBounds = [];
            let keptCount = 0;
            let dropped = 0;
            let p = ptSkipWs(raw, arrStart + 1, len);
            let arrEnd = -1;

            if (p < len && raw.charCodeAt(p) === 93) {
              arrEnd = p;
            } else {
              while (p < len) {
                if (raw.charCodeAt(p) !== 123) return null;
                const elStart = p;
                const kQuote = ptSkipWs(raw, elStart + 1, len);
                if (raw.charCodeAt(kQuote) !== 34) return null;
                const kEnd = raw.indexOf('"', kQuote + 1);
                if (kEnd === -1 || kEnd >= len || raw.charCodeAt(kEnd) !== 34) return null;
                const kStart = kQuote + 1;
                const kLen = kEnd - kStart;
                const c0 = raw.charCodeAt(kStart) - 97;
                if (kLen === 19 && c0 === 8 && raw.startsWith('itemSectionRenderer', kStart)) return null;
                const colonIdx = ptSkipWs(raw, kEnd + 1, len);
                if (raw.charCodeAt(colonIdx) !== 58) return null;
                const valOpen = ptSkipWs(raw, colonIdx + 1, len);
                if (raw.charCodeAt(valOpen) !== 123) return null;
                const valEnd = ptFindJsonClose(raw, valOpen, 123, 125);
                if (valEnd === -1 || valEnd >= len) return null;
                const elEnd = ptSkipWs(raw, valEnd + 1, len);
                if (raw.charCodeAt(elEnd) !== 125) return null;

                if (kLen === 24 && c0 === 2 && raw.startsWith('continuationItemRenderer', kStart)) {
                  contBounds.push(elStart, elEnd + 1);
                } else {
                  let firstKey = null;
                  if (
                    kLen >= 14 &&
                    kLen <= 28 &&
                    c0 >= 0 &&
                    c0 <= 25 &&
                    (PT_SEC_FIRST_CH_MASK & (1 << c0)) !== 0 &&
                    !(kLen === 20 && c0 === 2)
                  ) {
                    firstKey = raw.slice(kStart, kEnd);
                  }
                  if (firstKey !== null && PROMOTED_ITEM_KEY_SET.has(firstKey)) {
                    dropped += 1;
                  } else if (firstKey !== null && SIDEBAR_STRUCTURAL_KEY_SET.has(firstKey)) {
                    keptBounds.push(elStart, elEnd + 1);
                  } else if (keptCount >= maxItems) {
                    overflowBounds.push(elStart, elEnd + 1);
                  } else {
                    keptCount += 1;
                    keptBounds.push(elStart, elEnd + 1);
                  }
                }

                p = ptSkipWs(raw, elEnd + 1, len);
                const sep = raw.charCodeAt(p);
                if (sep === 44) {
                  p = ptSkipWs(raw, p + 1, len);
                } else if (sep === 93) {
                  arrEnd = p;
                  break;
                } else {
                  return null;
                }
              }
            }

            if (arrEnd === -1) return null;
            if (contBounds.length > 0) {
              dropped += overflowBounds.length >> 1;
            } else if (overflowBounds.length > 0) {
              for (let k = 0; k < overflowBounds.length; k++) keptBounds.push(overflowBounds[k]);
            }
            if (dropped > 0) {
              uiTrimmed += dropped;
              ranges.push({
                start: arrStart,
                end: arrEnd + 1,
                replacement: ptJoinBounds(raw, keptBounds, contBounds.length > 0 ? contBounds : null),
              });
            }
          }
        }
      }
    }
  }

  if (inlineKeys !== null) {
    const baseRangeCount = ranges.length;
    let lastInlineEnd = -1;
    for (let i = 0; i < inlineKeys.length; i += 2) {
      const keyStart = inlineKeys[i];
      if (keyStart < lastInlineEnd) continue;
      let covered = false;
      for (let r = 0; r < baseRangeCount; r++) {
        const rng = ranges[r];
        if (keyStart >= rng.start && keyStart < rng.end) {
          if (rng.replacement) return null;
          covered = true;
          break;
        }
      }
      if (covered) continue;
      const valStart = ptSkipWs(raw, inlineKeys[i + 1], len);
      const ch = raw.charCodeAt(valStart);
      if (ch !== 123 && ch !== 91) return null;
      const valEnd = ptFindJsonClose(raw, valStart, ch, ch === 123 ? 125 : 93);
      if (valEnd === -1 || valEnd >= len) return null;
      let exp = ptExpandCommaRange(raw, keyStart, valEnd + 1, 123, 125);
      if (!exp) return null;
      if (exp.start < lastInlineEnd) {
        if (exp.start === lastInlineEnd - 1 && raw.charCodeAt(exp.start) === 44) {
          const afterVal = ptSkipWs(raw, valEnd + 1, len);
          if (afterVal < len && raw.charCodeAt(afterVal) === 44) {
            exp = { start: keyStart, end: afterVal + 1, emptied: false };
          } else {
            return null;
          }
        } else {
          return null;
        }
      }
      ranges.push(exp);
      lastInlineEnd = exp.end;
      uiTrimmed += 1;
    }
  }

  if (uiTrimmed === 0) return { text: raw, trimmedItems: 0 };

  const stpTrimmed = ptSpliceServiceTracking(raw, config, ranges, rangeStart, len);
  if (outRanges !== null) {
    for (let i = 0; i < ranges.length; i++) outRanges.push(ranges[i]);
    return { text: null, trimmedItems: uiTrimmed + stpTrimmed };
  }
  const out = ptApplyRanges(raw, ranges);
  return out === null ? null : { text: out, trimmedItems: uiTrimmed + stpTrimmed };
}

export function trimWatchNextPayload(rawJsonText, config) {
  const wantTrim = Boolean(config?.trimWatchPayload || config?.hideLowViewRecs);
  if (!config?.enabled || !wantTrim || !rawJsonText || !isStr(rawJsonText) || !hasWatchNextMarker(rawJsonText)) {
    return { text: rawJsonText, trimmedItems: 0 };
  }
  const spliced = ptTrySpliceWatchNext(rawJsonText, config);
  if (spliced !== null) return spliced;
  return ptTrimJsonPayload(
    rawJsonText,
    config,
    config.trimWatchPayload ? 'trimWatchPayload' : 'hideLowViewRecs',
    null,
    (data) => (isObj(data) ? trimWatchNextObject(data, config) : null)
  );
}

function ptSkipJsonValue(raw, startIdx, len) {
  if (startIdx >= len) return -1;
  const ch = raw.charCodeAt(startIdx);
  if (ch === 123) {
    const end = ptFindJsonClose(raw, startIdx, 123, 125);
    return end === -1 ? -1 : end + 1;
  }
  if (ch === 91) {
    const end = ptFindJsonClose(raw, startIdx, 91, 93);
    return end === -1 ? -1 : end + 1;
  }
  if (ch === 34) {
    const end = ptFindJsonStringEnd(raw, startIdx);
    return end === -1 ? -1 : end + 1;
  }
  let i = startIdx;
  while (i < len) {
    const c = raw.charCodeAt(i);
    if (c <= 32 || c === 44 || c === 125 || c === 93) break;
    i += 1;
  }
  return i > startIdx ? i : -1;
}

function ptTrySpliceGetWatch(raw, config) {
  const len = raw.length;
  let p = ptSkipWs(raw, 0, len);
  if (p >= len || raw.charCodeAt(p) !== 91) return null;
  p = ptSkipWs(raw, p + 1, len);
  if (p < len && raw.charCodeAt(p) === 93) {
    return ptSkipWs(raw, p + 1, len) === len ? { text: raw, trimmedItems: 0 } : null;
  }

  const ranges = [];
  let totalTrimmed = 0;

  while (p < len) {
    const elCh = raw.charCodeAt(p);
    if (elCh === 123) {
      let kp = ptSkipWs(raw, p + 1, len);
      if (kp < len && raw.charCodeAt(kp) === 125) {
        p = kp + 1;
      } else {
        while (kp < len) {
          if (raw.charCodeAt(kp) !== 34) return null;
          const kEnd = ptFindJsonStringEnd(raw, kp);
          if (kEnd === -1) return null;
          const isWatchNextKey = kEnd - kp === 18 && raw.startsWith('"watchNextResponse"', kp);
          const colon = ptSkipWs(raw, kEnd + 1, len);
          if (colon >= len || raw.charCodeAt(colon) !== 58) return null;
          const valStart = ptSkipWs(raw, colon + 1, len);
          if (valStart >= len) return null;

          if (isWatchNextKey && raw.charCodeAt(valStart) === 123) {
            const valEnd = ptFindJsonClose(raw, valStart, 123, 125);
            if (valEnd === -1) return null;
            const spliced = ptTrySpliceWatchNext(raw, config, valStart, valEnd + 1, ranges);
            if (spliced === null) return null;
            if (spliced.trimmedItems > 0) {
              totalTrimmed += spliced.trimmedItems;
            }
            kp = ptSkipWs(raw, valEnd + 1, len);
          } else {
            const valAfter = ptSkipJsonValue(raw, valStart, len);
            if (valAfter === -1) return null;
            kp = ptSkipWs(raw, valAfter, len);
          }

          if (kp >= len) return null;
          const sep = raw.charCodeAt(kp);
          if (sep === 44) {
            kp = ptSkipWs(raw, kp + 1, len);
          } else if (sep === 125) {
            p = kp + 1;
            break;
          } else {
            return null;
          }
        }
      }
    } else {
      const nextP = ptSkipJsonValue(raw, p, len);
      if (nextP === -1) return null;
      p = nextP;
    }

    p = ptSkipWs(raw, p, len);
    if (p >= len) return null;
    const arrSep = raw.charCodeAt(p);
    if (arrSep === 44) {
      p = ptSkipWs(raw, p + 1, len);
    } else if (arrSep === 93) {
      if (ptSkipWs(raw, p + 1, len) !== len) return null;
      break;
    } else {
      return null;
    }
  }

  if (ranges.length === 0) return { text: raw, trimmedItems: 0 };
  const out = ptApplyRanges(raw, ranges);
  return out === null ? null : { text: out, trimmedItems: totalTrimmed };
}

export function trimGetWatchPayload(rawJsonText, config) {
  const wantTrim = Boolean(config?.trimWatchPayload || config?.hideLowViewRecs);
  if (!config?.enabled || !wantTrim || !rawJsonText || !isStr(rawJsonText) || !hasWatchNextMarker(rawJsonText)) {
    return { text: rawJsonText, trimmedItems: 0 };
  }
  const spliced = ptTrySpliceGetWatch(rawJsonText, config);
  if (spliced !== null) return spliced;
  return ptTrimJsonPayload(rawJsonText, config, config.trimWatchPayload ? 'trimWatchPayload' : 'hideLowViewRecs', null, (parsed) => {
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

export function trimBrowseOrSearchPayload(rawJsonText, config, opts = null) {
  const wantTrim = Boolean(config?.trimWatchPayload || config?.hideLowViewRecs);
  if (!config?.enabled || !wantTrim || !rawJsonText || !isStr(rawJsonText)) {
    return { text: rawJsonText, trimmedItems: 0 };
  }
  const maybeLowViewHome = Boolean(
    config.hideLowViewRecs &&
      (opts?.isHomePath ||
        rawJsonText.includes('FEwhat_to_watch') ||
        rawJsonText.includes('browse-feedFEwhat_to_watch'))
  );
  if (!maybeLowViewHome) {
    if (!config.trimWatchPayload) return { text: rawJsonText, trimmedItems: 0 };
    const re = config.disableAmbientMode ? FEED_AD_OR_AMBIENT_SUBSTRING_RE : FEED_AD_SUBSTRING_RE;
    if (!re.test(rawJsonText)) {
      return { text: rawJsonText, trimmedItems: 0 };
    }
  }
  const spliced = ptTrySpliceFeedAds(rawJsonText, config);
  if (spliced !== null) return spliced;
  return ptTrimJsonPayload(
    rawJsonText,
    config,
    config.trimWatchPayload ? 'trimWatchPayload' : 'hideLowViewRecs',
    null,
    (data) => (isObj(data) ? stripAdsFromFeedData(data, config, opts) : null)
  );
}
