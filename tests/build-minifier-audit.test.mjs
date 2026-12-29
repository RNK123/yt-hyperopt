import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { minifyJs } from '../scripts/build/js-minifier.mjs';
import { minifyCss } from '../scripts/build/css-minifier.mjs';

function runMinified(src) {
  const ref = {};
  vm.runInNewContext(src, ref);
  const min = minifyJs(src);
  const got = {};
  vm.runInNewContext(min, got);
  return { ref: JSON.stringify(ref.out), got: JSON.stringify(got.out), min }; // JSON: vm realms differ
}

test('js-minifier: dead-const stripping stops at ASI boundaries (never deletes the next statement)', () => {
  const { ref, got, min } = runMinified("(() => { const unused = () => {}\nglobalThis.out = 'side'; })();");
  assert.equal(got, ref, min);
});

test('js-minifier: shorthand inside a spread object literal keeps its property name when mangled', () => {
  const { ref, got, min } = runMinified('(() => { const longName = 1; globalThis.out = { ...{ longName } }; })();');
  assert.equal(got, ref, min);
});

test('js-minifier: leading-dot numbers and integer member access survive newline/space removal', () => {
  for (const src of [
    '(() => { function f() { return\n.5 } globalThis.out = f(); })();',
    '(() => { globalThis.out = 1 .toString(); })();',
    '(() => { let x = 1\n;globalThis.out = [x, .5, 2.5.toFixed(1)]; })();',
  ]) {
    const { ref, got, min } = runMinified(src);
    assert.equal(got, ref, min);
  }
});

test('css-minifier: keeps descendant pseudo selectors inside word-prefixed at-rules', () => {
  assert.equal(minifyCss('@media screen { div :hover { color: red; } }').trim(), '@media screen{div :hover{color:red}}');
  assert.equal(minifyCss('@supports not (display:grid){a :is(b){color:#aabbcc}}').trim(), '@supports not (display:grid){a :is(b){color:#abc}}');
});

test('css-minifier: never turns flex-basis 0px into a unitless flex-shrink', () => {
  assert.equal(minifyCss('.a { flex: 1 0px; }').trim(), '.a{flex:1 0px}');
  assert.equal(minifyCss('.a { flex: 0px; margin: 0px; }').trim(), '.a{flex:0px;margin:0}');
});

test('css-minifier: string and url() literals are verbatim', () => {
  assert.equal(minifyCss('.a::after { content: "#112233 0.5"; color: #ffffff; }').trim(), '.a::after{content:"#112233 0.5";color:#fff}');
  assert.equal(
    minifyCss('.a{background:url( data:image/svg+xml;charset=utf-8,%3Csvg/%3E ) no-repeat;margin:0px 0.5em}').trim(),
    '.a{background:url( data:image/svg+xml;charset=utf-8,%3Csvg/%3E ) no-repeat;margin:0 .5em}'
  );
});

test('css-minifier: url() scanner tracks nested paren depth in unquoted URLs', () => {
  const input = '.a { background-image: url(/img/sprite(1).png); color: #ffffff; }';
  assert.equal(minifyCss(input).trim(), '.a{background-image:url(/img/sprite(1).png);color:#fff}');
});

test('js-minifier: ASI boundaries survive mangled/folded replacement tokens', () => {
  for (const src of [
    '(() => { let flagValue = true\nconst nextVal = 2\nglobalThis.out = [flagValue, nextVal]; })();',
    '(() => { let myVal = undefined\nconst res = [myVal, 1]\nglobalThis.out = res; })();',
    '(() => { function g() { return 1 }\nlet x = false\nif (x) globalThis.out = 0\nelse globalThis.out = g(); })();',
    '(() => { const flag = true\nconst fn = (a) => a + 1\nglobalThis.out = flag ? fn(2) : 0; })();',
  ]) {
    const { ref, got, min } = runMinified(src);
    assert.equal(got, ref, min);
  }
});
