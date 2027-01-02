import { isObj, isStr } from '../dom-helpers.js';

const LV_LIVE_OR_TIME_RE =
  /\b(?:spectateurs?|watching|utilisateurs?\s+regardent|en\s+direct|live|premi[eè]re|upcoming|[àa]\s+venir|streamed|diffus[eé]|ago|il\s+y\s+a|vor|hace|h[aá]|fa|geleden|temu|назад)\b/i;

const LV_ZERO_VIEW_RE =
  /^(?:aucune\s+vue|no\s+views?|sin\s+(?:visualizaciones|vistas)|keine\s+aufrufe|nenhuma\s+visualiza[çc][ãa]o|nessuna\s+visualizzazione|geen\s+weergaven|brak\s+wy[śs]wietle[ńn]|нет\s+просмотров|조회수\s*없음|視聴回数\s*0\s*回|0\s*(?:vues?|views?|aufrufe?|visualizaciones?|vistas?|visualiza[çc][õo]es|visualizzazion[ei]|weergaven?|wy[śs]wietle[ńn]|просмотров|g[öo]r[üu]nt[üu]leme)?)$/i;

const LV_VIEW_WORD_RE =
  /\b(?:vues?|views?|aufrufe?|visualizaciones?|vistas?|visualiza[çc](?:[ãa]o|[õo]es)|visualizzazion[ei]|weergaven?|wy[śs]wietle(?:[ńn]|nia|nie)|просмотр(?:ов|а|ы)?|g[öo]r[üu]nt[üu]leme)\b|視聴回数|조회수|觀看次數|观看次数/i;

const LV_NUM_UNIT_RE =
  /(\d+(?:[., ]\d+)*)\s*(milliards?|billions?|mrd\.?|md\.?|млрд\.?|b(?![a-z\u00c0-\u024f])|millions?|mio\.?|млн\.?|mln\.?|m(?![a-z\u00c0-\u024f])|mille|thousands?|mil(?![a-z\u00c0-\u024f])|tsd\.?|тыс\.?|tys\.?|k(?![a-z\u00c0-\u024f])|億|亿|万|만)?/i;

const LV_THOUSANDS_GROUP_RE = /^\d{1,3}(?:[.,]\d{3})+$/;
const LV_NBSP_RE = /[\u00a0\u202f\u2009]/g;
const LV_MULTI_WS_RE = /\s+/g;
const LV_TRAILING_DOT_RE = /\.$/;
const LV_SPACE_G_RE = / /g;
const LV_SEP_G_RE = /[.,]/g;
const LV_HYPHEN_G_RE = /-/g;
const LV_UNDERSCORE_G_RE = /_/g;

const LV_UNIT_MULT_MAP = new Map([
  ['k', 1e3], ['mille', 1e3], ['thousand', 1e3], ['thousands', 1e3], ['mil', 1e3], ['tsd', 1e3], ['тыс', 1e3], ['tys', 1e3],
  ['万', 1e4], ['만', 1e4],
  ['m', 1e6], ['million', 1e6], ['millions', 1e6], ['mio', 1e6], ['млн', 1e6], ['mln', 1e6],
  ['億', 1e8], ['亿', 1e8],
  ['b', 1e9], ['md', 1e9], ['mrd', 1e9], ['billion', 1e9], ['billions', 1e9], ['milliard', 1e9], ['milliards', 1e9], ['млрд', 1e9],
]);

function lvUnitMultiplier(rawUnit) {
  if (!rawUnit) return 1;
  const u = rawUnit.toLowerCase().replace(LV_TRAILING_DOT_RE, '');
  return LV_UNIT_MULT_MAP.get(u) || 1;
}

export function parseViewCountText(raw, isTrustedViewSlot = false) {
  if (!isStr(raw)) return null;
  const s = raw.replace(LV_NBSP_RE, ' ').replace(LV_MULTI_WS_RE, ' ').trim();
  if (!s) return null;
  if (LV_LIVE_OR_TIME_RE.test(s)) return null;
  if (LV_ZERO_VIEW_RE.test(s)) return 0;
  if (!isTrustedViewSlot && !LV_VIEW_WORD_RE.test(s)) return null;

  const m = LV_NUM_UNIT_RE.exec(s);
  if (!m) return null;

  const numRaw = m[1].trim();
  const mult = lvUnitMultiplier(m[2]);

  if (mult > 1) {
    const compact = numRaw.replace(LV_SPACE_G_RE, '');
    const normalized = LV_THOUSANDS_GROUP_RE.test(compact)
      ? compact.replace(LV_SEP_G_RE, '')
      : compact.replace(',', '.');
    const val = Number(normalized);
    return Number.isFinite(val) && val >= 0 ? Math.round(val * mult) : null;
  }

  const compact = numRaw.replace(LV_SPACE_G_RE, '');
  if (LV_DIGITS_ONLY_RE.test(compact)) return Number(compact);
  if (LV_THOUSANDS_GROUP_RE.test(compact)) return Number(compact.replace(LV_SEP_G_RE, ''));
  return null;
}

function lvHasLiveThumbnailBadge(lvm) {
  const overlays = lvm?.contentImage?.thumbnailViewModel?.overlays;
  if (!Array.isArray(overlays)) return false;
  for (let i = 0; i < overlays.length; i++) {
    const badges = overlays[i]?.thumbnailOverlayBadgeViewModel?.thumbnailBadges;
    if (!Array.isArray(badges)) continue;
    for (let j = 0; j < badges.length; j++) {
      const style = badges[j]?.thumbnailBadgeViewModel?.badgeStyle;
      if (isStr(style) && style.includes('LIVE')) return true;
    }
  }
  return false;
}

function lvExtractFromLockup(lvm) {
  if (!isObj(lvm)) return null;
  if (isStr(lvm.contentType) && lvm.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') return null;
  if (lvm.contentImage?.collectionThumbnailViewModel !== undefined) return null;
  if (lvHasLiveThumbnailBadge(lvm)) return null;

  const rows = lvm.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel?.metadataRows;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  for (let i = 0; i < rows.length; i++) {
    const parts = rows[i]?.metadataParts;
    if (!Array.isArray(parts)) continue;
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j];
      if (!isObj(part)) continue;
      const isPlayIcon = part.leadingIcon?.name === 'PLAY_ARROW_OUTLINED';
      const acc = part.accessibilityLabel;
      if (isStr(acc)) {
        const fromAcc = parseViewCountText(acc, false);
        if (fromAcc !== null) return fromAcc;
      }
      const txt = part.text?.content;
      if (isStr(txt)) {
        const fromTxt = parseViewCountText(txt, isPlayIcon);
        if (fromTxt !== null) return fromTxt;
      }
    }
  }
  return null;
}

function lvIsLiveVideoRenderer(vr) {
  if (vr.upcomingEventData !== undefined) return true;
  if (Array.isArray(vr.badges)) {
    for (let i = 0; i < vr.badges.length; i++) {
      const style = vr.badges[i]?.metadataBadgeRenderer?.style;
      if (isStr(style) && (style.includes('LIVE') || style.includes('UPCOMING'))) return true;
    }
  }
  if (Array.isArray(vr.thumbnailOverlays)) {
    for (let i = 0; i < vr.thumbnailOverlays.length; i++) {
      const style = vr.thumbnailOverlays[i]?.thumbnailOverlayTimeStatusRenderer?.style;
      if (style === 'LIVE' || style === 'UPCOMING') return true;
    }
  }
  return false;
}

function lvReadRunsText(textObj) {
  if (!isObj(textObj)) return null;
  if (isStr(textObj.simpleText)) return textObj.simpleText;
  if (Array.isArray(textObj.runs) && textObj.runs.length > 0) {
    let out = '';
    for (let i = 0; i < textObj.runs.length; i++) {
      const t = textObj.runs[i]?.text;
      if (isStr(t)) out += t;
    }
    return out || null;
  }
  return null;
}

function lvExtractFromVideoRenderer(vr) {
  if (!isObj(vr) || lvIsLiveVideoRenderer(vr)) return null;
  const vcRaw = lvReadRunsText(vr.viewCountText);
  if (vcRaw) {
    const parsed = parseViewCountText(vcRaw, false);
    if (parsed !== null) return parsed;
  }
  const svcAcc = vr.shortViewCountText?.accessibility?.accessibilityData?.label;
  if (isStr(svcAcc)) {
    const parsed = parseViewCountText(svcAcc, false);
    if (parsed !== null) return parsed;
  }
  const svcRaw = lvReadRunsText(vr.shortViewCountText);
  if (svcRaw) {
    const parsed = parseViewCountText(svcRaw, isStr(vr.shortViewCountText?.simpleText));
    if (parsed !== null) return parsed;
  }
  return null;
}

export function extractRecommendationViewCount(item) {
  if (!isObj(item)) return null;
  const target = item.richItemRenderer?.content || item;
  if (!isObj(target)) return null;

  if (target.lockupViewModel !== undefined) {
    return lvExtractFromLockup(target.lockupViewModel);
  }
  const vr = target.videoRenderer || target.compactVideoRenderer || target.gridVideoRenderer || target.reelItemRenderer;
  if (vr !== undefined) {
    return lvExtractFromVideoRenderer(vr);
  }
  const slvm = target.shortsLockupViewModel;
  if (isObj(slvm)) {
    const secTxt = slvm.overlayMetadata?.secondaryText?.content;
    if (isStr(secTxt)) {
      const parsed = parseViewCountText(secTxt, false);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

const LV_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LV_SHORT_VID_RE = /^[A-Za-z0-9_-]{6,20}$/;
const LV_DIGITS_ONLY_RE = /^\d+$/;

function lvDecodeViewCountEntityVideoId(entityKey) {
  if (!isStr(entityKey) || entityKey.length < 16 || typeof atob !== 'function') return null;
  try {
    let normalized = entityKey.includes('%') ? decodeURIComponent(entityKey) : entityKey;
    if (normalized.includes('-') || normalized.includes('_')) {
      normalized = normalized.replace(LV_HYPHEN_G_RE, '+').replace(LV_UNDERSCORE_G_RE, '/');
    }
    const raw = atob(normalized);
    if (raw.length >= 13 && raw.charCodeAt(0) === 0x12 && raw.charCodeAt(1) === 11) {
      const vid = raw.slice(2, 13);
      if (LV_VIDEO_ID_RE.test(vid)) return vid;
    }
  } catch {}
  return null;
}

function lvParseRawViewCount(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null;
  }
  if (!isStr(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (LV_DIGITS_ONLY_RE.test(trimmed)) return Number(trimmed);
  return parseViewCountText(trimmed, true);
}

function lvNormalizeEntityKey(key) {
  if (!isStr(key) || !key) return '';
  if (!key.includes('%')) return key;
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

function lvExtractShortsSubscriptionState(data) {
  let expectedSubKey = '';
  let overlaySub = null;
  const overlay = data.overlay?.reelPlayerOverlayRenderer;
  if (isObj(overlay)) {
    const directSub = overlay.subscribeButtonRenderer?.subscribed;
    if (typeof directSub === 'boolean') overlaySub = directSub;
    const metaItems =
      overlay.playerOverlay?.reelPlayerOverlayViewModel?.metapanel?.reelMetapanelViewModel?.metadataItems;
    if (Array.isArray(metaItems)) {
      for (let i = 0; i < metaItems.length; i++) {
        const chBar = metaItems[i]?.reelChannelBarViewModel;
        if (!isObj(chBar)) continue;
        if (!expectedSubKey && isStr(chBar.subscribeStateEntityStoreKey) && chBar.subscribeStateEntityStoreKey) {
          expectedSubKey = lvNormalizeEntityKey(chBar.subscribeStateEntityStoreKey);
        }
        const subVm = chBar.subscribeButtonViewModel?.subscribeButtonViewModel;
        if (overlaySub === null && typeof subVm?.isSubscribed === 'boolean') {
          overlaySub = subVm.isSubscribed;
        }
      }
    }
  }
  const mutations = data.frameworkUpdates?.entityBatchUpdate?.mutations;
  if (Array.isArray(mutations)) {
    let fallbackSub = null;
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      const sse = m?.payload?.subscriptionStateEntity;
      const sub = sse?.subscribed;
      if (typeof sub !== 'boolean') continue;
      if (expectedSubKey) {
        if (
          lvNormalizeEntityKey(m.entityKey) === expectedSubKey ||
          lvNormalizeEntityKey(sse.key) === expectedSubKey
        ) {
          return sub;
        }
      } else if (fallbackSub === null) {
        fallbackSub = sub;
      }
    }
    if (!expectedSubKey && fallbackSub !== null) return fallbackSub;
  }
  return overlaySub;
}

export function extractShortsPlayerMeta(data) {
  if (!isObj(data)) return null;
  let videoId = null;
  let views = null;
  let isLive = false;

  const vd = isObj(data.videoDetails)
    ? data.videoDetails
    : isObj(data.playerResponse?.videoDetails)
      ? data.playerResponse.videoDetails
      : null;
  if (vd) {
    if (isStr(vd.videoId) && LV_SHORT_VID_RE.test(vd.videoId)) videoId = vd.videoId;
    if (vd.isLive === true || vd.isUpcoming === true || vd.isLiveNow === true) {
      isLive = true;
    } else if (vd.viewCount !== undefined && vd.viewCount !== null) {
      views = lvParseRawViewCount(vd.viewCount);
    }
  }

  const mf = isObj(data.microformat?.playerMicroformatRenderer)
    ? data.microformat.playerMicroformatRenderer
    : isObj(data.playerResponse?.microformat?.playerMicroformatRenderer)
      ? data.playerResponse.microformat.playerMicroformatRenderer
      : null;
  if (mf) {
    if (mf.liveBroadcastDetails?.isLiveNow === true) {
      isLive = true;
      views = null;
    } else if (views === null && !isLive && mf.viewCount !== undefined && mf.viewCount !== null) {
      views = lvParseRawViewCount(mf.viewCount);
    }
  }

  const panels = data.engagementPanels;
  if ((views === null || !videoId) && Array.isArray(panels)) {
    for (let i = 0; i < panels.length; i++) {
      const items =
        panels[i]?.engagementPanelSectionListRenderer?.content?.structuredDescriptionContentRenderer?.items;
      if (!Array.isArray(items)) continue;
      for (let j = 0; j < items.length; j++) {
        const hdr = items[j]?.videoDescriptionHeaderRenderer;
        if (!isObj(hdr)) continue;
        if (views === null && !isLive) {
          const viewsRaw = lvReadRunsText(hdr.views);
          if (viewsRaw) {
            const parsed = parseViewCountText(viewsRaw, false);
            if (parsed !== null) views = parsed;
          }
        }
        const factoids = hdr.factoid;
        if (Array.isArray(factoids)) {
          for (let k = 0; k < factoids.length; k++) {
            const vcFactoid = factoids[k]?.viewCountFactoidRenderer;
            if (!isObj(vcFactoid)) continue;
            if (!videoId && isStr(vcFactoid.viewCountEntityKey)) {
              videoId = lvDecodeViewCountEntityVideoId(vcFactoid.viewCountEntityKey);
            }
            if (views === null && !isLive) {
              const fr = vcFactoid.factoid?.factoidRenderer;
              if (isObj(fr)) {
                const acc = fr.accessibilityText;
                if (isStr(acc)) {
                  const fromAcc = parseViewCountText(acc, false);
                  if (fromAcc !== null) views = fromAcc;
                }
                if (views === null) {
                  const valRaw = lvReadRunsText(fr.value);
                  if (valRaw) {
                    const fromVal = parseViewCountText(valRaw, true);
                    if (fromVal !== null) views = fromVal;
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  if (!videoId) {
    const mutations = data.frameworkUpdates?.entityBatchUpdate?.mutations;
    if (Array.isArray(mutations)) {
      for (let i = 0; i < mutations.length; i++) {
        const key = mutations[i]?.payload?.likeStatusEntity?.key || mutations[i]?.entityKey;
        if (isStr(key)) {
          const decoded = lvDecodeViewCountEntityVideoId(key);
          if (decoded) {
            videoId = decoded;
            break;
          }
        }
      }
    }
  }

  if (!videoId) {
    const fallbackVid =
      data.currentVideoEndpoint?.reelWatchEndpoint?.videoId ||
      data.replacementEndpoint?.reelWatchEndpoint?.videoId ||
      data.overlay?.reelPlayerOverlayRenderer?.reelPlayerHeaderSupportedRenderers?.reelPlayerHeaderRenderer
        ?.reelTitleOnClickCommand?.watchEndpoint?.videoId ||
      null;
    if (isStr(fallbackVid) && LV_SHORT_VID_RE.test(fallbackVid)) videoId = fallbackVid;
  }

  const isSubscribed = lvExtractShortsSubscriptionState(data);
  if (!videoId && views === null && !isLive && isSubscribed === null) return null;
  return { videoId, views, isLive, isSubscribed };
}

export function getLowViewMinThreshold(config) {
  return Math.max(50, Number(config?.minRecViews) || 500);
}

export function isLowViewItemBelow(item, minViews) {
  const views = extractRecommendationViewCount(item);
  return views !== null && views < minViews;
}

export function isLowViewRecommendation(item, config) {
  if (!config?.hideLowViewRecs) return false;
  return isLowViewItemBelow(item, getLowViewMinThreshold(config));
}

export function isHomeFeedBrowseData(data, opts = null) {
  if (!isObj(data)) return false;
  if (data.contents?.twoColumnSearchResultsRenderer !== undefined) return false;
  if (data.header?.pageHeaderRenderer !== undefined || data.header?.c4TabbedHeaderRenderer !== undefined) {
    return false;
  }
  const tabs =
    data.contents?.twoColumnBrowseResultsRenderer?.tabs ||
    data.contents?.singleColumnBrowseResultsRenderer?.tabs;
  if (Array.isArray(tabs) && tabs.length > 0) {
    let sawAnyBrowseId = false;
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i]?.tabRenderer;
      if (!isObj(tab)) continue;
      const bid = tab.endpoint?.browseEndpoint?.browseId || tab.tabIdentifier || null;
      if (bid === 'FEwhat_to_watch') return true;
      if (isStr(bid) && bid) sawAnyBrowseId = true;
    }
    if (sawAnyBrowseId) return false;
  }
  return Boolean(opts?.isHomePath);
}

export function shouldFilterContinuationAction(act, opts = null) {
  const targetId =
    act?.appendContinuationItemsAction?.targetId ||
    act?.reloadContinuationItemsCommand?.targetId ||
    '';
  if (targetId === 'browse-feedFEwhat_to_watch') return true;
  if (targetId && (targetId.includes('comments') || targetId.includes('subscriptions') || targetId.includes('history'))) {
    return false;
  }
  return Boolean(opts?.isHomePath || opts?.isWatchPath);
}
