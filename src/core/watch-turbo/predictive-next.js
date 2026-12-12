const PRED_NEXT_EMPTY_STATS = Object.freeze({ entries: 0, bytes: 0, inFlight: 0 });

const PRED_NEXT_NOOP = Object.freeze({
  hasSpecNext: () => false,
  claimSpecNext: () => null,
  getStatsSnapshot: () => PRED_NEXT_EMPTY_STATS,
  onPointerDown() {},
  onNavStart() {},
  onPageDataUpdated() {},
  onVideoPlaying() {},
  pruneExpired() {},
  clearAll() {},
});

export function createPredictiveNextPrefetcher() {
  return PRED_NEXT_NOOP;
}
