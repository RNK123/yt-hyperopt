import {
  attachFullscreenListeners,
  findActiveOrPrimaryVideo,
  getPrimaryPlayer,
  hasAnyKey,
  isShortsHref,
  onSharedEvent,
  runWhenDomReady,
  whenDocRootReady,
} from './dom-helpers.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const FB_KEYS = new Set(['enabled', 'flashbangDefender', 'flashbangBrightness', 'flashbangContrast']);
const FB_PREVIEW_KEYS = new Set(['flashbangDefender', 'flashbangBrightness', 'flashbangContrast']);
const FB_BRIGHT_MIN = 20;
const FB_BRIGHT_MAX = 95;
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
  return typeof pathname === 'string' && (pathname === '/shorts' || pathname.startsWith('/shorts/'));
}

// Native MV3 content.css applies the Flash Bang filter rules at document_start
// keyed on html[data-ytho-fb="1"] and --ytho-fb-bright / --ytho-fb-contrast.
export function installFlashbangDefender(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  let btnEl = null;
  let svgEl = null;
  let slashEl = null;
  let underlineEl = null;
  let watchBadgeEl = null;
  let shortsWrapEl = null;
  let shortsBtnEl = null;
  let shortsSvgEl = null;
  let shortsSlashEl = null;
  let shortsLabelEl = null;
  let shortsBadgeEl = null;
  let popoverEl = null;
  let popoverControls = null;
  let retryTimer = null;
  let shortsRelocateTimer = null;
  let sliderSaveTimer = null;
  let wheelBadgeTimer = null;
  let fsRefreshTimer1 = null;
  let fsRefreshTimer2 = null;
  let previewState = null;
  let lastBtnStateKey = -1;
  let lastShortsBtnStateKey = -1;
  let lastFilterKey = -1;

  function applyConfigChange(partial) {
    if (typeof ctx.onConfigChange === 'function') {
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
    if (sliderSaveTimer !== null) {
      natives.clearTimeout(sliderSaveTimer);
      sliderSaveTimer = null;
    }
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
      brightPct: (previewState ? previewState.brightness : config.flashbangBrightness) || 55,
      contrastPct: (previewState ? previewState.contrast : config.flashbangContrast) || 100,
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
        if (root.style && typeof root.style.setProperty === 'function') {
          root.style.setProperty('--ytho-fb-bright', bright);
          root.style.setProperty('--ytho-fb-contrast', contrast);
          root.style.setProperty('--ytho-fb-filter', filterVal);
        } else if (root.style) {
          root.style['--ytho-fb-bright'] = bright;
          root.style['--ytho-fb-contrast'] = contrast;
          root.style['--ytho-fb-filter'] = filterVal;
        }
      } else {
        root.removeAttribute?.('data-ytho-fb');
        root.removeAttribute?.('data-ytho-fb-contrast');
      }
    }

    stats.fbEnabled = isEnabled;
    stats.fbBrightnessPct = isEnabled ? brightPct : 100;
  }

  function clearWheelBadgeTimer() {
    if (wheelBadgeTimer !== null) {
      natives.clearTimeout?.(wheelBadgeTimer);
      wheelBadgeTimer = null;
    }
  }

  function hideWheelBadges() {
    clearWheelBadgeTimer();
    if (watchBadgeEl?.style) watchBadgeEl.style.opacity = '0';
    if (shortsBadgeEl?.style) shortsBadgeEl.style.opacity = '0';
  }

  function showWheelBadge(badgeEl, brightPct) {
    if (!badgeEl) return;
    badgeEl.textContent = `${brightPct}%`;
    if (badgeEl.style) badgeEl.style.opacity = '1';
    clearWheelBadgeTimer();
    wheelBadgeTimer = natives.setTimeout(() => {
      wheelBadgeTimer = null;
      if (badgeEl.style) badgeEl.style.opacity = '0';
    }, 900);
  }

  function updateButtonVisual() {
    const { isEnabled, brightPct, contrastPct } = getEffectiveState();
    const stateKey = (isEnabled ? 1 : 0) | ((brightPct & 0xff) << 1) | ((contrastPct & 0xff) << 9);
    const ariaPressed = isEnabled ? 'true' : 'false';
    const ariaLabel = isEnabled ? `Flash Bang Defender (${brightPct}%)` : 'Flash Bang Defender (désactivé)';
    const titleText = isEnabled
      ? `Flash Bang Defender : Fixe ${brightPct}% (clic = désactiver, molette = luminosité, clic droit = réglages)`
      : 'Flash Bang Defender : Désactivé (clic = activer, molette = luminosité, clic droit = réglages)';

    if (btnEl && stateKey !== lastBtnStateKey) {
      lastBtnStateKey = stateKey;
      btnEl.setAttribute('aria-pressed', ariaPressed);
      btnEl.setAttribute('aria-label', ariaLabel);
      btnEl.title = titleText;

      if (svgEl && svgEl.style) {
        svgEl.style.opacity = isEnabled ? '1' : '0.45';
      }
      if (slashEl && slashEl.style) {
        slashEl.style.display = isEnabled ? 'none' : 'block';
      }
      if (underlineEl && underlineEl.style) {
        underlineEl.style.opacity = isEnabled ? '1' : '0';
        underlineEl.style.background = '#ffb300';
      }
    }

    if (shortsBtnEl && stateKey !== lastShortsBtnStateKey) {
      lastShortsBtnStateKey = stateKey;
      shortsBtnEl.setAttribute('aria-pressed', ariaPressed);
      shortsBtnEl.setAttribute('aria-label', ariaLabel);
      shortsBtnEl.title = titleText;

      if (shortsBtnEl.style) {
        shortsBtnEl.style.boxShadow = isEnabled ? 'inset 0 0 0 1.5px rgba(255,179,0,0.65)' : 'none';
      }
      if (shortsSvgEl && shortsSvgEl.style) {
        shortsSvgEl.style.opacity = isEnabled ? '1' : '0.45';
      }
      if (shortsSlashEl && shortsSlashEl.style) {
        shortsSlashEl.style.display = isEnabled ? 'none' : 'block';
      }
      if (shortsLabelEl) {
        shortsLabelEl.textContent = isEnabled ? `${brightPct}%` : 'Off';
        if (shortsLabelEl.style) {
          shortsLabelEl.style.color = isEnabled ? '#ffb300' : 'var(--yt-spec-text-secondary, #aaa)';
        }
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
      20,
      95,
      config.flashbangBrightness || 55,
      (v) => {
        previewState = {
          enabled: true,
          brightness: v,
          contrast: previewState ? previewState.contrast : (config.flashbangContrast || 100),
        };
      }
    );
    pop.appendChild(brightCtrl.wrap);

    const contrastCtrl = mkSlider(
      (v) => `Contraste: ${v}%`,
      80,
      130,
      config.flashbangContrast || 100,
      (v) => {
        previewState = {
          enabled: true,
          brightness: previewState ? previewState.brightness : (config.flashbangBrightness || 55),
          contrast: v,
        };
      }
    );
    pop.appendChild(contrastCtrl.wrap);

    const resetBtn = doc.createElement('button');
    resetBtn.type = 'button';
    resetBtn.textContent = 'Réinitialiser (55% / 100%)';
    resetBtn.style.cssText =
      'padding:5px 8px;border-radius:5px;border:1px solid #444;background:#2a2a34;color:#fff;cursor:pointer;font-size:11px;';
    resetBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      clearSliderSaveTimer();
      previewState = null;
      brightCtrl.inp.value = '55';
      brightCtrl.lbl.textContent = 'Luminosité fixe: 55%';
      contrastCtrl.inp.value = '100';
      contrastCtrl.lbl.textContent = 'Contraste: 100%';
      applyConfigChange({ flashbangBrightness: 55, flashbangContrast: 100 });
    });
    pop.appendChild(resetBtn);

    const stopBubble = (e) => e.stopPropagation();
    pop.addEventListener('click', stopBubble);
    pop.addEventListener('dblclick', stopBubble);
    pop.addEventListener('mousedown', stopBubble);
    pop.addEventListener('pointerdown', stopBubble);
    pop.addEventListener('wheel', stopBubble, { passive: true });
    player.appendChild(pop);
    popoverEl = pop;
    popoverControls = { brightCtrl, contrastCtrl };
    bindPopoverDismiss();
  }

  function createShieldIcon(width, height) {
    if (typeof doc.createElementNS !== 'function') return { svg: null, slash: null };
    const mkSvg = (tag, attrs) => {
      const el = doc.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    };
    const svg = mkSvg('svg', { viewBox: '0 0 36 36', width, height, 'aria-hidden': 'true' });
    const shield = mkSvg('path', {
      d: 'M18 7l-9 3.6v6.9c0 5.4 3.8 10.4 9 11.8 5.2-1.4 9-6.4 9-11.8v-6.9L18 7z',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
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
    });

    svg.appendChild(shield);
    svg.appendChild(bolt);
    svg.appendChild(slash);
    return { svg, slash };
  }

  function createWheelBadge(positionCss) {
    const badge = doc.createElement('span');
    badge.style.cssText =
      'position:absolute;z-index:2100;padding:2px 6px;border-radius:4px;' +
      'background:rgba(20,20,24,0.92);color:#ffb300;font:700 11px/1.3 system-ui,sans-serif;' +
      'white-space:nowrap;pointer-events:none;border:1px solid rgba(255,179,0,0.45);' +
      'box-shadow:0 2px 8px rgba(0,0,0,0.5);opacity:0;transition:opacity 120ms ease;' +
      positionCss;
    return badge;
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

  function handleButtonWheel(e, badgeEl) {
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
    showWheelBadge(badgeEl, next);
    scheduleSliderSave();
  }

  function ensurePlayerButton() {
    if (win !== win.top) return null;
    syncFilterState();
    const moviePlayer = doc.querySelector?.('#movie_player');
    const controls =
      moviePlayer?.querySelector?.('.ytp-right-controls') ||
      doc.querySelector?.('.ytp-right-controls');
    if (!controls || typeof doc.createElement !== 'function') return null;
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
      'position:relative;display:inline-flex;align-items:center;justify-content:center;vertical-align:top;';

    const { svg, slash } = createShieldIcon('100%', '100%');
    if (svg) {
      btn.appendChild(svg);
      svgEl = svg;
      slashEl = slash;
    }

    const underline = doc.createElement('div');
    underline.style.cssText =
      'position:absolute;bottom:5px;left:50%;transform:translateX(-50%);' +
      'width:20px;height:3px;border-radius:2px;pointer-events:none;background:#ffb300;';
    btn.appendChild(underline);
    underlineEl = underline;

    const badge = createWheelBadge('bottom:100%;left:50%;transform:translateX(-50%);margin-bottom:6px;');
    btn.appendChild(badge);
    watchBadgeEl = badge;

    btn.addEventListener('click', handleButtonClick);
    btn.addEventListener('contextmenu', handleButtonContextMenu);
    btn.addEventListener('wheel', (e) => handleButtonWheel(e, badge), { passive: false });

    if (typeof controls.insertBefore === 'function') {
      controls.insertBefore(btn, controls.firstChild || null);
    } else {
      controls.appendChild(btn);
    }

    btnEl = btn;
    lastBtnStateKey = -1;
    updateButtonVisual();
    return btn;
  }

  function findShortsActionsContainer() {
    if (typeof doc.querySelector !== 'function') return null;
    for (let i = 0; i < SHORTS_ACTIONS_SELECTORS.length; i++) {
      const el = doc.querySelector(SHORTS_ACTIONS_SELECTORS[i]);
      if (el) return el;
    }
    return null;
  }

  function ensureShortsButton() {
    if (win !== win.top) return null;
    syncFilterState();
    if (typeof doc.createElement !== 'function') return null;
    const actions = findShortsActionsContainer();
    if (!actions) return null;

    const existingWrap = doc.getElementById?.('yt-hyperopt-fb-shorts-wrap');
    if (existingWrap) {
      if (existingWrap.parentNode !== actions) {
        if (typeof actions.insertBefore === 'function') {
          actions.insertBefore(existingWrap, actions.firstChild || null);
        } else {
          actions.appendChild(existingWrap);
        }
      }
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

    const { svg, slash } = createShieldIcon('26', '26');
    if (svg) {
      btn.appendChild(svg);
      shortsSvgEl = svg;
      shortsSlashEl = slash;
    }

    const badge = createWheelBadge('right:calc(100% + 8px);top:50%;transform:translateY(-50%);');
    btn.appendChild(badge);
    shortsBadgeEl = badge;

    const label = doc.createElement('span');
    label.id = 'yt-hyperopt-fb-shorts-label';
    label.style.cssText =
      'font:500 12px/1.3 Roboto,Arial,sans-serif;margin-top:4px;text-align:center;' +
      'user-select:none;pointer-events:none;color:#ffb300;';
    shortsLabelEl = label;

    btn.addEventListener('click', handleButtonClick);
    btn.addEventListener('contextmenu', handleButtonContextMenu);
    btn.addEventListener('wheel', (e) => handleButtonWheel(e, badge), { passive: false });

    wrap.appendChild(btn);
    wrap.appendChild(label);

    if (typeof actions.insertBefore === 'function') {
      actions.insertBefore(wrap, actions.firstChild || null);
    } else {
      actions.appendChild(wrap);
    }

    shortsWrapEl = wrap;
    shortsBtnEl = btn;
    lastShortsBtnStateKey = -1;
    updateButtonVisual();
    return btn;
  }

  function mountButtonWithRetry(attempt = 0) {
    if (retryTimer !== null) {
      natives.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (typeof doc.createElement !== 'function') return;
    const pathname = win.location?.pathname;
    const onShorts = isShortsPathname(pathname);
    if (!onShorts && pathname && pathname !== '/watch' && !pathname.startsWith('/live/')) return;
    const mounted = onShorts ? ensureShortsButton() : ensurePlayerButton();
    if (mounted || attempt >= 12) return;
    retryTimer = natives.setTimeout(() => {
      retryTimer = null;
      mountButtonWithRetry(attempt + 1);
    }, 300);
  }

  const syncAndMount = () => {
    syncFilterState();
    mountButtonWithRetry(0);
    if (shortsRelocateTimer !== null) {
      natives.clearTimeout?.(shortsRelocateTimer);
      shortsRelocateTimer = null;
    }
    if (isShortsPathname(win.location?.pathname) && typeof doc.createElement === 'function') {
      shortsRelocateTimer = natives.setTimeout(() => {
        shortsRelocateTimer = null;
        if (isShortsPathname(win.location?.pathname)) {
          ensureShortsButton();
        }
      }, 250);
    }
  };

  function clearFsRefreshTimers() {
    if (fsRefreshTimer1 !== null) {
      natives.clearTimeout?.(fsRefreshTimer1);
      fsRefreshTimer1 = null;
    }
    if (fsRefreshTimer2 !== null) {
      natives.clearTimeout?.(fsRefreshTimer2);
      fsRefreshTimer2 = null;
    }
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
    if (typeof natives.requestAnimationFrame === 'function') {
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

  attachFullscreenListeners(doc, config, scheduleFullscreenVideoRefresh, () => {});

  onSharedEvent(win, 'yt-navigate-start', () => {
    clearFsRefreshTimers();
    if (shortsRelocateTimer !== null) {
      natives.clearTimeout?.(shortsRelocateTimer);
      shortsRelocateTimer = null;
    }
    hideWheelBadges();
    closePopover();
    if (btnEl && btnEl.isConnected === false) {
      btnEl = null;
      svgEl = null;
      slashEl = null;
      underlineEl = null;
      watchBadgeEl = null;
      lastBtnStateKey = -1;
    }
    if (shortsWrapEl && shortsWrapEl.isConnected === false) {
      shortsWrapEl = null;
      shortsBtnEl = null;
      shortsSvgEl = null;
      shortsSlashEl = null;
      shortsLabelEl = null;
      shortsBadgeEl = null;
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
    ensurePlayerButton,
    ensureShortsButton,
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
