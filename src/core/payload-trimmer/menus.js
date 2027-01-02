import { isObj, isStr } from '../dom-helpers.js';
import { ptMkSet, ptTrimJsonPayload, stripServiceTrackingParams } from './feed-ads.js';

const BASE_YT_ORIGIN = 'https://www.youtube.com';

const ACCOUNT_MENU_HIDDEN_ICONS = ptMkSet(
  'YOUTUBE_STUDIO CREATOR_STUDIO MONOCHROME_YOUTUBE_STUDIO YOUTUBE_STUDIO_LOGO YOUTUBE_STUDIO_OUTLINE SHIELD_WITH_AVATAR PRIVACY_INFO MENU_YOUR_DATA HELP HELP_OUTLINE FEEDBACK FEEDBACK_OUTLINE ADMIN_PANEL_SETTINGS RESTRICTED_MODE FLAG FLAG_OUTLINE'
);
const GUIDE_CORE_BROWSE_IDS = ptMkSet(
  'FEwhat_to_watch FEsubscriptions FElibrary FEhistory FEplaylist_aggregation FEchannels FEclips FEdownloads FEmy_videos SPaccount_overview VLWL VLLL'
);
const GUIDE_EXPLORE_BROWSE_IDS = ptMkSet(
  'FEtrending FEexplore FEstorefront FEpodcasts_destination FEmini_app_destination FEchannel_memberships FEcourses_destination FEshopping FEnews FEgaming FEhype_leaderboard UC-9-kyTW8ZkZNDHQJ6FgpwQ UC4R8DWoMoI7CAwX8_LjQHig UCOpNcN46UbXVtpKMrmU4Abg UCEgdi0XIXXZ-qJOFPf4JSKw UCYfdidRxbB8Qhf0Nx7ioOYw UCtFRv9O2AHqOZjjynzrv-xg UCrpQ4p1Ql_hG8rKXIKM1MOQ'
);
const GUIDE_EXPLORE_ICONS = ptMkSet(
  'WHAT_TO_WATCH_TRENDING TRENDING TRENDING_UP EXPLORE_DESTINATION MUSIC CLAPPERBOARD MOVIES LIVE GAMING GAMING_LOGO BROADCAST PODCASTS PLAYABLES_LOGO PLAYABLES SPONSORSHIP_STAR NEWS TROPHY SPORTS LIGHTBULB FASHION SHOPPING_BAG'
);
const GUIDE_MORE_YT_BROWSE_IDS = ptMkSet('SPunlimited SPyoutube_labs');
const GUIDE_MORE_YT_ICONS = ptMkSet(
  'YOUTUBE_ROUND YOUTUBE_RED YOUTUBE_PREMIERE YOUTUBE_MUSIC YOUTUBE_MUSIC_MONOCHROME YOUTUBE_KIDS_ROUND YOUTUBE_KIDS UNPLUGGED_LOGO YOUTUBE_TV YOUTUBE_LABS_RED_LOGO YOUTUBE_STUDIO CREATOR_STUDIO MONOCHROME_YOUTUBE_STUDIO'
);
const GUIDE_MORE_YT_HOSTS = ptMkSet(
  'music.youtube.com www.youtubekids.com youtubekids.com tv.youtube.com studio.youtube.com'
);

const normalizeIconType = (raw) => (!isStr(raw) || !raw ? '' : raw.endsWith('_CAIRO') ? raw.slice(0, -6) : raw);
const getCommandBrowseId = (cmd) => (isStr(cmd?.browseEndpoint?.browseId) ? cmd.browseEndpoint.browseId : '');

function parseEndpointUrl(raw) {
  if (!isStr(raw) || !raw) return null;
  try { return new URL(raw, BASE_YT_ORIGIN); } catch { return null; }
}

function ptExtractHostFast(raw) {
  let start = 0;
  if (raw.startsWith('https://')) start = 8;
  else if (raw.startsWith('http://')) start = 7;
  else return null;
  const len = raw.length;
  let end = start;
  while (end < len) {
    const c = raw.charCodeAt(end);
    if (c === 47 || c === 63 || c === 35) break;
    // Defer to URL parser on userinfo '@', port ':', IPv6 '[', or backslash '\\'.
    if (c === 64 || c === 58 || c === 91 || c === 92) return null;
    end += 1;
  }
  return end > start ? raw.slice(start, end).toLowerCase() : null;
}

function ptIsPathBoundary(raw, idx) {
  if (idx >= raw.length) return true;
  const c = raw.charCodeAt(idx);
  return c === 63 || c === 35;
}

function matchHiddenAccountUrl(raw) {
  if (!isStr(raw) || !raw) return false;
  if (raw.charCodeAt(0) === 47 && raw.charCodeAt(1) !== 47) {
    if (raw.startsWith('/reporthistory') && ptIsPathBoundary(raw, 14)) return true;
    if (raw.startsWith('/create_channel') && raw.includes('upsell=studio')) {
      const u = parseEndpointUrl(raw);
      return Boolean(u && u.pathname === '/create_channel' && u.searchParams.get('upsell') === 'studio');
    }
    return false;
  }
  if (raw.startsWith('https://studio.youtube.com') && ptIsPathBoundary(raw, 26) || raw.startsWith('https://studio.youtube.com/')) {
    return true;
  }
  if (raw.startsWith('https://myaccount.google.com/yourdata/youtube')) return true;
  if (
    !raw.includes('studio.youtube.com') &&
    !raw.includes('/yourdata/youtube') &&
    !raw.includes('/create_channel') &&
    !raw.includes('/reporthistory')
  ) {
    return false;
  }
  const u = parseEndpointUrl(raw);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  if (host === 'studio.youtube.com') return true;
  if (host === 'myaccount.google.com' && u.pathname.includes('/yourdata/youtube')) return true;
  if ((host === 'www.youtube.com' || host === 'm.youtube.com') && u.pathname === '/reporthistory') return true;
  return (
    (host === 'www.youtube.com' || host === 'm.youtube.com') &&
    u.pathname === '/create_channel' &&
    u.searchParams.get('upsell') === 'studio'
  );
}

function cmdMatchesUrl(cmd, pred) {
  if (!isObj(cmd)) return false;
  const u1 = cmd.urlEndpoint?.url;
  if (isStr(u1) && pred(u1)) return true;
  const u2 = cmd.commandMetadata?.webCommandMetadata?.url;
  return Boolean(isStr(u2) && u2 !== u1 && pred(u2));
}

function isHiddenAccountMenuCommand(cmd) {
  if (!isObj(cmd)) return false;
  if (cmd.userFeedbackEndpoint || cmd.sendFeedbackEndpoint) return true;
  if (getCommandBrowseId(cmd) === 'SPreport_history') return true;
  const sigActions = cmd.signalServiceEndpoint?.actions || cmd.signalNavigationEndpoint?.actions;
  if (Array.isArray(sigActions)) {
    for (let i = 0; i < sigActions.length; i++) {
      const act = sigActions[i];
      if (
        isObj(act) &&
        (act.signalAction?.signal === 'HELP' ||
          act.sendFeedbackAction ||
          act.getMultiPageMenuAction?.menu?.multiPageMenuRenderer?.style === 'MULTI_PAGE_MENU_STYLE_TYPE_RESTRICTED_MODE' ||
          act.openPopupAction?.popup?.multiPageMenuRenderer?.style === 'MULTI_PAGE_MENU_STYLE_TYPE_RESTRICTED_MODE')
      ) {
        return true;
      }
    }
  }
  return cmdMatchesUrl(cmd, matchHiddenAccountUrl);
}

function isHiddenAccountMenuItem(item) {
  if (!isObj(item)) return false;
  const link = item.compactLinkRenderer;
  if (isObj(link)) {
    const iconType = normalizeIconType(link.icon?.iconType);
    return (
      (iconType !== '' && ACCOUNT_MENU_HIDDEN_ICONS.has(iconType)) ||
      isHiddenAccountMenuCommand(link.navigationEndpoint) ||
      isHiddenAccountMenuCommand(link.serviceEndpoint)
    );
  }
  const vm = item.listItemViewModel;
  if (isObj(vm)) {
    const icon = normalizeIconType(vm.leadingImage?.sources?.[0]?.clientResource?.imageName);
    return (
      (icon !== '' && ACCOUNT_MENU_HIDDEN_ICONS.has(icon)) ||
      isHiddenAccountMenuCommand(vm.rendererContext?.commandContext?.onTap?.innertubeCommand)
    );
  }
  return false;
}

function estimateAccountMenuHeight(mpm) {
  if (!mpm || !Array.isArray(mpm.sections) || mpm.sections.length === 0) return null;
  let height = 0;
  const hdr = mpm.header?.activeAccountHeaderRenderer;
  if (isObj(hdr)) {
    height += 33; // 16px top/bottom padding + 1px bottom border
    if (hdr.accountName) height += 22;
    if (hdr.channelHandle) height += 22;
    else if (hdr.email) height += 20;
    if (hdr.manageAccountTitle || hdr.createChannel) height += 28;
  }
  let validSections = 0;
  for (let s = 0; s < mpm.sections.length; s++) {
    const items = mpm.sections[s]?.multiPageMenuSectionRenderer?.items;
    if (!Array.isArray(items) || items.length === 0) continue;
    height += items.length * 40 + 16;
    validSections += 1;
  }
  const footerItems = mpm.footer?.multiPageMenuSectionRenderer?.items;
  if (Array.isArray(footerItems) && footerItems.length > 0) {
    height += footerItems.length * 40 + 16;
    validSections += 1;
  }
  if (validSections === 0) return null;
  height += Math.max(0, validSections - 1);
  return Math.max(120, Math.min(900, Math.round(height)));
}

export function trimAccountMenuObject(data, config) {
  const actions = config?.enabled && config.cleanMenus && isObj(data) && Array.isArray(data.actions) ? data.actions : null;
  if (!actions) return { trimmedItems: 0, uiTrimmed: 0, menuStyle: null, estimatedHeight: null };

  let uiTrimmed = 0;
  let menuStyle = null;
  let estimatedHeight = null;
  for (let i = 0; i < actions.length; i++) {
    const mpm =
      actions[i]?.openPopupAction?.popup?.multiPageMenuRenderer ||
      actions[i]?.updateMultiPageMenuAction?.menu?.multiPageMenuRenderer;
    if (!mpm || !Array.isArray(mpm.sections)) continue;
    let sw = 0;
    const sLen = mpm.sections.length;
    for (let s = 0; s < sLen; s++) {
      const sec = mpm.sections[s];
      const mpmSec = sec?.multiPageMenuSectionRenderer;
      if (!mpmSec || !Array.isArray(mpmSec.items)) {
        if (sw !== s) mpm.sections[sw] = sec;
        sw += 1;
        continue;
      }
      const items = mpmSec.items;
      let iw = 0;
      const iLen = items.length;
      for (let k = 0; k < iLen; k++) {
        const it = items[k];
        if (!isHiddenAccountMenuItem(it)) {
          if (iw !== k) items[iw] = it;
          iw += 1;
        }
      }
      if (iw !== iLen) {
        uiTrimmed += iLen - iw;
        if (iw === 0) continue;
        items.length = iw;
      }
      if (sw !== s) mpm.sections[sw] = sec;
      sw += 1;
    }
    if (sw !== sLen) mpm.sections.length = sw;
    const footerItems = mpm.footer?.multiPageMenuSectionRenderer?.items;
    if (Array.isArray(footerItems)) {
      let fw = 0;
      for (let k = 0; k < footerItems.length; k++) {
        const it = footerItems[k];
        if (!isHiddenAccountMenuItem(it)) {
          if (fw !== k) footerItems[fw] = it;
          fw += 1;
        }
      }
      if (fw !== footerItems.length) {
        uiTrimmed += footerItems.length - fw;
        if (fw === 0) delete mpm.footer;
        else footerItems.length = fw;
      }
    }
    if (!menuStyle) {
      if (mpm.style === 'MULTI_PAGE_MENU_STYLE_TYPE_ACCOUNT' || mpm.header?.activeAccountHeaderRenderer) {
        menuStyle = 'account';
      } else if (mpm.style === 'MULTI_PAGE_MENU_STYLE_TYPE_SYSTEM') {
        menuStyle = 'system';
      }
      if (menuStyle) estimatedHeight = estimateAccountMenuHeight(mpm);
    }
  }

  const stpTrimmed = stripServiceTrackingParams(data, config);
  return { trimmedItems: uiTrimmed + stpTrimmed, uiTrimmed, menuStyle, estimatedHeight };
}

export function trimAccountMenuPayload(rawJsonText, config) {
  return ptTrimJsonPayload(
    rawJsonText,
    config,
    'cleanMenus',
    (s) => s.includes('multiPageMenuRenderer'),
    (data) => trimAccountMenuObject(data, config),
    { menuStyle: null, estimatedHeight: null }
  );
}

function hasGuideFormattedTitle(sec) {
  const ft = sec?.formattedTitle;
  if (!isObj(ft)) return false;
  if (isStr(ft.simpleText) && ft.simpleText.trim()) return true;
  const runs = ft.runs;
  if (!Array.isArray(runs)) return false;
  for (let i = 0; i < runs.length; i++) {
    const t = runs[i]?.text;
    if (isStr(t) && t.trim()) return true;
  }
  return false;
}

function isMoreYtHostUrlStr(raw) {
  if (!raw.includes('youtube')) return false;
  if (raw.charCodeAt(0) === 47 && raw.charCodeAt(1) !== 47) return false;
  const fastHost = ptExtractHostFast(raw);
  if (fastHost !== null) return GUIDE_MORE_YT_HOSTS.has(fastHost);
  const u = parseEndpointUrl(raw);
  return Boolean(u && GUIDE_MORE_YT_HOSTS.has(u.hostname.toLowerCase()));
}

function hasMoreYtHostUrl(cmd) {
  return cmdMatchesUrl(cmd, isMoreYtHostUrlStr);
}

const GUIDE_HIDDEN_ENTRY_BROWSE_IDS = ptMkSet(
  'SPreport_history FEmy_videos FEstorefront FEpurchases FEstorefront_purchases FEmy_movies'
);
const GUIDE_HIDDEN_ENTRY_ICONS = ptMkSet('FLAG FLAG_OUTLINE MY_VIDEOS CLAPPERBOARD MOVIES');

function isHiddenGuideEntryUrlStr(raw) {
  if (raw.charCodeAt(0) === 47 && raw.charCodeAt(1) !== 47) {
    if (raw.startsWith('/reporthistory') && ptIsPathBoundary(raw, 14)) return true;
    if (raw.startsWith('/my_videos') && ptIsPathBoundary(raw, 10)) return true;
    if (raw.startsWith('/feed/storefront') && ptIsPathBoundary(raw, 16)) return true;
    return false;
  }
  if (raw.startsWith('https://studio.youtube.com/') || (raw.startsWith('https://studio.youtube.com') && ptIsPathBoundary(raw, 26))) {
    return true;
  }
  if (
    !raw.includes('/reporthistory') &&
    !raw.includes('studio.youtube.com') &&
    !raw.includes('/feed/storefront') &&
    !raw.includes('/my_videos')
  ) {
    return false;
  }
  const u = parseEndpointUrl(raw);
  if (!u) return false;
  if (u.hostname.toLowerCase() === 'studio.youtube.com') return true;
  return u.pathname === '/reporthistory' || u.pathname === '/my_videos' || u.pathname === '/feed/storefront';
}

function hasHiddenGuideEntryUrl(cmd) {
  return cmdMatchesUrl(cmd, isHiddenGuideEntryUrlStr);
}

function isHiddenGuideSection(sec) {
  if (!sec || !Array.isArray(sec.items) || sec.items.length === 0 || !hasGuideFormattedTitle(sec)) return false;

  let entryCount = 0;
  let exploreHits = 0;
  let moreYtHits = 0;

  const inspectEntry = (e) => {
    if (e.thumbnail) return false;
    const nav = e.navigationEndpoint;
    const bid = getCommandBrowseId(nav);
    if (bid && (GUIDE_CORE_BROWSE_IDS.has(bid) || bid.startsWith('VL'))) return false;
    entryCount += 1;
    const icon = normalizeIconType(e.icon?.iconType);
    if (GUIDE_EXPLORE_BROWSE_IDS.has(bid) || GUIDE_EXPLORE_ICONS.has(icon)) exploreHits += 1;
    if (GUIDE_MORE_YT_BROWSE_IDS.has(bid) || GUIDE_MORE_YT_ICONS.has(icon) || hasMoreYtHostUrl(nav)) moreYtHits += 1;
    return true;
  };

  for (let i = 0; i < sec.items.length; i++) {
    const it = sec.items[i];
    if (!isObj(it)) continue;
    if (it.guideCollapsibleSectionEntryRenderer) return false;
    if (it.guideEntryRenderer) {
      if (!inspectEntry(it.guideEntryRenderer)) return false;
    } else if (Array.isArray(it.guideCollapsibleEntryRenderer?.expandableItems)) {
      const exp = it.guideCollapsibleEntryRenderer.expandableItems;
      for (let j = 0; j < exp.length; j++) {
        if (exp[j]?.guideEntryRenderer && !inspectEntry(exp[j].guideEntryRenderer)) return false;
      }
    }
  }
  if (entryCount < 2) return false;

  return (
    (exploreHits >= 2 && exploreHits * 2 >= entryCount) ||
    (moreYtHits >= 2 && moreYtHits * 2 >= entryCount)
  );
}

function isHiddenGuideEntry(entry) {
  if (!isObj(entry) || entry.thumbnail) return false;
  const nav = entry.navigationEndpoint;
  const bid = getCommandBrowseId(nav);
  if (bid && GUIDE_HIDDEN_ENTRY_BROWSE_IDS.has(bid)) return true;
  const icon = normalizeIconType(entry.icon?.iconType);
  if (icon && GUIDE_HIDDEN_ENTRY_ICONS.has(icon)) return true;
  return hasHiddenGuideEntryUrl(nav);
}

function isHiddenMoreGuideGroup(group) {
  if (normalizeIconType(group?.headerEntry?.guideEntryRenderer?.icon?.iconType) !== 'MORE_HORIZ') return false;
  const entries = group.sectionItems;
  if (!Array.isArray(entries) || entries.length < 2) return false;
  let matches = 0;
  for (const item of entries) {
    const entry = item?.guideEntryRenderer;
    if (!isObj(entry) || entry.thumbnail) return false;
    const nav = entry.navigationEndpoint;
    const bid = getCommandBrowseId(nav);
    const icon = normalizeIconType(entry.icon?.iconType);
    if ((bid && (GUIDE_CORE_BROWSE_IDS.has(bid) || bid.startsWith('VL'))) ||
        icon === 'TAB_HOME' || icon === 'TAB_SHORTS' || icon === 'TAB_SUBSCRIPTIONS') return false;
    if (GUIDE_EXPLORE_BROWSE_IDS.has(bid) || GUIDE_EXPLORE_ICONS.has(icon) ||
        GUIDE_MORE_YT_BROWSE_IDS.has(bid) || GUIDE_MORE_YT_ICONS.has(icon) || hasMoreYtHostUrl(nav)) matches += 1;
  }
  return matches >= 2 && matches * 2 > entries.length;
}

function trimGuideItemList(items) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  let removed = 0;
  let iw = 0;
  const iLen = items.length;
  for (let k = 0; k < iLen; k++) {
    const entry = items[k];
    if (entry?.guideEntryRenderer && isHiddenGuideEntry(entry.guideEntryRenderer)) {
      removed += 1;
      continue;
    }
    const collapsibleSec = entry?.guideCollapsibleSectionEntryRenderer;
    if (isHiddenMoreGuideGroup(collapsibleSec)) {
      removed += 1;
      continue;
    }
    if (collapsibleSec && Array.isArray(collapsibleSec.sectionItems)) {
      removed += trimGuideItemList(collapsibleSec.sectionItems);
    }
    const collapsibleEntry = entry?.guideCollapsibleEntryRenderer;
    if (collapsibleEntry && Array.isArray(collapsibleEntry.expandableItems)) {
      const subRemoved = trimGuideItemList(collapsibleEntry.expandableItems);
      removed += subRemoved;
      if (subRemoved > 0 && collapsibleEntry.expandableItems.length === 0) continue;
    }
    if (iw !== k) items[iw] = entry;
    iw += 1;
  }
  if (iw !== iLen) items.length = iw;
  return removed;
}

export function trimGuideObject(data, config) {
  if (!config?.enabled || !config.cleanMenus || !isObj(data)) {
    return { trimmedItems: 0, uiTrimmed: 0 };
  }
  const hasItems = Array.isArray(data.items);
  const hasFooter = isObj(data.footer);
  if (!hasItems && !hasFooter) {
    return { trimmedItems: 0, uiTrimmed: 0 };
  }

  let uiTrimmed = 0;
  if (hasItems) {
    let dw = 0;
    const dLen = data.items.length;
    for (let i = 0; i < dLen; i++) {
      const item = data.items[i];
      const sec = item?.guideSectionRenderer;
      if (!sec || !Array.isArray(sec.items)) {
        if (dw !== i) data.items[dw] = item;
        dw += 1;
        continue;
      }
      if (isHiddenGuideSection(sec)) {
        uiTrimmed += sec.items.length;
        continue;
      }
      const removed = trimGuideItemList(sec.items);
      if (removed > 0) {
        uiTrimmed += removed;
        if (sec.items.length === 0) continue;
      }
      if (dw !== i) data.items[dw] = item;
      dw += 1;
    }

    if (dw !== dLen) data.items.length = dw;
  }
  if (hasFooter) {
    delete data.footer;
    uiTrimmed += 1;
  }
  const stpTrimmed = stripServiceTrackingParams(data, config);
  return { trimmedItems: uiTrimmed + stpTrimmed, uiTrimmed };
}

export function trimGuidePayload(rawJsonText, config) {
  return ptTrimJsonPayload(
    rawJsonText,
    config,
    'cleanMenus',
    (s) => s.includes('guideSectionRenderer') || s.includes('guideFooterRenderer'),
    (data) => trimGuideObject(data, config)
  );
}
