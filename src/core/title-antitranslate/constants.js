export const TAT_CONFIG_KEYS = new Set(['enabled', 'disableAutoTranslateTitles']);
export const TAT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const TAT_NEG_TTL_MS = 10 * 60 * 1000;
export const TAT_FAIL_TTL_MS = 45 * 1000;
export const TAT_MAX_CACHE = 300;
export const TAT_MAX_FAIL_CACHE = 200;
export const TAT_MAX_CONCURRENT = 4;
export const TAT_SCAN_DEBOUNCE_MS = 120;
export const TAT_BRIDGE_TIMEOUT_MS = 5000;
export const TAT_MAX_TRACKED = 600;
export const TAT_MAX_WAIT_QUEUE = 64;
export const TAT_MAX_PENDING_ROOTS = 64;
export const TAT_SCROLL_DEFER_MS = 150;
export const TAT_MAX_IN_FLIGHT = 64;

export const TAT_WATCH_TITLE_SELECTOR = [
  'ytd-watch-metadata #title h1 yt-formatted-string',
  'ytd-watch-metadata h1 yt-formatted-string',
  '#above-the-fold #title h1 yt-formatted-string',
  '#title h1.ytd-video-primary-info-renderer yt-formatted-string',
  '.slim-video-information-title .yt-core-attributed-string',
  'h2.slim-video-information-title',
].join(', ');

export const TAT_SHORTS_SCOPED_TITLE_SELECTOR = [
  'yt-shorts-video-title-view-model :is(.ytAttributedStringHost, .yt-core-attributed-string)',
  ':is(h1, h2).ytShortsVideoTitleViewModelShortsVideoTitle > span',
  'yt-shorts-video-title-view-model > :is(h1, h2) > span',
  '#overlay yt-formatted-string.ytd-reel-player-header-renderer',
  'h2.title yt-formatted-string',
].join(', ');

export const TAT_SHORTS_TITLE_SELECTOR = [
  ':is(ytd-reel-video-renderer, ytd-reel-video-renderer-cow)[is-active] :is(h1, h2).ytShortsVideoTitleViewModelShortsVideoTitle > span',
  ':is(ytd-reel-video-renderer, ytd-reel-video-renderer-cow)[is-active] yt-shorts-video-title-view-model :is(.ytAttributedStringHost, .yt-core-attributed-string)',
  ':is(ytd-reel-video-renderer, ytd-reel-video-renderer-cow)[is-active] yt-shorts-video-title-view-model > :is(h1, h2) > span',
  ':is(ytd-reel-video-renderer, ytd-reel-video-renderer-cow)[is-active] #overlay yt-formatted-string.ytd-reel-player-header-renderer',
  ':is(ytd-reel-video-renderer, ytd-reel-video-renderer-cow)[is-active] h2.title yt-formatted-string',
  'ytd-reel-video-renderer#reel-video-renderer yt-shorts-video-title-view-model :is(.ytAttributedStringHost, .yt-core-attributed-string)',
  'ytd-reel-video-renderer#reel-video-renderer :is(h1, h2).ytShortsVideoTitleViewModelShortsVideoTitle > span',
  'ytd-reel-video-renderer#reel-video-renderer #overlay yt-formatted-string.ytd-reel-player-header-renderer',
].join(', ');

export const TAT_FEED_CARD_SELECTOR_BASE = [
  'a.ytLockupMetadataViewModelTitle[href]',
  'a.yt-lockup-metadata-view-model__title[href]',
  'a.yt-lockup-metadata-view-model-wiz__title[href]',
  'a#video-title-link[href]',
  'a#video-title[href]',
  'ytd-compact-video-renderer #video-title',
  'ytd-rich-item-renderer #video-title',
  'ytd-video-renderer #video-title',
  'ytd-grid-video-renderer #video-title',
  'ytd-playlist-video-renderer #video-title',
  'ytd-playlist-panel-video-renderer #video-title',
  'ytd-reel-item-renderer #video-title',
  'ytm-shorts-lockup-view-model h3 a[href]',
  'ytm-shorts-lockup-view-model-v2 h3 a[href]',
  'ytm-shorts-lockup-view-model .shortsLockupViewModelHostMetadataTitle a[href]',
  'ytm-shorts-lockup-view-model-v2 .shortsLockupViewModelHostMetadataTitle a[href]',
  'ytm-shorts-lockup-view-model .shorts-lockup-view-model-wiz__metadata-title a[href]',
  'ytm-shorts-lockup-view-model-v2 .shorts-lockup-view-model-wiz__metadata-title a[href]',
  'ytm-shorts-lockup-view-model h3',
  'ytm-shorts-lockup-view-model-v2 h3',
];

export const TAT_FEED_CARD_SELECTOR_DESKTOP = TAT_FEED_CARD_SELECTOR_BASE.join(', ');
export const TAT_FEED_CARD_SELECTOR_MOBILE = [
  ...TAT_FEED_CARD_SELECTOR_BASE,
  'ytm-video-with-context-renderer h3.media-item-headline',
  'ytm-compact-video-renderer h3.media-item-headline',
].join(', ');
