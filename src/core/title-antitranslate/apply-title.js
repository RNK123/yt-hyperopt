import { TAT_MAX_TRACKED } from './constants.js';

export function createApplyTitleToElement(deps) {
  const {
    elementState,
    trackedElements,
    getTrackedInsertsSincePrune,
    setTrackedInsertsSincePrune,
    pruneTrackedElements,
    stats,
    getObserver,
    setIsApplying,
    tatFindTextTarget,
    tatWriteText,
    isStr,
    isFn,
  } = deps;

  return function applyTitleToElement(rawEl, videoId, originalTitle, attrEl = null, ariaEl = null) {
    if (!rawEl || !isStr(originalTitle) || !originalTitle) return false;
    const textEl = tatFindTextTarget(rawEl);
    if (!textEl) return false;
    const targetAttrEl = attrEl || rawEl;

    // Read phase: gather current values and compute changes before mutating the DOM.
    const curText = isStr(textEl.textContent) ? textEl.textContent : '';
    const trimmedCur = curText.trim();
    if (!trimmedCur) return false;
    const trimmedOrig = originalTitle.trim();
    let state = elementState.get(textEl);
    const hasTitleAttr = Boolean(
      targetAttrEl && isFn(targetAttrEl.getAttribute) && isFn(targetAttrEl.setAttribute) && targetAttrEl.hasAttribute?.('title')
    );
    const curAttrTitle = hasTitleAttr ? targetAttrEl.getAttribute('title') : null;
    const hasAriaAttr = Boolean(
      ariaEl && isFn(ariaEl.getAttribute) && isFn(ariaEl.setAttribute) && ariaEl.hasAttribute?.('aria-label')
    );
    const curAriaLabel = hasAriaAttr ? ariaEl.getAttribute('aria-label') : null;

    if (!state || state.videoId !== videoId) {
      const prevWritten = state?.lastWrittenTitle ?? null;
      const isRecycledStaleText = prevWritten !== null && trimmedCur === prevWritten.trim();
      const savedAttrTitle =
        state && targetAttrEl === state.attrEl && prevWritten !== null && curAttrTitle === prevWritten
          ? null
          : curAttrTitle;
      const savedAriaLabel =
        state && ariaEl === state.ariaEl && prevWritten !== null && curAriaLabel === prevWritten
          ? null
          : curAriaLabel;
      state = {
        videoId,
        originalTitle,
        savedText: isRecycledStaleText ? null : curText,
        lastWrittenTitle: null,
        attrEl: targetAttrEl,
        savedAttrTitle,
        ariaEl,
        savedAriaLabel,
        countedKey: null,
      };
      elementState.set(textEl, state);
      trackedElements.add(textEl);
      const trackedInserts = getTrackedInsertsSincePrune() + 1;
      setTrackedInsertsSincePrune(trackedInserts);
      if (trackedElements.size > TAT_MAX_TRACKED || trackedInserts >= 64) {
        pruneTrackedElements(true);
      }
    } else {
      state.originalTitle = originalTitle;
      if (ariaEl && !state.ariaEl) {
        state.ariaEl = ariaEl;
        state.savedAriaLabel = curAriaLabel;
      }
      // If YouTube overwrote the text back to something other than originalTitle, keep latest translated text
      if (trimmedCur !== trimmedOrig) {
        state.savedText = curText;
      }
    }

    const changedText = trimmedCur !== trimmedOrig;
    const changedAttr = hasTitleAttr && curAttrTitle !== originalTitle;
    const changedAria = hasAriaAttr && curAriaLabel !== originalTitle;

    if (!changedText && !changedAttr && !changedAria) return false;

    // Write phase: mutate DOM with anti-loop guard active.
    setIsApplying(true);
    try {
      if (changedText) {
        tatWriteText(textEl, originalTitle);
        state.lastWrittenTitle = originalTitle;
      }
      if (changedAttr) {
        targetAttrEl.setAttribute('title', originalTitle);
      }
      if (changedAria) {
        ariaEl.setAttribute('aria-label', originalTitle);
      }
    } finally {
      try { getObserver()?.takeRecords?.(); } catch {}
      setIsApplying(false);
    }

    const countKey = `${videoId}:${originalTitle}`;
    if (state.countedKey !== countKey && (state.savedText === null || state.savedText.trim() !== originalTitle.trim())) {
      state.countedKey = countKey;
      stats.titlesRestored = (stats.titlesRestored || 0) + 1;
    }
    return true;
  };
}
