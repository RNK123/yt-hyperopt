(() => {
  'use strict';

  const ext = globalThis.browser || globalThis.chrome;
  const CONFIG_STORAGE_KEY = 'ytHyperOptConfig';
  const pending = new Map();
  let nextId = 1;
  let applyingDepth = 0;
  let storageWriteChain = Promise.resolve();

  function parseDetail(detail) {
    if (typeof detail === 'string') {
      try {
        return JSON.parse(detail);
      } catch {
        return null;
      }
    }
    return detail && typeof detail === 'object' ? detail : null;
  }

  function emitEvent(name, payload) {
    window.dispatchEvent(
      new CustomEvent(name, {
        detail: JSON.stringify(payload),
      })
    );
  }

  window.addEventListener('yt-hyperopt:res', (ev) => {
    const msg = parseDetail(ev?.detail);
    if (!msg || !msg.id) return;
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg.result);
    }
  });

  function enqueueStorageMutation(task) {
    storageWriteChain = storageWriteChain.then(task, task);
    return storageWriteChain;
  }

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
    if (!batch || typeof batch !== 'object') return;
    if (!ext?.runtime?.sendMessage) return;
    Promise.resolve(
      ext.runtime.sendMessage({
        type: 'TELEMETRY_INGEST',
        payload: batch,
      })
    ).catch(() => {});
  });

  window.addEventListener('yt-hyperopt:sb-req', (ev) => {
    const req = parseDetail(ev?.detail);
    if (!req || !req.id || !req.videoId) return;

    // Synchronous ack so MAIN world knows the extension bridge owns the request
    emitEvent('yt-hyperopt:sb-ack', { id: req.id });

    const dispatchRes = (ok, segments) => {
      emitEvent('yt-hyperopt:sb-res', {
        id: req.id,
        ok: Boolean(ok),
        segments: Array.isArray(segments) ? segments : [],
      });
    };

    if (!ext?.runtime?.sendMessage) {
      dispatchRes(false, []);
      return;
    }

    Promise.resolve(
      ext.runtime.sendMessage({
        type: 'SB_FETCH_SEGMENTS',
        videoId: req.videoId,
        categories: Array.isArray(req.categories) ? req.categories : [],
      })
    )
      .then((res) => {
        dispatchRes(Boolean(res && res.ok), res?.segments);
      })
      .catch(() => {
        dispatchRes(false, []);
      });
  });

  function sendToMain(type, payload) {
    return new Promise((resolve) => {
      const id = `b_${nextId++}`;
      let timer = null;

      pending.set(id, (res) => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(res);
      });

      emitEvent('yt-hyperopt:cmd', { id, type, payload });
      if (pending.has(id)) {
        timer = setTimeout(() => {
          timer = null;
          pending.delete(id);
          resolve(null);
        }, 1500);
      }
    });
  }

  function waitForCoreReady() {
    if (document.documentElement?.getAttribute?.('data-ytho-ready') === '1') {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        window.removeEventListener('yt-hyperopt:ready', done);
        resolve();
      };
      window.addEventListener('yt-hyperopt:ready', done, { once: true });
      timer = setTimeout(done, 150);
    });
  }

  async function applyStoredConfigToMain(storedCfg) {
    if (!storedCfg || typeof storedCfg !== 'object') return null;
    applyingDepth += 1;
    try {
      return await sendToMain('SYNC_STORED_CONFIG', storedCfg);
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
        if (data?.[CONFIG_STORAGE_KEY] && typeof data[CONFIG_STORAGE_KEY] === 'object') {
          await applyStoredConfigToMain(data[CONFIG_STORAGE_KEY]);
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
      sendToMain(msg.type, msg.payload).then((res) => {
        if (typeof sendResponse === 'function') sendResponse(res);
      });
      return true;
    });
  }
})();
