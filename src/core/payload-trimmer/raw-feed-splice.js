import { NATIVE_JSON_PARSE, NATIVE_JSON_STRINGIFY, isObj } from '../dom-helpers.js';
import { AD_PANEL_RE, FEED_AD_KEY_SET, INFO_PANEL_SUBSTRING_RE } from './feed-ads.js';
import {
  FEED_AD_PREV_CH_MASK, parseJsonSafe, ptApplyRanges, ptExpandCommaRange, ptFindJsonClose, ptJoinBounds, ptRangeMatchesAdPanel,
  ptSkipWs, ptSpliceServiceTracking,
} from './raw-json-utils.js';

export function ptSpliceEngagementPanelsAt(raw, epIdx, len, ranges) {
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

export function ptTrySpliceFeedAds(raw, config) {
  if (config?.hideLowViewRecs) return null;
  if (config?.hideInfoPanels !== false && INFO_PANEL_SUBSTRING_RE.test(raw)) return null;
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
