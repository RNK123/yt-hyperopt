import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

import { DEFAULT_CONFIG, CURRENT_CONFIG_VERSION } from '../src/core/config.js';
import { createStats } from '../src/core/stats.js';
import { installSponsorBlock, computeHashPrefix } from '../src/core/sponsorblock.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONTENT_CSS = fs.readFileSync(path.join(ROOT, 'extension/content.css'), 'utf8');
const DNR_RULES = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/dnr-telemetry.json'), 'utf8'));
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8'));
const BG_SRC =
  fs.readFileSync(path.join(ROOT, 'src/background/caches.js'), 'utf8') +
  '\n' +
  fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
const BRIDGE_SRC = fs.readFileSync(path.join(ROOT, 'extension/bridge.js'), 'utf8');
const LIVE_CHAT_SRC = fs.readFileSync(path.join(ROOT, 'extension/live-chat.js'), 'utf8');
const CONFIG_SHARED_PATH = path.join(ROOT, 'dist/firefox-extension/config-shared.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
};

function domainMatches(host, domain) {
  const h = String(host || '').toLowerCase();
  const d = String(domain || '').toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

function matchesUrlFilter(urlStr, filter) {
  if (filter.startsWith('||')) {
    const rest = filter.slice(2);
    const sepIdx = rest.search(/[\/^]/);
    const domain = sepIdx === -1 ? rest : rest.slice(0, sepIdx);
    const tail = sepIdx === -1 ? '' : rest.slice(sepIdx);
    const pathPrefix = tail.startsWith('^') ? tail.slice(1) : tail;
    const u = new URL(urlStr);
    if (!domainMatches(u.hostname, domain)) return false;
    if (!pathPrefix) return true;
    return `${u.pathname}${u.search}`.startsWith(pathPrefix);
  }
  return urlStr.includes(filter);
}

function matchesDnrRule(rule, urlStr, initiatorDomain = 'www.youtube.com', resourceType = 'xmlhttprequest') {
  const cond = rule.condition || {};
  const u = new URL(urlStr);

  if (Array.isArray(cond.resourceTypes) && !cond.resourceTypes.includes(resourceType)) {
    return false;
  }
  if (Array.isArray(cond.initiatorDomains)) {
    if (!cond.initiatorDomains.some((d) => domainMatches(initiatorDomain, d))) {
      return false;
    }
  }
  if (Array.isArray(cond.excludedRequestDomains)) {
    if (cond.excludedRequestDomains.some((d) => domainMatches(u.hostname, d))) {
      return false;
    }
  }
  if (typeof cond.urlFilter === 'string') {
    return matchesUrlFilter(urlStr, cond.urlFilter);
  }
  if (typeof cond.regexFilter === 'string') {
    return new RegExp(cond.regexFilter).test(urlStr);
  }
  return false;
}

function isBlockedByDnr(urlStr, initiatorDomain = 'www.youtube.com', resourceType = 'xmlhttprequest') {
  return DNR_RULES.some(
    (rule) => rule.action?.type === 'block' && matchesDnrRule(rule, urlStr, initiatorDomain, resourceType)
  );
}

test('MV3 content.css & manifest: FlashBang + 5 data-ytho-* blocks present, no #anchored-panel/#experiment-overlay hiding', () => {
  // FlashBang block
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"] #movie_player video'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"] #shorts-player video'));
  assert.ok(CONTENT_CSS.includes('filter: var(--ytho-fb-filter, brightness(var(--ytho-fb-bright, 0.55))) !important;'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-fb="1"][dark]'));

  // All 5 memory-reclaimer data-ytho-* blocks
  assert.ok(CONTENT_CSS.includes('html[data-ytho-contain="1"] ytd-rich-item-renderer:nth-child(n+7)'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-instant="1"] ytd-watch-metadata'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-notrans="1"] .ytp-scrubber-button'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-noblur="1"] ytd-masthead #background'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-noambient="1"] #cinematics'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-noambient="1"] #shorts-cinematic-container'));
  assert.ok(CONTENT_CSS.includes('html[data-ytho-noambient="1"] #cinematic-shorts-scrim'));

  // Must NEVER hide YouTube comments/panels/overlays
  assert.equal(/#anchored-panel[^{]*\{[^}]*(?:display\s*:\s*none|content-visibility\s*:\s*hidden)/i.test(CONTENT_CSS), false);
  assert.equal(CONTENT_CSS.includes('#experiment-overlay'), false);

  // Manifest wiring for CSS-only content script, core.js all_frames:false, and live-chat.js
  const cssEntry = MANIFEST.content_scripts.find((cs) => Array.isArray(cs.css) && cs.css.includes('content.css'));
  assert.ok(cssEntry, 'Missing content.css content_scripts entry');
  assert.equal(cssEntry.run_at, 'document_start');
  assert.equal(cssEntry.all_frames, false);
  assert.equal(cssEntry.world, undefined, 'CSS-only content script must not specify world');

  const liveChatCssEntry = MANIFEST.content_scripts.find((cs) => Array.isArray(cs.css) && cs.css.includes('live-chat.css'));
  assert.ok(liveChatCssEntry, 'Missing live-chat.css content_scripts entry');
  assert.equal(liveChatCssEntry.run_at, 'document_start');
  assert.equal(liveChatCssEntry.all_frames, true);
  assert.equal(liveChatCssEntry.world, undefined, 'CSS-only content script must not specify world');

  const coreEntry = MANIFEST.content_scripts.find((cs) => Array.isArray(cs.js) && cs.js.includes('core.js'));
  assert.ok(coreEntry);
  assert.equal(coreEntry.world, 'MAIN');
  assert.equal(coreEntry.all_frames, false);
  assert.equal(coreEntry.run_at, 'document_start');

  const coreDeferredEntry = MANIFEST.content_scripts.find((cs) => Array.isArray(cs.js) && cs.js.includes('core-deferred.js'));
  assert.ok(coreDeferredEntry, 'Missing core-deferred.js content_scripts entry');
  assert.equal(coreDeferredEntry.world, 'MAIN');
  assert.equal(coreDeferredEntry.all_frames, false);
  assert.equal(coreDeferredEntry.run_at, 'document_idle');

  const chatEntry = MANIFEST.content_scripts.find((cs) => Array.isArray(cs.js) && cs.js.includes('live-chat.js'));
  assert.ok(chatEntry);
  assert.equal(chatEntry.world, 'ISOLATED');
  assert.equal(chatEntry.all_frames, true);
  assert.equal(chatEntry.run_at, 'document_idle');
});

test('MV3 dnr-telemetry.json: valid 31-rule schema, blocks EMPTY_204_PATHS, play.google.com/log & 3p ad scripts/frames, never blocks /generate_204, PRESERVE_PATHS, googlevideo, or youtubei log_event', () => {
  assert.ok(Array.isArray(DNR_RULES));
  assert.equal(DNR_RULES.length, 31);

  const ids = new Set();
  for (const rule of DNR_RULES) {
    assert.equal(Number.isInteger(rule.id) && rule.id >= 1, true);
    assert.equal(ids.has(rule.id), false, `Duplicate DNR rule id ${rule.id}`);
    ids.add(rule.id);
    assert.equal(rule.priority, 1);
    assert.deepEqual(rule.action, { type: 'block' });
    if (rule.id === 30) {
      assert.deepEqual(rule.condition.initiatorDomains, ['youtube.com', 'www.youtube.com', 'm.youtube.com']);
    } else {
      assert.deepEqual(rule.condition.initiatorDomains, ['www.youtube.com', 'm.youtube.com']);
    }
    assert.ok(rule.condition.excludedRequestDomains.includes('googlevideo.com'));
    assert.ok(rule.condition.excludedRequestDomains.includes('c.youtube.com'));
    if ((rule.id >= 14 && rule.id <= 18) || (rule.id >= 25 && rule.id <= 28)) {
      assert.deepEqual(rule.condition.resourceTypes, [
        'script',
        'sub_frame',
        'xmlhttprequest',
        'ping',
        'image',
        'other',
      ]);
    } else {
      assert.deepEqual(rule.condition.resourceTypes, ['xmlhttprequest', 'ping', 'image', 'other']);
    }
    assert.equal(
      Boolean(rule.condition.urlFilter) !== Boolean(rule.condition.regexFilter),
      true,
      `Rule ${rule.id} must have exactly one of urlFilter or regexFilter`
    );
    if (rule.condition.regexFilter) {
      assert.doesNotThrow(() => new RegExp(rule.condition.regexFilter));
    }
  }

  // All 13 EMPTY_204_PATHS (excluding /generate_204) + rules 19-21 ad endpoints must be blocked on YouTube initiators
  const mustBlockUrls = [
    'https://www.youtube.com/api/stats/qoe?event=streamingstats',
    'https://www.youtube.com/api/stats/delayplay?docid=abc',
    'https://www.youtube.com/api/stats/ads?ad_id=1',
    'https://www.youtube.com/ptracking?video_id=abc',
    'https://www.youtube.com/pagead/interaction/?ai=123',
    'https://googleads.g.doubleclick.net/pagead/adview?ai=123',
    'https://www.youtube.com/pagead/gen_204?id=x',
    'https://www.google.com/pagead/1p-user-list/12345/?random=1',
    'https://www.youtube.com/pagead/lvz?x=1',
    'https://www.youtube.com/pcs/activeview?xai=1',
    'https://pagead2.googlesyndication.com/pcs/activeview?xai=1',
    'https://www.youtube.com/csi_204?s=youtube',
    'https://www.youtube.com/error_204?t=jserror',
    'https://www.youtube.com/pagead/paralleladview?ai=123',
    'https://www.youtube.com/pagead/viewthroughconversion/123/',
    'https://www.youtube.com/pagead/conversion/123/',
    'https://play.google.com/log?format=json',
  ];
  for (const url of mustBlockUrls) {
    assert.equal(isBlockedByDnr(url, 'www.youtube.com', 'xmlhttprequest'), true, `Expected DNR to block ${url}`);
  }
  assert.equal(isBlockedByDnr('https://m.youtube.com/api/stats/qoe?v=1', 'm.youtube.com', 'ping'), true);
  // Rules 14-18 also block script & sub_frame for third-party ad domains
  for (const adUrl of [
    'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
    'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
    'https://www.googleadservices.com/pagead/conversion.js',
    'https://imasdk.googleapis.com/js/sdkloader/ima3.js',
    'https://s0.2mdn.net/instream/html5/ima3.js',
  ]) {
    assert.equal(isBlockedByDnr(adUrl, 'www.youtube.com', 'script'), true, `Expected DNR to block script ${adUrl}`);
    assert.equal(isBlockedByDnr(adUrl, 'www.youtube.com', 'sub_frame'), true, `Expected DNR to block sub_frame ${adUrl}`);
  }

  // Never block /generate_204, PRESERVE_PATHS, googlevideo.com, c.youtube.com, or JSON_200_PATHS
  const mustNeverBlockUrls = [
    // Offline probe /generate_204
    'https://www.youtube.com/generate_204',
    'https://m.youtube.com/generate_204?conn=1',
    // PRESERVE_PATHS
    'https://www.youtube.com/api/timedtext?v=abc&lang=fr',
    'https://www.youtube.com/api/stats/watchtime?docid=abc',
    'https://www.youtube.com/api/stats/playback?docid=abc',
    'https://www.youtube.com/api/jnn/v1/Create',
    'https://www.youtube.com/api/drm/license',
    'https://www.youtube.com/youtubei/v1/att/get',
    'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    'https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false',
    'https://www.youtube.com/youtubei/v1/reel/reel_item_watch',
    'https://www.youtube.com/youtubei/v1/next',
    'https://www.youtube.com/youtubei/v1/browse',
    'https://www.youtube.com/youtubei/v1/search',
    'https://www.youtube.com/youtubei/v1/feedback',
    'https://www.youtube.com/youtubei/v1/comment/create_comment',
    'https://www.youtube.com/youtubei/v1/live_chat/get_live_chat',
    // Media CDNs (even with telemetry-like paths!)
    'https://rr1---sn-4g5e6nze.googlevideo.com/videoplayback?id=1',
    'https://rr1---sn-4g5e6nze.googlevideo.com/error_204?cpn=1',
    'https://rr1---sn-4g5e6nze.googlevideo.com/pcs/activeview?cpn=1',
    'https://r2---sn-test.c.youtube.com/videoplayback?id=1',
    // JSON_200_PATHS (must be handled in-page with HTTP 200 {}, never hard-blocked by DNR!)
    'https://www.youtube.com/youtubei/v1/log_event?alt=json',
    'https://www.youtube.com/youtubei/v1/log_interaction?alt=json',
    'https://www.youtube.com/youtubei/v1/pcs/activeview?alt=json',
    'https://www.youtube.com/youtubei/v1/error_204?alt=json',
    // Preserved pagead identity endpoint
    'https://www.youtube.com/pagead/id',
  ];
  for (const url of mustNeverBlockUrls) {
    assert.equal(isBlockedByDnr(url, 'www.youtube.com', 'xmlhttprequest'), false, `DNR must NEVER block ${url}`);
    assert.equal(isBlockedByDnr(url, 'm.youtube.com', 'ping'), false, `DNR must NEVER block ${url} (m.youtube.com)`);
  }
  assert.equal(isBlockedByDnr('https://m.youtube.com/api/stats/atr?docid=abc', 'www.youtube.com', 'xmlhttprequest'), false);

  // Never block third-party sites or main_frame/script/media resource types
  assert.equal(isBlockedByDnr('https://www.youtube.com/api/stats/qoe', 'example.com', 'xmlhttprequest'), false);
  assert.equal(isBlockedByDnr('https://www.youtube.com/api/stats/qoe', 'www.youtube.com', 'main_frame'), false);
  assert.equal(isBlockedByDnr('https://www.youtube.com/api/stats/qoe', 'www.youtube.com', 'script'), false);
});

function createBackgroundHarness({
  initialLocal = null,
  initialSession = {},
  tabsList = [],
  activeTabs = [],
  fetchImpl = null,
  loadConfigShared = true,
} = {}) {
  const localStore = initialLocal ? { ytHyperOptConfig: { ...initialLocal } } : {};
  const sessionStore = { ...initialSession };
  const localWrites = [];
  const alarmsMap = new Map();
  const dnrCalls = [];
  const badgeTextCalls = [];
  const badgeBgCalls = [];
  const badgeColorCalls = [];
  const discardedTabs = [];
  const sentTabMessages = [];

  const listeners = {
    onInstalled: [],
    onStartup: [],
    onStorageChanged: [],
    onMessage: [],
    onCommand: [],
    onAlarm: [],
    onTabActivated: [],
    onTabUpdated: [],
    onTabRemoved: [],
  };

  let tabsQueryResult = tabsList;
  let activeTabsResult = activeTabs;

  const browserApi = {
    storage: {
      local: {
        get: async (key) => {
          if (typeof key === 'string') return key in localStore ? { [key]: structuredClone(localStore[key]) } : {};
          return structuredClone(localStore);
        },
        set: async (obj) => {
          Object.assign(localStore, structuredClone(obj));
          localWrites.push(structuredClone(obj));
        },
      },
      session: {
        get: async (key) => {
          if (typeof key === 'string') return key in sessionStore ? { [key]: structuredClone(sessionStore[key]) } : {};
          return structuredClone(sessionStore);
        },
        set: async (obj) => {
          Object.assign(sessionStore, structuredClone(obj));
        },
      },
      onChanged: {
        addListener: (fn) => listeners.onStorageChanged.push(fn),
      },
    },
    alarms: {
      get: async (name) => alarmsMap.get(name) || null,
      create: (name, info) => {
        alarmsMap.set(name, { name, ...info });
      },
      clear: async (name) => alarmsMap.delete(name),
      onAlarm: { addListener: (fn) => listeners.onAlarm.push(fn) },
    },
    declarativeNetRequest: {
      updateEnabledRulesets: async (opts) => {
        dnrCalls.push(opts);
      },
    },
    action: {
      setBadgeText: async (opts) => badgeTextCalls.push(opts),
      setBadgeBackgroundColor: async (opts) => badgeBgCalls.push(opts),
      setBadgeTextColor: async (opts) => badgeColorCalls.push(opts),
    },
    commands: {
      onCommand: { addListener: (fn) => listeners.onCommand.push(fn) },
    },
    runtime: {
      onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
      onStartup: { addListener: (fn) => listeners.onStartup.push(fn) },
      onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
    },
    tabs: {
      query: async (q) => {
        if (q && q.active && q.currentWindow) return activeTabsResult;
        return tabsQueryResult;
      },
      discard: async (id) => {
        discardedTabs.push(id);
      },
      sendMessage: async (tabId, msg) => {
        sentTabMessages.push({ tabId, msg });
        return { ok: true };
      },
      onActivated: { addListener: (fn) => listeners.onTabActivated.push(fn) },
      onUpdated: { addListener: (fn) => listeners.onTabUpdated.push(fn) },
      onRemoved: { addListener: (fn) => listeners.onTabRemoved.push(fn) },
    },
  };

  const ctxObj = {
    URL,
    TextEncoder,
    crypto: webcrypto,
    fetch: fetchImpl || (async () => ({ ok: false, status: 500 })),
    browser: browserApi,
    console,
    importScripts: (file) => {
      if (loadConfigShared && file === 'config-shared.js' && fs.existsSync(CONFIG_SHARED_PATH)) {
        vm.runInContext(fs.readFileSync(CONFIG_SHARED_PATH, 'utf8'), vmCtx);
      }
    },
  };
  ctxObj.globalThis = ctxObj;
  const vmCtx = vm.createContext(ctxObj);
  vm.runInContext(BG_SRC, vmCtx);

  return {
    localStore,
    sessionStore,
    localWrites,
    alarmsMap,
    dnrCalls,
    badgeTextCalls,
    badgeBgCalls,
    badgeColorCalls,
    discardedTabs,
    sentTabMessages,
    listeners,
    setTabsList: (list) => { tabsQueryResult = list; },
    setActiveTabs: (list) => { activeTabsResult = list; },
    sendRuntimeMessage(msg) {
      return new Promise((resolve) => {
        let handled = false;
        for (const fn of listeners.onMessage) {
          const ret = fn(msg, {}, (res) => resolve(res));
          if (ret === true) handled = true;
        }
        if (!handled) resolve(undefined);
      });
    },
  };
}

test('MV3 background.js: config migration, on-demand alarm, badge OFF, DNR toggle, commands, and tab activity tracking', async () => {
  // 1. Legacy v6 config migration runs once on boot + alarm NOT created when autoDiscardBackgroundTabs is false
  const bg = createBackgroundHarness({
    initialLocal: {
      configVersion: 6,
      enabled: true,
      silenceTelemetry: true,
      autoDiscardBackgroundTabs: false,
      spaNavResetThreshold: 10,
      domNodeResetThreshold: 12000,
      speculativePrefetch: true,
      flashbangBrightness: 42,
    },
  });
  await flushMicrotasks();

  assert.equal(bg.localWrites.length, 1);
  assert.equal(bg.localStore.ytHyperOptConfig.configVersion, CURRENT_CONFIG_VERSION);
  assert.equal(bg.localStore.ytHyperOptConfig.spaNavResetThreshold, 55);
  assert.equal(bg.localStore.ytHyperOptConfig.domNodeResetThreshold, 38000);
  assert.equal('speculativePrefetch' in bg.localStore.ytHyperOptConfig, false);
  assert.equal(bg.localStore.ytHyperOptConfig.flashbangBrightness, 42);
  assert.equal(bg.alarmsMap.size, 0, 'Alarm must NOT be created when autoDiscardBackgroundTabs is false');
  assert.deepEqual([...bg.dnrCalls.at(-1).enableRulesetIds], ['telemetry_rules']);
  assert.equal(bg.badgeTextCalls.at(-1).text, '');

  // Second onStartup does NOT rewrite already-migrated config
  bg.listeners.onStartup.forEach((fn) => fn());
  await flushMicrotasks();
  assert.equal(bg.localWrites.length, 1);

  // 2. Enabling autoDiscardBackgroundTabs creates alarm; disabling enabled clears alarm, disables DNR, and shows OFF badge
  bg.localStore.ytHyperOptConfig = { ...bg.localStore.ytHyperOptConfig, autoDiscardBackgroundTabs: true, autoDiscardMinutes: 15 };
  bg.listeners.onStorageChanged.forEach((fn) =>
    fn({ ytHyperOptConfig: { newValue: bg.localStore.ytHyperOptConfig } }, 'local')
  );
  await flushMicrotasks();
  assert.equal(bg.alarmsMap.has('yt-hyperopt-discard-check'), true);

  // Disabling silenceTelemetry disables DNR ruleset
  bg.localStore.ytHyperOptConfig = { ...bg.localStore.ytHyperOptConfig, silenceTelemetry: false };
  bg.listeners.onStorageChanged.forEach((fn) =>
    fn({ ytHyperOptConfig: { newValue: bg.localStore.ytHyperOptConfig } }, 'local')
  );
  await flushMicrotasks();
  assert.deepEqual([...bg.dnrCalls.at(-1).disableRulesetIds], ['telemetry_rules']);

  // Re-enable silenceTelemetry, then toggle-enabled command turns extension OFF -> badge OFF, DNR disabled, alarm cleared
  bg.localStore.ytHyperOptConfig = { ...bg.localStore.ytHyperOptConfig, silenceTelemetry: true };
  await Promise.all(bg.listeners.onCommand.map((fn) => fn('toggle-enabled')));
  await flushMicrotasks();
  assert.equal(bg.localStore.ytHyperOptConfig.enabled, false);
  assert.equal(bg.badgeTextCalls.at(-1).text, 'OFF');
  assert.equal(bg.badgeBgCalls.at(-1).color, '#ef4444');
  assert.equal(bg.badgeColorCalls.at(-1).color, '#ffffff');
  assert.deepEqual([...bg.dnrCalls.at(-1).disableRulesetIds], ['telemetry_rules']);
  assert.equal(bg.alarmsMap.has('yt-hyperopt-discard-check'), false);

  // toggle-enabled again restores ON state, clears badge, re-enables DNR & alarm
  await Promise.all(bg.listeners.onCommand.map((fn) => fn('toggle-enabled')));
  await flushMicrotasks();
  assert.equal(bg.localStore.ytHyperOptConfig.enabled, true);
  assert.equal(bg.badgeTextCalls.at(-1).text, '');
  assert.deepEqual([...bg.dnrCalls.at(-1).enableRulesetIds], ['telemetry_rules']);
  assert.equal(bg.alarmsMap.has('yt-hyperopt-discard-check'), true);

  // toggle-flashbang flips flashbangDefender
  const prevFb = bg.localStore.ytHyperOptConfig.flashbangDefender;
  await Promise.all(bg.listeners.onCommand.map((fn) => fn('toggle-flashbang')));
  await flushMicrotasks();
  assert.equal(bg.localStore.ytHyperOptConfig.flashbangDefender, !prevFb);

  // purge-ram sends PURGE_NOW only to active YouTube tab
  bg.setActiveTabs([{ id: 77, url: 'https://www.youtube.com/watch?v=abc' }]);
  await Promise.all(bg.listeners.onCommand.map((fn) => fn('purge-ram')));
  assert.equal(bg.sentTabMessages.length, 1);
  assert.equal(bg.sentTabMessages[0].tabId, 77);
  assert.equal(bg.sentTabMessages[0].msg.type, 'PURGE_NOW');

  bg.setActiveTabs([{ id: 88, url: 'https://example.com/' }]);
  await Promise.all(bg.listeners.onCommand.map((fn) => fn('purge-ram')));
  assert.equal(bg.sentTabMessages.length, 1, 'purge-ram must ignore non-YouTube tabs');

  // 3. Tab activity tracking + autoDiscardable !== false guard during alarm tick
  const oldTs = Date.now() - 40 * 60_000;
  // Tab 10 just stopped being audible -> tracked activity is NOW, so even with old lastAccessed it must NOT be discarded
  bg.listeners.onTabUpdated.forEach((fn) => fn(10, { audible: false }, { id: 10, active: false }));
  // Tab 11 was activated and switched away from -> tracked activity is NOW
  bg.listeners.onTabActivated.forEach((fn) => fn({ tabId: 11, windowId: 1 }));
  bg.listeners.onTabActivated.forEach((fn) => fn({ tabId: 12, windowId: 1 }));
  await flushMicrotasks();
  assert.ok(bg.sessionStore.ytHyperOptTabActivity['10'] > oldTs);
  assert.ok(bg.sessionStore.ytHyperOptTabActivity['11'] > oldTs);
  assert.ok(bg.sessionStore.ytHyperOptTabActivity['12'] > oldTs);

  // Tab 15 is removed -> cleaned from session activity map
  bg.listeners.onTabUpdated.forEach((fn) => fn(15, { audible: true }, { id: 15, active: false }));
  await flushMicrotasks();
  assert.ok('15' in bg.sessionStore.ytHyperOptTabActivity);
  bg.listeners.onTabRemoved.forEach((fn) => fn(15));
  await flushMicrotasks();
  assert.equal('15' in bg.sessionStore.ytHyperOptTabActivity, false);

  bg.setTabsList([
    { id: 10, active: false, audible: false, pinned: false, discarded: false, autoDiscardable: true, lastAccessed: oldTs }, // recently audible -> keep
    { id: 11, active: false, audible: false, pinned: false, discarded: false, autoDiscardable: true, lastAccessed: oldTs }, // recently active -> keep
    { id: 20, active: false, audible: false, pinned: false, discarded: false, autoDiscardable: false, lastAccessed: oldTs }, // autoDiscardable=false -> keep
    { id: 21, active: false, audible: false, pinned: true, discarded: false, autoDiscardable: true, lastAccessed: oldTs }, // pinned -> keep
    { id: 22, active: false, audible: true, pinned: false, discarded: false, autoDiscardable: true, lastAccessed: oldTs }, // audible -> keep
    { id: 23, active: false, audible: false, pinned: false, discarded: false, autoDiscardable: true, lastAccessed: oldTs }, // truly idle -> DISCARD
  ]);
  await Promise.all(bg.listeners.onAlarm.map((fn) => fn({ name: 'yt-hyperopt-discard-check' })));
  assert.deepEqual(bg.discardedTabs, [23]);
});

test('MV3 background.js: SponsorBlock proxy SHA-256 prefix, inFlight dedup, L1 & L2 storage.session cache, and 404 caching', async () => {
  const videoId = 'dQw4w9WgXcQ';
  const expectedPrefix = await computeHashPrefix(videoId, webcrypto.subtle);
  const fetchCalls = [];
  let releaseFirstFetch = null;

  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, init });
    if (url.includes(`/${expectedPrefix}?`)) {
      await new Promise((r) => { releaseFirstFetch = r; });
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            videoID: videoId,
            segments: [
              { UUID: 'u1', category: 'sponsor', actionType: 'skip', segment: [10, 25] },
              { UUID: 'u2', category: 'sponsor', actionType: 'mute', segment: [30, 40] }, // filtered out
              { UUID: 'u3', category: 'sponsor', actionType: 'skip', segment: [50, 50.1] }, // too short, filtered out
            ],
          },
        ],
      };
    }
    return { ok: false, status: 404, json: async () => [] };
  };

  const bg1 = createBackgroundHarness({
    initialLocal: { configVersion: CURRENT_CONFIG_VERSION, enabled: true },
    fetchImpl,
  });
  await flushMicrotasks();

  // Concurrent requests for same video (even with unsorted duplicate categories) deduplicate via inFlight
  const p1 = bg1.sendRuntimeMessage({ type: 'SB_FETCH_SEGMENTS', videoId, categories: ['intro', 'sponsor'] });
  const p2 = bg1.sendRuntimeMessage({ type: 'SB_FETCH_SEGMENTS', videoId, categories: ['sponsor', 'intro', 'sponsor'] });
  await wait(20);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].init.credentials, 'omit');
  assert.ok(fetchCalls[0].url.startsWith(`https://sponsor.ajay.app/api/skipSegments/${expectedPrefix}?`));

  releaseFirstFetch();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r1.segments.length, 1);
  assert.equal(r1.segments[0].UUID, 'u1');
  assert.equal(r2.ok, true);
  assert.equal(r2.segments.length, 1);

  // L1 cache hit -> zero additional network fetches
  const r3 = await bg1.sendRuntimeMessage({ type: 'SB_FETCH_SEGMENTS', videoId, categories: ['sponsor', 'intro'] });
  assert.equal(r3.ok, true);
  assert.equal(r3.segments[0].UUID, 'u1');
  assert.equal(fetchCalls.length, 1);

  // L2 storage.session cache hit across a fresh Service Worker wake-up -> zero network fetches!
  const bg2 = createBackgroundHarness({
    initialLocal: { configVersion: CURRENT_CONFIG_VERSION, enabled: true },
    initialSession: bg1.sessionStore,
    fetchImpl,
  });
  await flushMicrotasks();
  const r4 = await bg2.sendRuntimeMessage({ type: 'SB_FETCH_SEGMENTS', videoId, categories: ['intro', 'sponsor'] });
  assert.equal(r4.ok, true);
  assert.equal(r4.segments.length, 1);
  assert.equal(r4.segments[0].UUID, 'u1');
  assert.equal(fetchCalls.length, 1, 'Fresh SW must serve from L2 storage.session cache without refetching');

  // 404 response cached cleanly as { ok: true, segments: [] }
  const r404a = await bg2.sendRuntimeMessage({ type: 'SB_FETCH_SEGMENTS', videoId: 'noSegments1', categories: ['sponsor'] });
  assert.equal(r404a.ok, true);
  assert.deepEqual([...r404a.segments], []);
  assert.equal(fetchCalls.length, 2);

  const r404b = await bg2.sendRuntimeMessage({ type: 'SB_FETCH_SEGMENTS', videoId: 'noSegments1', categories: ['sponsor'] });
  assert.equal(r404b.ok, true);
  assert.equal(fetchCalls.length, 2, '404 result must be cached');
});

test('MV3 bridge.js: yt-hyperopt:ready handshake, storage.onChanged cross-tab sync, partial merge, and synchronous sb-ack/sb-res proxy', async () => {
  const readyAttr = null;
  let storedConfig = { configVersion: 10, enabled: true, codecPolicy: 'auto', flashbangBrightness: 55 };
  const storageWrites = [];
  const dispatchedToMain = [];
  const sbEvents = [];
  const winListeners = new Map();
  let storageOnChangedCb = null;
  let sbSendMessageImpl = async (msg) => ({
    ok: true,
    segments: [{ UUID: 'seg1', category: 'sponsor', segment: [5, 15] }],
    echo: msg,
  });

  const addWinListener = (type, fn, opts) => {
    if (!winListeners.has(type)) winListeners.set(type, new Set());
    const wrapped = opts?.once
      ? (ev) => {
          winListeners.get(type)?.delete(wrapped);
          fn(ev);
        }
      : fn;
    winListeners.get(type).add(wrapped);
    wrapped._orig = fn;
  };
  const removeWinListener = (type, fn) => {
    const set = winListeners.get(type);
    if (!set) return;
    for (const item of set) {
      if (item === fn || item._orig === fn) set.delete(item);
    }
  };
  const dispatchWinEvent = (ev) => {
    if (ev.type === 'yt-hyperopt:cmd') {
      const req = JSON.parse(ev.detail);
      dispatchedToMain.push(req);
      // Simulate MAIN world echoing config-updated during SYNC_STORED_CONFIG (must be suppressed by applyingDepth)
      if (req.type === 'SYNC_STORED_CONFIG') {
        dispatchWinEvent({
          type: 'yt-hyperopt:config-updated',
          detail: JSON.stringify({ partial: { enabled: false }, full: { enabled: false } }),
        });
      }
      dispatchWinEvent({
        type: 'yt-hyperopt:res',
        detail: JSON.stringify({ id: req.id, result: { ok: true, config: req.payload } }),
      });
    }
    if (ev.type === 'yt-hyperopt:sb-ack' || ev.type === 'yt-hyperopt:sb-res') {
      sbEvents.push({ type: ev.type, detail: JSON.parse(ev.detail) });
    }
    for (const fn of [...(winListeners.get(ev.type) || [])]) {
      fn(ev);
    }
  };

  const bridgeCtx = {
    setTimeout,
    clearTimeout,
    document: {
      documentElement: {
        getAttribute: (k) => (k === 'data-ytho-ready' ? readyAttr : null),
      },
    },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    addEventListener: addWinListener,
    removeEventListener: removeWinListener,
    dispatchEvent: dispatchWinEvent,
    browser: {
      storage: {
        local: {
          get: async () => ({ ytHyperOptConfig: { ...storedConfig } }),
          set: async (obj) => {
            storedConfig = { ...obj.ytHyperOptConfig };
            storageWrites.push({ ...obj.ytHyperOptConfig });
          },
        },
        onChanged: {
          addListener: (cb) => { storageOnChangedCb = cb; },
        },
      },
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: (msg) => sbSendMessageImpl(msg),
      },
    },
  };
  bridgeCtx.window = bridgeCtx;
  bridgeCtx.globalThis = bridgeCtx;
  vm.runInNewContext(BRIDGE_SRC, bridgeCtx);
  await flushMicrotasks();

  // Before yt-hyperopt:ready, SYNC_STORED_CONFIG must NOT have fired yet
  assert.equal(dispatchedToMain.length, 0);

  // Fire yt-hyperopt:ready -> immediately sends SYNC_STORED_CONFIG and suppresses echo write
  dispatchWinEvent({ type: 'yt-hyperopt:ready' });
  await flushMicrotasks();
  assert.equal(dispatchedToMain.length, 1);
  assert.equal(dispatchedToMain[0].type, 'SYNC_STORED_CONFIG');
  assert.equal(storageWrites.length, 0, 'Echo config-updated during SYNC_STORED_CONFIG must be suppressed');

  // Cross-tab storage.onChanged pushes updated config to MAIN
  storageOnChangedCb(
    { ytHyperOptConfig: { newValue: { ...storedConfig, codecPolicy: 'forceH264' } } },
    'local'
  );
  await flushMicrotasks();
  assert.equal(dispatchedToMain.length, 2);
  assert.equal(dispatchedToMain[1].type, 'SYNC_STORED_CONFIG');
  assert.equal(dispatchedToMain[1].payload.codecPolicy, 'forceH264');
  assert.equal(storageWrites.length, 0);

  // Partial merge on yt-hyperopt:config-updated preserves concurrent storage keys
  storedConfig = { ...storedConfig, codecPolicy: 'blockAV1', sponsorBlock: false };
  dispatchWinEvent({
    type: 'yt-hyperopt:config-updated',
    detail: JSON.stringify({
      partial: { flashbangBrightness: 35 },
      full: { configVersion: 10, enabled: true, codecPolicy: 'auto', sponsorBlock: true, flashbangBrightness: 35 },
    }),
  });
  await flushMicrotasks();
  assert.equal(storageWrites.length, 1);
  assert.equal(storageWrites[0].flashbangBrightness, 35);
  assert.equal(storageWrites[0].codecPolicy, 'blockAV1');
  assert.equal(storageWrites[0].sponsorBlock, false);

  // SponsorBlock bridge: yt-hyperopt:sb-req -> synchronous yt-hyperopt:sb-ack -> async yt-hyperopt:sb-res
  dispatchWinEvent({
    type: 'yt-hyperopt:sb-req',
    detail: JSON.stringify({ id: 'sb_1', videoId: 'abc12345678', categories: ['sponsor'] }),
  });
  // Synchronous ack MUST already be recorded before awaiting microtasks!
  assert.equal(sbEvents.length, 1);
  assert.equal(sbEvents[0].type, 'yt-hyperopt:sb-ack');
  assert.equal(sbEvents[0].detail.id, 'sb_1');

  await flushMicrotasks();
  assert.equal(sbEvents.length, 2);
  assert.equal(sbEvents[1].type, 'yt-hyperopt:sb-res');
  assert.equal(sbEvents[1].detail.id, 'sb_1');
  assert.equal(sbEvents[1].detail.ok, true);
  assert.equal(sbEvents[1].detail.segments.length, 1);
  assert.equal(sbEvents[1].detail.segments[0].UUID, 'seg1');

  // Error handling: sendMessage rejection still dispatches sb-res { ok: false, segments: [] }
  sbSendMessageImpl = async () => { throw new Error('SW unavailable'); };
  dispatchWinEvent({
    type: 'yt-hyperopt:sb-req',
    detail: JSON.stringify({ id: 'sb_2', videoId: 'abc12345678', categories: ['sponsor'] }),
  });
  await flushMicrotasks();
  const errRes = sbEvents.find((e) => e.type === 'yt-hyperopt:sb-res' && e.detail.id === 'sb_2');
  assert.ok(errRes);
  assert.equal(errRes.detail.ok, false);
  assert.deepEqual(errRes.detail.segments, []);
});

test('MV3 bridge.js: skips redundant cold-boot SYNC_STORED_CONFIG when data-ytho-cfg digest matches, preserves storage.onChanged sync', async () => {
  const storedConfig = { configVersion: 15, enabled: true, flashbangBrightness: 55, sponsorBlockCategories: ['sponsor'] };
  const keys = Object.keys(storedConfig).sort();
  let h = 2166136261;
  for (const k of keys) {
    const v = storedConfig[k];
    const entry = `${k}=${Array.isArray(v) ? v.join(',') : String(v)};`;
    for (let j = 0; j < entry.length; j++) {
      h ^= entry.charCodeAt(j);
      h = Math.imul(h, 16777619);
    }
  }
  const digest = (h >>> 0).toString(36);

  const dispatchedToMain = [];
  let storageOnChangedCb = null;
  const bridgeCtx = {
    document: {
      documentElement: {
        getAttribute: (name) => (name === 'data-ytho-ready' ? '1' : name === 'data-ytho-cfg' ? digest : null),
      },
    },
    setTimeout,
    clearTimeout,
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: (ev) => {
      if (ev.type === 'yt-hyperopt:cmd') dispatchedToMain.push(JSON.parse(ev.detail));
    },
    browser: {
      storage: {
        local: { get: async () => ({ ytHyperOptConfig: { ...storedConfig } }), set: async () => {} },
        onChanged: { addListener: (cb) => { storageOnChangedCb = cb; } },
      },
      runtime: { onMessage: { addListener: () => {} }, sendMessage: async () => ({}) },
    },
  };
  bridgeCtx.window = bridgeCtx;
  bridgeCtx.globalThis = bridgeCtx;
  vm.runInNewContext(BRIDGE_SRC, bridgeCtx);
  await flushMicrotasks();

  assert.equal(dispatchedToMain.length, 0, 'matching data-ytho-cfg digest must skip redundant SYNC_STORED_CONFIG on cold start');

  storageOnChangedCb({ ytHyperOptConfig: { newValue: { ...storedConfig, flashbangBrightness: 40 } } }, 'local');
  await flushMicrotasks();
  assert.equal(dispatchedToMain.length, 1, 'storage.onChanged must still push live config changes to MAIN');
  assert.equal(dispatchedToMain[0].type, 'SYNC_STORED_CONFIG');
  assert.equal(dispatchedToMain[0].payload.flashbangBrightness, 40);
});

test('MV3 live-chat.js: prunes /live_chat DOM, respects history scroll, and reacts to storage.onChanged + pagehide', async () => {
  let obsCb = null;
  let obsDisconnected = 0;
  let storageOnChangedCb = null;
  const winListeners = new Map();
  const timeouts = new Map();
  const intervals = new Map();
  let timerId = 1;

  const chatMessages = [];
  for (let i = 1; i <= 70; i += 1) {
    const msg = {
      id: `m_${i}`,
      remove() {
        const idx = chatMessages.indexOf(msg);
        if (idx !== -1) chatMessages.splice(idx, 1);
      },
    };
    chatMessages.push(msg);
  }
  const itemsContainer = {
    children: chatMessages,
    get firstElementChild() { return chatMessages[0] || null; },
  };
  const scroller = {
    scrollHeight: 2000,
    clientHeight: 500,
    scrollTop: 1500, // At bottom: distFromBottom = 0
  };

  const doc = {
    hidden: false,
    querySelector: (sel) => {
      if (sel === 'yt-live-chat-item-list-renderer #items') return itemsContainer;
      if (sel === 'yt-live-chat-item-list-renderer #item-scroller') return scroller;
      return null;
    },
    addEventListener: () => {},
  };

  const ctx = {
    document: doc,
    window: { addEventListener: (t, fn) => winListeners.set(t, fn) },
    setTimeout: (fn, ms) => { const id = timerId++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => timeouts.delete(id),
    setInterval: (fn, ms) => { const id = timerId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => intervals.delete(id),
    MutationObserver: class {
      constructor(cb) { obsCb = cb; }
      observe() {}
      disconnect() { obsDisconnected += 1; }
    },
    browser: {
      storage: {
        local: {
          get: async () => ({
            ytHyperOptConfig: { enabled: true, pruneLiveChat: true, maxLiveChatMessages: 50 },
          }),
        },
        onChanged: {
          addListener: (cb) => { storageOnChangedCb = cb; },
        },
      },
    },
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(LIVE_CHAT_SRC, ctx);
  await flushMicrotasks();

  // Initial setupObserver prunes 70 -> 50 (keeping newest m_21..m_70)
  assert.equal(chatMessages.length, 50);
  assert.equal(chatMessages[0].id, 'm_21');
  assert.equal(chatMessages.at(-1).id, 'm_70');

  // Add 15 new messages while user is scrolled up reading history (distFromBottom = 500 > 120)
  scroller.scrollTop = 1000;
  for (let i = 71; i <= 85; i += 1) {
    const msg = {
      id: `m_${i}`,
      remove() {
        const idx = chatMessages.indexOf(msg);
        if (idx !== -1) chatMessages.splice(idx, 1);
      },
    };
    chatMessages.push(msg);
  }
  obsCb();
  for (const [id, task] of [...timeouts]) {
    timeouts.delete(id);
    task.fn();
  }
  assert.equal(chatMessages.length, 65, 'Must NOT prune while user is scrolled up reading history');

  // Scroll back to bottom (distFromBottom = 50 <= 120) and react to storage.onChanged lowering maxLiveChatMessages to 40
  scroller.scrollTop = 1450;
  storageOnChangedCb(
    { ytHyperOptConfig: { newValue: { enabled: true, pruneLiveChat: true, maxLiveChatMessages: 40 } } },
    'local'
  );
  for (const [id, task] of [...timeouts]) {
    timeouts.delete(id);
    task.fn();
  }
  assert.equal(chatMessages.length, 40);
  assert.equal(chatMessages[0].id, 'm_46');

  // Disabling pruneLiveChat via storage.onChanged disconnects observer and stops periodic timer
  storageOnChangedCb(
    { ytHyperOptConfig: { newValue: { enabled: true, pruneLiveChat: false, maxLiveChatMessages: 40 } } },
    'local'
  );
  assert.equal(obsDisconnected, 1);
  assert.equal(intervals.size, 0);

  // Re-enable when #items is already present: observer attaches immediately with 0 fallback intervals, then pagehide cleans up
  storageOnChangedCb(
    { ytHyperOptConfig: { newValue: { enabled: true, pruneLiveChat: true, maxLiveChatMessages: 40 } } },
    'local'
  );
  assert.equal(intervals.size, 0);
  winListeners.get('pagehide')();
  assert.equal(obsDisconnected, 2);
  assert.equal(intervals.size, 0);
});

test('src/core/sponsorblock.js: synchronous bridge proxy (sb-ack/sb-res without DCL delay) and direct natives.fetch fallback without bridge', async () => {
  // Part A: With MV3 bridge present -> fires immediately while readyState === 'loading' (no DCL wait, 0 natives.fetch calls)
  const videoA = {
    currentTime: 12,
    duration: 300,
    paused: false,
    playbackRate: 1,
    isConnected: true,
    listeners: new Map(),
    addEventListener(t, fn) { this.listeners.set(t, fn); },
    removeEventListener(t) { this.listeners.delete(t); },
  };
  let directFetchCallsA = 0;
  const winListenersA = new Map();
  let bridgeReqs = 0;

  const winA = {
    location: { href: 'https://www.youtube.com/watch?v=bridgeVid01' },
    crypto: webcrypto,
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    addEventListener(t, fn) {
      if (!winListenersA.has(t)) winListenersA.set(t, new Set());
      winListenersA.get(t).add(fn);
    },
    removeEventListener(t, fn) {
      winListenersA.get(t)?.delete(fn);
    },
    dispatchEvent(ev) {
      if (ev.type === 'yt-hyperopt:sb-req') {
        bridgeReqs += 1;
        const req = JSON.parse(ev.detail);
        // Synchronous ack
        winA.dispatchEvent(new winA.CustomEvent('yt-hyperopt:sb-ack', { detail: JSON.stringify({ id: req.id }) }));
        // Async response (testing { id, ok, segments } envelope)
        queueMicrotask(() => {
          winA.dispatchEvent(
            new winA.CustomEvent('yt-hyperopt:sb-res', {
              detail: JSON.stringify({
                id: req.id,
                ok: true,
                segments: [{ UUID: 'bridge-seg', category: 'sponsor', actionType: 'skip', segment: [10, 30] }],
              }),
            })
          );
        });
      }
      for (const fn of [...(winListenersA.get(ev.type) || [])]) fn(ev);
    },
  };
  const docA = {
    readyState: 'loading', // DOMContentLoaded NEVER fires!
    getElementById: () => null,
    querySelector: (sel) => (sel === '#movie_player video' || sel === 'video' ? videoA : null),
    querySelectorAll: () => [],
    createElement: (tag) => ({ tagName: tag.toUpperCase(), style: {}, children: [], appendChild(c) { this.children.push(c); }, addEventListener() {}, remove() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  const statsA = createStats();
  installSponsorBlock({
    win: winA,
    doc: docA,
    config: { ...DEFAULT_CONFIG },
    stats: statsA,
    natives: {
      fetch: async () => { directFetchCallsA += 1; return { ok: false, status: 500 }; },
      setTimeout,
      clearTimeout,
    },
  });
  await flushMicrotasks();

  assert.equal(bridgeReqs, 1);
  assert.equal(directFetchCallsA, 0, 'Must NOT call natives.fetch when bridge acks');
  assert.equal(videoA.currentTime, 30, 'Segment from bridge must be skipped immediately without waiting for DCL');
  assert.equal(statsA.sponsorsSkipped, 1);

  // Part B: Without bridge (no sb-ack listener) -> falls back transparently to natives.fetch
  const videoB = {
    currentTime: 15,
    duration: 200,
    paused: false,
    playbackRate: 1,
    isConnected: true,
    listeners: new Map(),
    addEventListener(t, fn) { this.listeners.set(t, fn); },
    removeEventListener(t) { this.listeners.delete(t); },
  };
  let directFetchCallsB = 0;
  const winListenersB = new Map();
  const winB = {
    location: { href: 'https://www.youtube.com/watch?v=directVid02' },
    crypto: webcrypto,
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    addEventListener(t, fn) {
      if (!winListenersB.has(t)) winListenersB.set(t, new Set());
      winListenersB.get(t).add(fn);
    },
    removeEventListener(t, fn) {
      winListenersB.get(t)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of [...(winListenersB.get(ev.type) || [])]) fn(ev);
    },
  };
  const docB = {
    readyState: 'complete',
    getElementById: () => null,
    querySelector: (sel) => (sel === '#movie_player video' || sel === 'video' ? videoB : null),
    querySelectorAll: () => [],
    createElement: (tag) => ({ tagName: tag.toUpperCase(), style: {}, children: [], appendChild(c) { this.children.push(c); }, addEventListener() {}, remove() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  const statsB = createStats();
  installSponsorBlock({
    win: winB,
    doc: docB,
    config: { ...DEFAULT_CONFIG },
    stats: statsB,
    natives: {
      fetch: async (url) => {
        directFetchCallsB += 1;
        assert.ok(url.startsWith('https://sponsor.ajay.app/api/skipSegments/'));
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              videoID: 'directVid02',
              segments: [{ UUID: 'direct-seg', category: 'sponsor', actionType: 'skip', segment: [10, 40] }],
            },
          ],
        };
      },
      setTimeout,
      clearTimeout,
    },
  });
  await wait(25);

  assert.equal(directFetchCallsB, 1, 'Without bridge ack, must fall back to natives.fetch');
  assert.equal(videoB.currentTime, 40);
  assert.equal(statsB.sponsorsSkipped, 1);
});
