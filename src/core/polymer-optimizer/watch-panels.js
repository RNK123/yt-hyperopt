import { enqueueMicrotask, isFn, onSharedEvent } from '../dom-helpers.js';

export const WATCH_UI_EXPANDED_VIS = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
const WATCH_UI_SET_ACTIVE_PANEL_ITEM = 'yt-set-active-panel-item-action';

export function watchUiFindPanelByTargetId(host, doc, targetId) {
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
  let awaitingPanelsStamp = false;
  let replayingActivePanelItem = false;
  let replayScheduled = false;
  let replayRetryTimer = null;
  let replayRetryCount = 0;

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
      const panel = watchUiFindPanelByTargetId(host, doc, panelTargetId);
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

  function resyncExpanded(host) {
    if (lastActivePanelItems.size === 0 || !config.enabled) return;
    for (const [panelTargetId, entry] of lastActivePanelItems.entries()) {
      const panel = watchUiFindPanelByTargetId(host, doc, panelTargetId);
      if (!panel) continue;
      const vis = panel.getAttribute?.('visibility') || panel.visibility;
      if (vis !== WATCH_UI_EXPANDED_VIS) continue;
      if (!isPanelContentReady(panel)) {
        pendingActivePanelItems.set(panelTargetId, entry);
        scheduleReplay(host);
        continue;
      }
      const list = isFn(panel.querySelector) ? panel.querySelector('ytd-macro-markers-list-renderer') : null;
      if (!list) continue;
      const hasActiveDom = Boolean(isFn(list.querySelector) && list.querySelector('ytd-macro-markers-list-item-renderer[active], macro-markers-panel-item-view-model[active]'));
      const listCtrl = list.polymerController || list.inst || list;
      const sc = listCtrl?.scrollController;
      if (!hasActiveDom || !sc?.activeItem) dispatchActivePanelItem(host, panel, entry);
      const raf = isFn(win?.requestAnimationFrame) ? win.requestAnimationFrame.bind(win) : null;
      if (raf && (entry.itemIndex ?? 0) > 0) {
        raf(() => {
          const curSc = (list.polymerController || list.inst || list)?.scrollController;
          if (!curSc || curSc.browsingMode || !curSc.activeItem) return;
          if (curSc.containerElement && curSc.containerElement.scrollTop === 0) {
            try { curSc.scrollToItem?.(curSc.activeItem); } catch {}
          }
        });
      }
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
      const panel = watchUiFindPanelByTargetId(host, doc, panelTargetId);
      if (awaitingPanelsStamp || hasPendingDeferredPanels() || !isPanelContentReady(panel)) pendingActivePanelItems.set(panelTargetId, entry);
      else pendingActivePanelItems.delete(panelTargetId);
    }, { capture: true, passive: true });
    onSharedEvent(win, 'yt-navigate-start', () => {
      pendingActivePanelItems.clear();
      lastActivePanelItems.clear();
      clearReplayRetry();
      awaitingPanelsStamp = true;
      onNavigateReset?.();
    }, { passive: true });
  }

  return {
    onPanelsStamped(host) {
      awaitingPanelsStamp = false;
      if (pendingActivePanelItems.size > 0) scheduleReplay(host);
    },
    onPanelVisibilityOrExpand(host, forceResync = false) {
      if (pendingActivePanelItems.size > 0) scheduleReplay(host);
      if (forceResync || lastActivePanelItems.size > 0) enqueueMicrotask(win, () => resyncExpanded(host));
    },
  };
}
