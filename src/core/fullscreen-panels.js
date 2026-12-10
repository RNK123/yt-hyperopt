import {
  attachFullscreenListeners,
  extractCurrentVideoId,
  isEditableTarget,
  isFn,
  isStr,
  onSharedEvent,
  parseTimeParamSeconds,
  runWhenDomReady,
  whenDocRootReady,
} from './dom-helpers.js';

/**
 * On-demand fullscreen panels overlay for fastFullscreen (#movie_player fullscreen).
 *
 * Keeps fullscreen enter/exit completely free of DOM reparenting work. When the user
 * explicitly requests panels in fullscreen (toggle button, .ytp-chapter-title click,
 * wheel-down gesture, or plain 'P' key), moves YouTube's existing chapters/description
 * engagement panel and ytd-comments#comments into a right-side overlay inside
 * #movie_player, and restores them to their exact original parent/nextSibling on close
 * (or lazily after ~2 rAFs on fullscreen exit).
 */

export const FSP_BTN_ID = 'ytho-fs-panels-btn';
export const FSP_OVERLAY_ID = 'ytho-fs-panels-overlay';
const FSP_ATTR_ENABLED = 'data-ytho-fsp';
const FSP_ATTR_OPEN = 'data-ytho-fsp-open';
const FSP_SVG_NS = 'http://www.w3.org/2000/svg';
const FSP_WHEEL_THRESHOLD = 20;

const FSP_CHAPTER_PANEL_SELECTORS = [
  'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-macro-markers-description-chapters"]',
  'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-macro-markers-auto-chapters"]',
  'ytd-engagement-panel-section-list-renderer[target-id^="engagement-panel-macro-markers"]',
  'ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-structured-description"]',
];

const FSP_CHAPTER_TRIGGER_SELECTOR =
  '.ytp-chapter-title, .ytp-chapter-title-content, .ytp-chapter-container';
const FSP_WHEEL_IGNORE_SELECTOR =
  '.ytp-popup, .ytp-settings-menu, .ytp-panel-menu, .ytp-chrome-bottom';

function fspParseClockSeconds(text) {
  if (!isStr(text)) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    const n = Number(parts[i]);
    if (!Number.isFinite(n) || n < 0 || !/^\d+$/.test(parts[i])) return null;
    total = total * 60 + n;
  }
  return total;
}

function fspParseTimeHrefSeconds(rawHref, win) {
  if (!isStr(rawHref) || !rawHref) return null;
  const tMatch = /[?&#]t=([^&#]+)/i.exec(rawHref);
  if (!tMatch) return null;
  const rawT = tMatch[1];
  if (rawT === '0' || rawT === '0s' || rawT === '0S') return 0;
  const sec = parseTimeParamSeconds(rawT);
  if (sec === null) return null;
  // Only seek in-place if the link targets the current video (or has no v= param)
  const linkVid = extractCurrentVideoId(rawHref, win?.location?.origin || 'https://www.youtube.com');
  const curVid = extractCurrentVideoId(win?.location?.href || '');
  if (linkVid && curVid && linkVid !== curVid) return null;
  return sec;
}

function fspCreateSvgIcon(doc) {
  if (!isFn(doc.createElementNS)) return null;
  const svg = doc.createElementNS(FSP_SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '20');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = doc.createElementNS(FSP_SVG_NS, 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute(
    'd',
    'M3 5c0-1.1.9-2 2-2h14c1.1 0 2 .9 2 2v14c0 1.1-.9 2-2 2H5c-1.1 0-2-.9-2-2V5zm2 0v14h8V5H5zm10 0v14h4V5h-4z'
  );
  svg.appendChild(path);
  return svg;
}

export function installFullscreenPanels(ctx) {
  const { win, doc, config, natives } = ctx;
  if (!doc || !win) {
    return {
      isOpen: () => false,
      open: () => false,
      close: () => {},
      toggle: () => false,
      updateConfig: () => {},
      destroy: () => {},
    };
  }

  let isOpen = false;
  let activeTab = 'chapters';
  let activePlayer = null;
  let btnEl = null;
  let overlayEl = null;
  let chaptersTabBtn = null;
  let commentsTabBtn = null;
  let chaptersSlot = null;
  let commentsSlot = null;
  let chaptersEmptyEl = null;
  let commentsEmptyEl = null;

  let pendingRestoreRaf1 = null;
  let pendingRestoreRaf2 = null;
  let pendingRestoreTimer = null;
  let pendingMountTimer = null;

  const movedRecords = [];
  const movedByNode = new Set();

  function isActive() {
    return Boolean(config.enabled && config.fastFullscreen);
  }

  function syncRootAttr() {
    const root = doc.documentElement;
    if (!root) return;
    if (isActive()) {
      root.setAttribute?.(FSP_ATTR_ENABLED, '1');
    } else {
      root.removeAttribute?.(FSP_ATTR_ENABLED);
    }
  }

  function getFullscreenEl() {
    return doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement || null;
  }

  function getFullscreenPlayer() {
    const el = getFullscreenEl();
    return el && el.id === 'movie_player' ? el : null;
  }

  function cancelPendingRestore() {
    if (pendingRestoreRaf1 !== null) {
      natives?.cancelAnimationFrame?.(pendingRestoreRaf1);
      pendingRestoreRaf1 = null;
    }
    if (pendingRestoreRaf2 !== null) {
      natives?.cancelAnimationFrame?.(pendingRestoreRaf2);
      pendingRestoreRaf2 = null;
    }
    if (pendingRestoreTimer !== null) {
      natives?.clearTimeout?.(pendingRestoreTimer);
      pendingRestoreTimer = null;
    }
  }

  function restoreNodes() {
    for (let i = movedRecords.length - 1; i >= 0; i--) {
      const rec = movedRecords[i];
      try {
        if (rec.isPanel) {
          if (rec.hadVisibility) {
            rec.node.setAttribute?.('visibility', rec.prevVisibility);
          } else {
            rec.node.removeAttribute?.('visibility');
          }
        }
        if (rec.parent) {
          if (rec.nextSibling && rec.nextSibling.parentNode === rec.parent) {
            rec.parent.insertBefore(rec.node, rec.nextSibling);
          } else {
            rec.parent.appendChild(rec.node);
          }
        }
      } catch {}
    }
    movedRecords.length = 0;
    movedByNode.clear();
  }

  function finishCloseVisuals() {
    if (overlayEl) overlayEl.hidden = true;
    activePlayer?.removeAttribute?.(FSP_ATTR_OPEN);
    if (btnEl) btnEl.setAttribute?.('aria-pressed', 'false');
    activePlayer = null;
  }

  function close({ deferred = false } = {}) {
    if (!isOpen && movedRecords.length === 0) return;
    isOpen = false;

    if (!deferred) {
      cancelPendingRestore();
      restoreNodes();
      finishCloseVisuals();
      return;
    }

    cancelPendingRestore();
    const runRestore = () => {
      pendingRestoreRaf1 = null;
      pendingRestoreRaf2 = null;
      pendingRestoreTimer = null;
      if (isOpen) return;
      restoreNodes();
      finishCloseVisuals();
    };

    if (isFn(natives?.requestAnimationFrame)) {
      pendingRestoreRaf1 = natives.requestAnimationFrame(() => {
        pendingRestoreRaf1 = null;
        if (isOpen) return;
        pendingRestoreRaf2 = natives.requestAnimationFrame(runRestore);
      });
    } else if (isFn(natives?.setTimeout)) {
      pendingRestoreTimer = natives.setTimeout(runRestore, 32);
    } else {
      runRestore();
    }
  }

  function findChapterPanel() {
    if (!isFn(doc.querySelector)) return null;
    for (let i = 0; i < FSP_CHAPTER_PANEL_SELECTORS.length; i++) {
      const el = doc.querySelector(FSP_CHAPTER_PANEL_SELECTORS[i]);
      if (el) return el;
    }
    return null;
  }

  function findCommentsEl() {
    if (!isFn(doc.querySelector)) return null;
    return doc.querySelector('ytd-comments#comments') || doc.getElementById?.('comments') || null;
  }

  function expandEngagementPanel(panel) {
    if (!panel) return;
    const currentVis = panel.getAttribute?.('visibility');
    if (currentVis === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') return;
    const targetId = panel.getAttribute?.('target-id');
    if (targetId && isFn(win.CustomEvent)) {
      const host = doc.querySelector?.('ytd-watch-flexy, ytd-watch-grid, ytd-app') || doc;
      if (isFn(host?.dispatchEvent)) {
        try {
          host.dispatchEvent(
            new win.CustomEvent('yt-action', {
              bubbles: true,
              composed: true,
              detail: {
                actionName: 'yt-change-engagement-panel-visibility-action',
                args: [{ targetId, visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED' }],
                optionalAction: true,
                returnValue: [],
              },
            })
          );
        } catch {}
      }
    }
    panel.setAttribute?.('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
  }

  function moveNodeToSlot(node, slot, isPanel) {
    if (!node || !slot) return false;
    if (movedByNode.has(node)) {
      if (node.parentNode !== slot) slot.appendChild(node);
      return true;
    }
    const parent = node.parentNode;
    if (!parent) return false;
    const hadVisibility = isPanel && isFn(node.hasAttribute) ? node.hasAttribute('visibility') : false;
    const prevVisibility = isPanel && isFn(node.getAttribute) ? node.getAttribute('visibility') : null;
    movedRecords.push({
      node,
      parent,
      nextSibling: node.nextSibling || null,
      isPanel,
      hadVisibility,
      prevVisibility,
    });
    movedByNode.add(node);
    if (isPanel) expandEngagementPanel(node);
    slot.appendChild(node);
    return true;
  }

  function seekPlayer(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return false;
    const player = getFullscreenPlayer() || doc.getElementById?.('movie_player');
    if (isFn(player?.seekTo)) {
      try {
        player.seekTo(seconds, true);
        return true;
      } catch {}
    }
    const video = player?.querySelector?.('video.html5-main-video, video') || doc.querySelector?.('video');
    if (video && typeof video.currentTime === 'number') {
      try {
        video.currentTime = seconds;
        return true;
      } catch {}
    }
    return false;
  }

  function handleOverlayClick(ev) {
    const target = ev?.target;
    if (target && !ev.defaultPrevented && isFn(target.closest)) {
      const anchor = target.closest('a[href]');
      let seekSec = anchor ? fspParseTimeHrefSeconds(anchor.getAttribute?.('href') || anchor.href || '', win) : null;
      if (seekSec === null) {
        const chapterItem = target.closest('ytd-macro-markers-list-item-renderer');
        if (chapterItem) {
          const timeEl = chapterItem.querySelector?.('#time, .macro-markers-list-item-time');
          seekSec = fspParseClockSeconds(timeEl?.textContent || '');
        }
      }
      if (seekSec !== null) {
        ev.preventDefault?.();
        seekPlayer(seekSec);
      }
    }
    ev?.stopPropagation?.();
  }

  function setActiveTab(tab) {
    activeTab = tab === 'comments' ? 'comments' : 'chapters';
    if (chaptersTabBtn) chaptersTabBtn.setAttribute?.('aria-selected', activeTab === 'chapters' ? 'true' : 'false');
    if (commentsTabBtn) commentsTabBtn.setAttribute?.('aria-selected', activeTab === 'comments' ? 'true' : 'false');
    if (chaptersSlot) chaptersSlot.hidden = activeTab !== 'chapters';
    if (commentsSlot) commentsSlot.hidden = activeTab !== 'comments';
  }

  function ensureOverlay(player) {
    if (overlayEl) {
      if (overlayEl.parentNode !== player) player.appendChild(overlayEl);
      return overlayEl;
    }

    const root = doc.createElement('div');
    root.id = FSP_OVERLAY_ID;
    root.setAttribute('role', 'complementary');
    root.setAttribute('aria-label', 'Chapters and Comments');
    root.hidden = true;

    const header = doc.createElement('div');
    header.className = 'ytho-fsp-header';

    const tabs = doc.createElement('div');
    tabs.className = 'ytho-fsp-tabs';
    tabs.setAttribute('role', 'tablist');

    const chBtn = doc.createElement('button');
    chBtn.type = 'button';
    chBtn.className = 'ytho-fsp-tab';
    chBtn.setAttribute('role', 'tab');
    chBtn.setAttribute('data-tab', 'chapters');
    chBtn.setAttribute('aria-selected', 'true');
    chBtn.textContent = 'Chapters';
    chBtn.addEventListener?.('click', (ev) => {
      ev.stopPropagation?.();
      setActiveTab('chapters');
    });

    const cmBtn = doc.createElement('button');
    cmBtn.type = 'button';
    cmBtn.className = 'ytho-fsp-tab';
    cmBtn.setAttribute('role', 'tab');
    cmBtn.setAttribute('data-tab', 'comments');
    cmBtn.setAttribute('aria-selected', 'false');
    cmBtn.textContent = 'Comments';
    cmBtn.addEventListener?.('click', (ev) => {
      ev.stopPropagation?.();
      setActiveTab('comments');
    });

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ytho-fsp-close';
    closeBtn.setAttribute('aria-label', 'Close panels');
    closeBtn.setAttribute('title', 'Close (P)');
    closeBtn.textContent = '\u00d7';
    closeBtn.addEventListener?.('click', (ev) => {
      ev.stopPropagation?.();
      close({ deferred: false });
    });

    tabs.appendChild(chBtn);
    tabs.appendChild(cmBtn);
    header.appendChild(tabs);
    header.appendChild(closeBtn);

    const body = doc.createElement('div');
    body.className = 'ytho-fsp-body';

    const chSlot = doc.createElement('div');
    chSlot.className = 'ytho-fsp-slot';
    chSlot.setAttribute('role', 'tabpanel');
    chSlot.setAttribute('data-slot', 'chapters');

    const chEmpty = doc.createElement('div');
    chEmpty.className = 'ytho-fsp-empty';
    chEmpty.textContent = 'No chapters or description available.';
    chEmpty.hidden = true;
    chSlot.appendChild(chEmpty);

    const cmSlot = doc.createElement('div');
    cmSlot.className = 'ytho-fsp-slot';
    cmSlot.setAttribute('role', 'tabpanel');
    cmSlot.setAttribute('data-slot', 'comments');
    cmSlot.hidden = true;

    const cmEmpty = doc.createElement('div');
    cmEmpty.className = 'ytho-fsp-empty';
    cmEmpty.textContent = 'Comments are unavailable.';
    cmEmpty.hidden = true;
    cmSlot.appendChild(cmEmpty);

    body.appendChild(chSlot);
    body.appendChild(cmSlot);
    root.appendChild(header);
    root.appendChild(body);

    // Isolate overlay interactions from #movie_player click/wheel/typing handlers
    const stopProp = (ev) => ev?.stopPropagation?.();
    root.addEventListener?.('click', handleOverlayClick);
    root.addEventListener?.('dblclick', stopProp);
    root.addEventListener?.('mousedown', stopProp);
    root.addEventListener?.('mouseup', stopProp);
    root.addEventListener?.('pointerdown', stopProp);
    root.addEventListener?.('contextmenu', stopProp);
    root.addEventListener?.('wheel', stopProp, { passive: true });
    root.addEventListener?.('keydown', (ev) => {
      if (isEditableTarget(ev?.target)) ev.stopPropagation?.();
    });

    overlayEl = root;
    chaptersTabBtn = chBtn;
    commentsTabBtn = cmBtn;
    chaptersSlot = chSlot;
    commentsSlot = cmSlot;
    chaptersEmptyEl = chEmpty;
    commentsEmptyEl = cmEmpty;

    player.appendChild(root);
    return root;
  }

  function open(preferredTab = null) {
    if (!isActive()) return false;
    const player = getFullscreenPlayer();
    if (!player) return false;

    cancelPendingRestore();
    ensureOverlay(player);
    activePlayer = player;

    const chapterPanel = findChapterPanel();
    const hasChapters = chapterPanel ? moveNodeToSlot(chapterPanel, chaptersSlot, true) : false;

    const commentsEl = findCommentsEl();
    const hasComments = commentsEl ? moveNodeToSlot(commentsEl, commentsSlot, false) : false;

    let tab = preferredTab || activeTab;
    if (tab === 'chapters' && !hasChapters && hasComments) tab = 'comments';
    if (tab === 'comments' && !hasComments && hasChapters) tab = 'chapters';
    setActiveTab(tab);

    if (chaptersTabBtn) {
      const isDesc = chapterPanel?.getAttribute?.('target-id') === 'engagement-panel-structured-description';
      chaptersTabBtn.textContent = isDesc ? 'Description' : 'Chapters';
    }
    if (chaptersEmptyEl) chaptersEmptyEl.hidden = hasChapters;
    if (commentsEmptyEl) commentsEmptyEl.hidden = hasComments;

    overlayEl.hidden = false;
    isOpen = true;
    player.setAttribute?.(FSP_ATTR_OPEN, '1');
    if (btnEl) btnEl.setAttribute?.('aria-pressed', 'true');
    return true;
  }

  function toggle(preferredTab = null) {
    if (isOpen && (!preferredTab || preferredTab === activeTab)) {
      close({ deferred: false });
      return false;
    }
    return open(preferredTab);
  }

  function ensureButton() {
    if (!isActive() || !isFn(doc.createElement)) return null;
    const player = doc.getElementById?.('movie_player') || doc.querySelector?.('#movie_player');
    if (!player) return null;
    const controls = player.querySelector?.('.ytp-right-controls');
    if (!controls) return null;

    if (!btnEl) {
      const btn = doc.createElement('button');
      btn.id = FSP_BTN_ID;
      btn.type = 'button';
      btn.className = 'ytp-button';
      btn.setAttribute('aria-label', 'Chapters & Comments (P)');
      btn.setAttribute('title', 'Chapters & Comments (P)');
      btn.setAttribute('aria-pressed', 'false');
      const icon = fspCreateSvgIcon(doc);
      if (icon) btn.appendChild(icon);
      btn.addEventListener?.('click', (ev) => {
        ev.stopPropagation?.();
        ev.preventDefault?.();
        toggle();
      });
      btnEl = btn;
    }

    if (btnEl.parentNode !== controls) {
      const fsBtn = controls.querySelector?.('.ytp-fullscreen-button');
      if (fsBtn && fsBtn.parentNode === controls) {
        controls.insertBefore(btnEl, fsBtn);
      } else {
        controls.appendChild(btnEl);
      }
    }
    return btnEl;
  }

  function scheduleButtonMount(delayMs = 0) {
    if (!isActive()) return;
    if (btnEl && btnEl.isConnected) return;
    if (pendingMountTimer !== null) return;
    if (delayMs > 0 && isFn(natives?.setTimeout)) {
      pendingMountTimer = natives.setTimeout(() => {
        pendingMountTimer = null;
        ensureButton();
      }, delayMs);
    } else {
      ensureButton();
    }
  }

  function onFullscreenChange() {
    const player = getFullscreenPlayer();
    if (!player) {
      if (pendingMountTimer !== null) {
        natives?.clearTimeout?.(pendingMountTimer);
        pendingMountTimer = null;
      }
      if (isOpen || movedRecords.length > 0) {
        close({ deferred: true });
      }
      return;
    }
    // Zero synchronous work on fullscreen enter: button is already mounted in
    // .ytp-right-controls and revealed purely via CSS :fullscreen. Only if
    // somehow missing (e.g. player recreated), mount lazily after settle.
    if (isActive() && (!btnEl || !btnEl.isConnected)) {
      scheduleButtonMount(250);
    }
  }

  function onDocumentClick(ev) {
    if (!isActive() || !getFullscreenPlayer()) return;
    const target = ev?.target;
    if (!target || !isFn(target.closest)) return;
    if (overlayEl && overlayEl.contains?.(target)) return;
    if (target.closest(FSP_CHAPTER_TRIGGER_SELECTOR)) {
      ev.preventDefault?.();
      ev.stopPropagation?.();
      toggle('chapters');
    }
  }

  function onDocumentWheel(ev) {
    if (!isActive() || isOpen || !getFullscreenPlayer()) return;
    if (!ev || !(ev.deltaY > FSP_WHEEL_THRESHOLD)) return;
    const target = ev.target;
    if (overlayEl && target && overlayEl.contains?.(target)) return;
    if (target?.closest?.(FSP_WHEEL_IGNORE_SELECTOR)) return;
    open();
  }

  function onDocumentKeyDown(ev) {
    if (!isActive() || !getFullscreenPlayer()) return;
    if (!ev || ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
    if (ev.key !== 'p' && ev.key !== 'P' && ev.code !== 'KeyP') return;
    if (isEditableTarget(ev.target)) return;
    ev.preventDefault?.();
    ev.stopPropagation?.();
    toggle();
  }

  function onNavigateStart() {
    if (isOpen || movedRecords.length > 0) {
      close({ deferred: false });
    }
  }

  function onNavigateFinish() {
    if (isActive()) ensureButton();
  }

  const disposers = [
    attachFullscreenListeners(doc, config, onFullscreenChange, null, { skipPointer: true }),
    onSharedEvent(doc, 'click', onDocumentClick, { capture: true, passive: false }),
    onSharedEvent(doc, 'wheel', onDocumentWheel, { capture: true, passive: true }),
    onSharedEvent(doc, 'keydown', onDocumentKeyDown, { capture: true, passive: false }),
    onSharedEvent(win, 'yt-navigate-start', onNavigateStart, { passive: true }),
    onSharedEvent(win, 'yt-navigate-finish', onNavigateFinish, { passive: true }),
  ];

  if (doc.documentElement) {
    syncRootAttr();
  } else {
    whenDocRootReady(doc, win, syncRootAttr);
  }

  runWhenDomReady(ctx, () => {
    syncRootAttr();
    ensureButton();
  });

  function updateConfig(changedKeys) {
    if (changedKeys && !changedKeys.has('enabled') && !changedKeys.has('fastFullscreen')) return;
    syncRootAttr();
    if (!isActive()) {
      if (isOpen || movedRecords.length > 0) close({ deferred: false });
    } else {
      ensureButton();
    }
  }

  function destroy() {
    if (pendingMountTimer !== null) {
      natives?.clearTimeout?.(pendingMountTimer);
      pendingMountTimer = null;
    }
    close({ deferred: false });
    for (let i = 0; i < disposers.length; i++) {
      try { disposers[i](); } catch {}
    }
    disposers.length = 0;
    try { btnEl?.remove?.(); } catch {}
    try { overlayEl?.remove?.(); } catch {}
    doc.documentElement?.removeAttribute?.(FSP_ATTR_ENABLED);
    btnEl = null;
    overlayEl = null;
  }

  return {
    isOpen: () => isOpen,
    open,
    close,
    toggle,
    updateConfig,
    destroy,
  };
}
