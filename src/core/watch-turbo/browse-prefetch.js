import { trimBrowseOrSearchPayload } from '../payload-trimmer.js';
import { isFn, isStr, setBounded } from '../dom-helpers.js';
import { getBrowseCacheKey } from './constants.js';
import { extractBrowseTarget } from './extractors.js';
import { buildYtiContext, getFreshCache, makeTextRecord } from './body-utils.js';

export function hasFreshHomeRec(rt, authKey) {
  return Boolean(
    rt.homeRec &&
      rt.homeRec.expiresAt > Date.now() &&
      rt.homeWarmedAuth === authKey
  );
}

export function createBrowsePrefetcher(ctx, rt) {
  const { win, config, stats } = ctx;

  function buildBrowseContext(baseCtx, browseId) {
    const client = baseCtx?.client;
    const cs = client?.clientScreen;
    const rawGraft = client?.mainAppWebInfo?.graftUrl;
    return buildYtiContext(
      baseCtx,
      cs === 'WATCH' || cs === 'SHORTS' || cs === 'CHANNEL',
      'BROWSE',
      browseId === 'FEwhat_to_watch' &&
        isStr(rawGraft) &&
        (rawGraft.startsWith('/watch') || rawGraft.startsWith('/shorts/') || rawGraft.startsWith('/live/')),
      '/'
    );
  }

  function trimBrowseOrSearchAndCount(rawText) {
    const { text, trimmedItems } = trimBrowseOrSearchPayload(rawText, config);
    if (trimmedItems > 0) stats.payloadItemsTrimmed = (stats.payloadItemsTrimmed || 0) + trimmedItems;
    return text;
  }

  function prefetchBrowse(target, anchorHref = null, { urgent = false, lowPriority = false, ttlMs = null } = {}) {
    if (!config.enabled || !config.warpBrowsePrefetch || !target?.browseId) return;
    if (urgent) rt.abortHover(null, { includeUrgent: true });
    else if (!lowPriority && rt.actPf >= 3) {
      rt.abortHover(null, { includeUrgent: false, lowPriorityOnly: true });
    }
    let pendingAuth = null;
    if (urgent && rt.isAuthStale?.()) {
      if (!rt.nf || !rt.ctx() || win.navigator?.connection?.saveData) return;
      pendingAuth = rt.refreshAuth?.({ force: true }) || null;
      if (!pendingAuth && rt.isAuthExpired?.()) return;
    } else if (!rt.canStart(lowPriority ? 2 : 3, urgent)) {
      return;
    }

    const key = getBrowseCacheKey(target.browseId, target.params);
    if (!key) return;

    if (anchorHref && win.location?.href) {
      try {
        const dest = new URL(anchorHref, win.location.origin);
        const cur = new URL(win.location.href);
        if (dest.pathname === cur.pathname && dest.search === cur.search) return;
      } catch {
        // Fall through to browseId check
      }
    }
    if (!target.params) {
      const currentBrowse = extractBrowseTarget(win.location?.href, win.location?.origin);
      if (currentBrowse && currentBrowse.browseId === target.browseId) return;
    }

    const authKey = rt.authKey();
    if (key === 'FEwhat_to_watch' && hasFreshHomeRec(rt, authKey)) return;
    if (getFreshCache(rt.brC, key) || rt.brF.has(key)) return;

    const startGen = rt.bGen;
    const context = buildBrowseContext(rt.ctx(), target.browseId);
    const bodyObj = target.params
      ? { context, browseId: target.browseId, params: target.params }
      : { context, browseId: target.browseId };
    if (target.browseId === 'FEsubscriptions' && rt.cap.subsSettingsState) {
      bodyObj.subscriptionSettingsState = rt.cap.subsSettingsState;
    }
    const effectiveTtl = ttlMs || (key === 'FEwhat_to_watch' ? 300_000 : 30_000);
    const AC = win.AbortController || globalThis.AbortController;
    const abortController = typeof AC === 'function' ? new AC() : null;
    const entry = { promise: null, claimed: false, abortController };
    rt.actPf += 1;
    const fireBrowse = () => {
      const fetchOpts = {
        method: 'POST',
        credentials: 'include',
        priority: lowPriority ? 'low' : 'high',
        headers: rt.authHdr(),
        body: JSON.stringify(bodyObj),
      };
      if (abortController) fetchOpts.signal = abortController.signal;
      return rt.nf(rt.apiUrl('browse', rt.cap.browseUrl), fetchOpts);
    };
    const fetchPromise = pendingAuth
      ? pendingAuth.then((ok) => {
          if (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen) return null;
          if (!ok && rt.isAuthExpired?.()) return null;
          return fireBrowse();
        })
      : fireBrowse();
    const p = fetchPromise
      .then(async (res) => {
        if (!res || res.status !== 200) {
          if (res && (res.status === 401 || res.status === 403)) {
            rt.onAuthRejected?.(res.status);
          }
          return null;
        }
        if (entry.claimed && ctx.hasJsonParseHook) {
          stats.browsePrefetched += 1;
          return { rawRes: res };
        }
        let rec;
        if (ctx.hasJsonParseHook && isFn(res.arrayBuffer)) {
          const buf = await res.arrayBuffer();
          if (!entry.claimed && (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen)) {
            return null;
          }
          rec = {
            bytes: new Uint8Array(buf),
            status: res.status,
            statusText: res.statusText || 'OK',
            contentType: res.headers?.get?.('Content-Type') || 'application/json',
            expiresAt: Date.now() + effectiveTtl,
          };
        } else {
          const rawText = await res.text();
          if (!entry.claimed && (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen)) {
            return null;
          }
          const bodyText = ctx.hasJsonParseHook ? rawText : trimBrowseOrSearchAndCount(rawText);
          rec = makeTextRecord(res, bodyText, effectiveTtl);
        }
        if (!entry.claimed) {
          setBounded(rt.brC, key, rec, 3);
          if (key === 'FEwhat_to_watch') {
            rt.homeRec = rec;
            rt.homeWarmedAuth = authKey;
          }
        }
        stats.browsePrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (rt.brF.get(key) === entry) rt.brF.delete(key);
      });

    entry.promise = p;
    rt.brF.set(key, entry);
  }

  function prefetchSearch(query) {
    const q = isStr(query) ? query.trim() : '';
    if (!q || q.length > 256 || !config.enabled || !config.warpBrowsePrefetch) return;
    if (!rt.canStart(3)) return;
    const authKey = rt.authKey();
    const sKey = `${q}::${authKey}`;
    if (getFreshCache(rt.srC, sKey) || rt.srF.has(sKey)) return;

    const startGen = rt.bGen;
    const context = rt.ctx();
    const AC = win.AbortController || globalThis.AbortController;
    const abortController = typeof AC === 'function' ? new AC() : null;
    rt.actPf += 1;
    const entry = { promise: null, claimed: false, abortController };
    const fetchOpts = {
      method: 'POST',
      credentials: 'include',
      priority: 'high',
      headers: rt.authHdr(),
      body: JSON.stringify({ context, query: q }),
    };
    if (abortController) fetchOpts.signal = abortController.signal;
    const p = rt.nf(rt.apiUrl('search', rt.cap.searchUrl), fetchOpts)
      .then(async (res) => {
        if (!res || res.status !== 200) return null;
        if (entry.claimed && ctx.hasJsonParseHook) {
          stats.browsePrefetched += 1;
          return { rawRes: res };
        }
        let rec;
        if (ctx.hasJsonParseHook && isFn(res.arrayBuffer)) {
          const buf = await res.arrayBuffer();
          if (!entry.claimed && (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen)) {
            return null;
          }
          rec = {
            bytes: new Uint8Array(buf),
            status: res.status,
            statusText: res.statusText || 'OK',
            contentType: res.headers?.get?.('Content-Type') || 'application/json',
            expiresAt: Date.now() + 8_000,
          };
        } else {
          const rawText = await res.text();
          if (!entry.claimed && (!config.enabled || !config.warpBrowsePrefetch || rt.bGen !== startGen)) {
            return null;
          }
          const bodyText = ctx.hasJsonParseHook ? rawText : trimBrowseOrSearchAndCount(rawText);
          rec = makeTextRecord(res, bodyText, 8_000);
        }
        if (!entry.claimed) {
          setBounded(rt.srC, sKey, rec, 2);
        }
        stats.browsePrefetched += 1;
        return rec;
      })
      .catch(() => null)
      .finally(() => {
        rt.actPf = Math.max(0, rt.actPf - 1);
        if (rt.srF.get(sKey) === entry) {
          rt.srF.delete(sKey);
        }
      });
    entry.promise = p;
    rt.srF.set(sKey, entry);
  }

  return {
    browse: prefetchBrowse,
    search: prefetchSearch,
  };
}
