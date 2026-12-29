export const SHORTS_CINEMATIC_METHODS = ['initCinematicController', 'moveCinematicsToVideo'];
export const SHORTS_WHEEL_EXCLUDE_SELECTOR =
  'ytd-engagement-panel-section-list-renderer, #anchored-panel, #shorts-panel-container, ytd-comments, ytd-macro-markers-list-renderer, tp-yt-paper-dialog, ytd-popup-container, yt-sheet-view-model, yt-dialog-view-model, .ytp-popup, [role="dialog"], [role="menu"], input, textarea, select';
export const SHORTS_WHEEL_COOLDOWN_MS = 50;
export const SHORTS_TRACKPAD_COOLDOWN_MS = 180;
export const SHORTS_DISCRETE_WHEEL_THRESHOLD = 80;
export const SHORTS_WHEEL_PIXEL_THRESHOLD = 24;
export const SHORTS_WHEEL_ACCUM_RESET_MS = 140;
export const SHORTS_PAUSE_CONTROLS_SELECTOR = '#shorts-player, ytd-shorts-player-controls, desktop-shorts-player-controls, #play-pause-button-shape';
export const SHORTS_SNAP_EPSILON_PX = 4;
export const SHORTS_SCROLLABLE_CACHE_MS = 200;
export const SHORTS_SLIDE_CACHE_MS = 500;
export const POLYMER_OVERLAY_TAGS = ['tp-yt-iron-dropdown', 'tp-yt-paper-dialog'];
export const SHORTS_NON_SCROLLABLE_TAGS = new Set([
  'VIDEO', 'SVG', 'PATH', 'IMG', 'CANVAS', 'BUTTON', 'A', 'SPAN', 'YT-ICON', 'YT-ICON-SHAPE',
  'YT-ICON-WRAPPER', 'YT-TOUCH-FEEDBACK-SHAPE', 'YT-ATTRIBUTED-STRING', 'BUTTON-VIEW-MODEL',
  'LIKE-BUTTON-VIEW-MODEL', 'TOGGLE-BUTTON-VIEW-MODEL', 'PIVOT-BUTTON-VIEW-MODEL',
  'YT-DECORATED-AVATAR-VIEW-MODEL', 'YT-AVATAR-SHAPE', 'VOLUME-CONTROLS',
  'YTD-REEL-PLAYER-OVERLAY-RENDERER', 'YTD-REEL-PLAYER-OVERLAY-RENDERER-COW',
  'YT-REEL-PLAYER-OVERLAY-VIEW-MODEL', 'REEL-ACTION-BAR-VIEW-MODEL', 'YT-REEL-METAPANEL-VIEW-MODEL',
  'YT-SHORTS-VIDEO-TITLE-VIEW-MODEL', 'SHORTS-VIDEO-TITLE-VIEW-MODEL', 'YTD-SHORTS-PLAYER-CONTROLS',
  'DESKTOP-SHORTS-PLAYER-CONTROLS', 'REEL-PLAYER-HEADER-RENDERER', 'YTD-REEL-PLAYER-HEADER-RENDERER',
  'YT-SHORTS-SUGGESTED-ACTION-VIEW-MODEL', 'YTD-REEL-VIDEO-RENDERER', 'YTD-REEL-VIDEO-RENDERER-COW',
  'YTD-SHORTS', 'YTD-APP', 'YTD-PAGE-MANAGER',
]);
