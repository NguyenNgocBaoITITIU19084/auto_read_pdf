// patches/zca-js+2.4.0.patch: loading Zalo's sync crypto module (libzproto) across web builds.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { resolveHelpers } = require(path.join(__dirname, '../node_modules/zca-js/dist/cjs/sync/zproto.cjs'));

/** The parts of Zalo's minified glue code that show what each numbered export does. */
const glue = ({ store, malloc, realloc, free }) => {
  const n = (i) => `r.__wbindgen_export_${i}`;
  return `function g(A,e){try{return A.apply(this,e)}catch(t){${n(store)}(a(t))}}`
    + `Q=m(A,${n(malloc)}),d=h;var s=Q(o)?0:y(o,${n(malloc)},${n(realloc)}),a=h;`
    + `finally{r.__wbindgen_add_to_stack_pointer(16),${n(free)}(i,n,1)}`
    + `var o=b(t,i).slice();return ${n(free)}(t,1*i,1),o`;
};

test('reads the helper exports of the 2026-12-21 Zalo build', () => {
  assert.deepEqual(resolveHelpers(glue({ store: 0, malloc: 1, realloc: 2, free: 3 })), {
    storeException: '__wbindgen_export_0',
    malloc: '__wbindgen_export_1',
    realloc: '__wbindgen_export_2',
    free: '__wbindgen_export_3',
  });
});

test('follows a build that numbers them differently', () => {
  const h = resolveHelpers(glue({ store: 0, malloc: 2, realloc: 3, free: 1 }));
  assert.equal(h.malloc, '__wbindgen_export_2');
  assert.equal(h.realloc, '__wbindgen_export_3');
  assert.equal(h.free, '__wbindgen_export_1');
});

test('refuses glue code it cannot read instead of guessing', () => {
  assert.throws(() => resolveHelpers(''), /not compatible/);
  assert.throws(() => resolveHelpers(glue({ store: 0, malloc: 1, realloc: 2, free: 1 })), /overlap/);
  const two = glue({ store: 0, malloc: 1, realloc: 2, free: 3 }) + glue({ store: 0, malloc: 2, realloc: 3, free: 1 });
  assert.throws(() => resolveHelpers(two), /cannot tell/);
});
