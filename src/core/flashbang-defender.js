import { attachFullscreenListeners, clearTimer, findActiveOrPrimaryVideo, getPrimaryPlayer, isFn, isMediaPath, isShortsPath, onSharedEvent, runWhenDomReady, whenDocRootReady } from './dom-helpers.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const FB_BRIGHT_MIN = 20;
const FB_BRIGHT_MAX = 95;
const FB_BRIGHT_DEFAULT = 55;
const FB_CONTRAST_MIN = 80;
const FB_CONTRAST_MAX = 130;
const FB_CONTRAST_DEFAULT = 100;
const FB_WHEEL_STEP = 5;
const SHORTS_ACTIONS_FALLBACK_SELECTORS = [
  'ytd-reel-video-renderer[is-active] #actions.ytd-reel-player-overlay-renderer',
  'ytd-reel-video-renderer[is-active] #actions',
  'ytd-reel-video-renderer-cow[is-active] reel-action-bar-view-model',
  'ytd-reel-video-renderer-cow[is-active] #actions',
];
const SHORTS_BAR_SELECTOR = 'reel-action-bar-view-model, #actions.ytd-reel-player-overlay-renderer, #actions';

function fbMakeBtnState() {
  return { wrap: null, btn: null, svg: null, bolt: null, slash: null, label: null, stateKey: -1 };
}

function dom2FbPctToDecimal(pct) {
  if (pct >= 0 && pct <= 200 && (pct | 0) === pct) {
    const whole = (pct / 100) | 0;
    const frac = pct - whole * 100;
    return frac < 10 ? `${whole}.0${frac}` : `${whole}.${frac}`;
  }
  return (pct * 0.01).toFixed(2);
}

function fbPackStateKey(isEnabled, brightPct, contrastPct) {
  return (isEnabled ? 1 : 0) | ((brightPct & 0xff) << 1) | ((contrastPct & 0xff) << 9);
}

function clampBrightness(v) {
  return Math.max(FB_BRIGHT_MIN, Math.min(FB_BRIGHT_MAX, Math.round(v)));
}

// Native MV3 content.css applies the Flash Bang filter rules at document_start
// keyed on html[data-ytho-fb="1"] and --ytho-fb-bright / --ytho-fb-contrast.
export function installFlashbangDefender(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  const watchBtn = fbMakeBtnState();
  const shortsBtn = fbMakeBtnState();
  const isGecko = /Gecko\/\d|Firefox\//i.test(String(win.navigator?.userAgent || ''));
  let popoverEl = null;
  let popoverControls = null;
  let retryTimer = null;
  let retryRaf = null;
  let shortsRelocateRaf = null;
  let sliderSaveTimer = null, fsRefreshRaf = null, fsRefreshTimer = null;
  let filterSyncRaf = null, wheelRaf = null, nudgeRestoreRaf = null, nudgeRestoreTimer = null, nudgeRestoreFn = null;
  let previewState = null, lastFilterKey = -1, lastRoot = null;
  let lastFbOn = null, lastContrastOn = null, lastBrightStr = '', lastContrastStr = '', lastFilterStr = '';
  let cachedActiveReel = null, cachedActiveReelTs = 0, destroyed = false;
  const unsubs = [];
  const FB_ACTIVE_REEL_CACHE_TTL_MS = 1500;
  function cancelRafSafe(id) {
    if (id !== null && isFn(natives.cancelAnimationFrame)) { try { natives.cancelAnimationFrame(id); } catch {} }
    return null;
  }
  function scheduleFilterSync() {
    if (filterSyncRaf !== null) return;
    if (!isFn(natives.requestAnimationFrame)) { syncFilterState(); return; }
    filterSyncRaf = natives.requestAnimationFrame(() => { filterSyncRaf = null; if (!destroyed) syncFilterState(); });
  }
  function applyConfigChange(partial) {
    if (isFn(ctx.onConfigChange)) ctx.onConfigChange(partial);
    else Object.assign(config, partial);
    syncFilterState();
    updateButtonVisual();
  }

  function updatePreview(patch) {
    previewState = {
      enabled: true,
      brightness: previewState ? previewState.brightness : (config.flashbangBrightness || FB_BRIGHT_DEFAULT),
      contrast: previewState ? previewState.contrast : (config.flashbangContrast || FB_CONTRAST_DEFAULT),
      ...patch,
    };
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

  function scheduleSliderSave() {
    sliderSaveTimer = clearTimer(natives, sliderSaveTimer);
    sliderSaveTimer = natives.setTimeout(() => {
      sliderSaveTimer = null;
      commitPreview();
    }, 150);
  }

  function flushSliderSave() {
    sliderSaveTimer = clearTimer(natives, sliderSaveTimer);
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
    const isEnabled = Boolean(config.enabled && (previewState ? previewState.enabled : config.flashbangDefender));
    const brightPct = (previewState ? previewState.brightness : config.flashbangBrightness) || FB_BRIGHT_DEFAULT;
    const contrastPct = (previewState ? previewState.contrast : config.flashbangContrast) || FB_CONTRAST_DEFAULT;
    const filterKey = fbPackStateKey(isEnabled, brightPct, contrastPct);
    if (root && root === lastRoot && filterKey === lastFilterKey) return;

    if (root) {
      if (root !== lastRoot) {
        lastRoot = root;
        lastFbOn = null;
        lastContrastOn = null;
        lastBrightStr = '';
        lastContrastStr = '';
        lastFilterStr = '';
      }
      lastFilterKey = filterKey;
      if (isEnabled) {
        if (lastFbOn !== true) {
          root.setAttribute?.('data-ytho-fb', '1');
          lastFbOn = true;
        }
        const bright = dom2FbPctToDecimal(brightPct);
        const contrast = dom2FbPctToDecimal(contrastPct);
        const wantContrast = contrastPct !== 100;
        const filterVal = wantContrast ? `brightness(${bright}) contrast(${contrast})` : `brightness(${bright})`;
        if (lastContrastOn !== wantContrast) {
          if (wantContrast) root.setAttribute?.('data-ytho-fb-contrast', '1');
          else root.removeAttribute?.('data-ytho-fb-contrast');
          lastContrastOn = wantContrast;
        }
        const style = root.style;
        if (style) {
          const useSetProp = isFn(style.setProperty);
          if (bright !== lastBrightStr) {
            if (useSetProp) style.setProperty('--ytho-fb-bright', bright);
            else style['--ytho-fb-bright'] = bright;
            lastBrightStr = bright;
          }
          if (contrast !== lastContrastStr) {
            if (useSetProp) style.setProperty('--ytho-fb-contrast', contrast);
            else style['--ytho-fb-contrast'] = contrast;
            lastContrastStr = contrast;
          }
          if (filterVal !== lastFilterStr) {
            if (useSetProp) style.setProperty('--ytho-fb-filter', filterVal);
            else style['--ytho-fb-filter'] = filterVal;
            lastFilterStr = filterVal;
          }
        }
      } else {
        if (lastFbOn !== false) {
          root.removeAttribute?.('data-ytho-fb');
          lastFbOn = false;
        }
        if (lastContrastOn !== false) {
          root.removeAttribute?.('data-ytho-fb-contrast');
          lastContrastOn = false;
        }
      }
    }

    stats.fbEnabled = isEnabled;
    stats.fbBrightnessPct = isEnabled ? brightPct : 100;
  }

  function applyBtnVisual(st, isShorts, stateKey, isEnabled, ariaPressed, ariaLabel, labelText, labelColor) {
    if (!st.btn || stateKey === st.stateKey) return;
    st.stateKey = stateKey;
    st.btn.setAttribute('aria-pressed', ariaPressed);
    st.btn.setAttribute('aria-label', ariaLabel);
    st.btn.removeAttribute?.('title');
    if (st.svg?.style) st.svg.style.opacity = isEnabled ? '1' : '0.45';
    if (st.bolt) st.bolt.setAttribute?.('fill', isEnabled ? '#ffb300' : 'currentColor');
    if (st.slash?.style) st.slash.style.display = isEnabled ? 'none' : 'block';
    if (st.label) {
      st.label.textContent = labelText;
      if (st.label.style) st.label.style.color = labelColor;
    }
    if (isShorts && st.btn.style) {
      st.btn.style.boxShadow = isEnabled ? 'inset 0 0 0 1.5px rgba(255,179,0,0.65)' : 'none';
    }
  }

  function updateButtonVisual() {
    if (!watchBtn.btn && !shortsBtn.btn) return;
    const isEnabled = Boolean(config.enabled && (previewState ? previewState.enabled : config.flashbangDefender));
    const brightPct = (previewState ? previewState.brightness : config.flashbangBrightness) || FB_BRIGHT_DEFAULT;
    const contrastPct = (previewState ? previewState.contrast : config.flashbangContrast) || FB_CONTRAST_DEFAULT;
    const stateKey = fbPackStateKey(isEnabled, brightPct, contrastPct);
    if ((!watchBtn.btn || watchBtn.stateKey === stateKey) && (!shortsBtn.btn || shortsBtn.stateKey === stateKey)) {
      return;
    }
    const ariaPressed = isEnabled ? 'true' : 'false';
    const ariaLabel = isEnabled ? `Flash Bang Defender (${brightPct}%)` : 'Flash Bang Defender (désactivé)';
    const labelText = isEnabled ? `${brightPct}%` : 'Off';
    const labelColor = isEnabled ? '#ffb300' : 'var(--yt-spec-text-secondary, #aaa)';

    applyBtnVisual(watchBtn, false, stateKey, isEnabled, ariaPressed, ariaLabel, labelText, labelColor);
    applyBtnVisual(shortsBtn, true, stateKey, isEnabled, ariaPressed, ariaLabel, labelText, labelColor);
  }

  function syncPopoverControls(bright, contrast) {
    if (!popoverControls) return;
    if (bright === undefined || contrast === undefined) {
      const eff = getEffectiveState();
      bright = eff.brightPct;
      contrast = eff.contrastPct;
    }
    popoverControls.brightCtrl.inp.value = String(bright);
    popoverControls.brightCtrl.lbl.textContent = `Luminosité fixe: ${bright}%`;
    popoverControls.contrastCtrl.inp.value = String(contrast);
    popoverControls.contrastCtrl.lbl.textContent = `Contraste: ${contrast}%`;
  }

  let popoverDismissBound = false;
  const onPopoverPointerDown = (e) => {
    if (!popoverEl) return;
    const t = e.target;
    if (popoverEl.contains?.(t) || watchBtn.btn?.contains?.(t) || shortsBtn.wrap?.contains?.(t)) return;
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
        scheduleFilterSync();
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
      (v) => updatePreview({ brightness: v })
    );
    pop.appendChild(brightCtrl.wrap);

    const contrastCtrl = mkSlider(
      (v) => `Contraste: ${v}%`,
      FB_CONTRAST_MIN,
      FB_CONTRAST_MAX,
      config.flashbangContrast || FB_CONTRAST_DEFAULT,
      (v) => updatePreview({ contrast: v })
    );
    pop.appendChild(contrastCtrl.wrap);

    const resetBtn = doc.createElement('button');
    resetBtn.type = 'button';
    resetBtn.textContent = `Réinitialiser (${FB_BRIGHT_DEFAULT}% / ${FB_CONTRAST_DEFAULT}%)`;
    resetBtn.style.cssText =
      'padding:5px 8px;border-radius:5px;border:1px solid #444;background:#2a2a34;color:#fff;cursor:pointer;font-size:11px;';
    resetBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      sliderSaveTimer = clearTimer(natives, sliderSaveTimer);
      previewState = null;
      syncPopoverControls(FB_BRIGHT_DEFAULT, FB_CONTRAST_DEFAULT);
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
    sliderSaveTimer = clearTimer(natives, sliderSaveTimer);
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
    e.preventDefault?.(); e.stopPropagation?.();
    updatePreview({ brightness: clampBrightness(getEffectiveState().brightPct + (dy < 0 ? FB_WHEEL_STEP : -FB_WHEEL_STEP)) });
    scheduleSliderSave();
    const raf = isFn(natives?.requestAnimationFrame) ? natives.requestAnimationFrame.bind(win) : win.requestAnimationFrame?.bind(win);
    if (!raf) { syncFilterState(); updateButtonVisual(); syncPopoverControls(); return; }
    if (wheelRaf !== null) return;
    wheelRaf = raf(() => { wheelRaf = null; syncFilterState(); updateButtonVisual(); syncPopoverControls(); });
  }

  function ensurePlayerButton() {
    if (win !== win.top) return null;
    syncFilterState();
    if (watchBtn.btn?.isConnected === true && watchBtn.btn.parentNode?.isConnected === true) {
      updateButtonVisual();
      return watchBtn.btn;
    }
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
        watchBtn.btn = existing;
        watchBtn.label = doc.getElementById?.('yt-hyperopt-fb-label') || watchBtn.label;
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
      Object.assign(watchBtn, { svg, bolt, slash });
    }

    const label = doc.createElement('span');
    label.id = 'yt-hyperopt-fb-label';
    label.style.cssText =
      'font:600 12px/1 Roboto,Arial,sans-serif;font-variant-numeric:tabular-nums;letter-spacing:0.01em;' +
      'white-space:nowrap;user-select:none;pointer-events:none;color:#ffb300;min-width:26px;' +
      'text-shadow:0 1px 2px rgba(0,0,0,0.65);';
    btn.appendChild(label);

    bindButtonEvents(btn);
    insertFirst(controls, btn);

    Object.assign(watchBtn, { btn, label, stateKey: -1 });
    updateButtonVisual();
    return btn;
  }

  function findShortsActionsContainer() {
    const now = Date.now();
    if (cachedActiveReel && now - cachedActiveReelTs < FB_ACTIVE_REEL_CACHE_TTL_MS &&
      cachedActiveReel.isConnected !== false && isFn(cachedActiveReel.hasAttribute) &&
      cachedActiveReel.hasAttribute('is-active')) {
      return isFn(cachedActiveReel.querySelector) ? (cachedActiveReel.querySelector(SHORTS_BAR_SELECTOR) || null) : null;
    }

    const firstReelById = doc.getElementById?.('reel-video-renderer');
    if (firstReelById && isFn(firstReelById.hasAttribute) &&
      firstReelById.hasAttribute('is-active') && isFn(firstReelById.querySelector)) {
      cachedActiveReel = firstReelById;
      cachedActiveReelTs = now;
      const hit = firstReelById.querySelector(SHORTS_BAR_SELECTOR);
      if (hit) return hit;
    }

    if (isFn(doc.querySelector)) {
      const fast = doc.querySelector('ytd-reel-video-renderer[is-active] reel-action-bar-view-model');
      if (fast) return fast;
      const shortsRoot = doc.querySelector('ytd-shorts');
      if (shortsRoot && isFn(shortsRoot.querySelector)) {
        const activeReel = shortsRoot.querySelector('ytd-reel-video-renderer[is-active], ytd-reel-video-renderer-cow[is-active]');
        if (activeReel) {
          cachedActiveReel = activeReel;
          cachedActiveReelTs = now;
        }
        const hit = activeReel?.querySelector?.(SHORTS_BAR_SELECTOR) || shortsRoot.querySelector(SHORTS_BAR_SELECTOR);
        if (hit) return hit;
      }
      for (let i = 0; i < SHORTS_ACTIONS_FALLBACK_SELECTORS.length; i++) {
        const el = doc.querySelector(SHORTS_ACTIONS_FALLBACK_SELECTORS[i]);
        if (el) return el;
      }
    }
    if (firstReelById && isFn(firstReelById.querySelector)) {
      return firstReelById.querySelector(SHORTS_BAR_SELECTOR) || null;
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
      shortsBtn.wrap = existingWrap;
      shortsBtn.btn = doc.getElementById?.('yt-hyperopt-fb-shorts-btn') || shortsBtn.btn;
      updateButtonVisual();
      return shortsBtn.btn || existingWrap;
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
      Object.assign(shortsBtn, { svg, bolt, slash });
    }

    const label = doc.createElement('span');
    label.id = 'yt-hyperopt-fb-shorts-label';
    label.style.cssText =
      'font:500 12px/1.3 Roboto,Arial,sans-serif;margin-top:4px;text-align:center;' +
      'user-select:none;pointer-events:none;color:#ffb300;';

    bindButtonEvents(btn);
    wrap.appendChild(btn);
    wrap.appendChild(label);
    insertFirst(actions, wrap);

    Object.assign(shortsBtn, { wrap, btn, label, stateKey: -1 });
    updateButtonVisual();
    return btn;
  }

  function clearMountTimers() {
    retryTimer = clearTimer(natives, retryTimer, win);
    retryRaf = cancelRafSafe(retryRaf);
  }
  function clearShortsRelocate() { shortsRelocateRaf = cancelRafSafe(shortsRelocateRaf); }

  function mountButtonWithRetry(attempt = 0) {
    clearMountTimers();
    if (!isFn(doc.createElement)) return null;
    const pathname = win.location?.pathname;
    const onShorts = isShortsPath(pathname);
    if (!onShorts && pathname && !isMediaPath(pathname)) return null;
    const mounted = onShorts ? ensureShortsButton() : ensurePlayerButton();
    if (mounted) return mounted;
    if (doc.hidden) return null;
    if (onShorts) {
      if (attempt < 2 && isFn(natives.requestAnimationFrame)) {
        retryRaf = natives.requestAnimationFrame(() => {
          retryRaf = null;
          mountButtonWithRetry(attempt + 1);
        });
        return null;
      }
      if (attempt >= 3) return null;
      retryTimer = natives.setTimeout(() => {
        retryTimer = null;
        mountButtonWithRetry(attempt + 1);
      }, attempt < 2 ? 250 : 500);
      return null;
    }
    if (attempt >= 12) return null;
    retryTimer = natives.setTimeout(() => {
      retryTimer = null;
      mountButtonWithRetry(attempt + 1);
    }, attempt < 3 ? 120 : 300);
    return null;
  }

  const syncAndMount = () => {
    syncFilterState();
    clearShortsRelocate();
    const mounted = mountButtonWithRetry(0);
    if (
      mounted &&
      isShortsPath(win.location?.pathname) &&
      isFn(doc.createElement) &&
      isFn(natives.requestAnimationFrame)
    ) {
      shortsRelocateRaf = natives.requestAnimationFrame(() => {
        shortsRelocateRaf = null;
        if (isShortsPath(win.location?.pathname)) {
          ensureShortsButton();
        }
      });
    }
  };

  function hasActiveVideoFilter() {
    const state = getEffectiveState();
    if (state.isEnabled && state.contrastPct !== 100) return true;
    const root = doc?.documentElement;
    return Boolean(
      root?.getAttribute?.('data-ytho-fb') === '1' &&
      root?.getAttribute?.('data-ytho-fb-contrast') === '1'
    );
  }

  function clearFsRefreshTimers() {
    fsRefreshRaf = cancelRafSafe(fsRefreshRaf);
    fsRefreshTimer = clearTimer(natives, fsRefreshTimer, win);
  }
  function flushNudgeRestore() {
    nudgeRestoreRaf = cancelRafSafe(nudgeRestoreRaf);
    nudgeRestoreTimer = clearTimer(natives, nudgeRestoreTimer, win);
    if (nudgeRestoreFn) { const fn = nudgeRestoreFn; nudgeRestoreFn = null; fn(); }
  }
  function nudgeVideoCompositor() {
    if (!config.enabled || !isGecko || !hasActiveVideoFilter()) return;
    flushNudgeRestore();
    const video = findActiveOrPrimaryVideo(doc, win.location?.href || '');
    if (!video || !video.style || video.paused || video.ended || video.readyState < 2) return;
    const prevOpacity = video.style.opacity || '';
    const prevTransform = video.style.transform || '';
    // Visually indistinguishable (0.999 opacity + translateZ(0)) — forces Gecko WebRender
    // to re-bind/repaint CSS-filtered <video> layers after fullscreen enter/exit without reflow.
    video.style.opacity = '0.999';
    if (!prevTransform) video.style.transform = 'translateZ(0)';
    const restore = () => {
      nudgeRestoreFn = null; nudgeRestoreRaf = null; nudgeRestoreTimer = null;
      if (video.style.opacity === '0.999') video.style.opacity = prevOpacity;
      if (!prevTransform && video.style.transform === 'translateZ(0)') video.style.transform = '';
    };
    nudgeRestoreFn = restore;
    if (isFn(natives.requestAnimationFrame)) nudgeRestoreRaf = natives.requestAnimationFrame(restore);
    else nudgeRestoreTimer = natives.setTimeout.call(win, restore, 16);
  }

  function scheduleFullscreenVideoRefresh() {
    clearFsRefreshTimers();
    if (!config.enabled || !isGecko || !hasActiveVideoFilter()) return;
    if (isFn(natives.requestAnimationFrame)) {
      fsRefreshRaf = natives.requestAnimationFrame(() => {
        fsRefreshRaf = null;
        nudgeVideoCompositor();
      });
    } else {
      fsRefreshTimer = natives.setTimeout(() => {
        fsRefreshTimer = null;
        nudgeVideoCompositor();
      }, 16);
    }
  }

  syncFilterState();

  attachFullscreenListeners(doc, config, scheduleFullscreenVideoRefresh);

  unsubs.push(onSharedEvent(win, 'yt-navigate-start', () => {
    clearFsRefreshTimers(); flushNudgeRestore(); clearMountTimers(); clearShortsRelocate();
    wheelRaf = cancelRafSafe(wheelRaf); filterSyncRaf = cancelRafSafe(filterSyncRaf);
    closePopover();
    if (watchBtn.btn?.isConnected === false) Object.assign(watchBtn, fbMakeBtnState());
    if (shortsBtn.wrap?.isConnected === false) Object.assign(shortsBtn, fbMakeBtnState());
  }, { passive: true }));
  unsubs.push(onSharedEvent(win, 'yt-navigate-finish', syncAndMount, { passive: true }));
  unsubs.push(onSharedEvent(win, 'yt-page-data-updated', () => {
    const onShorts = isShortsPath(win.location?.pathname);
    const curBtn = onShorts ? shortsBtn.wrap : watchBtn.btn;
    if (curBtn?.isConnected === true) return;
    mountButtonWithRetry(0);
  }, { passive: true }));

  let deferredUiInstalled = false;
  function installDeferredUi() {
    if (deferredUiInstalled || destroyed) return;
    deferredUiInstalled = true;
    syncAndMount();
  }
  runWhenDomReady(ctx, installDeferredUi);

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearFsRefreshTimers(); flushNudgeRestore(); clearMountTimers(); clearShortsRelocate();
    wheelRaf = cancelRafSafe(wheelRaf); filterSyncRaf = cancelRafSafe(filterSyncRaf);
    sliderSaveTimer = clearTimer(natives, sliderSaveTimer, win);
    closePopover();
    for (let i = 0; i < unsubs.length; i++) { try { unsubs[i]?.(); } catch {} }
    unsubs.length = 0;
  }

  return {
    destroy,
    updateConfig(changedKeys) {
      let hasPreviewKey = !changedKeys;
      let hasEnabled = false;
      if (changedKeys) {
        if (isFn(changedKeys.has)) {
          hasPreviewKey =
            changedKeys.has('flashbangDefender') ||
            changedKeys.has('flashbangBrightness') ||
            changedKeys.has('flashbangContrast');
          hasEnabled = !hasPreviewKey && changedKeys.has('enabled');
        } else if (Array.isArray(changedKeys)) {
          for (let i = 0; i < changedKeys.length; i++) {
            const k = changedKeys[i];
            if (k === 'flashbangDefender' || k === 'flashbangBrightness' || k === 'flashbangContrast') {
              hasPreviewKey = true;
              break;
            }
            if (k === 'enabled') hasEnabled = true;
          }
        } else {
          hasPreviewKey = true;
        }
      }
      if (!hasPreviewKey && !hasEnabled) return;
      if (hasPreviewKey) {
        sliderSaveTimer = clearTimer(natives, sliderSaveTimer);
        previewState = null;
        syncPopoverControls();
      }
      syncFilterState();
      updateButtonVisual();
    },
  };
}
