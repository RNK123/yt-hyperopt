import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { minifyJs } from '../scripts/build/js-minifier.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('B1: js-minifier drops newlines after statement blocks while preserving ASI after expressions', () => {
  const src = `(() => {
    function run(x) {
      let out = 0;
      if (x > 0) {
        out += 1;
      }
      for (let i = 0; i < 2; i++) {
        out += i;
      }
      try {
        out += 2;
      } catch (err) {
        out -= 1;
      } finally {
        out += 3;
      }
      const obj = { a: 1 }
      const nextVal = obj.a + out
      const fn = function() { return 4 }
      const total = nextVal + fn()
      return total;
    }
    return run(1);
  })();`;

  const min = minifyJs(src);
  // Must parse cleanly and evaluate identically
  assert.doesNotThrow(() => new vm.Script(min));
  assert.equal(vm.runInNewContext(min), 12);
  // Statement blocks should have dropped newlines before next statements
  assert.ok(!min.includes('}\nfor('), 'expected newline after if-block to be dropped');
  assert.ok(!min.includes('}\ntry{'), 'expected newline after for-block to be dropped');
});

test('B2: js-minifier mangles multi-declarators & destructuring and folds standalone undefined to void 0', () => {
  const src = `(() => {
    let longAlphaVar = 10, longBetaVar = 20;
    const [longFirstItem, longSecondItem] = [longAlphaVar, longBetaVar];
    const { origKey: longAliasedKey } = { origKey: 5 };
    const holder = { undefined: 7 };
    const check = (val) => {
      if (val === undefined) return undefined;
      return typeof undefined === 'undefined' ? val : 0;
    };
    const res = check(undefined) === undefined ? longFirstItem + longSecondItem + longAliasedKey + holder.undefined : 0;
    return res;
  })();`;

  const min = minifyJs(src);
  assert.doesNotThrow(() => new vm.Script(min));
  assert.equal(vm.runInNewContext(min), 42);
  assert.ok(!min.includes('longAlphaVar'), 'multi-declarator first var should be mangled');
  assert.ok(!min.includes('longBetaVar'), 'multi-declarator second var should be mangled');
  assert.ok(!min.includes('longFirstItem'), 'array destructuring first binding should be mangled');
  assert.ok(!min.includes('longSecondItem'), 'array destructuring second binding should be mangled');
  assert.ok(!min.includes('longAliasedKey'), 'object destructuring alias should be mangled');
  assert.ok(min.includes('origKey:'), 'object destructuring property key must be preserved');
  assert.ok(min.includes('void 0'), 'standalone undefined should fold to void 0');
  assert.ok(min.includes('.undefined'), 'property access .undefined must not be folded');
});

test('B2 edge cases: undefined in shorthand/params/class-field, computed destructuring key, and ASI decls', () => {
  // 1. Shorthand { undefined }, param ((undefined) => undefined)(1), class field
  const s1 = `(() => {
    const o = { undefined };
    const fn = ((undefined) => undefined);
    class C { undefined\n foo = 1 }
    return [o.undefined, fn(9), new C().foo];
  })();`;
  const m1 = minifyJs(s1);
  assert.doesNotThrow(() => new vm.Script(m1));
  assert.deepEqual([...vm.runInNewContext(m1)], [undefined, 9, 1]);

  // 2. Computed property key in object destructuring must NOT mangle external globals
  const s2 = `(() => {
    const { [someExternalGlobal]: longVal } = obj;
    return longVal;
  })();`;
  const m2 = minifyJs(s2);
  assert.doesNotThrow(() => new vm.Script(m2));
  assert.ok(m2.includes('[someExternalGlobal]:'), `expected someExternalGlobal preserved, got: ${m2}`);
  assert.equal(vm.runInNewContext(m2, { someExternalGlobal: 'k', obj: { k: 77 } }), 77);

  // 3. ASI declarations without semicolons must NOT leak declActive to next line
  const s3 = `(() => {
    const longA = 1
    longA, someExternalGlobal
    let longB
    [someExternalGlobal] = [2]
    return longA + someExternalGlobal;
  })();`;
  const m3 = minifyJs(s3);
  assert.doesNotThrow(() => new vm.Script(m3));
  assert.ok(m3.includes('someExternalGlobal'), `expected someExternalGlobal preserved, got: ${m3}`);
  assert.equal(vm.runInNewContext(m3, { someExternalGlobal: 0 }), 3);
});

test('B3: popup init() starts storageGetConfig() in parallel with queryActiveTab()', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/popup/lifecycle.js'), 'utf8');
  const initMatch = src.match(/async function init\(\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(initMatch, 'init() must exist in src/popup/lifecycle.js');
  const body = initMatch[1];
  const storageIdx = body.indexOf('storageGetConfig()');
  const queryIdx = body.indexOf('await queryActiveTab()');
  assert.ok(storageIdx !== -1 && queryIdx !== -1, 'init() must call storageGetConfig() and await queryActiveTab()');
  assert.ok(storageIdx < queryIdx, 'storageGetConfig() must be kicked off before awaiting queryActiveTab()');
});
