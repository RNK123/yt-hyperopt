// Speculative blind sidebar/viewport/home prefetching and player buffer preloading
// were removed to eliminate wasted background network requests, DOM layout scans,
// and unused video buffer allocations. Confirmed-intent prefetching (pointerdown,
// touchstart, Enter, Shift+N, and active playlist/autoplay) handles real navigation.

export function createWatchSidebarPrefetch() {
  const noop = () => {};
  return {
    onVideoPlaying: noop,
    onShortsPlaying: noop,
    onRouteReady: noop,
    onNavFinish: noop,
    onVisible: noop,
    onSlotFreed: noop,
    onScrollSettled: noop,
    requestPlayerPreload: noop,
    onPreloadReady: noop,
    onBackoff: noop,
    pause: noop,
    reset: noop,
  };
}
