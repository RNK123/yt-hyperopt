import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY } from '../dom-helpers.js';
import { AD_PANEL_RE } from './feed-ads.js';

export function parseJsonSafe(rawText) {
  try { return NATIVE_JSON_PARSE(rawText); } catch { return null; }
}

export function ptFindJsonStringEnd(raw, quoteIdx) {
  let q = raw.indexOf('"', quoteIdx + 1);
  while (q !== -1 && raw.charCodeAt(q - 1) === 92) {
    let bs = 1;
    while (q - 1 - bs > quoteIdx && raw.charCodeAt(q - 1 - bs) === 92) bs += 1;
    if ((bs & 1) === 0) break;
    q = raw.indexOf('"', q + 1);
  }
  return q;
}

export function ptFindJsonClose(raw, openIdx, openCh, closeCh) {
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

export function ptExpandCommaRange(raw, start, end, openContainerCh, closeContainerCh) {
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
export const FEED_AD_PREV_CH_MASK = 0x012a78ba;
// First-char bitmasks (charCode - 97) for zero-slice key classification in watch primary/secondary lists.
// COMMERCIAL_SHELF_KEY_SET: b(1), f(5), i(8), m(12), t(19); lengths 17..24
export const PT_COMM_FIRST_CH_MASK = 0x81122;
// PROMOTED_ITEM_KEY_SET | SIDEBAR_STRUCTURAL_KEY_SET: a(0), b(1), c(2), f(5), i(8), m(12), p(15), r(17), s(18), t(19); lengths 14..28
export const PT_SEC_FIRST_CH_MASK = 0xe9127;
export const PT_TOP_AD_LENS = [12, 10, 15];

export function ptJoinBounds(raw, bounds, extraBounds = null) {
  const parts = [];
  for (let i = 0; i < bounds.length; i += 2) {
    parts.push(raw.slice(bounds[i], bounds[i + 1]));
  }
  if (extraBounds) {
    for (let i = 0; i < extraBounds.length; i += 2) {
      parts.push(raw.slice(extraBounds[i], extraBounds[i + 1]));
    }
  }
  return '[' + parts.join(',') + ']';
}

export function ptSpliceServiceTracking(raw, config, ranges, rangeStart = 0, rangeEnd = raw.length, knownStpIdx = -2) {
  if (config?.silenceTelemetry === false || knownStpIdx === -1) return 0;
  const stpIdx = knownStpIdx >= 0 ? knownStpIdx : raw.indexOf('"serviceTrackingParams":[', rangeStart);
  if (stpIdx === -1 || stpIdx >= rangeEnd) return 0;
  const arrStart = stpIdx + 24;
  const arrEnd = ptFindJsonClose(raw, arrStart, 91, 93);
  if (arrEnd === -1 || arrEnd >= rangeEnd || arrEnd <= arrStart + 1) return 0;
  const exp = ptExpandCommaRange(raw, stpIdx, arrEnd + 1, 123, 125);
  if (!exp) return 0;
  ranges.push(exp);
  return 1;
}
export const AD_PANEL_G_RE = new RegExp(AD_PANEL_RE.source, 'g');

export function ptRangeMatchesAdPanel(raw, start, end) {
  AD_PANEL_G_RE.lastIndex = start;
  const m = AD_PANEL_G_RE.exec(raw);
  return m !== null && m.index < end;
}

export function ptCollectAdPanelMatchPositions(raw, start, end) {
  const re = new RegExp(AD_PANEL_RE.source, 'gi');
  re.lastIndex = start;
  let positions = null;
  let m;
  while ((m = re.exec(raw)) !== null && m.index < end) {
    if (!positions) positions = [];
    positions.push(m.index);
  }
  return positions;
}

export function ptApplyRanges(raw, ranges) {
  const len = ranges.length;
  if (len === 0) return raw;
  if (len > 1) ranges.sort((a, b) => a.start - b.start);
  const parts = [];
  let cursor = 0;
  for (let i = 0; i < len; i++) {
    const r = ranges[i];
    if (r.start < cursor) return null;
    if (r.start > cursor) parts.push(raw.slice(cursor, r.start));
    if (r.replacement !== undefined) parts.push(r.replacement);
    cursor = r.end;
  }
  if (cursor < raw.length) parts.push(raw.slice(cursor));
  return parts.join('');
}
export function ptSkipWs(raw, i, limit) {
  while (i < limit && raw.charCodeAt(i) <= 32) i += 1;
  return i;
}

export function ptSkipJsonValue(raw, startIdx, len) {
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

export const PT_OVERLAY_AD_RE = /"(?:mealbarPromoRenderer|bannerPromoRenderer|statementBannerRenderer|primetimePromoRenderer|adSlotRenderer|displayAdRenderer|inlineSurveyRenderer|feedNudgeRenderer|enforcementMessageViewModel|bkaEnforcementMessageViewModel|upsellDialogRenderer|promotedSparklesWebRenderer|brandVideoSingletonRenderer|defaultPromoPanelRenderer|compactTextPromoRenderer|imageBannerViewModel|statementBannerViewModel|bannerPromoViewModel|feedNudgeViewModel|promoBannerViewModel|brandVideoSingletonViewModel)"\s*:/;
