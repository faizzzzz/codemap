// Runs inside VS Code (see run.ts), on the TypeScript demo from fixture.ts: checks the map the extension
// builds from VS Code's own language features, and its comparison with the last commit.

import { strict as assert } from 'node:assert';
import * as fs from 'fs';
import * as vscode from 'vscode';
import type { CodeMapApi } from '../../extension';
import type { CodeGraph, GraphNode } from '../../../../webview/src/model';

const TIMEOUT_MS = 120_000;

/** A node found by name and by its parent's name (a class, or a file's module box). */
function find(g: CodeGraph, kind: string, name: string, parentName?: string): GraphNode {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const n = g.nodes.find((x) => x.kind === kind && x.name === name && (!parentName || byId.get(x.parent ?? '')?.name === parentName));
  assert.ok(n, `no ${kind} ${parentName ? `${parentName}.` : ''}${name} among ${g.nodes.map((x) => `${x.kind}:${x.name}`).join(', ')}`);
  return n;
}

function edge(g: CodeGraph, kind: string, from: GraphNode, to: GraphNode) {
  const e = g.edges.find((x) => x.kind === kind && x.source === from.id && x.target === to.id);
  assert.ok(e, `no ${kind} edge ${from.name} → ${to.name}`);
  return e;
}

const checks: Array<[string, (g: CodeGraph) => void]> = [
  ['classes, an interface and module functions', (g) => {
    find(g, 'class', 'TenPercent');
    find(g, 'class', 'Calculator');
    find(g, 'class', 'Orders');
    find(g, 'interface', 'Discount');
    find(g, 'method', 'roundPrice', 'calculator.ts');
    find(g, 'method', 'main', 'main.ts');
  }],
  ['calls across files', (g) => {
    const total = find(g, 'method', 'total', 'Calculator');
    edge(g, 'calls', find(g, 'method', 'place', 'Orders'), total);
    edge(g, 'calls', total, find(g, 'method', 'roundPrice', 'calculator.ts'));
    edge(g, 'calls', total, find(g, 'method', 'apply', 'Discount'));
    edge(g, 'calls', find(g, 'method', 'main', 'main.ts'), find(g, 'method', 'place', 'Orders'));
  }],
  ['call sites point at the called name', (g) => {
    const e = edge(g, 'calls', find(g, 'method', 'place', 'Orders'), find(g, 'method', 'total', 'Calculator'));
    const site = e.sites?.[0];
    assert.ok(site, 'the call has no site');
    const text = fs.readFileSync(vscode.Uri.parse(site.fileUrl).fsPath, 'utf8');
    assert.ok(text.startsWith('total', site.offset), `the site points at "${text.slice(site.offset, site.offset + 12)}"`);
  }],
  ['inheritance', (g) => {
    edge(g, 'implements', find(g, 'class', 'TenPercent'), find(g, 'interface', 'Discount'));
  }],
  ['changes against the last commit', (g) => {
    assert.equal(g.comparison?.mode, 'head');
    assert.equal(find(g, 'method', 'total', 'Calculator').diff, 'modified');
    assert.equal(find(g, 'method', 'cancel', 'Orders').diff, 'added');
    assert.equal(find(g, 'method', 'oldTotal', 'Calculator').diff, 'removed');
    assert.equal(find(g, 'method', 'place', 'Orders').diff, undefined);
  }],
];

/** Called by VS Code's test runner; throwing fails the run. */
export async function run(): Promise<void> {
  const api = await vscode.extensions.getExtension<CodeMapApi>('codemap.codemap')!.activate();
  api.setCompareMode('head');
  // The language server starts in the background: wait for a map with calls and the comparison.
  let g = await api.waitForGraph(
    (x) => x.comparison?.mode === 'head' && x.edges.some((e) => e.kind === 'calls') && x.nodes.some((n) => n.diff === 'removed'),
    TIMEOUT_MS,
  );
  // The map is published as it fills in (changes first): check the finished one.
  while (!api.isIdle()) await api.waitForIdle(TIMEOUT_MS);
  g = await api.waitForGraph(() => true, TIMEOUT_MS);
  const failures: string[] = [];
  for (const [name, check] of checks) {
    try {
      check(g);
      console.log(`  ok  ${name}`);
    } catch (e) {
      failures.push(`${name}: ${e instanceof Error ? e.message : e}`);
      console.log(`  FAIL ${name}`);
    }
  }
  // Lines moving in a called file: the calls into it are found again by name, without asking the caller.
  const name = 'calls survive lines moving in the called file';
  try {
    const total = find(g, 'method', 'total', 'Calculator');
    const file = vscode.Uri.parse(total.fileUrl!);
    const text = fs.readFileSync(file.fsPath, 'utf8');
    fs.writeFileSync(file.fsPath, '\n\n\n// moved down\n' + text);
    const moved = await api.waitForGraph((x) => {
      const t = x.nodes.find((n) => n.id === total.id);
      return !!t && t.offset !== total.offset && x.edges.some((e) => e.kind === 'calls');
    }, TIMEOUT_MS);
    edge(moved, 'calls', find(moved, 'method', 'place', 'Orders'), find(moved, 'method', 'total', 'Calculator'));
    console.log(`  ok  ${name}`);
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : e}`);
    console.log(`  FAIL ${name}`);
  }
  if (failures.length) throw new Error(`${failures.length} checks failed:\n${failures.join('\n')}`);
}
