/** Base lines [a0, a1) were replaced by current lines [b0, b1); either side may be empty. */
export interface Hunk {
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

/** Past this many edits the files are treated as rewritten: one hunk covering both. */
const MAX_EDITS = 4000;

/** Lines compared ignoring whitespace, like IntelliJ's IGNORE_WHITESPACES. */
export function normalizeLines(text: string): string[] {
  return text.split('\n').map((l) => l.replace(/\s+/g, ''));
}

/**
 * Line diff of `a` (base) against `b` (current) with Myers' O(ND) algorithm.
 * Common prefix and suffix are stripped first, which keeps typical edits cheap.
 */
export function diffLines(a: string[], b: string[]): Hunk[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const A = a.slice(start, endA);
  const B = b.slice(start, endB);
  const n = A.length;
  const m = B.length;
  if (!n && !m) return [];
  if (!n || !m) return [{ a0: start, a1: endA, b0: start, b1: endB }];

  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] = the part of V that step d reads (k in [-d-1, d+1]), saved before step d runs.
  const trace: Int32Array[] = [];
  let done = false;
  for (let d = 0; d <= max && !done; d++) {
    if (d > MAX_EDITS) return [{ a0: start, a1: endA, b0: start, b1: endB }];
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { done = true; break; }
    }
  }

  // Walk back from the end, collecting the matched (diagonal) line pairs.
  const matched: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const prev = trace[d];
    const at = (k: number) => prev[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) { x--; y--; matched.push([x, y]); }
    x = prevX;
    y = prevY;
  }
  matched.reverse();

  // Gaps between matched pairs are the hunks.
  const hunks: Hunk[] = [];
  let pa = 0;
  let pb = 0;
  for (const [ma, mb] of [...matched, [n, m] as [number, number]]) {
    if (ma > pa || mb > pb) hunks.push({ a0: start + pa, a1: start + ma, b0: start + pb, b1: start + mb });
    pa = ma + 1;
    pb = mb + 1;
  }
  return hunks;
}
