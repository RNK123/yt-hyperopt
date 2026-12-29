import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { installDeferredUiAnimations, poUpgradeScrollAnimator } from '../src/core/polymer-optimizer/ui-animations.js';

const CONTENT_CSS = fs.readFileSync(new URL('../extension/content.css', import.meta.url), 'utf8');

function createTargetWithListeners(extra = {}) {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type, ev = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(ev);
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
    ...extra,
  };
}

test('poUpgradeScrollAnimator: native compositor smooth scroll, clamping, scrollend, user cancel, reduced motion, and disable fallback', () => {
  const scrollCalls = [];
  const timers = [];
  let reducedMotion = false;
  const scrollingEl = createTargetWithListeners({
    scrollTop: 0,
    scrollHeight: 2000,
    clientHeight: 800,
    scrollTo(opts) { scrollCalls.push({ host: 'el', opts }); },
  });
  const doc = createTargetWithListeners({ scrollingElement: scrollingEl, documentElement: scrollingEl, body: {} });
  const win = createTargetWithListeners({
    matchMedia: () => ({ matches: reducedMotion }),
    scrollTo(opts) { scrollCalls.push({ host: 'win', opts }); },
    setTimeout(fn, ms) { const id = timers.length + 1; timers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout(id) { const t = timers.find((x) => x.id === id); if (t) t.cleared = true; },
  });
  const config = { ...DEFAULT_CONFIG };
  let legacyCalls = 0;
  let stopCalls = 0;
  const anim = {
    start() { legacyCalls += 1; },
    stop() { stopCalls += 1; },
    isAnimating() { return false; },
  };

  assert.equal(poUpgradeScrollAnimator(anim, () => scrollingEl, { win, doc, config }), true);
  assert.equal(poUpgradeScrollAnimator(anim, () => scrollingEl, { win, doc, config }), false);

  // Clamps beyond maxScroll (2000 - 800 = 1200) and uses smooth native compositor scroll on win
  anim.start(0, 5000, 500);
  assert.equal(legacyCalls, 0);
  assert.equal(stopCalls, 1);
  assert.equal(anim.isAnimating(), true);
  assert.deepEqual(scrollCalls.at(-1), { host: 'win', opts: { top: 1200, behavior: 'smooth' } });

  // scrollend clears animating state and detaches listeners
  doc.emit('scrollend');
  assert.equal(anim.isAnimating(), false);
  assert.equal(win.listenerCount('wheel'), 0);

  // User wheel cancels animating state immediately
  anim.start(0, 450, 500);
  assert.equal(anim.isAnimating(), true);
  win.emit('wheel');
  assert.equal(anim.isAnimating(), false);

  // Safety timeout fallback clears animating state
  anim.start(0, 600, 300);
  assert.equal(anim.isAnimating(), true);
  timers.at(-1).fn();
  assert.equal(anim.isAnimating(), false);

  // Short-circuit when already at target (delta <= 1.5px)
  const beforeCount = scrollCalls.length;
  scrollingEl.scrollTop = 400;
  anim.start(400, 401, 500);
  assert.equal(scrollCalls.length, beforeCount);
  assert.equal(anim.isAnimating(), false);

  // Reduced motion uses instant scroll without active animation window
  reducedMotion = true;
  scrollingEl.scrollTop = 0;
  anim.start(0, 350, 500);
  assert.deepEqual(scrollCalls.at(-1), { host: 'win', opts: { top: 350, behavior: 'instant' } });
  assert.equal(anim.isAnimating(), false);

  // Config disabled falls back to legacy Ms.start
  reducedMotion = false;
  config.enabled = false;
  anim.start(0, 300, 500);
  assert.equal(legacyCalls, 1);
});

test('installDeferredUiAnimations: fixes setScrollTop frame drops, upgrades watch/panel/section scroll animators, centered transition, and iron-collapse', () => {
  const rafs = [];
  const winScrolls = [];
  const panelScrolls = [];
  const waapiCalls = [];
  let reducedMotion = false;

  const scrollingEl = createTargetWithListeners({ scrollTop: 0, scrollHeight: 3000, clientHeight: 900, scrollTo() {} });
  const secEl = { animate(kf, opts) { waapiCalls.push({ target: 'sec', kf, opts }); } };
  const panelContainer = createTargetWithListeners({
    scrollTop: 0,
    scrollHeight: 1500,
    clientHeight: 400,
    scrollTo(opts) { panelScrolls.push(opts); },
  });

  // Polymer-SI style watch-flexy host + controller
  let resizedCalls = 0;
  let cleanupCalls = 0;
  let centeredCbCalls = 0;
  let origCenteredCalls = 0;
  const flexyCtrlProto = {
    getPageScrollingElement() { return scrollingEl; },
    setScrollTop() { throw new Error('legacy dropping setScrollTop should not run when enabled'); },
    onYtScrollToWatchElement_() { this.scrollToAnimation_.start(0, 520, 500); },
    onYtSignalActionScrollToComments() { this.scrollToAnimation_.start(0, 900, 500); },
    onFullerscreenEduClicked_() { this.scrollToAnimation_.start(0, 186, 500); },
    cleanUpDismissiblePanelsTransition_() { cleanupCalls += 1; },
    onWindowResized_() { resizedCalls += 1; },
    startCenteredPlayerTransition() { origCenteredCalls += 1; return true; },
  };
  const flexyCtrl = Object.create(flexyCtrlProto);
  flexyCtrl.isAttached = true;
  flexyCtrl.active = true;
  flexyCtrl.defaultTwoColumnLayout = true;
  flexyCtrl.scrollToAnimation_ = { start() { throw new Error('legacy Ms'); }, isAnimating() { return false; } };
  flexyCtrl.watchController = {
    watchScrollManager: {
      animation: { start() { throw new Error('legacy El Ms'); }, isAnimating() { return false; } },
    },
  };
  const flexyHost = {
    tagName: 'YTD-WATCH-FLEXY',
    hidden: false,
    inst: flexyCtrl,
    querySelector: (s) => (s === '#secondary' ? secEl : null),
  };
  flexyCtrl.hostElement = flexyHost;

  // Chapters synced list controller
  const markerProto = {
    initScrollController() {
      this.scrollController = {
        containerElement: panelContainer,
        JSC$24379_scrollAnimation: { start() { throw new Error('legacy r1 Ms'); }, isAnimating() { return false; } },
      };
    },
    panelContentVisibleChanged() {},
  };
  const markerHost = Object.create(markerProto);
  markerHost.initScrollController();

  // tp-yt-iron-collapse
  const collapseArgs = [];
  const collapseProto = {
    updateSize(size, animate) { collapseArgs.push({ size, animate }); },
  };
  const collapseEl = Object.create(collapseProto);
  collapseEl.opened = true;
  collapseEl.isAttached = true;
  collapseEl.animate = (kf, opts) => waapiCalls.push({ target: 'collapse', kf, opts });

  const reg = new Map();
  const doc = createTargetWithListeners({
    scrollingElement: scrollingEl,
    documentElement: scrollingEl,
    body: {},
    querySelectorAll(sel) {
      if (sel === 'ytd-watch-flexy') return [flexyHost];
      if (sel === 'ytd-macro-markers-list-renderer') return [markerHost];
      if (sel === 'tp-yt-iron-collapse') return [collapseEl];
      return [];
    },
  });
  const win = createTargetWithListeners({
    matchMedia: () => ({ matches: reducedMotion }),
    requestAnimationFrame: (fn) => { rafs.push(fn); return rafs.length; },
    scrollTo: (opts) => winScrolls.push(opts),
    setTimeout: (fn) => { return 1; },
    clearTimeout: () => {},
    customElements: {
      get: (tag) => reg.get(tag),
      whenDefined: () => Promise.resolve(),
    },
  });

  const config = { ...DEFAULT_CONFIG };
  const ctx = { win, doc, config, natives: { requestAnimationFrame: win.requestAnimationFrame, setTimeout: win.setTimeout, clearTimeout: win.clearTimeout } };
  const handle = installDeferredUiAnimations(ctx);
  assert.ok(handle);

  // 1) Coalesced setScrollTop never drops newer frames (writes latest 420 in single rAF)
  flexyCtrl.setScrollTop(100);
  flexyCtrl.setScrollTop(250);
  flexyCtrl.setScrollTop(420);
  assert.equal(rafs.length, 1);
  rafs.shift()();
  assert.equal(scrollingEl.scrollTop, 420);

  // 2) Watch scrollToAnimation_ + watchScrollManager.animation upgraded to native compositor smooth scroll
  scrollingEl.scrollTop = 0;
  flexyCtrl.onYtScrollToWatchElement_();
  assert.deepEqual(winScrolls.at(-1), { top: 520, behavior: 'smooth' });
  flexyCtrl.watchController.watchScrollManager.animation.start(0, 310, 500);
  assert.deepEqual(winScrolls.at(-1), { top: 310, behavior: 'smooth' });

  // 3) Chapters synced panel scrollController uses native smooth scroll on containerElement
  markerHost.scrollController.JSC$24379_scrollAnimation.start(0, 260, 300);
  assert.deepEqual(panelScrolls.at(-1), { top: 260, behavior: 'smooth' });

  // 4) startCenteredPlayerTransition skips layout-thrash ResizeObserver, fires cb + GPU WAAPI reveal
  assert.equal(flexyCtrl.startCenteredPlayerTransition(() => { centeredCbCalls += 1; }), true);
  assert.equal(origCenteredCalls, 0);
  assert.equal(cleanupCalls, 1);
  assert.equal(resizedCalls, 1);
  assert.equal(centeredCbCalls, 1);
  assert.equal(waapiCalls.filter((c) => c.target === 'sec').length, 1);

  // 4b) startCenteredPlayerTransition preserves orig on playlist watch pages
  flexyCtrl.playlist = { id: 'PLtest' };
  assert.equal(flexyCtrl.startCenteredPlayerTransition(() => { centeredCbCalls += 1; }), true);
  assert.equal(origCenteredCalls, 1);
  delete flexyCtrl.playlist;

  // 5) tp-yt-iron-collapse.updateSize skips forced reflow (animate=false) + GPU WAAPI reveal on open
  collapseEl.updateSize('auto', true);
  assert.deepEqual(collapseArgs.at(-1), { size: 'auto', animate: false });
  assert.equal(waapiCalls.filter((c) => c.target === 'collapse').length, 1);

  // 6) Reduced motion skips WAAPI reveals
  reducedMotion = true;
  collapseEl.updateSize('auto', true);
  assert.equal(waapiCalls.filter((c) => c.target === 'collapse').length, 1);

  handle.dispose();
  assert.equal(ctx.__ythoUiAnimationsInstalled, false);
});

test('content.css: smooth GPU animations, no hidden engagement panel frame destruction, and reduced-motion parity', () => {
  assert.equal(
    CONTENT_CSS.includes('ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"]'),
    false,
    'Hidden engagement panels must not use content-visibility: hidden (causes 100ms+ blank body flash on reopen)'
  );
  for (const needle of [
    'html[data-ytho-notrans="1"] :is(.ytp-chrome-bottom, .ytp-chrome-top)',
    'html[data-ytho-notrans="1"] .ytp-scrubber-button',
    'html[data-ytho-notrans="1"] .ytp-bezel',
    'html[data-ytho-notrans="1"] .ytp-settings-menu',
    'will-change: auto !important;',
    'html[data-ytho-notrans="1"] .ytp-popup-animating',
    '@keyframes ytho-panel-in',
    '@keyframes ytho-dialog-in',
    'transform: none;',
    '.ytp-scrubber-container, .ytp-play-progress',
    '.html5-video-container-transitioning',
    '.ytInlineExpanderViewModelBody',
    '.picker.modal-dialog',
    'ytd-rich-item-renderer[rich-grid-hover-highlight]',
    'ytd-menu-popup-renderer, yt-sheet-view-model, yt-contextual-sheet-layout',
  ]) {
    assert.ok(CONTENT_CSS.includes(needle), `Missing expected CSS animation rule: ${needle}`);
  }
  assert.match(
    CONTENT_CSS,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?ytd-engagement-panel-section-list-renderer\[visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"\][\s\S]*?animation:\s*none\s*!important;/
  );
  assert.match(
    CONTENT_CSS,
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.ytp-chrome-bottom[\s\S]*?transition-duration:\s*0s\s*!important;/
  );
});
