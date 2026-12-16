// Go to symbol: fuzzy search over every package, class and method in the graph, like the IDE's
// "Go to Symbol". Typing in the search box lists matches; Enter or a click jumps to one.

import type { GraphIndex } from './views';
import type { GraphNode } from './model';

export interface Match { node: GraphNode; score: number; context: string }

/**
 * Scores `name` against `query` as an in-order subsequence (case-insensitive): consecutive
 * letters, word starts and an exact prefix score higher. Null when `query` is not a subsequence.
 */
export function fuzzyScore(query: string, name: string): number | null {
  const q = query.toLowerCase();
  const s = name.toLowerCase();
  if (!q) return null;
  if (s === q) return 1000;
  let score = s.startsWith(q) ? 300 : s.includes(q) ? 150 : 0;
  let at = 0;
  let prev = -2;
  for (const ch of q) {
    const i = s.indexOf(ch, at);
    if (i < 0) return null;
    if (i === prev + 1) score += 8; // consecutive
    const before = name[i - 1];
    if (i === 0 || before === '_' || before === '.' || (name[i] >= 'A' && name[i] <= 'Z')) score += 10; // word start
    score -= Math.min(i - at, 10); // gap
    prev = i;
    at = i + 1;
  }
  return score - s.length * 0.1;
}

/** The best matches for `query`, methods and classes before packages when tied. */
export function findSymbols(ix: GraphIndex, query: string, limit = 30): Match[] {
  const q = query.trim();
  if (!q) return [];
  const kindBonus: Record<string, number> = { class: 3, interface: 3, enum: 3, method: 2, package: 0 };
  const out: Match[] = [];
  for (const n of ix.graph.nodes) {
    const score = fuzzyScore(q, n.name);
    if (score === null) continue;
    const owner = n.parent ? ix.nodes.get(n.parent) : undefined;
    const context = n.kind === 'method' ? `${owner?.name ?? ''} · ${ix.nodes.get(owner?.parent ?? '')?.name ?? ''}` : owner?.name ?? '';
    out.push({ node: n, score: score + (kindBonus[n.kind] ?? 0), context });
  }
  return out.sort((a, b) => b.score - a.score || a.node.name.localeCompare(b.node.name)).slice(0, limit);
}
