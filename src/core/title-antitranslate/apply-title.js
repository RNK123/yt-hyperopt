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

    const curText = isStr(textEl.textContent) ? textEl.textContent : '';
    if (!curText.trim()) return false;
    let state = elementState.get(textEl);

    if (!state || state.videoId !== videoId) {
      const prevWritten = state?.lastWrittenTitle ?? null;
      const isRecycledStaleText = prevWritten !== null && curText.trim() === prevWritten.trim();
      const rawSavedAttrTitle =
        targetAttrEl && isFn(targetAttrEl.getAttribute) && targetAttrEl.hasAttribute?.('title')
          ? targetAttrEl.getAttribute('title')
          : null;
      const savedAttrTitle =
        state && targetAttrEl === state.attrEl && prevWritten !== null && rawSavedAttrTitle === prevWritten
          ? null
          : rawSavedAttrTitle;
      const rawSavedAriaLabel =
        ariaEl && isFn(ariaEl.getAttribute) && ariaEl.hasAttribute?.('aria-label')
          ? ariaEl.getAttribute('aria-label')
          : null;
      const savedAriaLabel =
        state && ariaEl === state.ariaEl && prevWritten !== null && rawSavedAriaLabel === prevWritten
          ? null
          : rawSavedAriaLabel;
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
      let trackedInserts = getTrackedInsertsSincePrune() + 1;
      setTrackedInsertsSincePrune(trackedInserts);
      if (trackedElements.size > TAT_MAX_TRACKED || trackedInserts >= 64) {
        pruneTrackedElements(true);
      }
    } else {
      state.originalTitle = originalTitle;
      if (ariaEl && !state.ariaEl) {
        state.ariaEl = ariaEl;
        state.savedAriaLabel =
          isFn(ariaEl.getAttribute) && ariaEl.hasAttribute?.('aria-label') ? ariaEl.getAttribute('aria-label') : null;
      }
      // If YouTube overwrote the text back to something other than originalTitle, keep latest translated text
      if (curText.trim() && curText.trim() !== originalTitle.trim()) {
        state.savedText = curText;
      }
    }

    const changedText = curText.trim() !== originalTitle.trim();
    const hasTitleAttr =
      targetAttrEl && isFn(targetAttrEl.getAttribute) && isFn(targetAttrEl.setAttribute) && targetAttrEl.hasAttribute?.('title');
    const curAttrTitle = hasTitleAttr ? targetAttrEl.getAttribute('title') : null;
    const changedAttr = Boolean(hasTitleAttr && curAttrTitle !== originalTitle);
    const hasAriaAttr =
      ariaEl && isFn(ariaEl.getAttribute) && isFn(ariaEl.setAttribute) && ariaEl.hasAttribute?.('aria-label');
    const curAriaLabel = hasAriaAttr ? ariaEl.getAttribute('aria-label') : null;
    const changedAria = Boolean(hasAriaAttr && curAriaLabel !== originalTitle);

    if (!changedText && !changedAttr && !changedAria) return false;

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
