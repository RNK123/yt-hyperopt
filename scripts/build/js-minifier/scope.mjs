import { findOuterIifeBody } from './utils.mjs';
import { createScope } from './scope-core.mjs';
import { parseTokens } from './scope-parser.mjs';
import { resolveAndTransform } from './scope-resolve.mjs';

export { createScope, getFunctionScope, declareBinding } from './scope-core.mjs';

/**
 * Analyze tokens inside the script:
 * - Builds lexical scopes (functions, arrows, blocks, switch, catch, for/for-of/for-await including braceless!)
 * - Distinguishes object literals `{}` from statement blocks `{}` (sets `tok._isStmtBlockClose = true` on statement `}`)
 * - Classifies every identifier as declaration, reference, property key/name, label, or keyword
 * - Safely folds standalone `undefined` -> `void 0` and `true`/`false` -> `!0`/`!1`
 */
export function analyzeAndTransform(tokens) {
  const rootScope = createScope(null, true);
  // Only mangle inside IIFE (or inside any function scope); top-level non-IIFE scripts keep globals intact.
  const hasIife = findOuterIifeBody(tokens) !== null;
  if (!hasIife) rootScope.noMangle = true;

  const { refs, foldCandidates, stmtBlockCloseSet } = parseTokens(tokens, rootScope);
  return resolveAndTransform(tokens, rootScope, refs, foldCandidates, stmtBlockCloseSet);
}
