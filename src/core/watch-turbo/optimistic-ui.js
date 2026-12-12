const OPT_UI_NOOP = Object.freeze({
  captureFromCard() {},
  activate: () => false,
  onNavReady() {},
  clear() {},
  isActive: () => false,
});

export function createOptimisticWatchUi() {
  return OPT_UI_NOOP;
}
