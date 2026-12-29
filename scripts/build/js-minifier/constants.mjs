/**
 * Constants for the JS minifier.
 */
export const RESERVED_WORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let',
  'new', 'null', 'return', 'static', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
  'implements', 'interface', 'package', 'private', 'protected', 'public',
  'arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'async', 'of', 'get', 'set',
]);

export const FIRST_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
export const REST_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$';

export const RESTRICTED_LINE_KW = new Set(['return', 'throw', 'break', 'continue', 'yield']);
export const BINARY_CONTINUATION_PUNCT = new Set([
  '.', '?.', ',', ':', '?', '=', '+=', '-=', '*=', '/=', '%=', '**=',
  '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=',
  '==', '!=', '===', '!==', '<', '<=', '>', '>=', '<<', '>>', '>>>',
  '*', '/', '%', '**', '&', '|', '^', '&&', '||', '??', '=>',
]);
export const BINARY_CONTINUATION_KW = new Set(['in', 'instanceof']);
export const NON_EXPR_END_KW = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'new', 'else', 'do', 'const', 'let', 'var', 'function',
  'class', 'if', 'while', 'for', 'with', 'switch', 'try', 'catch', 'finally',
]);

export const IMPURE_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=', '++', '--']);
export const IMPURE_KWS = new Set(['await', 'yield', 'delete', 'throw']);
export const SAFE_CTORS = new Set(['Set', 'Map', 'RegExp', 'WeakSet', 'WeakMap', 'Uint8Array', 'Uint16Array', 'Uint32Array', 'Int32Array', 'Float64Array']);