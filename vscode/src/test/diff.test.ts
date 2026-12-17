// The line diff behind the Git comparison. Run with `npm test` (Node's built-in test runner).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { diffLines, normalizeLines, type Hunk } from '../diff';

/** Rebuilds [b] from [a] and the hunks: the diff is right exactly when this gives back [b]. */
function apply(a: string[], b: string[], hunks: Hunk[]): string[] {
  const out: string[] = [];
  let i = 0;
  for (const h of hunks) {
    while (i < h.a0) out.push(a[i++]);
    out.push(...b.slice(h.b0, h.b1));
    i = h.a1;
  }
  while (i < a.length) out.push(a[i++]);
  return out;
}

test('identical files have no hunks', () => {
  assert.deepEqual(diffLines(['a', 'b'], ['a', 'b']), []);
});

test('an inserted line is one hunk with nothing removed', () => {
  assert.deepEqual(diffLines(['a', 'c'], ['a', 'b', 'c']), [{ a0: 1, a1: 1, b0: 1, b1: 2 }]);
});

test('a deleted line is one hunk with nothing added', () => {
  assert.deepEqual(diffLines(['a', 'b', 'c'], ['a', 'c']), [{ a0: 1, a1: 2, b0: 1, b1: 1 }]);
});

test('a changed line replaces it', () => {
  assert.deepEqual(diffLines(['a', 'b', 'c'], ['a', 'x', 'c']), [{ a0: 1, a1: 2, b0: 1, b1: 2 }]);
});

test('a new file is all added', () => {
  assert.deepEqual(diffLines([], ['a', 'b']), [{ a0: 0, a1: 0, b0: 0, b1: 2 }]);
});

test('whitespace is ignored, like the IDE comparison', () => {
  assert.deepEqual(diffLines(normalizeLines('if (a) {\n  b();\n}'), normalizeLines('if (a)  {\n\tb();\n}')), []);
});

test('random edits always rebuild the new text', () => {
  let seed = 7;
  const rand = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let run = 0; run < 500; run++) {
    const a = Array.from({ length: rand(30) }, () => String.fromCharCode(97 + rand(5)));
    const b = [...a];
    for (let e = rand(8); e > 0; e--) {
      const at = rand(b.length + 1);
      if (rand(2) && b.length) b.splice(Math.min(at, b.length - 1), 1);
      else b.splice(at, 0, String.fromCharCode(97 + rand(5)));
    }
    assert.deepEqual(apply(a, b, diffLines(a, b)), b, `run ${run}: ${a.join('')} → ${b.join('')}`);
  }
});
