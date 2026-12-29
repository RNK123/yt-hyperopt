/**
 * Zero-dependency JS minifier with scope-aware identifier mangling,
 * dead top-level IIFE stripping, adjacent const/let merging,
 * boolean/undefined constant folding, and statement-block newline elision.
 */
export { minifyJs } from './js-minifier/emit.mjs';
