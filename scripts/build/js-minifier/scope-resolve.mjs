import { RESERVED_WORDS } from './constants.mjs';
import { indexToShortName } from './utils.mjs';

export function resolveAndTransform(tokens, rootScope, refs, foldCandidates, stmtBlockCloseSet) {
  const len = tokens.length;

  // --- Resolve all identifier references to their declaring scope ---
  const resolvedRefAt = new Map(); // tokIdx -> { binding, isShorthandObjProp }
  const undefinedShadowedScopes = new Set();

  // Mark any scope that binds `undefined` (and its descendants) so we never fold `undefined` there
  function markUndefinedShadows(scope, shadowed) {
    const nowShadowed = shadowed || scope.bindings.has('undefined');
    if (nowShadowed) undefinedShadowedScopes.add(scope);
    for (const c of scope.children) markUndefinedShadows(c, nowShadowed);
  }
  markUndefinedShadows(rootScope, false);

  for (const r of refs) {
    let s = r.scope;
    let found = null;
    const traversed = [];
    while (s) {
      if (s.bindings.has(r.name)) {
        found = s.bindings.get(r.name);
        break;
      }
      traversed.push(s);
      s = s.parent;
    }
    if (found) {
      found.refs.push(r.idx);
      if (r.isShorthandObjProp) found.shorthandObjProps.push(r.idx);
      resolvedRefAt.set(r.idx, { binding: found, isShorthandObjProp: r.isShorthandObjProp });
      // Every intermediate scope captures this outer binding AND its own bindings cannot collide with it
      for (const inter of traversed) {
        inter.capturedFromOuter.add(found);
        for (const bName of inter.bindings.keys()) {
          found.descendantBoundNames.add(bName);
        }
      }
    } else {
      // Unresolved global name: reserve in this scope and all ancestors so no local shadows it
      let cur = r.scope;
      while (cur) {
        cur.freeNames.add(r.name);
        cur = cur.parent;
      }
    }
  }

  // Propagate `freeNames` down into child scopes? No — child scopes CAN shadow globals if they aren't used inside the child.
  // We already propagated `freeNames` UP to all ancestors, so an ancestor won't shadow a global used in a child!

  // Propagate `descendantBoundNames` (any binding name in any descendant that references an outer binding
  // will later be mangled AFTER the outer binding, so inner scopes check `capturedFromOuter`!).
  // However, if a descendant has an UNMANGLED binding (e.g. a 1-char name or `noMangle` scope),
  // we must reserve that original name on the outer binding right now!
  function collectUnmangledReserved(scope) {
    const set = new Set();
    for (const [bName, bInfo] of scope.bindings) {
      if (scope.noMangle || bInfo.unmangleable) {
        set.add(bName);
      }
    }
    for (const c of scope.children) {
      for (const n of collectUnmangledReserved(c)) set.add(n);
    }
    scope._descUnmangled = set;
    return set;
  }
  collectUnmangledReserved(rootScope);

  // Also collect all original binding names of descendant scopes that have a binding used alongside a captured outer var
  function assignNames(scope) {
    if (!scope.noMangle && scope.bindings.size > 0) {
      const forbidden = new Set(RESERVED_WORDS);
      for (const fn of scope.freeNames) forbidden.add(fn);
      // Reserve already-assigned names of outer bindings captured by this scope or its descendants
      for (const cap of scope.capturedFromOuter) {
        if (cap.mangled) forbidden.add(cap.mangled);
        else forbidden.add(cap.name);
      }
      // Reserve any unmangled binding in this scope or descendants
      for (const unm of scope._descUnmangled) forbidden.add(unm);
      // Reserve any outer scope's unmangled binding if captured
      // Sort bindings in this scope by usage frequency (descending) so hot vars get 1-char names
      const list = [...scope.bindings.values()]
        .filter((b) => !b.unmangleable)
        .sort((a, b) => (b.refs.length + b.declTokens.length) - (a.refs.length + a.declTokens.length));

      let idx = 0;
      for (const b of list) {
        // Also avoid original names of unmangled bindings in descendants that reference `b`
        let candidate;
        do {
          candidate = indexToShortName(idx);
          idx += 1;
        } while (forbidden.has(candidate));
        b.mangled = candidate;
        forbidden.add(candidate);
      }
    }
    for (const c of scope.children) {
      assignNames(c);
    }
  }
  assignNames(rootScope);

  // --- Build transformed token list ---
  const replaceMap = new Map(); // tokIdx -> Array<token>

  // 1. Apply mangled names to declarations, shorthand destructuring, references, and shorthand object properties
  function collectMangleEdits(scope) {
    for (const b of scope.bindings.values()) {
      if (!b.mangled || b.mangled === b.name) continue;
      const shorthandDeclSet = new Set(b.shorthandDecls);
      const shorthandPropSet = new Set(b.shorthandObjProps);

      for (const idx of b.declTokens) {
        const orig = tokens[idx];
        if (shorthandDeclSet.has(idx)) {
          // `{ longProp }` -> `{ longProp: a }`
          replaceMap.set(idx, [
            orig,
            { type: 'punct', value: ':', line: orig.line, nlBefore: false },
            { type: 'ident', value: b.mangled, line: orig.line, nlBefore: false },
          ]);
        } else {
          replaceMap.set(idx, [{ ...orig, value: b.mangled }]);
        }
      }
      for (const idx of b.refs) {
        const orig = tokens[idx];
        if (shorthandPropSet.has(idx)) {
          // `{ longName }` -> `{ longName: a }`
          replaceMap.set(idx, [
            orig,
            { type: 'punct', value: ':', line: orig.line, nlBefore: false },
            { type: 'ident', value: b.mangled, line: orig.line, nlBefore: false },
          ]);
        } else {
          replaceMap.set(idx, [{ ...orig, value: b.mangled }]);
        }
      }
    }
    for (const c of scope.children) collectMangleEdits(c);
  }
  collectMangleEdits(rootScope);

  // 2. Apply constant folding (`undefined` -> `void 0`, `true` -> `!0`, `false` -> `!1`)
  for (const fc of foldCandidates) {
    if (replaceMap.has(fc.idx)) continue;
    const orig = tokens[fc.idx];
    if (fc.kind === 'undefined') {
      if (undefinedShadowedScopes.has(fc.scope)) continue;
      replaceMap.set(fc.idx, [
        { type: 'ident', value: 'void', line: orig.line, nlBefore: orig.nlBefore },
        { type: 'num', value: '0', line: orig.line, nlBefore: false },
      ]);
    } else if (fc.kind === 'true') {
      replaceMap.set(fc.idx, [
        { type: 'punct', value: '!', line: orig.line, nlBefore: orig.nlBefore },
        { type: 'num', value: '0', line: orig.line, nlBefore: false },
      ]);
    } else if (fc.kind === 'false') {
      replaceMap.set(fc.idx, [
        { type: 'punct', value: '!', line: orig.line, nlBefore: orig.nlBefore },
        { type: 'num', value: '1', line: orig.line, nlBefore: false },
      ]);
    }
  }

  const outTokens = [];
  for (let i = 0; i < len; i += 1) {
    const repl = replaceMap.get(i);
    if (repl) {
      for (let r = 0; r < repl.length; r += 1) {
        let rt = repl[r];
        if (r === repl.length - 1) {
          const isStmtBlockClose = stmtBlockCloseSet.has(i) || Boolean(tokens[i]._isStmtBlockClose);
          const condClose = Boolean(tokens[i]._condClose);
          if (isStmtBlockClose || condClose) {
            rt = { ...rt };
            if (isStmtBlockClose) rt._isStmtBlockClose = true;
            if (condClose) rt._condClose = true;
          }
        }
        outTokens.push(rt);
      }
    } else {
      const tok = tokens[i];
      if (stmtBlockCloseSet.has(i)) {
        outTokens.push({ ...tok, _isStmtBlockClose: true });
      } else {
        outTokens.push(tok);
      }
    }
  }
  return outTokens;
}
