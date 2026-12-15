(() => {
  'use strict';

  const ext = globalThis.browser || globalThis.chrome;
  const CONFIG_STORAGE_KEY = 'ytHyperOptConfig';
  const pending = new Map();
  let nextId = 1;
  let applyingDepth = 0;
  let storageWriteChain = Promise.resolve();
  let lastAppliedConfig = null;
  const cloneCfg = (c) => (Array.isArray(c.sponsorBlockCategories) ? { ...c, sponsorBlockCategories: [...c.sponsorBlockCategories] } : { ...c });

  let cachedDigestKeys = null;

  function getSortedCfgKeys(cfg) {
    if (cachedDigestKeys) {
      let ownCount = 0;
      let match = true;
      for (const k in cfg) {
        if (Object.hasOwn(cfg, k)) ownCount += 1;
      }
      if (ownCount === cachedDigestKeys.length) {
        for (let i = 0; i < cachedDigestKeys.length; i++) {
          if (!Object.hasOwn(cfg, cachedDigestKeys[i])) {
            match = false;
            break;
          }
        }
        if (match) return cachedDigestKeys;
      }
    }
    const keys = Object.keys(cfg).sort();
    cachedDigestKeys = keys;
    return keys;
  }

  function fnvMixStr(h, s) {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h;
  }

  function computeCfgDigest(cfg) {
    if (!cfg || typeof cfg !== 'object') return '';
    const keys = getSortedCfgKeys(cfg);
    let h = 2166136261;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = cfg[k];
      h = fnvMixStr(h, k);
      h = Math.imul(h ^ 61, 16777619);
      if (Array.isArray(v)) {
        for (let j = 0; j < v.length; j++) {
          if (j > 0) h = Math.imul(h ^ 44, 16777619);
          const elem = v[j];
          if (elem !== null && elem !== undefined) h = fnvMixStr(h, String(elem));
        }
      } else {
        h = fnvMixStr(h, String(v));
      }
      h = Math.imul(h ^ 59, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function sameCfg(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    let na = 0;
    let nb = 0;
    for (const k in a) {
      if (!Object.hasOwn(a, k)) continue;
      na += 1;
      if (!Object.hasOwn(b, k)) return false;
      const va = a[k];
      const vb = b[k];
      if (va !== vb && (!Array.isArray(va) || !Array.isArray(vb) || va.length !== vb.length || va.some((x, i) => x !== vb[i]))) return false;
    }
    for (const k in b) if (Object.hasOwn(b, k)) nb += 1;
    return na === nb;
  }

  const parseDetail = (detail) => {
    if (typeof detail === 'string') {
      try { return JSON.parse(detail); } catch { return null; }
    }
    return detail && typeof detail === 'object' ? detail : null;
  };
  const emitEvent = (name, payload) => window.dispatchEvent(new CustomEvent(name, { detail: JSON.stringify(payload) }));
  const enqueueStorageMutation = (task) => (storageWriteChain = storageWriteChain.then(task, task));

  window.addEventListener('yt-hyperopt:res', (ev) => {
    const msg = parseDetail(ev?.detail);
    const resolve = msg?.id && pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg.result);
    }
  });

  window.addEventListener('yt-hyperopt:config-updated', (ev) => {
    if (applyingDepth > 0) return;
    const detail = parseDetail(ev?.detail);
    if (!detail || typeof detail !== 'object') return;
    if (!ext?.storage?.local?.set) return;

    enqueueStorageMutation(async () => {
      try {
        if (detail.partial && typeof detail.partial === 'object') {
          let latest = null;
          if (ext.storage.local.get) {
            const data = await ext.storage.local.get(CONFIG_STORAGE_KEY);
            if (data?.[CONFIG_STORAGE_KEY] && typeof data[CONFIG_STORAGE_KEY] === 'object') {
              latest = data[CONFIG_STORAGE_KEY];
            }
          }
          const base = latest || (detail.full && typeof detail.full === 'object' ? detail.full : {});
          await ext.storage.local.set({ [CONFIG_STORAGE_KEY]: { ...base, ...detail.partial } });
        } else {
          await ext.storage.local.set({ [CONFIG_STORAGE_KEY]: detail });
        }
      } catch {
        // Ignore storage write failures
      }
    });
  });

  window.addEventListener('yt-hyperopt:telemetry-flush', (ev) => {
    const batch = parseDetail(ev?.detail);
    if (!batch || typeof batch !== 'object' || !ext?.runtime?.sendMessage) return;
    Promise.resolve(ext.runtime.sendMessage({ type: 'TELEMETRY_INGEST', payload: batch })).catch(() => {});
  });

  window.addEventListener('yt-hyperopt:sb-req', (ev) => {
    const req = parseDetail(ev?.detail);
    if (!req?.id || !req.videoId) return;
    emitEvent('yt-hyperopt:sb-ack', { id: req.id });
    const dispatchRes = (ok, segments) =>
      emitEvent('yt-hyperopt:sb-res', { id: req.id, ok: Boolean(ok), segments: Array.isArray(segments) ? segments : [] });
    if (!ext?.runtime?.sendMessage) return dispatchRes(false, []);
    Promise.resolve(
      ext.runtime.sendMessage({
        type: 'SB_FETCH_SEGMENTS',
        videoId: req.videoId,
        categories: Array.isArray(req.categories) ? req.categories : [],
      })
    )
      .then((res) => dispatchRes(Boolean(res?.ok), res?.segments))
      .catch(() => dispatchRes(false, []));
  });

  window.addEventListener('yt-hyperopt:title-req', (ev) => {
    const req = parseDetail(ev?.detail);
    if (!req?.id || !req.videoId) return;
    emitEvent('yt-hyperopt:title-ack', { id: req.id });
    const dispatchRes = (ok, title, notFound = false) =>
      emitEvent('yt-hyperopt:title-res', {
        id: req.id,
        ok: Boolean(ok),
        title: typeof title === 'string' && title ? title : null,
        notFound: Boolean(notFound),
      });
    if (!ext?.runtime?.sendMessage) return dispatchRes(false, null, false);
    Promise.resolve(
      ext.runtime.sendMessage({
        type: 'TITLE_FETCH_ORIGINAL',
        videoId: req.videoId,
      })
    )
      .then((res) => dispatchRes(Boolean(res?.ok), res?.title, Boolean(res?.notFound)))
      .catch(() => dispatchRes(false, null, false));
  });

  function sendToMain(type, payload) {
    return new Promise((resolve) => {
      const id = `b_${nextId++}`;
      let timer = null;
      pending.set(id, (res) => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        resolve(res);
      });
      emitEvent('yt-hyperopt:cmd', { id, type, payload });
      if (pending.has(id)) {
        timer = setTimeout(() => { pending.delete(id); resolve(null); }, 1500);
      }
    });
  }

  function waitForCoreReady() {
    if (document.documentElement?.getAttribute?.('data-ytho-ready') === '1') return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        window.removeEventListener('yt-hyperopt:ready', done);
        resolve();
      };
      window.addEventListener('yt-hyperopt:ready', done, { once: true });
      timer = setTimeout(done, 150);
    });
  }

  async function applyStoredConfigToMain(storedCfg) {
    if (!storedCfg || typeof storedCfg !== 'object' || sameCfg(lastAppliedConfig, storedCfg)) return null;
    lastAppliedConfig = cloneCfg(storedCfg);
    applyingDepth += 1;
    try {
      const res = await sendToMain('SYNC_STORED_CONFIG', storedCfg);
      if (res === null) lastAppliedConfig = null;
      return res;
    } finally {
      applyingDepth -= 1;
    }
  }

  // Initial boot handshake + sync
  if (ext?.storage?.local?.get) {
    Promise.all([
      Promise.resolve(ext.storage.local.get(CONFIG_STORAGE_KEY)).catch(() => null),
      waitForCoreReady(),
    ])
      .then(async ([data]) => {
        const storedCfg = data?.[CONFIG_STORAGE_KEY];
        if (storedCfg && typeof storedCfg === 'object') {
          const mainDigest = document.documentElement?.getAttribute?.('data-ytho-cfg');
          if (mainDigest && mainDigest === computeCfgDigest(storedCfg)) {
            lastAppliedConfig = cloneCfg(storedCfg);
            return;
          }
          await applyStoredConfigToMain(storedCfg);
        }
      })
      .catch(() => {});
  }

  // Cross-tab live sync on storage updates
  if (ext?.storage?.onChanged?.addListener) {
    ext.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes?.[CONFIG_STORAGE_KEY]) return;
      const nextCfg = changes[CONFIG_STORAGE_KEY].newValue;
      if (nextCfg && typeof nextCfg === 'object') {
        applyStoredConfigToMain(nextCfg).catch(() => {});
      }
    });
  }

  // Relay commands from popup / background without redundant storage writes
  if (ext?.runtime?.onMessage?.addListener) {
    ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return undefined;
      const isCfgUpdate = msg.type === 'UPDATE_CONFIG' && msg.payload && typeof msg.payload === 'object';
      const prevApplied = lastAppliedConfig;
      if (isCfgUpdate && lastAppliedConfig) {
        lastAppliedConfig = cloneCfg({ ...lastAppliedConfig, ...msg.payload });
      }
      sendToMain(msg.type, msg.payload).then((res) => {
        if (isCfgUpdate) {
          if (res?.config && typeof res.config === 'object') {
            lastAppliedConfig = cloneCfg(res.config);
          } else if (res === null) {
            lastAppliedConfig = prevApplied;
          }
        }
        if (typeof sendResponse === 'function') sendResponse(res);
      });
      return true;
    });
  }
})();
