export function renderPreviewShimJs() {
  return `'use strict';
(function () {
  var STORAGE_KEY = 'ytHyperOptConfig';
  var LOCAL_KEY = 'ytho_preview_config_v1';
  var params = new URLSearchParams(window.location.search);
  var mode = params.get('mode') === 'inactive' ? 'inactive' : 'youtube';
  var listeners = [];

  function loadStored() {
    try {
      var raw = window.localStorage.getItem(LOCAL_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {}
    return {};
  }

  function saveStored(cfg) {
    try {
      window.localStorage.setItem(LOCAL_KEY, JSON.stringify(cfg));
    } catch {}
  }

  var state = {
    config: loadStored(),
    stats: {
      domNodes: 1420,
      jsHeapMB: 68,
      spaNavCount: 6,
      getWatchHits: 5,
      browseHits: 4,
      ytcfgFlagsPatched: 18,
      payloadItemsTrimmed: 24,
      sponsorsSkipped: 3,
      sponsorSecondsSaved: 127,
      playerShieldMode: 'clean',
      playerShieldExhausted: false,
      playerShieldPatched: 4,
      playerShieldRecoveries: 0,
      playerShieldToastsHidden: 2,
      fbEnabled: true,
      fbBrightnessPct: 55,
      currentlyOffloadedImages: 14,
      imagesOffloaded: 42,
      telemetrySilenced: 31,
      liveChatPruned: 0,
      mseSecondsFreed: 95,
    },
    report: {
      timings: {
        spaNavToWatchPlayingMs: { p50: 148, p95: 260, count: 6 },
        spaNavToFinishMs: { p50: 182, p95: 310, count: 6 },
      },
      resources: {
        peakJsHeapMB: 74,
        peakDomNodes: 1680,
      },
      totals: {
        spaNavs: 6,
        sponsorsSkipped: 3,
        telemetrySilenced: 31,
      },
      prefetchHitRates: {
        watch: 0.83,
        browse: 0.75,
      },
    },
  };

  function effectiveConfig() {
    var api = globalThis.__YTHO_CONFIG__;
    var defaults = api && api.DEFAULT_CONFIG ? api.DEFAULT_CONFIG : { enabled: true };
    var merged = Object.assign({}, defaults, state.config);
    return api && api.sanitizeConfig ? api.sanitizeConfig(merged) : merged;
  }

  function buildSnapshot() {
    var cfg = effectiveConfig();
    state.stats.fbEnabled = cfg.flashbangDefender !== false;
    state.stats.fbBrightnessPct = Number(cfg.flashbangBrightness) || 55;
    return {
      config: cfg,
      stats: Object.assign({}, state.stats),
    };
  }

  function notifyHost(eventName, detail) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ source: 'ytho-preview', event: eventName, detail: detail || null }, window.location.origin);
      }
    } catch {}
  }

  // Prevent browser warning when clicking "Recharger propre" inside the preview iframe
  window.close = function () {
    notifyHost('reload-requested');
  };

  var mockExt = {
    storage: {
      local: {
        get: async function (key) {
          var cfg = effectiveConfig();
          if (typeof key === 'string') {
            var res = {};
            res[key] = cfg;
            return res;
          }
          var all = {};
          all[STORAGE_KEY] = cfg;
          return all;
        },
        set: async function (obj) {
          if (obj && obj[STORAGE_KEY] && typeof obj[STORAGE_KEY] === 'object') {
            var prev = effectiveConfig();
            state.config = Object.assign({}, obj[STORAGE_KEY]);
            saveStored(state.config);
            var next = effectiveConfig();
            notifyHost('config-updated', next);
            var changes = {};
            changes[STORAGE_KEY] = { oldValue: prev, newValue: next };
            for (var i = 0; i < listeners.length; i += 1) {
              try { listeners[i](changes, 'local'); } catch {}
            }
          }
        },
      },
      onChanged: {
        addListener: function (fn) {
          if (typeof fn === 'function') listeners.push(fn);
        },
        removeListener: function (fn) {
          listeners = listeners.filter(function (f) { return f !== fn; });
        },
      },
    },
    tabs: {
      query: async function () {
        if (mode === 'inactive') {
          return [{ id: 1, url: 'https://example.org/' }];
        }
        return [{ id: 1, url: 'https://www.youtube.com/watch?v=ytho-preview' }];
      },
      sendMessage: async function (_tabId, msg) {
        if (mode === 'inactive') return null;
        var type = msg && msg.type;
        if (type === 'GET_SNAPSHOT') return buildSnapshot();
        if (type === 'UPDATE_CONFIG') {
          if (msg.payload && typeof msg.payload === 'object') {
            state.config = Object.assign({}, effectiveConfig(), msg.payload);
            saveStored(state.config);
          }
          return buildSnapshot();
        }
        if (type === 'PURGE_NOW') {
          state.stats.domNodes = Math.max(820, state.stats.domNodes - 140);
          state.stats.jsHeapMB = Math.max(42, state.stats.jsHeapMB - 6);
          state.stats.mseSecondsFreed += 15;
          notifyHost('ram-purged', { domNodes: state.stats.domNodes, jsHeapMB: state.stats.jsHeapMB });
          return buildSnapshot();
        }
        if (type === 'HARD_RELOAD_KEEP_TIME') {
          notifyHost('reload-requested');
          return { ok: true };
        }
        if (type === 'FLUSH_TELEMETRY') {
          return { ok: true };
        }
        return null;
      },
    },
    runtime: {
      sendMessage: async function (msg) {
        if (msg && msg.type === 'TELEMETRY_GET_REPORT') {
          return { ok: true, report: state.report };
        }
        if (msg && msg.type === 'TELEMETRY_RESET') {
          state.report = null;
          return { ok: true, report: null };
        }
        return { ok: false };
      },
    },
  };

  globalThis.browser = mockExt;
  globalThis.chrome = mockExt;
})();
`;
}
