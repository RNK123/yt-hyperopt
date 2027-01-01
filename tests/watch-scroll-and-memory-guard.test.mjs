import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  mrPruneActiveContainer,
  mrPruneActivePageDom,
  mrPruneHiddenPageDom,
} from '../src/core/memory-reclaimer/dom-pruner.js';
import { installMemoryReclaimer } from '../src/core/memory-reclaimer.js';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { trimWatchNextPayload, trimWatchNextObject, trimInitialDataObject } from '../src/core/payload-trimmer.js';
import { buildExperimentFlags } from '../src/core/ytcfg-patcher/flags.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

const CONTENT_CSS = fs.readFileSync(new URL('../extension/content.css', import.meta.url), 'utf8');

function makeDomItems(tag, count, { withCont = true, itemHeight = 140, startTop = 0 } = {}) {
  const kids = [];
  for (let i = 0; i < count; i++) {
    const top = startTop + i * itemHeight;
    const item = {
      tagName: tag,
      id: `${tag}-${i}`,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ top, bottom: top + itemHeight }),
      remove() {
        const idx = kids.indexOf(item);
        if (idx !== -1) kids.splice(idx, 1);
      },
    };
    kids.push(item);
  }
  if (withCont) {
    const contTop = startTop + count * itemHeight;
    const cont = {
      tagName: 'YTD-CONTINUATION-ITEM-RENDERER',
      getAttribute: () => null,
      getBoundingClientRect: () => ({ top: contTop, bottom: contTop + 40 }),
      remove() {
        const idx = kids.indexOf(cont);
        if (idx !== -1) kids.splice(idx, 1);
      },
    };
    kids.push(cont);
  }
  return kids;
}

test('watch scroll safety: active /watch never prunes #secondary or #comments and never mutates non-Polymer DOM', () => {
  const commentsKids = makeDomItems('YTD-COMMENT-THREAD-RENDERER', 40);
  const secKids = makeDomItems('YTD-COMPACT-VIDEO-RENDERER', 35);
  const hiddenSegs = makeDomItems('YTD-TRANSCRIPT-SEGMENT-RENDERER', 12, { withCont: false });

  let polymerSpliced = 0;
  const commentsIsr = {
    data: { contents: Array.from({ length: commentsKids.length }, (_, i) => ({ id: i })) },
    splice() { polymerSpliced += 1; },
    querySelector: (s) => (s === '#contents' ? { children: commentsKids } : null),
  };
  const secIsr = {
    data: { contents: Array.from({ length: secKids.length }, (_, i) => ({ id: i })) },
    splice() { polymerSpliced += 1; },
    querySelector: (s) => (s === '#contents' ? { children: secKids } : null),
  };
  const watchPage = {
    tagName: 'YTD-WATCH-FLEXY',
    querySelector(sel) {
      if (sel === 'ytd-comments ytd-item-section-renderer') return commentsIsr;
      if (sel === 'ytd-comments #contents') return { children: commentsKids };
      if (sel === '#secondary ytd-watch-next-secondary-results-renderer') {
        return { querySelector: (s) => (s === 'ytd-item-section-renderer' ? secIsr : null) };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('ENGAGEMENT_PANEL_VISIBILITY_HIDDEN')) {
        return [{ querySelector: (s) => (s.includes('#segments-container') ? { children: hiddenSegs } : null) }];
      }
      return [];
    },
  };

  const stats = createStats();
  mrPruneActivePageDom({ innerHeight: 900, scrollY: 0 }, {}, stats, watchPage, 0, true);
  mrPruneActivePageDom({ innerHeight: 900, scrollY: 2400 }, {}, stats, watchPage, 0, true);

  assert.equal(polymerSpliced, 0, 'Active /watch must never splice #comments or #secondary');
  assert.equal(commentsKids.length, 41);
  assert.equal(secKids.length, 36);
  assert.equal(hiddenSegs.length, 2, 'Collapsed hidden engagement panels are still safely pruned');
});

test('scroll safety: active Browse pruning is skipped when scrolled down, non-Polymer, or when smartSpaHeapReset is false', () => {
  const kids = makeDomItems('YTD-RICH-ITEM-RENDERER', 50, { itemHeight: 300, startTop: 0 });
  const rawOnlyEl = { querySelector: (s) => (s === '#contents' ? { children: kids } : null) };

  // 1. Non-Polymer active container is NEVER raw-deleted
  assert.equal(mrPruneActiveContainer({ innerHeight: 800, scrollY: 0 }, {}, createStats(), rawOnlyEl, { children: kids }, 20, 32), 0);
  assert.equal(kids.length, 51);

  // 2. Polymer container while scrolled down (scrollY > 120) only prunes far-below-viewport tail items (rect.top > vh*2.5)
  const polyEl = {
    data: { contents: Array.from({ length: kids.length }, (_, i) => ({ id: i })) },
    splice(path, start, count) {
      if (path === 'data.contents') {
        this.data.contents.splice(start, count);
        kids.splice(start, count);
      }
    },
    querySelector: (s) => (s === '#contents' ? { children: kids } : null),
  };
  const prunedScrolled = mrPruneActiveContainer({ innerHeight: 800, scrollY: 400 }, {}, createStats(), polyEl, { children: kids }, 20, 32);
  assert.ok(prunedScrolled > 0, 'Far-below-viewport tail items are safely pruned even when scrollY > 120');
  assert.ok(kids.length >= 21, 'Keep count and trailing continuation sentinel remain intact');
  assert.equal(kids[kids.length - 1].tagName, 'YTD-CONTINUATION-ITEM-RENDERER');

  // Re-populate for allowFeedTrim=false / scrollY=0 checks below
  const kids2 = makeDomItems('YTD-RICH-ITEM-RENDERER', 50, { itemHeight: 300, startTop: 0 });
  const polyEl2 = {
    data: { contents: Array.from({ length: kids2.length }, (_, i) => ({ id: i })) },
    splice(path, start, count) {
      if (path === 'data.contents') {
        this.data.contents.splice(start, count);
        kids2.splice(start, count);
      }
    },
    querySelector: (s) => (s === '#contents' ? { children: kids2 } : null),
  };

  // 3. allowFeedTrim = false (smartSpaHeapReset off) skips active feed pruning even at scrollY=0
  const browsePage = {
    tagName: 'YTD-BROWSE',
    querySelectorAll: (s) => (s === 'ytd-rich-grid-renderer' ? [polyEl2] : []),
    querySelector: (s) => (s === 'ytd-rich-grid-renderer' ? polyEl2 : null),
  };
  mrPruneActivePageDom({ innerHeight: 800, scrollY: 0 }, {}, createStats(), browsePage, 0, false);
  assert.equal(kids2.length, 51);

  // 4. allowFeedTrim = true at scrollY=0 safely splices far-below-fold tail via Polymer
  mrPruneActivePageDom({ innerHeight: 800, scrollY: 0 }, {}, createStats(), browsePage, 0, true);
  assert.ok(kids2.length < 51 && kids2.length >= 21);
  assert.equal(kids2[kids2.length - 1].tagName, 'YTD-CONTINUATION-ITEM-RENDERER');
});

test('reused ytd-watch-flexy[hidden] never raw-deletes DOM nodes behind Polymer back', () => {
  const rawSecKids = makeDomItems('YTD-COMPACT-VIDEO-RENDERER', 25);
  const rawCommentsKids = makeDomItems('YTD-COMMENT-THREAD-RENDERER', 25);
  const hiddenWatch = {
    tagName: 'YTD-WATCH-FLEXY',
    querySelector(sel) {
      if (sel === 'ytd-comments #contents') return { children: rawCommentsKids };
      if (sel === '#secondary ytd-watch-next-secondary-results-renderer') {
        return { querySelector: (s) => (s === '#items' ? { children: rawSecKids } : null) };
      }
      return null;
    },
    querySelectorAll: () => [],
  };

  mrPruneHiddenPageDom({}, createStats(), hiddenWatch);
  assert.equal(rawSecKids.length, 26, 'Raw DOM nodes in reused ytd-watch-flexy #secondary must not be deleted behind Polymer');
  assert.equal(rawCommentsKids.length, 26, 'Raw DOM nodes in reused ytd-watch-flexy #comments must not be deleted behind Polymer');
});

test('tab hide while scrolled down sets data-ytho-scrolled="1" and content.css avoids collapsing #below/#secondary or outer ytd-comments', () => {
  assert.equal(
    /ytd-comments#comments\s*\{[^}]*content-visibility:\s*auto/i.test(CONTENT_CSS),
    false,
    'Outer ytd-comments#comments must not use content-visibility: auto (fights scroll anchoring & comment loading)'
  );
  assert.ok(
    CONTENT_CSS.includes('html[data-ytho-hidden="1"][data-ytho-contain="1"]:not([data-ytho-scrolled="1"]) :is(ytd-watch-flexy :is(#below, #secondary)'),
    'Hidden-tab content-visibility: hidden must be gated by :not([data-ytho-scrolled="1"])'
  );

  const docListeners = new Map();
  const rootAttrs = new Map();
  const win = {
    scrollY: 1250,
    location: { pathname: '/watch', href: 'https://www.youtube.com/watch?v=abc' },
    addEventListener() {},
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  };
  const doc = {
    readyState: 'complete',
    hidden: false,
    documentElement: {
      setAttribute: (k, v) => rootAttrs.set(k, v),
      removeAttribute: (k) => rootAttrs.delete(k),
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const natives = { setTimeout: () => 1, clearTimeout() {} };
  installMemoryReclaimer({ win, doc, config: { ...DEFAULT_CONFIG }, stats: createStats(), natives });

  // Hide while scrolled down -> marks data-ytho-scrolled="1" so viewport never snaps to top
  doc.hidden = true;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  assert.equal(rootAttrs.get('data-ytho-hidden'), '1');
  assert.equal(rootAttrs.get('data-ytho-scrolled'), '1');

  // Return to tab -> clears both attributes
  doc.hidden = false;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  assert.equal(rootAttrs.has('data-ytho-hidden'), false);
  assert.equal(rootAttrs.has('data-ytho-scrolled'), false);

  // Hide at top of page -> omits data-ytho-scrolled so full hidden-tab RAM savings apply
  win.scrollY = 0;
  doc.hidden = true;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  assert.equal(rootAttrs.get('data-ytho-hidden'), '1');
  assert.equal(rootAttrs.has('data-ytho-scrolled'), false);
});

test('right-hand suggestions: preserves non-continuable lists, excludes chip headers from budget, keeps coldInitial at full budget, and leaves continuation headroom', () => {
  // 1. Flags: never force limit_results=true and always leave +2 headroom for continuationItemRenderer
  const flags = buildExperimentFlags({ ...DEFAULT_CONFIG, maxInitialSidebarItems: 10 });
  assert.equal(flags.web_watch_next_secondary_results_limit_results, false);
  assert.equal(flags.web_watch_next_secondary_results_initial_items_count, 12);

  // 2. Finite sidebar list WITHOUT continuationItemRenderer (e.g. chip-filtered suggestions): strips ads, NEVER drops organic videos
  const finitePayload = {
    contents: {
      twoColumnWatchNextResults: {
        secondaryResults: {
          secondaryResults: {
            results: [
              { relatedChipCloudRenderer: { chips: [] } },
              { adSlotRenderer: { id: 'ad1' } },
              ...Array.from({ length: 16 }, (_, i) => ({ compactVideoRenderer: { videoId: `f${i}` } })),
            ],
          },
        },
      },
    },
  };
  const cfg = { ...DEFAULT_CONFIG, maxInitialSidebarItems: 10 };
  const rawFinite = trimWatchNextPayload(JSON.stringify(finitePayload), cfg);
  const parsedFinite = JSON.parse(rawFinite.text).contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results;
  assert.equal(parsedFinite.length, 17, 'Zero-parse path must keep chip header + all 16 organic videos when no continuation exists');
  assert.equal(rawFinite.trimmedItems, 1, 'Only the promoted ad is stripped');

  const objFinite = structuredClone(finitePayload);
  const objRes = trimWatchNextObject(objFinite, cfg);
  const objFiniteResults = objFinite.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results;
  assert.equal(objFiniteResults.length, 17, 'Object path must match zero-parse path for finite lists');
  assert.equal(objRes.trimmedItems, 1);

  // 3. Continuable list WITH chip header: chip header does not steal a video slot, and coldInitial keeps full 10 videos + chip + continuation
  const contPayload = {
    contents: {
      twoColumnWatchNextResults: {
        secondaryResults: {
          secondaryResults: {
            results: [
              { relatedChipCloudRenderer: { chips: [] } },
              ...Array.from({ length: 18 }, (_, i) => ({ compactVideoRenderer: { videoId: `c${i}` } })),
              { continuationItemRenderer: { token: 'NEXT_PAGE' } },
            ],
          },
        },
      },
    },
  };
  const rawCont = JSON.parse(trimWatchNextPayload(JSON.stringify(contPayload), cfg).text)
    .contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results;
  assert.equal(rawCont.length, 12, '1 chip header + 10 videos + 1 continuation');
  assert.ok(rawCont[0].relatedChipCloudRenderer);
  assert.ok(rawCont[11].continuationItemRenderer);

  const coldObj = structuredClone(contPayload);
  trimInitialDataObject(coldObj, cfg);
  const coldResults = coldObj.contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results;
  assert.equal(coldResults.length, 12, 'coldInitial must keep full maxInitialSidebarItems (10) + chip + continuation');
  assert.ok(coldResults[11].continuationItemRenderer);
});

test('spa-heap-guard: validates URL & PiP/comment drafts before threshold checks, runs cooldown soft reclaim, and respects smartSpaHeapReset=false', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  let assignedUrl = null;
  let softReclaimCalls = 0;
  let beforeResetCalls = 0;
  let domCount = 50_000;
  let domReads = 0;

  const win = {
    location: {
      href: 'https://www.youtube.com/watch?v=vid1',
      origin: 'https://www.youtube.com',
      pathname: '/watch',
      search: '?v=vid1',
      assign: (u) => { assignedUrl = u; },
    },
    performance: { memory: { usedJSHeapSize: 100 * 1048576 } },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };
  let pipActive = false;
  let draftText = '';
  const doc = {
    readyState: 'complete',
    get pictureInPictureElement() { return pipActive ? {} : null; },
    activeElement: null,
    addEventListener(type, fn) { docListeners.set(type, fn); },
    querySelector(sel) {
      if (sel === 'ytd-comments #contenteditable-root' && draftText) return { textContent: draftText };
      return null;
    },
    getElementsByTagName() {
      domReads += 1;
      return { length: domCount };
    },
  };

  const timers = [];
  const natives = {
    setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout: (id) => { const t = timers.find((x) => x.id === id); if (t) t.cleared = true; },
    requestIdleCallback: (fn) => { const id = timers.length + 1; timers.push({ id, fn, ms: 0, cleared: false }); return id; },
    cancelIdleCallback: () => {},
  };

  const config = { ...DEFAULT_CONFIG, smartSpaHeapReset: true, domNodeResetThreshold: 38000, spaNavResetThreshold: 55 };
  const stats = createStats();
  const reclaimer = {
    onNavigate() {
      softReclaimCalls += 1;
    },
  };
  const ctx = {
    win,
    doc,
    config,
    stats,
    natives,
    onBeforeReset() {
      beforeResetCalls += 1;
    },
  };

  installSpaHeapGuard(ctx, reclaimer);
  // Flush initial idle DOM sample -> caches 50,000 (> 38,000)
  for (const t of timers.splice(0)) if (!t.cleared) t.fn();
  assert.equal(domReads, 1);

  const click = (href, rawAttr = href) => {
    let prevented = false;
    docListeners.get('click')({
      defaultPrevented: false,
      isTrusted: true,
      button: 0,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      preventDefault: () => { prevented = true; },
      stopImmediatePropagation: () => {},
      target: {
        closest: () => ({
          href,
          target: '',
          hasAttribute: () => false,
          getAttribute: () => rawAttr,
        }),
      },
    });
    return prevented;
  };

  // 1. Same-video timestamp link must NOT trigger soft reclaim or DOM scan
  assert.equal(click('https://www.youtube.com/watch?v=vid1&t=90s', '/watch?v=vid1&t=90s'), false);
  assert.equal(softReclaimCalls, 0);
  assert.equal(domReads, 1);

  // 2. Active Picture-in-Picture blocks hard reload without running threshold work
  pipActive = true;
  assert.equal(click('https://www.youtube.com/watch?v=vid2', '/watch?v=vid2'), false);
  assert.equal(softReclaimCalls, 0);
  assert.equal(assignedUrl, null);
  pipActive = false;

  // 3. Unsaved comment draft blocks hard reload
  draftText = 'Super video!';
  assert.equal(click('https://www.youtube.com/watch?v=vid2', '/watch?v=vid2'), false);
  assert.equal(softReclaimCalls, 0);
  assert.equal(assignedUrl, null);
  draftText = '';

  // 4. smartSpaHeapReset=false disables hard resets completely
  config.smartSpaHeapReset = false;
  assert.equal(click('https://www.youtube.com/watch?v=vid2', '/watch?v=vid2'), false);
  assert.equal(assignedUrl, null);
  config.smartSpaHeapReset = true;

  // 5. Real navigable click with high cached DOM NEVER runs synchronous soft reclaim or DOM scan (eliminates INP click stall)
  reclaimer.onNavigate = () => {
    softReclaimCalls += 1;
    domCount = 12_000;
  };
  assert.equal(click('https://www.youtube.com/watch?v=vid2', '/watch?v=vid2'), true);
  assert.equal(softReclaimCalls, 0, 'click handler must never run synchronous soft reclaim');
  assert.equal(beforeResetCalls, 0, 'click handler must never run synchronous onBeforeReset');
  assert.equal(domReads, 1, 'click handler must never run synchronous getElementsByTagName(*)');
  assert.equal(assignedUrl, 'https://www.youtube.com/watch?v=vid2');
});
