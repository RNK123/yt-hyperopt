import { enqueueMicrotask, isFn, onSharedEvent } from '../dom-helpers.js';

export const WATCH_UI_EXPANDED_VIS = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
const WATCH_UI_SET_ACTIVE_PANEL_ITEM = 'yt-set-active-panel-item-action';
const WATCH_UI_SYNCED_ITEM_UPDATE = 'yt-synced-panel-active-item-update';
const WATCH_UI_MARKER_ITEM_SELECTOR = 'ytd-macro-markers-list-item-renderer, macro-markers-panel-item-view-model';
const watchPanelsMarkerCache = new WeakMap();
function watchUiExtractVideoId(win) { const s = win?.location?.search; if (!s || typeof s !== 'string') return ''; const m = /[?&]v=([\w-]+)/.exec(s); return m ? m[1] : ''; }
function watchUiFindPanelByTargetId(host, doc, targetId) {
  if (!targetId) return null;
  const root = isFn(host?.querySelector) || isFn(host?.querySelectorAll)
    ? host
    : (isFn(doc?.querySelector) || isFn(doc?.querySelectorAll) ? doc : null);
  if (!root) return null;
  const safeId = /^[\w-]+$/.test(targetId);
  if (isFn(root.querySelectorAll)) {
    const selector = safeId
      ? `ytd-engagement-panel-section-list-renderer[target-id="${targetId}"]`
      : 'ytd-engagement-panel-section-list-renderer';
    const panels = root.querySelectorAll(selector);
    let firstMatch = null;
    let firstNonEmpty = null;
    for (let i = 0; i < panels.length; i++) {
      const p = panels[i];
      if (!p || (!safeId && p.getAttribute?.('target-id') !== targetId)) continue;
      if (!firstMatch) firstMatch = p;
      const vis = p.getAttribute?.('visibility') || p.visibility;
      if (vis === WATCH_UI_EXPANDED_VIS) return p;
      if (!firstNonEmpty && (!isFn(p.querySelector) || (p.querySelector('#content')?.childElementCount ?? 1) > 0)) firstNonEmpty = p;
    }
    if (firstNonEmpty || firstMatch) return firstNonEmpty || firstMatch;
  }
  if (isFn(root.querySelector) && safeId) {
    return root.querySelector(`ytd-engagement-panel-section-list-renderer[target-id="${targetId}"]`) || null;
  }
  return null;
}

export function createActivePanelItemSync(win, doc, config, getActiveFlexyCtrl, onNavigateReset) {
  const pendingActivePanelItems = new Map();
  const lastActivePanelItems = new Map();
  const panelByTargetId = new Map();
  const panelListByTargetId = new Map();
  let panelIndexHost = null;
  let panelIndexVideoId = '';
  let cachedLists = null;
  let cachedListsHost = null;
  let cachedListsAll = false;
  let awaitingPanelsStamp = false;
  let replayingActivePanelItem = false;
  let replayScheduled = false;
  let resyncRafPending = false;
  let resyncPendingHost = null;
  let resyncPendingIncludeAll = false;
  let replayRetryTimer = null;
  let replayRetryCount = 0;

  const invalidatePanelIndex = () => {
    panelByTargetId.clear();
    panelListByTargetId.clear();
    panelIndexHost = null;
    panelIndexVideoId = watchUiExtractVideoId(win);
    cachedLists = null;
    cachedListsHost = null;
    cachedListsAll = false;
  };

  function getIndexedPanel(host, targetId) {
    if (!targetId) return null;
    const vid = watchUiExtractVideoId(win);
    if (panelIndexHost !== host || (vid && panelIndexVideoId && panelIndexVideoId !== vid)) invalidatePanelIndex();
    const cached = panelByTargetId.get(targetId);
    if (cached && cached.isConnected !== false) return cached;
    const found = watchUiFindPanelByTargetId(host, doc, targetId);
    if (found) {
      panelIndexHost = host;
      if (vid) panelIndexVideoId = vid;
      panelByTargetId.set(targetId, found);
    } else if (cached) {
      panelByTargetId.delete(targetId);
      panelListByTargetId.delete(targetId);
    }
    return found;
  }

  function getIndexedPanelList(panel, targetId) {
    if (!panel) return null;
    const cached = targetId ? panelListByTargetId.get(targetId) : null;
    if (cached && cached.isConnected !== false) return cached;
    const found = isFn(panel.querySelector) ? panel.querySelector('ytd-macro-markers-list-renderer') : null;
    if (targetId) {
      if (found) panelListByTargetId.set(targetId, found);
      else if (cached) panelListByTargetId.delete(targetId);
    }
    return found;
  }

  const clearReplayRetry = () => {
    if (replayRetryTimer !== null) {
      try { (isFn(win?.clearTimeout) ? win.clearTimeout.bind(win) : clearTimeout)(replayRetryTimer); } catch {}
      replayRetryTimer = null;
    }
    replayRetryCount = 0;
  };

  function hasPendingDeferredPanels() {
    const pending = getActiveFlexyCtrl()?.__ythoPendingStamp;
    return Boolean(pending && (pending.has('panels') || pending.has('inline-panels')));
  }

  function isPanelContentReady(panel) {
    if (!panel) return false;
    if (!isFn(panel.querySelector)) return true;
    const content = panel.querySelector('#content');
    if (content && typeof content.childElementCount === 'number' && content.childElementCount <= 0) return false;
    const list = panel.querySelector('ytd-macro-markers-list-renderer');
    if (list) {
      const listCtrl = list.polymerController || list.inst || list;
      if (listCtrl && 'panelTargetId' in listCtrl && !listCtrl.panelTargetId) return false;
      if (listCtrl && 'scrollController' in listCtrl && !listCtrl.scrollController) return false;
    }
    return true;
  }

  function dispatchActivePanelItem(host, panel, entry) {
    const CustomEv = win?.CustomEvent;
    if (!isFn(CustomEv)) return false;
    const dispatchTarget = (entry.target && entry.target.isConnected !== false && isFn(entry.target.dispatchEvent))
      ? entry.target : (host && isFn(host.dispatchEvent) ? host : panel);
    if (!dispatchTarget || !isFn(dispatchTarget.dispatchEvent)) return false;
    const replayDetail = Array.isArray(entry.detail?.returnValue)
      ? entry.detail
      : { ...entry.detail, optionalAction: entry.detail?.optionalAction ?? false, returnValue: [] };
    replayingActivePanelItem = true;
    try { dispatchTarget.dispatchEvent(new CustomEv('yt-action', { bubbles: true, composed: true, detail: replayDetail })); return true; }
    catch { return false; } finally { replayingActivePanelItem = false; }
  }

  function schedulePendingRetry(host) {
    if (replayRetryTimer !== null || pendingActivePanelItems.size === 0 || replayRetryCount >= 8) return;
    const sched = isFn(win?.setTimeout) ? win.setTimeout.bind(win) : setTimeout;
    replayRetryCount += 1;
    replayRetryTimer = sched(() => {
      replayRetryTimer = null;
      replayPendingActivePanelItems(host);
    }, 120);
  }

  function replayPendingActivePanelItems(host) {
    if (pendingActivePanelItems.size === 0 || !config.enabled || !config.instantWatchPaint) return;
    if (!isFn(win?.CustomEvent)) return;
    for (const [panelTargetId, entry] of Array.from(pendingActivePanelItems.entries())) {
      const panel = getIndexedPanel(host, panelTargetId);
      if (!isPanelContentReady(panel)) continue;
      pendingActivePanelItems.delete(panelTargetId);
      dispatchActivePanelItem(host, panel, entry);
    }
    if (pendingActivePanelItems.size === 0) clearReplayRetry();
    else schedulePendingRetry(host);
  }

  function scheduleReplay(host) {
    if (replayScheduled || pendingActivePanelItems.size === 0) return;
    replayScheduled = true;
    enqueueMicrotask(win, () => { replayScheduled = false; replayPendingActivePanelItems(host); });
  }

  function isMarkerItemActive(item) {
    if (!item) return false;
    if (isFn(item.hasAttribute) && item.hasAttribute('active')) return true;
    const ctrl = item.polymerController || item.inst;
    return Boolean(ctrl ? ctrl.active === true : item.active === true);
  }

  function dispatchSyncedItemUpdate(item, active) {
    const CustomEv = win?.CustomEvent;
    if (!item || !isFn(item.dispatchEvent) || !isFn(CustomEv)) return false;
    try {
      item.dispatchEvent(new CustomEv(WATCH_UI_SYNCED_ITEM_UPDATE, { detail: { active } }));
      return true;
    } catch { return false; }
  }

  function reconcileMarkerListActiveItem(list, expectedIdx = null, ensureScroll = false) {
    if (!list) return false;
    const listEl = list.hostElement || list;
    const listCtrl = list.polymerController || list.inst || list;
    const sc = listCtrl?.scrollController;
    const syncIdx = typeof listCtrl?.syncEntity?.activeItemIndex === 'number' ? listCtrl.syncEntity.activeItemIndex : null;
    const targetIdx = syncIdx !== null ? syncIdx : (typeof expectedIdx === 'number' ? expectedIdx : null);

    let targetItem = null;
    let firstQueriedItem = null;
    if (targetIdx !== null && targetIdx >= 0) {
      if (isFn(sc?.getItemByIndex)) {
        try { targetItem = sc.getItemByIndex(targetIdx) || null; } catch {}
      }
      if (!targetItem && isFn(listEl?.querySelectorAll)) {
        let cachedList = watchPanelsMarkerCache.get(listEl);
        const childCount = typeof listEl.childElementCount === 'number' ? listEl.childElementCount : -1;
        let items;
        if (
          cachedList &&
          childCount >= 0 &&
          cachedList.count === childCount &&
          (!cachedList.items[0] || cachedList.items[0].isConnected !== false)
        ) {
          items = cachedList.items;
        } else {
          items = listEl.querySelectorAll(WATCH_UI_MARKER_ITEM_SELECTOR);
          if (childCount >= 0) {
            watchPanelsMarkerCache.set(listEl, { count: childCount, items });
          }
        }
        if (items.length > 0) firstQueriedItem = items[0];
        if (items.length > targetIdx) targetItem = items[targetIdx];
      }
    }
    if (
      !targetItem &&
      sc?.activeItem &&
      sc.activeItem.isConnected !== false &&
      (!isFn(listEl?.contains) || listEl.contains(sc.activeItem))
    ) {
      targetItem = sc.activeItem;
    }
    if (!targetItem) return false;
    if (sc && sc.activeItem !== targetItem) {
      try { sc.activeItem = targetItem; } catch {}
    }

    // Read scrollTop/clientHeight BEFORE dispatchSyncedItemUpdate to avoid read-after-write layout flush.
    const container = (ensureScroll && sc && !sc.browsingMode && sc.contentVisible !== false && isFn(sc.scrollToItem))
      ? sc.containerElement
      : null;
    const canScrollContainer = Boolean(
      container && container.scrollTop === 0 && (typeof container.clientHeight !== 'number' || container.clientHeight > 0)
    );

    if (isFn(listEl?.querySelectorAll)) {
      const stale = listEl.querySelectorAll('ytd-macro-markers-list-item-renderer[active], macro-markers-panel-item-view-model[active]');
      for (let i = 0; i < stale.length; i++) {
        if (stale[i] && stale[i] !== targetItem) {
          dispatchSyncedItemUpdate(stale[i], false);
          if (isFn(stale[i].hasAttribute) && stale[i].hasAttribute('active') && isFn(stale[i].removeAttribute)) {
            try { stale[i].removeAttribute('active'); } catch {}
          }
        }
      }
    }
    if (!isMarkerItemActive(targetItem)) {
      dispatchSyncedItemUpdate(targetItem, true);
    }

    const synced = isMarkerItemActive(targetItem);
    const firstItem = canScrollContainer ? (firstQueriedItem || (isFn(listEl?.querySelector) ? listEl.querySelector(WATCH_UI_MARKER_ITEM_SELECTOR) : null)) : null;
    const shouldScroll = Boolean(canScrollContainer && ((targetIdx !== null && targetIdx > 0) || (firstItem && firstItem !== targetItem)));
    if (shouldScroll) {
      try { sc.scrollToItem(targetItem); } catch {}
    }
    return { synced, needsScrollPass: shouldScroll };
  }

  function scheduleReconcileMarkerList(list, expectedIdx = null, ensureScroll = false) {
    if (!list || !config.enabled) return;
    enqueueMicrotask(win, () => {
      if (!config.enabled) return;
      const res = reconcileMarkerListActiveItem(list, expectedIdx, ensureScroll);
      const ok = res === true || Boolean(res?.synced);
      const needsScrollPass = Boolean(res?.needsScrollPass);
      if ((!ok || needsScrollPass) && isFn(win?.requestAnimationFrame)) {
        win.requestAnimationFrame(() => {
          if (!config.enabled) return;
          reconcileMarkerListActiveItem(list, expectedIdx, ensureScroll);
        });
      }
    });
  }

  function resyncExpanded(host, includeAllPanels = false) {
    if (!config.enabled) return;
    const reconciledLists = new Set();
    for (const [panelTargetId, entry] of lastActivePanelItems.entries()) {
      const panel = getIndexedPanel(host, panelTargetId);
      if (!panel) continue;
      const vis = panel.getAttribute?.('visibility') || panel.visibility;
      if (vis !== WATCH_UI_EXPANDED_VIS) continue;
      if (!isPanelContentReady(panel)) {
        pendingActivePanelItems.set(panelTargetId, entry);
        scheduleReplay(host);
        continue;
      }
      const list = getIndexedPanelList(panel, panelTargetId);
      if (!list) continue;
      reconciledLists.add(list);
      const listCtrl = list.polymerController || list.inst || list;
      const sc = listCtrl?.scrollController;
      const hasSyncIndex = typeof listCtrl?.syncEntity?.activeItemIndex === 'number';
      if (!sc?.activeItem && !hasSyncIndex) dispatchActivePanelItem(host, panel, entry);
      scheduleReconcileMarkerList(list, entry.itemIndex, true);
    }
    const root = isFn(host?.querySelectorAll) ? host : (isFn(doc?.querySelectorAll) ? doc : null);
    if (!root) return;
    const vid = watchUiExtractVideoId(win);
    const selector = includeAllPanels
      ? 'ytd-engagement-panel-section-list-renderer ytd-macro-markers-list-renderer'
      : `ytd-engagement-panel-section-list-renderer[visibility="${WATCH_UI_EXPANDED_VIS}"] ytd-macro-markers-list-renderer`;
    let lists;
    if (
      cachedLists &&
      cachedListsHost === root &&
      cachedListsAll === includeAllPanels &&
      (!vid || panelIndexVideoId === vid) &&
      cachedLists.every((el) => el && el.isConnected !== false)
    ) {
      lists = cachedLists;
    } else {
      lists = Array.from(root.querySelectorAll(selector));
      cachedLists = lists;
      cachedListsHost = root;
      cachedListsAll = includeAllPanels;
      if (vid) panelIndexVideoId = vid;
    }
    for (let i = 0; i < lists.length; i++) {
      const list = lists[i];
      if (!list || reconciledLists.has(list)) continue;
      reconciledLists.add(list);
      const panel = isFn(list.closest) ? list.closest('ytd-engagement-panel-section-list-renderer') : null;
      const expanded = (panel?.getAttribute?.('visibility') || panel?.visibility) === WATCH_UI_EXPANDED_VIS;
      scheduleReconcileMarkerList(list, null, expanded);
    }
  }

  if (win && isFn(win.addEventListener)) {
    onSharedEvent(win, 'yt-action', (ev) => {
      if (replayingActivePanelItem || !config.enabled) return;
      const detail = ev?.detail;
      if (detail?.actionName !== WATCH_UI_SET_ACTIVE_PANEL_ITEM) return;
      const act = detail?.args?.[0]?.setActivePanelItemAction || detail?.args?.[0];
      const panelTargetId = act?.panelTargetId;
      if (!panelTargetId) return;
      const entry = { detail, target: ev.target || null, itemIndex: typeof act?.itemIndex === 'number' ? act.itemIndex : null };
      lastActivePanelItems.set(panelTargetId, entry);
      if (!config.instantWatchPaint) return;
      const flexy = getActiveFlexyCtrl();
      const host = flexy?.hostElement || flexy;
      const panel = getIndexedPanel(host, panelTargetId);
      if (awaitingPanelsStamp || hasPendingDeferredPanels() || !isPanelContentReady(panel)) pendingActivePanelItems.set(panelTargetId, entry);
      else pendingActivePanelItems.delete(panelTargetId);
    }, { capture: true, passive: true });
    onSharedEvent(win, 'yt-navigate-start', () => {
      pendingActivePanelItems.clear();
      lastActivePanelItems.clear();
      invalidatePanelIndex();
      resyncPendingHost = null;
      resyncPendingIncludeAll = false;
      clearReplayRetry();
      awaitingPanelsStamp = true;
      onNavigateReset?.();
    }, { passive: true });
    onSharedEvent(win, 'yt-navigate-finish', () => {
      invalidatePanelIndex();
    }, { passive: true });
  }

  function scheduleCoalescedResync(host, forceResync = false) {
    resyncPendingHost = host;
    if (forceResync) resyncPendingIncludeAll = true;
    if (resyncRafPending) return;
    resyncRafPending = true;
    enqueueMicrotask(win, () => {
      resyncRafPending = false;
      const h = resyncPendingHost;
      const incAll = resyncPendingIncludeAll;
      resyncPendingHost = null;
      resyncPendingIncludeAll = false;
      if (h) resyncExpanded(h, incAll);
    });
  }

  return {
    onPanelsStamped(host) {
      awaitingPanelsStamp = false;
      invalidatePanelIndex();
      if (pendingActivePanelItems.size > 0) scheduleReplay(host);
    },
    onPanelVisibilityOrExpand(host, forceResync = false) {
      if (forceResync) invalidatePanelIndex();
      if (pendingActivePanelItems.size > 0) scheduleReplay(host);
      scheduleCoalescedResync(host, forceResync);
    },
    reconcileMarkerList(list, ensureScroll = false) {
      scheduleReconcileMarkerList(list, null, ensureScroll);
    },
  };
}

export const createWatchPanelsController = createActivePanelItemSync;
