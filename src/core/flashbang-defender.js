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

// Native MV3 content.css applies the Flash Bang filter rules at document_start
// keyed on html[data-ytho-fb="1"] and --ytho-fb-bright / --ytho-fb-contrast.
export function installFlashbangDefender(ctx) {
  const { win, doc, config, stats, natives } = ctx;

  let btnEl = null;
  let svgEl = null;
  let slashEl = null;
  let underlineEl = null;
  let popoverEl = null;
  let popoverControls = null;
  let retryTimer = null;
  let sliderSaveTimer = null;
  let fsRefreshTimer1 = null;
  let fsRefreshTimer2 = null;
  let previewState = null;
  let lastBtnStateKey = -1;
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

  function updateButtonVisual() {
    if (!btnEl) return;
    const { isEnabled, brightPct, contrastPct } = getEffectiveState();
    const stateKey = (isEnabled ? 1 : 0) | ((brightPct & 0xff) << 1) | ((contrastPct & 0xff) << 9);
    if (stateKey === lastBtnStateKey) return;
    lastBtnStateKey = stateKey;

    btnEl.setAttribute('aria-pressed', isEnabled ? 'true' : 'false');
    btnEl.setAttribute(
      'aria-label',
      isEnabled ? `Flash Bang Defender (${brightPct}%)` : 'Flash Bang Defender (désactivé)'
    );
    btnEl.title = isEnabled
      ? `Flash Bang Defender : Fixe ${brightPct}% (clic = désactiver, clic droit = réglages)`
      : 'Flash Bang Defender : Désactivé (clic = activer, clic droit = réglages)';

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

  function syncPopoverControls() {
    if (!popoverControls) return;
    const bright = config.flashbangBrightness || 55;
    const contrast = config.flashbangContrast || 100;
    popoverControls.brightCtrl.inp.value = String(bright);
    popoverControls.brightCtrl.lbl.textContent = `Luminosité fixe: ${bright}%`;
    popoverControls.contrastCtrl.inp.value = String(contrast);
    popoverControls.contrastCtrl.lbl.textContent = `Contraste: ${contrast}%`;
  }

  let popoverDismissBound = false;
  const onPopoverPointerDown = (e) => {
    if (!popoverEl) return;
    const t = e.target;
    if (popoverEl.contains?.(t) || btnEl?.contains?.(t)) return;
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
    player.appendChild(pop);
    popoverEl = pop;
    popoverControls = { brightCtrl, contrastCtrl };
    bindPopoverDismiss();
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

    if (typeof doc.createElementNS === 'function') {
      const mkSvg = (tag, attrs) => {
        const el = doc.createElementNS(SVG_NS, tag);
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        return el;
      };
      const svg = mkSvg('svg', { viewBox: '0 0 36 36', width: '100%', height: '100%', 'aria-hidden': 'true' });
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

    btn.addEventListener('click', (e) => {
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
    });

    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPopover();
    });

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

  function mountButtonWithRetry(attempt = 0) {
    if (retryTimer !== null) {
      natives.clearTimeout(retryTimer);
      retryTimer = null;
    }
    const pathname = win.location?.pathname;
    if (pathname && pathname !== '/watch' && !pathname.startsWith('/live/')) return;
    if (ensurePlayerButton() || attempt >= 12) return;
    retryTimer = natives.setTimeout(() => {
      retryTimer = null;
      mountButtonWithRetry(attempt + 1);
    }, 300);
  }

  const syncAndMount = () => {
    syncFilterState();
    mountButtonWithRetry(0);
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
    closePopover();
    if (btnEl && btnEl.isConnected === false) {
      btnEl = null;
      svgEl = null;
      slashEl = null;
      underlineEl = null;
      lastBtnStateKey = -1;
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
