import { NATIVE_JSON_STRINGIFY } from '../dom-helpers.js';
import { parseJsonSafe, stripServiceTrackingParams } from './feed-ads.js';

const BASE_YT_ORIGIN = 'https://www.youtube.com';

const ACCOUNT_MENU_HIDDEN_ICONS = new Set([
  'YOUTUBE_STUDIO',
  'CREATOR_STUDIO',
  'MONOCHROME_YOUTUBE_STUDIO',
  'YOUTUBE_STUDIO_LOGO',
  'YOUTUBE_STUDIO_OUTLINE',
  'SHIELD_WITH_AVATAR',
  'PRIVACY_INFO',
  'MENU_YOUR_DATA',
  'HELP',
  'HELP_OUTLINE',
  'FEEDBACK',
  'FEEDBACK_OUTLINE',
]);

const GUIDE_CORE_BROWSE_IDS = new Set([
  'FEwhat_to_watch',
  'FEsubscriptions',
  'FElibrary',
  'FEhistory',
  'FEplaylist_aggregation',
  'FEchannels',
  'FEclips',
  'FEdownloads',
  'FEmy_videos',
  'SPaccount_overview',
  'VLWL',
  'VLLL',
]);

const GUIDE_EXPLORE_BROWSE_IDS = new Set([
  'FEtrending',
  'FEexplore',
  'FEstorefront',
  'FEpodcasts_destination',
  'FEmini_app_destination',
  'FEchannel_memberships',
  'FEcourses_destination',
  'FEshopping',
  'FEnews',
  'FEgaming',
  'UC-9-kyTW8ZkZNDHQJ6FgpwQ',
  'UC4R8DWoMoI7CAwX8_LjQHig',
  'UCOpNcN46UbXVtpKMrmU4Abg',
  'UCEgdi0XIXXZ-qJOFPf4JSKw',
  'UCYfdidRxbB8Qhf0Nx7ioOYw',
  'UCtFRv9O2AHqOZjjynzrv-xg',
  'UCrpQ4p1Ql_hG8rKXIKM1MOQ',
]);

const GUIDE_EXPLORE_ICONS = new Set([
  'WHAT_TO_WATCH_TRENDING',
  'TRENDING',
  'EXPLORE_DESTINATION',
  'MUSIC',
  'CLAPPERBOARD',
  'MOVIES',
  'LIVE',
  'GAMING',
  'GAMING_LOGO',
  'BROADCAST',
  'PODCASTS',
  'PLAYABLES_LOGO',
  'PLAYABLES',
  'SPONSORSHIP_STAR',
  'NEWS',
  'TROPHY',
  'SPORTS',
  'LIGHTBULB',
  'FASHION',
  'SHOPPING_BAG',
]);

const GUIDE_MORE_YT_BROWSE_IDS = new Set([
  'SPunlimited',
  'SPyoutube_labs',
]);

const GUIDE_MORE_YT_ICONS = new Set([
  'YOUTUBE_ROUND',
  'YOUTUBE_RED',
  'YOUTUBE_PREMIERE',
  'YOUTUBE_MUSIC',
  'YOUTUBE_MUSIC_MONOCHROME',
  'YOUTUBE_KIDS_ROUND',
  'YOUTUBE_KIDS',
  'UNPLUGGED_LOGO',
  'YOUTUBE_TV',
  'YOUTUBE_LABS_RED_LOGO',
  'YOUTUBE_STUDIO',
  'CREATOR_STUDIO',
  'MONOCHROME_YOUTUBE_STUDIO',
]);

const GUIDE_MORE_YT_HOSTS = new Set([
  'music.youtube.com',
  'www.youtubekids.com',
  'youtubekids.com',
  'tv.youtube.com',
  'studio.youtube.com',
]);

function normalizeIconType(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw.endsWith('_CAIRO') ? raw.slice(0, -6) : raw;
}

function parseEndpointUrl(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return new URL(raw, BASE_YT_ORIGIN);
  } catch {
    return null;
  }
}

function matchHiddenAccountUrl(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  if (raw.startsWith('https://studio.youtube.com')) {
    const ch = raw.charCodeAt(26);
    if (Number.isNaN(ch) || ch === 47 || ch === 63 || ch === 35) return true;
  }
  if (
    !raw.includes('studio.youtube.com') &&
    !raw.includes('/yourdata/youtube') &&
    !raw.includes('/create_channel')
  ) {
    return false;
  }
  const u = parseEndpointUrl(raw);
  if (!u) return false;
  const host = u.hostname.toLowerCase();
  if (host === 'studio.youtube.com') return true;
  if (host === 'myaccount.google.com' && u.pathname.includes('/yourdata/youtube')) return true;
  return (
    (host === 'www.youtube.com' || host === 'm.youtube.com') &&
    u.pathname === '/create_channel' &&
    u.searchParams.get('upsell') === 'studio'
  );
}

function getCommandBrowseId(cmd) {
  const id = cmd?.browseEndpoint?.browseId;
  return typeof id === 'string' ? id : '';
}

function isHiddenAccountMenuCommand(cmd) {
  if (!cmd || typeof cmd !== 'object') return false;
  if (cmd.userFeedbackEndpoint || cmd.sendFeedbackEndpoint) return true;
  const sigActions =
    cmd.signalServiceEndpoint?.actions || cmd.signalNavigationEndpoint?.actions;
  if (Array.isArray(sigActions)) {
    for (let i = 0; i < sigActions.length; i++) {
      const act = sigActions[i];
      if (!act || typeof act !== 'object') continue;
      if (act.signalAction?.signal === 'HELP' || act.sendFeedbackAction) return true;
    }
  }
  const u1 = cmd.urlEndpoint?.url;
  if (u1 && matchHiddenAccountUrl(u1)) return true;
  const u2 = cmd.commandMetadata?.webCommandMetadata?.url;
  return Boolean(u2 && u2 !== u1 && matchHiddenAccountUrl(u2));
}

function isHiddenAccountMenuItem(item) {
  if (!item || typeof item !== 'object') return false;
  const link = item.compactLinkRenderer;
  if (link && typeof link === 'object') {
    if (ACCOUNT_MENU_HIDDEN_ICONS.has(normalizeIconType(link.icon?.iconType))) {
      return true;
    }
    if (isHiddenAccountMenuCommand(link.navigationEndpoint)) return true;
    if (isHiddenAccountMenuCommand(link.serviceEndpoint)) return true;
    return false;
  }
  const vm = item.listItemViewModel;
  if (vm && typeof vm === 'object') {
    const icon = normalizeIconType(
      vm.leadingImage?.sources?.[0]?.clientResource?.imageName
    );
    if (ACCOUNT_MENU_HIDDEN_ICONS.has(icon)) return true;
    const cmd = vm.rendererContext?.commandContext?.onTap?.innertubeCommand;
    if (isHiddenAccountMenuCommand(cmd)) return true;
  }
  return false;
}

function estimateAccountMenuHeight(mpm) {
  if (!mpm || !Array.isArray(mpm.sections) || mpm.sections.length === 0) return null;
  let height = 0;
  const hdr = mpm.header?.activeAccountHeaderRenderer;
  if (hdr && typeof hdr === 'object') {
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
  if (validSections === 0) return null;
  height += Math.max(0, validSections - 1);
  return Math.max(200, Math.min(900, Math.round(height)));
}

export function trimAccountMenuPayload(rawJsonText, config) {
  if (
    !config ||
    !config.enabled ||
    !config.cleanMenus ||
    !rawJsonText ||
    typeof rawJsonText !== 'string' ||
    !rawJsonText.includes('multiPageMenuRenderer')
  ) {
    return { text: rawJsonText, trimmedItems: 0, menuStyle: null, estimatedHeight: null };
  }

  const data = parseJsonSafe(rawJsonText);
  const actions = Array.isArray(data?.actions) ? data.actions : null;
  if (!actions) return { text: rawJsonText, trimmedItems: 0, menuStyle: null, estimatedHeight: null };

  let trimmedItems = 0;
  let menuStyle = null;
  let estimatedHeight = null;
  for (let i = 0; i < actions.length; i++) {
    const mpm =
      actions[i]?.openPopupAction?.popup?.multiPageMenuRenderer ||
      actions[i]?.updateMultiPageMenuAction?.menu?.multiPageMenuRenderer;
    if (!mpm || !Array.isArray(mpm.sections)) continue;
    let nextSections = null;
    for (let s = 0; s < mpm.sections.length; s++) {
      const sec = mpm.sections[s];
      const mpmSec = sec?.multiPageMenuSectionRenderer;
      if (!mpmSec || !Array.isArray(mpmSec.items)) {
        if (nextSections) nextSections.push(sec);
        continue;
      }
      const items = mpmSec.items;
      let kept = null;
      let removed = 0;
      for (let j = 0; j < items.length; j++) {
        if (isHiddenAccountMenuItem(items[j])) {
          if (!kept) kept = items.slice(0, j);
          removed += 1;
        } else if (kept) {
          kept.push(items[j]);
        }
      }
      if (removed > 0) {
        trimmedItems += removed;
        if (kept.length === 0) {
          if (!nextSections) nextSections = mpm.sections.slice(0, s);
          continue;
        }
        mpmSec.items = kept;
      }
      if (nextSections) nextSections.push(sec);
    }
    if (nextSections) mpm.sections = nextSections;
    if (!menuStyle) {
      if (mpm.style === 'MULTI_PAGE_MENU_STYLE_TYPE_ACCOUNT') {
        menuStyle = 'account';
      } else if (mpm.style === 'MULTI_PAGE_MENU_STYLE_TYPE_SYSTEM') {
        menuStyle = 'system';
      } else if (mpm.header?.activeAccountHeaderRenderer) {
        menuStyle = 'account';
      }
      if (menuStyle) {
        estimatedHeight = estimateAccountMenuHeight(mpm);
      }
    }
  }

  if (stripServiceTrackingParams(data)) trimmedItems += 1;

  if (trimmedItems === 0) {
    return { text: rawJsonText, trimmedItems: 0, menuStyle, estimatedHeight };
  }

  return { text: NATIVE_JSON_STRINGIFY(data), trimmedItems, menuStyle, estimatedHeight };
}

function hasGuideFormattedTitle(sec) {
  const ft = sec?.formattedTitle;
  if (!ft || typeof ft !== 'object') return false;
  if (typeof ft.simpleText === 'string' && ft.simpleText.trim()) return true;
  return (
    Array.isArray(ft.runs) &&
    ft.runs.some((r) => typeof r?.text === 'string' && r.text.trim())
  );
}

function hasMoreYtHostUrl(cmd) {
  if (!cmd || typeof cmd !== 'object') return false;
  const u1 = cmd.urlEndpoint?.url;
  if (typeof u1 === 'string' && u1.includes('youtube')) {
    const u = parseEndpointUrl(u1);
    if (u && GUIDE_MORE_YT_HOSTS.has(u.hostname.toLowerCase())) return true;
  }
  const u2 = cmd.commandMetadata?.webCommandMetadata?.url;
  if (typeof u2 === 'string' && u2 !== u1 && u2.includes('youtube')) {
    const u = parseEndpointUrl(u2);
    if (u && GUIDE_MORE_YT_HOSTS.has(u.hostname.toLowerCase())) return true;
  }
  return false;
}

function hasReportHistoryUrl(cmd) {
  if (!cmd || typeof cmd !== 'object') return false;
  const u1 = cmd.urlEndpoint?.url;
  if (typeof u1 === 'string' && u1.includes('/reporthistory')) {
    const u = parseEndpointUrl(u1);
    if (u && u.pathname === '/reporthistory') return true;
  }
  const u2 = cmd.commandMetadata?.webCommandMetadata?.url;
  if (typeof u2 === 'string' && u2 !== u1 && u2.includes('/reporthistory')) {
    const u = parseEndpointUrl(u2);
    if (u && u.pathname === '/reporthistory') return true;
  }
  return false;
}

function isHiddenGuideSection(sec) {
  if (!sec || !Array.isArray(sec.items) || sec.items.length === 0) return false;
  if (!hasGuideFormattedTitle(sec)) return false;

  const entries = [];
  for (let i = 0; i < sec.items.length; i++) {
    const it = sec.items[i];
    if (!it || typeof it !== 'object') continue;
    if (it.guideCollapsibleSectionEntryRenderer) return false;
    if (it.guideEntryRenderer) {
      entries.push(it.guideEntryRenderer);
    } else if (Array.isArray(it.guideCollapsibleEntryRenderer?.expandableItems)) {
      const exp = it.guideCollapsibleEntryRenderer.expandableItems;
      for (let j = 0; j < exp.length; j++) {
        if (exp[j]?.guideEntryRenderer) entries.push(exp[j].guideEntryRenderer);
      }
    }
  }
  if (entries.length < 2) return false;

  let exploreHits = 0;
  let moreYtHits = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.thumbnail) return false;
    const nav = e.navigationEndpoint;
    const bid = getCommandBrowseId(nav);
    if (bid && (GUIDE_CORE_BROWSE_IDS.has(bid) || bid.startsWith('VL'))) {
      return false;
    }
    const icon = normalizeIconType(e.icon?.iconType);
    if (GUIDE_EXPLORE_BROWSE_IDS.has(bid) || GUIDE_EXPLORE_ICONS.has(icon)) {
      exploreHits += 1;
    }
    if (
      GUIDE_MORE_YT_BROWSE_IDS.has(bid) ||
      GUIDE_MORE_YT_ICONS.has(icon) ||
      hasMoreYtHostUrl(nav)
    ) {
      moreYtHits += 1;
    }
  }

  return (
    (exploreHits >= 2 && exploreHits * 2 >= entries.length) ||
    (moreYtHits >= 2 && moreYtHits * 2 >= entries.length)
  );
}

function isReportHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const nav = entry.navigationEndpoint;
  if (getCommandBrowseId(nav) === 'SPreport_history') return true;
  if (normalizeIconType(entry.icon?.iconType) === 'FLAG') return true;
  return hasReportHistoryUrl(nav);
}

export function trimGuidePayload(rawJsonText, config) {
  if (
    !config ||
    !config.enabled ||
    !config.cleanMenus ||
    !rawJsonText ||
    typeof rawJsonText !== 'string' ||
    !rawJsonText.includes('guideSectionRenderer')
  ) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  const data = parseJsonSafe(rawJsonText);
  if (!Array.isArray(data?.items)) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  let trimmedItems = 0;
  let nextItems = null;
  for (let i = 0; i < data.items.length; i++) {
    const item = data.items[i];
    const sec = item?.guideSectionRenderer;
    if (!sec || !Array.isArray(sec.items)) {
      if (nextItems) nextItems.push(item);
      continue;
    }
    if (isHiddenGuideSection(sec)) {
      trimmedItems += sec.items.length;
      if (!nextItems) nextItems = data.items.slice(0, i);
      continue;
    }
    const items = sec.items;
    let kept = null;
    let removed = 0;
    for (let j = 0; j < items.length; j++) {
      const entry = items[j];
      if (entry?.guideEntryRenderer && isReportHistoryEntry(entry.guideEntryRenderer)) {
        if (!kept) kept = items.slice(0, j);
        removed += 1;
      } else if (kept) {
        kept.push(entry);
      }
    }
    if (removed > 0) {
      trimmedItems += removed;
      if (kept.length === 0) {
        if (!nextItems) nextItems = data.items.slice(0, i);
        continue;
      }
      sec.items = kept;
    }
    if (nextItems) nextItems.push(item);
  }

  if (stripServiceTrackingParams(data)) trimmedItems += 1;

  if (trimmedItems === 0) {
    return { text: rawJsonText, trimmedItems: 0 };
  }

  if (nextItems) data.items = nextItems;
  return { text: NATIVE_JSON_STRINGIFY(data), trimmedItems };
}
