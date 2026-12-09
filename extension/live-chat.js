(() => {
  'use strict';

  const ext = globalThis.browser || globalThis.chrome;
  const CONFIG_STORAGE_KEY = 'ytHyperOptConfig';
  const ITEMS_SELECTOR = 'yt-live-chat-item-list-renderer #items';
  const SCROLLER_SELECTOR = 'yt-live-chat-item-list-renderer #item-scroller';
  const DEFAULT_MAX_MESSAGES = 120;
  const CSS_ATTR_FLAGS = [
    ['data-ytho-contain', 'cssContainment'],
    ['data-ytho-notrans', 'disableHeavyTransitions'],
    ['data-ytho-noripples', 'disableRipples'],
    ['data-ytho-noblur', 'reduceBlurFilters'],
  ];

  let enabled = true;
  let pruneEnabled = true;
  let maxMessages = DEFAULT_MAX_MESSAGES;
  let lastAttrMask = -1;

  let domObserver = null;
  let observedItemsContainer = null;
  let pruneTimer = null;
  let retryTimer = null;
  let periodicTimer = null;
  let cachedItemsContainer = null;
  let cachedScroller = null;
  let scrollRecheckTarget = null;
  let scrollRecheckListener = null;

  function clampMax(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return DEFAULT_MAX_MESSAGES;
    return Math.min(500, Math.max(30, Math.round(n)));
  }

  const isConnected = (el) => Boolean(el && el.isConnected !== false);
  const getItemsContainer = () => (isConnected(cachedItemsContainer) ? cachedItemsContainer : (cachedItemsContainer = document.querySelector(ITEMS_SELECTOR)));
  const getScroller = () => (isConnected(cachedScroller) ? cachedScroller : (cachedScroller = document.querySelector(SCROLLER_SELECTOR)));

  function syncCssAttributes(cfg) {
    const root = document.documentElement;
    if (!root) return;
    const active = cfg.enabled !== false;
    let mask = 0;
    if (active) {
      for (let i = 0; i < CSS_ATTR_FLAGS.length; i++) {
        if (cfg[CSS_ATTR_FLAGS[i][1]] !== false) mask |= 1 << i;
      }
    }
    if (mask === lastAttrMask) return;
    lastAttrMask = mask;
    for (let i = 0; i < CSS_ATTR_FLAGS.length; i++) {
      const attr = CSS_ATTR_FLAGS[i][0];
      if ((mask & (1 << i)) !== 0) {
        root.setAttribute?.(attr, '1');
      } else {
        root.removeAttribute?.(attr);
      }
    }
  }

  function syncHiddenAttr() {
    const root = document.documentElement;
    if (!root) return;
    if (enabled && document.hidden) {
      root.setAttribute?.('data-ytho-hidden', '1');
    } else {
      root.removeAttribute?.('data-ytho-hidden');
    }
  }

  function applyConfig(raw) {
    const cfg = raw && typeof raw === 'object' ? raw : {};
    enabled = cfg.enabled !== false;
    pruneEnabled = cfg.pruneLiveChat !== false;
    maxMessages = clampMax(cfg.maxLiveChatMessages);
    syncCssAttributes(cfg);
    syncHiddenAttr();

    if (!enabled || !pruneEnabled) {
      stopWatching();
    } else {
      startWatching();
      schedulePrune();
    }
  }

  function clearScrollRecheck() {
    if (scrollRecheckTarget && scrollRecheckListener) {
      scrollRecheckTarget.removeEventListener?.('scroll', scrollRecheckListener);
    }
    scrollRecheckTarget = null;
    scrollRecheckListener = null;
  }

  function scheduleScrollRecheck(scroller) {
    if (!scroller || typeof scroller.addEventListener !== 'function') return;
    if (scrollRecheckTarget === scroller && scrollRecheckListener) return;
    clearScrollRecheck();
    scrollRecheckTarget = scroller;
    scrollRecheckListener = () => {
      scrollRecheckTarget = null;
      scrollRecheckListener = null;
      if (enabled && pruneEnabled) schedulePrune();
    };
    scroller.addEventListener('scroll', scrollRecheckListener, { once: true, passive: true });
  }

  function pruneLiveChat() {
    if (!enabled || !pruneEnabled) return 0;
    const itemsContainer = getItemsContainer();
    if (!itemsContainer || !itemsContainer.children) return 0;
    if (itemsContainer.children.length <= maxMessages) return 0;

    const scroller = getScroller();
    if (scroller && scroller.scrollHeight > 0) {
      const distFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      if (distFromBottom > 120) {
        scheduleScrollRecheck(scroller);
        return 0; // User is scrolled up reading history
      }
    }

    clearScrollRecheck();
    const excess = itemsContainer.children.length - maxMessages;
    if (excess <= 0) return 0;
    if (excess > 1 && typeof document.createRange === 'function') {
      const first = itemsContainer.firstElementChild || itemsContainer.children[0];
      const last = itemsContainer.children[excess - 1];
      if (first && last) {
        try {
          const range = document.createRange();
          range.setStartBefore(first);
          range.setEndAfter(last);
          range.deleteContents();
          return excess;
        } catch {
          // Fall back to element-by-element removal
        }
      }
    }
    let pruned = 0;
    while (itemsContainer.children.length > maxMessages) {
      const first = itemsContainer.firstElementChild || itemsContainer.children[0];
      if (!first) break;
      first.remove();
      pruned += 1;
    }
    return pruned;
  }

  function schedulePrune() {
    if (pruneTimer !== null) return;
    pruneTimer = setTimeout(() => {
      pruneTimer = null;
      pruneLiveChat();
    }, 1500);
  }

  function clearDomRefs() {
    if (domObserver) {
      domObserver.disconnect();
      domObserver = null;
    }
    observedItemsContainer = null;
    cachedItemsContainer = null;
    cachedScroller = null;
  }

  function detachObserverIfStale() {
    if (!domObserver || isConnected(observedItemsContainer)) return false;
    clearDomRefs();
    return true;
  }

  function ensureObserved(attempt = 0) {
    detachObserverIfStale();
    if (!domObserver) {
      setupObserver(attempt);
      if (!domObserver) startPeriodicFallback();
    }
  }

  function setupObserver(attempt = 0) {
    if (!enabled || !pruneEnabled) return;
    detachObserverIfStale();
    if (domObserver || typeof MutationObserver !== 'function') return;

    const chatItems = getItemsContainer();
    if (!chatItems) {
      if (attempt < 8 && retryTimer === null) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          setupObserver(attempt + 1);
        }, 1500);
      }
      return;
    }

    observedItemsContainer = chatItems;
    domObserver = new MutationObserver((mutations) => {
      if (!enabled || !pruneEnabled) return;
      if (detachObserverIfStale()) {
        ensureObserved(0);
        return;
      }
      if (Array.isArray(mutations)) {
        let added = false;
        for (let i = 0; i < mutations.length; i++) {
          const addedNodes = mutations[i]?.addedNodes;
          if (addedNodes?.length > 0) {
            added = true;
            for (let j = 0; j < addedNodes.length; j++) {
              const node = addedNodes[j];
              if (!node || node.nodeType !== 1) continue;
              if (node.tagName === 'IMG') {
                if (!node.decoding || node.decoding === 'auto') node.decoding = 'async';
                if (!node.loading || node.loading === 'auto') node.loading = 'lazy';
              } else {
                const imgs =
                  typeof node.getElementsByTagName === 'function'
                    ? node.getElementsByTagName('img')
                    : typeof node.querySelectorAll === 'function'
                      ? node.querySelectorAll('img')
                      : null;
                if (imgs) {
                  for (let k = 0; k < imgs.length; k++) {
                    if (!imgs[k].decoding || imgs[k].decoding === 'auto') imgs[k].decoding = 'async';
                    if (!imgs[k].loading || imgs[k].loading === 'auto') imgs[k].loading = 'lazy';
                  }
                }
              }
            }
          }
        }
        if (!added) return;
      }
      schedulePrune();
    });
    domObserver.observe(chatItems, { childList: true });
    if (chatItems.parentNode && chatItems.parentNode !== chatItems) {
      try {
        domObserver.observe(chatItems.parentNode, { childList: true });
      } catch {
        // Ignore non-Node parent stubs in tests
      }
    }
    pruneLiveChat();
  }

  function stopPeriodicFallback() {
    if (periodicTimer !== null) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
  }

  function startPeriodicFallback() {
    if (periodicTimer !== null || document.hidden) return;
    periodicTimer = setInterval(() => {
      if (!enabled || !pruneEnabled || document.hidden) {
        stopPeriodicFallback();
        return;
      }
      ensureObserved(8);
      pruneLiveChat();
      if (domObserver) stopPeriodicFallback();
    }, 25000);
  }

  function startWatching() {
    setupObserver(0);
    startPeriodicFallback();
  }

  function stopWatching() {
    clearDomRefs();
    if (pruneTimer !== null) {
      clearTimeout(pruneTimer);
      pruneTimer = null;
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    stopPeriodicFallback();
    clearScrollRecheck();
  }

  if (ext?.storage?.onChanged?.addListener) {
    ext.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes?.[CONFIG_STORAGE_KEY]) return;
      applyConfig(changes[CONFIG_STORAGE_KEY].newValue);
    });
  }

  document.addEventListener(
    'visibilitychange',
    () => {
      syncHiddenAttr();
      if (!enabled || !pruneEnabled) return;
      if (document.hidden) {
        stopPeriodicFallback();
        pruneLiveChat();
      } else {
        ensureObserved(0);
        pruneLiveChat();
      }
    },
    { passive: true }
  );

  window.addEventListener('pagehide', stopWatching, { once: true });

  if (ext?.storage?.local?.get) {
    Promise.resolve(ext.storage.local.get(CONFIG_STORAGE_KEY))
      .then((data) => {
        applyConfig(data?.[CONFIG_STORAGE_KEY]);
      })
      .catch(() => {
        applyConfig(null);
      });
  } else {
    applyConfig(null);
  }
})();
