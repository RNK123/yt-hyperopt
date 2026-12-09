import test from 'node:test';
import assert from 'node:assert/strict';
import { installSpaHeapGuard } from '../src/core/spa-heap-guard.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';

test('spa-heap-guard triggers hard assign when threshold reached and no queue active', () => {
  const listeners = new Map();
  let assignedUrl = null;

  const win = {
    location: { href: 'https://www.youtube.com/watch?v=111', origin: 'https://www.youtube.com', pathname: '/watch', search: '?v=111', assign: (u) => { assignedUrl = u; } },
    addEventListener: () => {},
  };
  let domScanCount = 0;
  const doc = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    querySelector: () => null,
    getElementsByTagName: () => {
      domScanCount += 1;
      return { length: 500 };
    },
  };

  assert.equal(DEFAULT_CONFIG.spaNavResetThreshold, 75);
  assert.equal(DEFAULT_CONFIG.domNodeResetThreshold, 55000);
  assert.equal(DEFAULT_CONFIG.jsHeapResetMB, 1200);

  const stats = createStats();
  stats.spaNavCount = 12;
  const config = { ...DEFAULT_CONFIG, spaNavResetThreshold: 12 };
  const scheduledTimers = [];
  const natives = {
    setTimeout: (fn, delay) => {
      const id = scheduledTimers.length + 1;
      scheduledTimers.push({ id, fn, delay });
      return id;
    },
  };

  installSpaHeapGuard({ win, doc, config, stats, natives }, null);

  let prevented = false;
  const clickHandler = listeners.get('click');
  clickHandler({
    defaultPrevented: false,
    button: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    preventDefault: () => { prevented = true; },
    stopImmediatePropagation: () => {},
    target: {
      closest: () => ({
        href: 'https://www.youtube.com/watch?v=222',
        target: '',
        hasAttribute: () => false,
      }),
    },
  });

  assert.equal(prevented, true);
  assert.equal(assignedUrl, 'https://www.youtube.com/watch?v=222');
  assert.equal(stats.hardResetsTriggered, 1);

  // Same-video timestamp link and '#' must NOT trigger hard reload
  prevented = false;
  clickHandler({
    defaultPrevented: false,
    button: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    preventDefault: () => { prevented = true; },
    stopImmediatePropagation: () => {},
    target: {
      closest: () => ({
        href: 'https://www.youtube.com/watch?v=111&t=42s',
        target: '',
        hasAttribute: () => false,
        getAttribute: () => '/watch?v=111&t=42s',
      }),
    },
  });
  assert.equal(prevented, false);
  assert.equal(stats.hardResetsTriggered, 1);

  // Anchor-first order: clicking a non-link element must skip isThresholdReached() / getElementsByTagName('*')
  stats.spaNavCount = 0;
  domScanCount = 0;
  let closestCalled = false;
  clickHandler({
    defaultPrevented: false,
    button: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    target: { closest: () => { closestCalled = true; return null; } },
  });
  assert.equal(closestCalled, true);
  assert.equal(domScanCount, 0);

  // Clicking an anchor link when uncached schedules idle DOM sampling without blocking synchronously
  prevented = false;
  clickHandler({
    defaultPrevented: false,
    button: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    preventDefault: () => { prevented = true; },
    stopImmediatePropagation: () => {},
    target: {
      closest: () => ({
        href: 'https://www.youtube.com/watch?v=333',
        target: '',
        hasAttribute: () => false,
      }),
    },
  });
  assert.equal(domScanCount, 0);
  assert.equal(prevented, false);
  assert.equal(stats.hardResetsTriggered, 1);
  assert.ok(scheduledTimers.length > 0, 'should schedule deferred DOM sample');
  scheduledTimers[scheduledTimers.length - 1].fn();
  assert.equal(domScanCount, 1);
});
