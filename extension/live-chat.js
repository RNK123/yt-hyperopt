(() => {
  'use strict';

  const ext = globalThis.browser || globalThis.chrome;
  const CONFIG_STORAGE_KEY = 'ytHyperOptConfig';
  const ITEMS_SELECTOR = 'yt-live-chat-item-list-renderer #items';
  const SCROLLER_SELECTOR = 'yt-live-chat-item-list-renderer #item-scroller';
  const DEFAULT_MAX_MESSAGES = 80;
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
  let pruneRafId = null;
  let pruneDirty = false;
  let imgHintTimer = null;
  let imgHintIsIdle = false;
  const MAX_IMG_HINT_QUEUE = 120;
  const pendingImgHintNodes = [];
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

  const setRootAttr = (root, attr, on) => (on ? root.setAttribute?.(attr, '1') : root.removeAttribute?.(attr));

  function syncCssAttributes(cfg) {
    const root = document.documentElement;
    if (!root) return;
    let mask = 0;
    if (cfg.enabled !== false) {
      for (let i = 0; i < CSS_ATTR_FLAGS.length; i++) {
        if (cfg[CSS_ATTR_FLAGS[i][1]] !== false) mask |= 1 << i;
      }
    }
    if (mask === lastAttrMask) return;
    lastAttrMask = mask;
    for (let i = 0; i < CSS_ATTR_FLAGS.length; i++) {
      setRootAttr(root, CSS_ATTR_FLAGS[i][0], (mask & (1 << i)) !== 0);
    }
  }

  function syncHiddenAttr() {
    const root = document.documentElement;
    if (root) setRootAttr(root, 'data-ytho-hidden', enabled && document.hidden);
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
      clearImgHintQueue();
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
    if (document.hidden) return 0;
    if (!enabled || !pruneEnabled) return 0;
    const itemsContainer = getItemsContainer();
    if (!itemsContainer || !itemsContainer.children) return 0;
    if (itemsContainer.children.length <= maxMessages) return 0;

    const scroller = getScroller();
    if (scroller && scroller.scrollHeight > 0) {
      const scrollHeight = scroller.scrollHeight;
      const scrollTop = scroller.scrollTop;
      const clientHeight = scroller.clientHeight;
      const distFromBottom = scrollHeight - scrollTop - clientHeight;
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

  function hintImage(img) {
    if (!img) return;
    if (!img.decoding || img.decoding === 'auto') img.decoding = 'async';
    if (!img.loading || img.loading === 'auto') img.loading = 'lazy';
  }

  function flushPendingImgHints() {
    imgHintTimer = null;
    imgHintIsIdle = false;
    if (!enabled || pendingImgHintNodes.length === 0) {
      pendingImgHintNodes.length = 0;
      return;
    }
    const batch = pendingImgHintNodes.splice(0, pendingImgHintNodes.length);
    for (let i = 0; i < batch.length; i++) {
      const node = batch[i];
      if (!node || node.isConnected === false) continue;
      if (node.tagName === 'IMG') {
        hintImage(node);
        continue;
      }
      if (node.childElementCount === 0) continue;
      const imgs =
        typeof node.querySelectorAll === 'function'
          ? node.querySelectorAll('img')
          : typeof node.getElementsByTagName === 'function'
            ? node.getElementsByTagName('img')
            : null;
      if (!imgs || imgs.length === 0) continue;
      for (let k = 0; k < imgs.length; k++) {
        hintImage(imgs[k]);
      }
    }
  }

  function scheduleImgHints() {
    if (imgHintTimer !== null) return;
    if (typeof requestIdleCallback === 'function') {
      imgHintIsIdle = true;
      imgHintTimer = requestIdleCallback(flushPendingImgHints, { timeout: 250 });
    } else {
      imgHintIsIdle = false;
      imgHintTimer = setTimeout(flushPendingImgHints, 50);
    }
  }

  const clearTimer = (id, fn = clearTimeout) => {
    if (id !== null) fn(id);
    return null;
  };

  function clearImgHintQueue() {
    pendingImgHintNodes.length = 0;
    imgHintTimer = clearTimer(imgHintTimer, imgHintIsIdle && typeof cancelIdleCallback === 'function' ? cancelIdleCallback : clearTimeout);
    imgHintIsIdle = false;
  }

  function schedulePrune() {
    if (document.hidden) return;
    if (pruneDirty) return;
    pruneDirty = true;
    if (typeof requestAnimationFrame === 'function') {
      if (pruneRafId === null) {
        pruneRafId = requestAnimationFrame(() => {
          pruneRafId = null;
          pruneDirty = false;
          if (document.hidden) return;
          pruneLiveChat();
        });
      }
    } else {
      pruneDirty = false;
      pruneLiveChat();
    }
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
    retryTimer = clearTimer(retryTimer);
    periodicTimer = clearTimer(periodicTimer, clearInterval);
    clearImgHintQueue();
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
        let queuedHints = false;
        for (let i = 0; i < mutations.length; i++) {
          const m = mutations[i];
          if (!m || (m.target && m.target !== chatItems)) continue;
          const addedNodes = m.addedNodes;
          if (addedNodes?.length > 0) {
            added = true;
            for (let j = 0; j < addedNodes.length; j++) {
              if (pendingImgHintNodes.length >= MAX_IMG_HINT_QUEUE) break;
              const node = addedNodes[j];
              if (!node || node.nodeType !== 1) continue;
              if (node.tagName !== 'IMG' && node.childElementCount === 0) continue;
              pendingImgHintNodes.push(node);
              queuedHints = true;
            }
          }
        }
        if (!added) return;
        if (queuedHints) scheduleImgHints();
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

  const stopPeriodicFallback = () => { periodicTimer = clearTimer(periodicTimer, clearInterval); };

  function startPeriodicFallback() {
    if (periodicTimer !== null || document.hidden) return;
    periodicTimer = setInterval(() => {
      if (!enabled || !pruneEnabled || document.hidden) return stopPeriodicFallback();
      if (domObserver) return stopPeriodicFallback();
      ensureObserved(8);
      pruneLiveChat();
      if (domObserver || retryTimer === null) stopPeriodicFallback();
    }, 25000);
  }

  function startWatching() {
    setupObserver(0);
    if (!domObserver) startPeriodicFallback();
  }

  function stopWatching() {
    clearDomRefs();
    clearImgHintQueue();
    pruneTimer = clearTimer(pruneTimer);
    pruneDirty = false;
    if (pruneRafId !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pruneRafId);
      pruneRafId = null;
    }
    retryTimer = clearTimer(retryTimer);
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
      if (document.hidden) stopPeriodicFallback();
      else ensureObserved(0);
      pruneLiveChat();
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
