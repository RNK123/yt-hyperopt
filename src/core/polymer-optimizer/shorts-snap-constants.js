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

function isCallable(v) {
  return typeof v === 'function';
}

const shortsSyncServices = new WeakMap();

export function createShortsSyncService(win, ctx = null) {
  const slideListCache = new WeakMap();
  const paddingCache = new WeakMap();
  const snapAlignCache = new WeakMap();
  const scrollerMetricsCache = new WeakMap();
  const slideRectCache = new WeakMap();
  const pendingWrites = [];
  let navGen = 0;
  let resizeGen = 0;
  let frameGen = 0;
  let writeRafId = null;

  const getRaf = () => ctx?.natives?.requestAnimationFrame || win?.requestAnimationFrame || null;
  const getCancelRaf = () => ctx?.natives?.cancelAnimationFrame || win?.cancelAnimationFrame || null;

  const flushWrites = () => {
    writeRafId = null;
    if (pendingWrites.length === 0) return;
    const jobs = pendingWrites.splice(0, pendingWrites.length);
    for (let i = 0; i < jobs.length; i++) {
      try { jobs[i](); } catch {}
    }
  };

  const service = {
    get navGen() { return navGen; },
    get resizeGen() { return resizeGen; },
    get frameGen() { return frameGen; },
    invalidateNav() {
      navGen += 1;
      frameGen += 1;
    },
    invalidateResize() {
      resizeGen += 1;
      frameGen += 1;
    },
    invalidateFrame() {
      frameGen += 1;
    },
    getSlideForIndex(shortsEl, idx) {
      if (!shortsEl || !Number.isInteger(idx) || idx < 0) return null;
      if (isCallable(shortsEl.getActiveReelVideo)) {
        const candidate = shortsEl.getActiveReelVideo(idx);
        if (candidate && (shortsEl.cowCarousel || !candidate.id || candidate.id === String(idx))) {
          return candidate;
        }
      }
      return (
        shortsEl.querySelector?.(`.reel-video-in-sequence-new[id="${idx}"]`) ||
        shortsEl.querySelector?.(`ytd-reel-video-renderer[id="${idx}"], ytd-reel-video-renderer-cow[id="${idx}"]`) ||
        null
      );
    },
    getSlides(shortsEl) {
      if (!shortsEl || !isCallable(shortsEl.querySelectorAll)) return null;
      const now = Date.now();
      let cached = slideListCache.get(shortsEl);
      if (
        cached &&
        (cached.gen !== navGen ||
          now - cached.ts >= SHORTS_SLIDE_CACHE_MS ||
          (cached.slides.length > 0 && cached.slides[0]?.isConnected === false))
      ) {
        cached = null;
        slideListCache.delete(shortsEl);
      }
      if (!cached) {
        const queried = shortsEl.querySelectorAll('.reel-video-in-sequence-new');
        cached = queried ? { gen: navGen, slides: Array.from(queried), ts: now } : null;
        if (cached) slideListCache.set(shortsEl, cached);
      }
      return cached?.slides || null;
    },
    getScrollPaddingTop(scroller) {
      if (!scroller) return 0;
      const cached = paddingCache.get(scroller);
      if (cached && cached.gen === resizeGen) return cached.padding;
      const raw = isCallable(win?.getComputedStyle) ? win.getComputedStyle(scroller)?.scrollPaddingTop : '';
      const parsed = parseFloat(raw);
      const padding = Number.isFinite(parsed) ? parsed : 0;
      paddingCache.set(scroller, { gen: resizeGen, padding });
      return padding;
    },
    isStartAlignedSlide(slideEl) {
      if (!slideEl) return false;
      const cached = snapAlignCache.get(slideEl);
      if (cached && cached.gen === resizeGen) return cached.isStart;
      const raw = isCallable(win?.getComputedStyle) ? win.getComputedStyle(slideEl)?.scrollSnapAlign : '';
      const isStart = typeof raw === 'string' && raw.trim().startsWith('start');
      snapAlignCache.set(slideEl, { gen: resizeGen, isStart });
      return isStart;
    },
    readRect(el) {
      if (!el || !isCallable(el.getBoundingClientRect)) return null;
      const cached = slideRectCache.get(el);
      if (cached && cached.frameGen === frameGen && cached.resizeGen === resizeGen && cached.navGen === navGen) {
        return cached.rect;
      }
      const rect = el.getBoundingClientRect();
      slideRectCache.set(el, { frameGen, resizeGen, navGen, rect });
      return rect;
    },
    computeSnapTop(scroller, slideEl, preSr = null, preTr = null) {
      if (!scroller || !slideEl) return null;
      const sr = preSr || service.readRect(scroller);
      const tr = preTr || service.readRect(slideEl);
      if (sr && tr && sr.height > 0 && tr.height > 0) {
        let subtract = 0;
        if (service.isStartAlignedSlide(slideEl)) {
          subtract = service.getScrollPaddingTop(scroller);
        } else if (tr.height > 0 && tr.height < sr.height) {
          subtract = (sr.height - tr.height) / 2;
        }
        return Math.max(0, Math.round((scroller.scrollTop || 0) + (tr.top - sr.top) - subtract));
      }
      return null;
    },
    findNearestSlide(shortsEl, scroller, hintIndex = null) {
      if (!shortsEl || !isCallable(scroller?.getBoundingClientRect)) return null;
      const cachedMetrics = scrollerMetricsCache.get(scroller);
      if (cachedMetrics && cachedMetrics.gen === resizeGen && cachedMetrics.step > 0) {
        const estIdx = Math.max(0, Math.round((scroller.scrollTop || 0) / cachedMetrics.step));
        const estSlide = service.getSlideForIndex(shortsEl, estIdx);
        if (estSlide && isCallable(estSlide.getBoundingClientRect)) {
          const sr = service.readRect(scroller);
          if (sr && sr.height > 0) {
            const tr = service.readRect(estSlide);
            if (tr && tr.height > 0 && Math.abs(tr.top + tr.height / 2 - (sr.top + sr.height / 2)) < sr.height * 0.45) {
              scrollerMetricsCache.set(scroller, { gen: resizeGen, srHeight: sr.height, step: tr.height });
              return { slide: estSlide, sr, tr };
            }
          }
        }
      }
      const sr = service.readRect(scroller);
      if (!sr || sr.height <= 0) return null;
      const mid = sr.top + sr.height / 2;
      let best = null;
      let bestRect = null;
      let bestDist = Infinity;
      const consider = (el) => {
        if (!el || !isCallable(el.getBoundingClientRect)) return;
        const tr = service.readRect(el);
        if (!tr || tr.height <= 0) return;
        const dist = Math.abs(tr.top + tr.height / 2 - mid);
        if (dist < bestDist) {
          bestDist = dist;
          best = el;
          bestRect = tr;
        }
      };
      const rawIdx = hintIndex !== null && Number.isInteger(hintIndex) && hintIndex >= 0
        ? hintIndex
        : Number(shortsEl?.index);
      if (Number.isInteger(rawIdx) && rawIdx >= 0) {
        const curSlide = service.getSlideForIndex(shortsEl, rawIdx);
        if (curSlide) {
          consider(curSlide);
          if (best && bestDist < sr.height * 0.45) {
            scrollerMetricsCache.set(scroller, { gen: resizeGen, srHeight: sr.height, step: bestRect.height });
            return { slide: best, sr, tr: bestRect };
          }
          const prev = curSlide.previousElementSibling;
          if (prev?.classList?.contains?.('reel-video-in-sequence-new')) consider(prev);
          const next = curSlide.nextElementSibling;
          if (next?.classList?.contains?.('reel-video-in-sequence-new')) consider(next);
          if (best && bestDist < sr.height * 0.55) {
            return { slide: best, sr, tr: bestRect };
          }
        }
      }
      const slides = service.getSlides(shortsEl);
      if (!slides || slides.length === 0) return best ? { slide: best, sr, tr: bestRect } : null;
      const lo = Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < slides.length ? Math.max(0, rawIdx - 2) : 0;
      const hi = Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < slides.length
        ? Math.min(slides.length - 1, rawIdx + 2)
        : Math.min(slides.length - 1, 8);
      for (let i = lo; i <= hi; i++) consider(slides[i]);
      return best ? { slide: best, sr, tr: bestRect } : null;
    },
    scheduleWrite(fn) {
      if (!isCallable(fn)) return;
      pendingWrites.push(fn);
      const raf = getRaf();
      if (isCallable(raf)) {
        if (writeRafId === null) writeRafId = raf(flushWrites);
      } else {
        flushWrites();
      }
    },
    destroy() {
      if (writeRafId !== null) {
        const caf = getCancelRaf();
        if (isCallable(caf)) {
          try { caf(writeRafId); } catch {}
        }
        writeRafId = null;
      }
      pendingWrites.length = 0;
      navGen += 1;
      resizeGen += 1;
      frameGen += 1;
    },
  };
  return service;
}

export function getShortsSyncService(win, ctx = null) {
  const key = ctx && typeof ctx === 'object' ? ctx : (win && typeof win === 'object' ? win : null);
  if (key && shortsSyncServices.has(key)) return shortsSyncServices.get(key);
  const service = createShortsSyncService(win, ctx);
  if (key) shortsSyncServices.set(key, service);
  return service;
}
