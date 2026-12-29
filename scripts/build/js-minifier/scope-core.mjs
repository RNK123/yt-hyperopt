import { RESERVED_WORDS } from './constants.mjs';

export function createScope(parent, isFunction) {
  return {
    parent,
    isFunction,
    children: [],
    bindings: new Map(), // name -> { name, scope, refs: [tokenIdx...], declTokens: [tokenIdx...], shorthandTokens: [tokenIdx...], mangled: null }
    freeNames: new Set(), // unresolved global names referenced here or in children
    capturedFromOuter: new Set(), // outer binding objects referenced inside this scope or its descendants
    noMangle: false,
  };
}

export function getFunctionScope(scope) {
  let s = scope;
  while (s && !s.isFunction) s = s.parent;
  return s || scope;
}

export function declareBinding(scope, name, tokIdx, kind) {
  if (!name || RESERVED_WORDS.has(name) && name !== 'undefined') return null;
  const targetScope = kind === 'var' ? getFunctionScope(scope) : scope;
  let info = targetScope.bindings.get(name);
  if (!info) {
    info = {
      name,
      scope: targetScope,
      refs: [],
      declTokens: [],
      shorthandDecls: [], // `{ longProp }` in destructuring
      shorthandObjProps: [], // `{ longName }` in object literal
      mangled: null,
      unmangleable: name === 'undefined',
      descendantBoundNames: new Set(),
    };
    targetScope.bindings.set(name, info);
  }
  info.declTokens.push(tokIdx);
  return info;
}
