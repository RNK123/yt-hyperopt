import { isFn } from '../dom-helpers.js';
import { tatSafeQueryAll, tatDedupOutermostNodes } from './dom-utils.js';
import {
  TAT_SHORTS_SCOPED_TITLE_SELECTOR,
  TAT_SHORTS_TITLE_SELECTOR,
  TAT_WATCH_TITLE_SELECTOR,
} from './constants.js';

export function queryActiveTitleNodes(doc, isShorts) {
  if (isShorts) {
    const firstReel = doc?.getElementById?.('reel-video-renderer');
    const activeReel =
      (firstReel && isFn(firstReel.hasAttribute) && firstReel.hasAttribute('is-active') ? firstReel : null) ||
      doc?.querySelector?.(':is(ytd-reel-video-renderer, ytd-reel-video-renderer-cow)[is-active]') ||
      firstReel;
    if (activeReel) {
      const scoped = tatSafeQueryAll(activeReel, TAT_SHORTS_SCOPED_TITLE_SELECTOR);
      if (scoped.length > 0) return tatDedupOutermostNodes(scoped);
    }
    return tatDedupOutermostNodes(tatSafeQueryAll(doc, TAT_SHORTS_TITLE_SELECTOR));
  }
  return tatDedupOutermostNodes(tatSafeQueryAll(doc, TAT_WATCH_TITLE_SELECTOR));
}
