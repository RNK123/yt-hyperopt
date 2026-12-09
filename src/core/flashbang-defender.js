import { attachFullscreenListeners, clearTimer, findActiveOrPrimaryVideo, getPrimaryPlayer, hasAnyKey, isFn, isMediaPath, isShortsHref, isStr, onSharedEvent, runWhenDomReady, whenDocRootReady } from './dom-helpers.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const FB_KEYS = new Set(['enabled', 'flashbangDefender', 'flashbangBrightness', 'flashbangContrast']);
const FB_PREVIEW_KEYS = new Set(['flashbangDefender', 'flashbangBrightness', 'flashbangContrast']);
const FB_BRIGHT_MIN = 20;
const FB_BRIGHT_MAX = 95;
const FB_BRIGHT_DEFAULT = 55;
const FB_CONTRAST_MIN = 80;
const FB_CONTRAST_MAX = 130;
const FB_CONTRAST_DEFAULT = 100;
const FB_WHEEL_STEP = 5;
const SHORTS_ACTIONS_SELECTORS = [
  'ytd-reel-video-renderer[is-active] reel-action-bar-view-model',
  'ytd-reel-video-renderer[is-active] #actions.ytd-reel-player-overlay-renderer',
  'ytd-reel-video-renderer[is-active] #actions',
  'ytd-reel-video-renderer-cow[is-active] reel-action-bar-view-model',
  'ytd-reel-video-renderer-cow[is-active] #actions',
  'ytd-shorts reel-action-bar-view-model',
  'ytd-shorts ytd-reel-player-overlay-renderer #actions',
  'ytd-shorts #actions',
];

function clampBrightness(v) {
  return Math.max(FB_BRIGHT_MIN, Math.min(FB_BRIGHT_MAX, Math.round(v)));
}

function isShortsPathname(pathname) {
  return isStr(pathname) && (pathname === '/shorts' || pathname.startsWith('/shorts/'));
}

// Native MV3 content.css applies the Flash Bang filter rules at document_start
// keyed on html[data-ytho-fb="1"] and --ytho-fb-bright / --ytho-fb-contrast.
export function installFlashbangDefender(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  let btnEl = null;
  let svgEl = null;
  let boltEl = null;
  let slashEl = null;
  let watchLabelEl = null;
  let shortsWrapEl = null;
  let shortsBtnEl = null;
  let shortsSvgEl = null;
  let shortsBoltEl = null;
  let shortsSlashEl = null;
  let shortsLabelEl = null;
  let popoverEl = null;
  let popoverControls = null;
  let retryTimer = null;
  let shortsRelocateTimer = null;
  let sliderSaveTimer = null;
  let fsRefreshTimer1 = null;
  let fsRefreshTimer2 = null;
  let previewState = null;
  let lastBtnStateKey = -1;
  let lastShortsBtnStateKey = -1;
  let lastFilterKey = -1;

  function applyConfigChange(partial) {
    if (isFn(ctx.onConfigChange)) {
      ctx.onConfigChange(partial);
    } else {
      Object.assign(config, partial);
    }
    syncFilterState();
    updateButtonVisual();
  }

  function commitPreview() {
    if (!previewState) return;
    const toSave = previewState;
    previewState = null;
    applyConfigChange({
      flashbangDefender: toSave.enabled,
      flashbangBrightness: toSave.brightness,
      flashbangContrast: toSave.contrast,
    });
  }

  function clearSliderSaveTimer() {
    sliderSaveTimer = clearTimer(natives, sliderSaveTimer);
  }

  function scheduleSliderSave() {
    clearSliderSaveTimer();
    sliderSaveTimer = natives.setTimeout(() => {
      sliderSaveTimer = null;
      commitPreview();
    }, 150);
  }

  function flushSliderSave() {
    clearSliderSaveTimer();
    commitPreview();
  }

  function getEffectiveState() {
    const fbOn = previewState ? previewState.enabled : config.flashbangDefender;
    return {
      isEnabled: Boolean(config.enabled && fbOn),
      brightPct: (previewState ? previewState.brightness : config.flashbangBrightness) || FB_BRIGHT_DEFAULT,
      contrastPct: (previewState ? previewState.contrast : config.flashbangContrast) || FB_CONTRAST_DEFAULT,
    };
  }

  function syncFilterState() {
    if (doc && !doc.head && !doc.documentElement) {
      whenDocRootReady(doc, win, syncFilterState);
    }
    const root = doc?.documentElement;
    const { isEnabled, brightPct, contrastPct } = getEffectiveState();
    const filterKey = (isEnabled ? 1 : 0) | ((brightPct & 0xff) << 1) | ((contrastPct & 0xff) << 9);
    if (root && filterKey === lastFilterKey) return;

    if (root) {
      lastFilterKey = filterKey;
      if (isEnabled) {
        root.setAttribute?.('data-ytho-fb', '1');
        const bright = (brightPct / 100).toFixed(2);
        const contrast = (contrastPct / 100).toFixed(2);
        const filterVal =
          contrastPct === 100 ? `brightness(${bright})` : `brightness(${bright}) contrast(${contrast})`;
        if (contrastPct !== 100) {
          root.setAttribute?.('data-ytho-fb-contrast', '1');
        } else {
          root.removeAttribute?.('data-ytho-fb-contrast');
        }
        const setVar = (k, v) =>
          isFn(root.style?.setProperty) ? root.style.setProperty(k, v) : (root.style[k] = v);
        if (root.style) {
          for (const [k, v] of [
            ['--ytho-fb-bright', bright],
            ['--ytho-fb-contrast', contrast],
            ['--ytho-fb-filter', filterVal],
          ]) {
            setVar(k, v);
          }
        }
      } else {
        root.removeAttribute?.('data-ytho-fb');
        root.removeAttribute?.('data-ytho-fb-contrast');
      }
    }

    stats.fbEnabled = isEnabled;
    stats.fbBrightnessPct = isEnabled ? brightPct : 100;
  }

  function updateButtonVisual() {
    const { isEnabled, brightPct, contrastPct } = getEffectiveState();
    const stateKey = (isEnabled ? 1 : 0) | ((brightPct & 0xff) << 1) | ((contrastPct & 0xff) << 9);
    const ariaPressed = isEnabled ? 'true' : 'false';
    const ariaLabel = isEnabled ? `Flash Bang Defender (${brightPct}%)` : 'Flash Bang Defender (désactivé)';
    const labelText = isEnabled ? `${brightPct}%` : 'Off';
    const labelColor = isEnabled ? '#ffb300' : 'var(--yt-spec-text-secondary, #aaa)';

    const applyBtnCommonVisual = (btn, svg, bolt, slash, label) => {
      btn.setAttribute('aria-pressed', ariaPressed);
      btn.setAttribute('aria-label', ariaLabel);
      btn.removeAttribute?.('title');
      if (svg?.style) svg.style.opacity = isEnabled ? '1' : '0.45';
      if (bolt) bolt.setAttribute?.('fill', isEnabled ? '#ffb300' : 'currentColor');
      if (slash?.style) slash.style.display = isEnabled ? 'none' : 'block';
      if (label) {
        label.textContent = labelText;
        if (label.style) label.style.color = labelColor;
      }
    };

    if (btnEl && stateKey !== lastBtnStateKey) {
      lastBtnStateKey = stateKey;
      applyBtnCommonVisual(btnEl, svgEl, boltEl, slashEl, watchLabelEl);
    }

    if (shortsBtnEl && stateKey !== lastShortsBtnStateKey) {
      lastShortsBtnStateKey = stateKey;
      applyBtnCommonVisual(shortsBtnEl, shortsSvgEl, shortsBoltEl, shortsSlashEl, shortsLabelEl);
      if (shortsBtnEl.style) {
        shortsBtnEl.style.boxShadow = isEnabled ? 'inset 0 0 0 1.5px rgba(255,179,0,0.65)' : 'none';
      }
    }
  }

  function syncPopoverControls() {
    if (!popoverControls) return;
    const { brightPct: bright, contrastPct: contrast } = getEffectiveState();
    popoverControls.brightCtrl.inp.value = String(bright);
    popoverControls.brightCtrl.lbl.textContent = `Luminosité fixe: ${bright}%`;
    popoverControls.contrastCtrl.inp.value = String(contrast);
    popoverControls.contrastCtrl.lbl.textContent = `Contraste: ${contrast}%`;
  }

  let popoverDismissBound = false;
  const onPopoverPointerDown = (e) => {
    if (!popoverEl) return;
    const t = e.target;
    if (popoverEl.contains?.(t) || btnEl?.contains?.(t) || shortsWrapEl?.contains?.(t)) return;
    closePopover();
  };
  const onPopoverKeyDown = (e) => {
    if (popoverEl && e.key === 'Escape') closePopover();
  };

  function bindPopoverDismiss() {
    if (popoverDismissBound) return;
    popoverDismissBound = true;
    doc.addEventListener?.('pointerdown', onPopoverPointerDown, { passive: true });
    win.addEventListener?.('keydown', onPopoverKeyDown, { passive: true });
  }

  function unbindPopoverDismiss() {
    if (!popoverDismissBound) return;
    popoverDismissBound = false;
    doc.removeEventListener?.('pointerdown', onPopoverPointerDown);
    win.removeEventListener?.('keydown', onPopoverKeyDown);
  }

  function closePopover() {
    unbindPopoverDismiss();
    try {
      flushSliderSave();
    } finally {
      if (popoverEl) {
        popoverEl.remove();
        popoverEl = null;
        popoverControls = null;
      }
    }
  }

  function openPopover() {
    if (popoverEl) {
      const wasDetached = popoverEl.isConnected === false;
      closePopover();
      if (!wasDetached) return;
    }
    const player = getPrimaryPlayer(doc, win.location?.href) || doc.body;
    if (!player) return;

    const pop = doc.createElement('div');
    pop.id = 'yt-hyperopt-fb-popover';
    pop.style.cssText =
      'position:absolute;bottom:56px;right:16px;z-index:2100;width:230px;padding:10px 12px;' +
      'border-radius:8px;background:rgba(20,20,24,0.95);color:#fff;' +
      'border:1px solid rgba(255,255,255,0.16);font:12px/1.4 system-ui,sans-serif;' +
      'box-shadow:0 8px 24px rgba(0,0,0,0.55);display:flex;flex-direction:column;gap:8px;';

    const title = doc.createElement('div');
    title.textContent = 'Flash Bang Defender (Fixe)';
    title.style.cssText = 'font-weight:700;color:#ffb300;';
    pop.appendChild(title);

    const mkSlider = (labelFn, min, max, val, onPreview) => {
      const wrap = doc.createElement('label');
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:2px;font-size:11px;';
      const lbl = doc.createElement('span');
      lbl.textContent = labelFn(val);
      const inp = doc.createElement('input');
      inp.type = 'range';
      inp.min = String(min);
      inp.max = String(max);
      inp.value = String(val);
      inp.addEventListener('input', () => {
        const n = Number(inp.value);
        lbl.textContent = labelFn(n);
        onPreview(n);
        syncFilterState();
        updateButtonVisual();
        scheduleSliderSave();
      });
      inp.addEventListener('change', () => {
        const n = Number(inp.value);
        lbl.textContent = labelFn(n);
        onPreview(n);
        flushSliderSave();
      });
      wrap.appendChild(lbl);
      wrap.appendChild(inp);
      return { wrap, inp, lbl };
    };

    const brightCtrl = mkSlider(
      (v) => `Luminosité fixe: ${v}%`,
      FB_BRIGHT_MIN,
      FB_BRIGHT_MAX,
      config.flashbangBrightness || FB_BRIGHT_DEFAULT,
      (v) => {
        previewState = {
          enabled: true,
          brightness: v,
          contrast: previewState ? previewState.contrast : (config.flashbangContrast || FB_CONTRAST_DEFAULT),
        };
      }
    );
    pop.appendChild(brightCtrl.wrap);

    const contrastCtrl = mkSlider(
      (v) => `Contraste: ${v}%`,
      FB_CONTRAST_MIN,
      FB_CONTRAST_MAX,
      config.flashbangContrast || FB_CONTRAST_DEFAULT,
      (v) => {
        previewState = {
          enabled: true,
          brightness: previewState ? previewState.brightness : (config.flashbangBrightness || FB_BRIGHT_DEFAULT),
          contrast: v,
        };
      }
    );
    pop.appendChild(contrastCtrl.wrap);

    const resetBtn = doc.createElement('button');
    resetBtn.type = 'button';
    resetBtn.textContent = `Réinitialiser (${FB_BRIGHT_DEFAULT}% / ${FB_CONTRAST_DEFAULT}%)`;
    resetBtn.style.cssText =
      'padding:5px 8px;border-radius:5px;border:1px solid #444;background:#2a2a34;color:#fff;cursor:pointer;font-size:11px;';
    resetBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      clearSliderSaveTimer();
      previewState = null;
      brightCtrl.inp.value = String(FB_BRIGHT_DEFAULT);
      brightCtrl.lbl.textContent = `Luminosité fixe: ${FB_BRIGHT_DEFAULT}%`;
      contrastCtrl.inp.value = String(FB_CONTRAST_DEFAULT);
      contrastCtrl.lbl.textContent = `Contraste: ${FB_CONTRAST_DEFAULT}%`;
      applyConfigChange({ flashbangBrightness: FB_BRIGHT_DEFAULT, flashbangContrast: FB_CONTRAST_DEFAULT });
    });
    pop.appendChild(resetBtn);

    const stopBubble = (e) => e.stopPropagation();
    for (const ev of ['click', 'dblclick', 'mousedown', 'pointerdown']) pop.addEventListener(ev, stopBubble);
    pop.addEventListener('wheel', stopBubble, { passive: true });
    player.appendChild(pop);
    popoverEl = pop;
    popoverControls = { brightCtrl, contrastCtrl };
    bindPopoverDismiss();
  }

  function createShieldIcon(width, height) {
    if (!isFn(doc.createElementNS)) return { svg: null, bolt: null, slash: null };
    const mkSvg = (tag, attrs) => {
      const el = doc.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    };
    const svg = mkSvg('svg', { viewBox: '6 5 24 26', width, height, 'aria-hidden': 'true' });
    const shield = mkSvg('path', {
      d: 'M18 7l-9 3.6v6.9c0 5.4 3.8 10.4 9 11.8 5.2-1.4 9-6.4 9-11.8v-6.9L18 7z',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linejoin': 'round',
    });
    const bolt = mkSvg('path', {
      d: 'M19.5 12.5L14.8 19h3.2l-1.5 5.5 4.7-6.5H18l1.5-5.5z',
      fill: 'currentColor',
    });
    const slash = mkSvg('line', {
      x1: '9',
      y1: '27',
      x2: '27',
      y2: '9',
      stroke: 'currentColor',
      'stroke-width': '2.2',
      'stroke-linecap': 'round',
    });

    svg.appendChild(shield);
    svg.appendChild(bolt);
    svg.appendChild(slash);
    return { svg, bolt, slash };
  }

  function handleButtonClick(e) {
    e.stopPropagation();
    clearSliderSaveTimer();
    const pending = previewState;
    previewState = null;
    const nextEnabled = !(pending ? pending.enabled : config.flashbangDefender);
    applyConfigChange(
      pending
        ? {
            flashbangDefender: nextEnabled,
            flashbangBrightness: pending.brightness,
            flashbangContrast: pending.contrast,
          }
        : { flashbangDefender: nextEnabled }
    );
  }

  function handleButtonContextMenu(e) {
    e.preventDefault();
    e.stopPropagation();
    openPopover();
  }

  function insertFirst(parent, child) {
    if (isFn(parent.insertBefore)) parent.insertBefore(child, parent.firstChild || null);
    else parent.appendChild(child);
  }

  function bindButtonEvents(btn) {
    btn.addEventListener('click', handleButtonClick);
    btn.addEventListener('contextmenu', handleButtonContextMenu);
    btn.addEventListener('wheel', handleButtonWheel, { passive: false });
  }

  function handleButtonWheel(e) {
    const dy = typeof e?.deltaY === 'number' ? e.deltaY : 0;
    if (dy === 0) return;
    e.preventDefault?.();
    e.stopPropagation?.();
    const cur = getEffectiveState().brightPct;
    const next = clampBrightness(cur + (dy < 0 ? FB_WHEEL_STEP : -FB_WHEEL_STEP));
    previewState = {
      enabled: true,
      brightness: next,
      contrast: previewState ? previewState.contrast : (config.flashbangContrast || 100),
    };
    syncFilterState();
    updateButtonVisual();
    syncPopoverControls();
    scheduleSliderSave();
  }

  function ensurePlayerButton() {
    if (win !== win.top) return null;
    syncFilterState();
    const moviePlayer = doc.getElementById?.('movie_player') || doc.querySelector?.('#movie_player');
    const controls =
      moviePlayer?.querySelector?.('.ytp-right-controls') ||
      doc.querySelector?.('.ytp-right-controls');
    if (!controls || !isFn(doc.createElement)) return null;
    if (
      (controls.closest?.('#inline-preview-player') || controls.closest?.('#shorts-player')) &&
      !controls.closest?.('#movie_player')
    ) {
      return null;
    }

    const existing = doc.getElementById?.('yt-hyperopt-fb-btn');
    if (existing) {
      if (existing.parentNode === controls) {
        btnEl = existing;
        watchLabelEl = doc.getElementById?.('yt-hyperopt-fb-label') || watchLabelEl;
        updateButtonVisual();
        return existing;
      }
      existing.remove?.();
    }

    const btn = doc.createElement('button');
    btn.id = 'yt-hyperopt-fb-btn';
    btn.className = 'ytp-button';
    btn.type = 'button';
    btn.style.cssText =
      'position:relative;display:inline-flex;align-items:center;justify-content:center;vertical-align:top;' +
      'width:auto;min-width:0;padding:0 10px;gap:5px;border-radius:999px;';

    const { svg, bolt, slash } = createShieldIcon('20', '22');
    if (svg) {
      if (svg.style) svg.style.cssText = 'width:20px;height:22px;padding:0;margin:0;flex-shrink:0;display:block;';
      btn.appendChild(svg);
      svgEl = svg;
      boltEl = bolt;
      slashEl = slash;
    }

    const label = doc.createElement('span');
    label.id = 'yt-hyperopt-fb-label';
    label.style.cssText =
      'font:600 12px/1 Roboto,Arial,sans-serif;font-variant-numeric:tabular-nums;letter-spacing:0.01em;' +
      'white-space:nowrap;user-select:none;pointer-events:none;color:#ffb300;min-width:26px;' +
      'text-shadow:0 1px 2px rgba(0,0,0,0.65);';
    btn.appendChild(label);
    watchLabelEl = label;

    bindButtonEvents(btn);
    insertFirst(controls, btn);

    btnEl = btn;
    lastBtnStateKey = -1;
    updateButtonVisual();
    return btn;
  }

  function findShortsActionsContainer() {
    if (!isFn(doc.querySelector)) return null;
    const fast = doc.querySelector('ytd-reel-video-renderer[is-active] reel-action-bar-view-model');
    if (fast) return fast;
    const shortsRoot = doc.querySelector('ytd-shorts');
    if (shortsRoot && isFn(shortsRoot.querySelector)) {
      const activeReel = shortsRoot.querySelector('ytd-reel-video-renderer[is-active], ytd-reel-video-renderer-cow[is-active]');
      if (activeReel && isFn(activeReel.querySelector)) {
        const bar = activeReel.querySelector('reel-action-bar-view-model, #actions.ytd-reel-player-overlay-renderer, #actions');
        if (bar) return bar;
      }
      return shortsRoot.querySelector('reel-action-bar-view-model, #actions.ytd-reel-player-overlay-renderer, #actions') || null;
    }
    for (let i = 1; i < SHORTS_ACTIONS_SELECTORS.length; i++) {
      const el = doc.querySelector(SHORTS_ACTIONS_SELECTORS[i]);
      if (el) return el;
    }
    return null;
  }

  function ensureShortsButton() {
    if (win !== win.top) return null;
    syncFilterState();
    if (!isFn(doc.createElement)) return null;
    const actions = findShortsActionsContainer();
    if (!actions) return null;

    const existingWrap = doc.getElementById?.('yt-hyperopt-fb-shorts-wrap');
    if (existingWrap) {
      if (existingWrap.parentNode !== actions) insertFirst(actions, existingWrap);
      shortsWrapEl = existingWrap;
      shortsBtnEl = doc.getElementById?.('yt-hyperopt-fb-shorts-btn') || shortsBtnEl;
      updateButtonVisual();
      return shortsBtnEl || existingWrap;
    }

    const wrap = doc.createElement('div');
    wrap.id = 'yt-hyperopt-fb-shorts-wrap';
    wrap.style.cssText =
      'display:flex;flex-direction:column;align-items:center;margin:0 0 12px 0;' +
      'position:relative;pointer-events:auto;';

    const btn = doc.createElement('button');
    btn.id = 'yt-hyperopt-fb-shorts-btn';
    btn.type = 'button';
    btn.style.cssText =
      'position:relative;width:48px;height:48px;border-radius:50%;border:none;cursor:pointer;' +
      'display:flex;align-items:center;justify-content:center;padding:0;outline:none;' +
      'background:var(--yt-spec-badge-chip-background,rgba(255,255,255,0.1));' +
      'color:var(--yt-spec-text-primary,#fff);';

    const { svg, bolt, slash } = createShieldIcon('20', '22');
    if (svg) {
      btn.appendChild(svg);
      shortsSvgEl = svg;
      shortsBoltEl = bolt;
      shortsSlashEl = slash;
    }

    const label = doc.createElement('span');
    label.id = 'yt-hyperopt-fb-shorts-label';
    label.style.cssText =
      'font:500 12px/1.3 Roboto,Arial,sans-serif;margin-top:4px;text-align:center;' +
      'user-select:none;pointer-events:none;color:#ffb300;';
    shortsLabelEl = label;

    bindButtonEvents(btn);
    wrap.appendChild(btn);
    wrap.appendChild(label);
    insertFirst(actions, wrap);

    shortsWrapEl = wrap;
    shortsBtnEl = btn;
    lastShortsBtnStateKey = -1;
    updateButtonVisual();
    return btn;
  }

  function mountButtonWithRetry(attempt = 0) {
    retryTimer = clearTimer(natives, retryTimer);
    if (!isFn(doc.createElement)) return;
    const pathname = win.location?.pathname;
    const onShorts = isShortsPathname(pathname);
    if (!onShorts && pathname && !isMediaPath(pathname)) return;
    const mounted = onShorts ? ensureShortsButton() : ensurePlayerButton();
    if (mounted || attempt >= 12) return;
    retryTimer = natives.setTimeout(() => {
      retryTimer = null;
      mountButtonWithRetry(attempt + 1);
    }, attempt < 3 ? 120 : 300);
  }

  const syncAndMount = () => {
    syncFilterState();
    mountButtonWithRetry(0);
    shortsRelocateTimer = clearTimer(natives, shortsRelocateTimer);
    if (isShortsPathname(win.location?.pathname) && isFn(doc.createElement)) {
      shortsRelocateTimer = natives.setTimeout(() => {
        shortsRelocateTimer = null;
        if (isShortsPathname(win.location?.pathname)) {
          ensureShortsButton();
        }
      }, 250);
    }
  };

  function clearFsRefreshTimers() {
    fsRefreshTimer1 = clearTimer(natives, fsRefreshTimer1);
    fsRefreshTimer2 = clearTimer(natives, fsRefreshTimer2);
  }

  function nudgeVideoCompositor() {
    if (!config.enabled) return;
    const href = win.location?.href || '';
    if (!getEffectiveState().isEnabled && !isShortsHref(href)) return;
    const video = findActiveOrPrimaryVideo(doc, href);
    if (!video || !video.style || video.paused || video.ended || video.readyState < 2) return;

    const prevOpacity = video.style.opacity || '';
    const prevTransform = video.style.transform || '';
    // Visually indistinguishable (0.999 opacity + translateZ(0)) — forces Blink/Viz and
    // Gecko WebRender to re-bind/repaint filtered <video> layers after fullscreen enter/exit
    // without reflow or flashbang.
    video.style.opacity = '0.999';
    if (!prevTransform) {
      video.style.transform = 'translateZ(0)';
    }
    const restore = () => {
      if (video.style.opacity === '0.999') {
        video.style.opacity = prevOpacity;
      }
      if (!prevTransform && video.style.transform === 'translateZ(0)') {
        video.style.transform = '';
      }
    };
    if (isFn(natives.requestAnimationFrame)) {
      natives.requestAnimationFrame(restore);
    } else {
      natives.setTimeout(restore, 16);
    }
  }

  function scheduleFullscreenVideoRefresh() {
    clearFsRefreshTimers();
    const href = win.location?.href || '';
    if (!getEffectiveState().isEnabled && !isShortsHref(href)) return;
    fsRefreshTimer1 = natives.setTimeout(() => {
      fsRefreshTimer1 = null;
      nudgeVideoCompositor();
    }, 32);
    fsRefreshTimer2 = natives.setTimeout(() => {
      fsRefreshTimer2 = null;
      nudgeVideoCompositor();
    }, 180);
  }

  syncFilterState();

  attachFullscreenListeners(doc, config, scheduleFullscreenVideoRefresh);

  onSharedEvent(win, 'yt-navigate-start', () => {
    clearFsRefreshTimers();
    shortsRelocateTimer = clearTimer(natives, shortsRelocateTimer);
    closePopover();
    if (btnEl && btnEl.isConnected === false) {
      btnEl = null;
      svgEl = null;
      boltEl = null;
      slashEl = null;
      watchLabelEl = null;
      lastBtnStateKey = -1;
    }
    if (shortsWrapEl && shortsWrapEl.isConnected === false) {
      shortsWrapEl = null;
      shortsBtnEl = null;
      shortsSvgEl = null;
      shortsBoltEl = null;
      shortsSlashEl = null;
      shortsLabelEl = null;
      lastShortsBtnStateKey = -1;
    }
  }, { passive: true });
  onSharedEvent(win, 'yt-navigate-finish', syncAndMount, { passive: true });
  onSharedEvent(win, 'yt-page-data-updated', () => mountButtonWithRetry(0), { passive: true });

  let deferredUiInstalled = false;
  function installDeferredUi() {
    if (deferredUiInstalled) return;
    deferredUiInstalled = true;
    syncAndMount();
  }

  runWhenDomReady(ctx, installDeferredUi);

  return {
    updateConfig(changedKeys) {
      if (!hasAnyKey(changedKeys, FB_KEYS)) return;
      if (hasAnyKey(changedKeys, FB_PREVIEW_KEYS)) {
        clearSliderSaveTimer();
        previewState = null;
        syncPopoverControls();
      }
      syncFilterState();
      updateButtonVisual();
    },
  };
}
