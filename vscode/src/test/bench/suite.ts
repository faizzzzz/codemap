// Runs inside VS Code (see run.ts): times the first map, then a checkout of another commit and back.

import { execSync } from 'child_process';
import * as fs from 'fs';
import * as vscode from 'vscode';
import type { CodeMapApi } from '../../extension';
import type { CodeGraph } from '../../../../webview/src/model';

const LIMIT_MS = 30 * 60_000;

export async function run(): Promise<void> {
  const api = await vscode.extensions.getExtension<CodeMapApi>('codemap.codemap')!.activate();
  const folder = vscode.workspace.workspaceFolders![0].uri.fsPath;
  const git = (args: string) => execSync(`git ${args}`, { cwd: folder, encoding: 'utf8' }).trim();
  const start = git('rev-parse HEAD');
  const results: Record<string, unknown> = {};
  const outDir = require('path').dirname(process.env.CODEMAP_BENCH_OUT!);
  const size = (g: CodeGraph, stage?: string) => {
    if (stage) fs.writeFileSync(require('path').join(outDir, `graph-${stage}.json`), JSON.stringify(g));
    return { nodes: g.nodes.length, calls: g.edges.filter((e) => e.kind === 'calls').length };
  };
  let latest: CodeGraph | undefined;
  let published = 0;
  /** Each map published: when, and how many call lines touch a changed method (a review's impact). */
  const timeline: Array<{ ms: number; impact: number }> = [];
  const t0 = Date.now();
  const impact = (g: CodeGraph) => {
    const changed = new Set(g.nodes.filter((n) => n.kind === 'method' && (n.diff === 'added' || n.diff === 'modified')).map((n) => n.id));
    return g.edges.filter((e) => e.kind === 'calls' && (changed.has(e.source) || changed.has(e.target))).length;
  };
  api.waitForGraph((g) => { latest = g; published++; timeline.push({ ms: Date.now() - t0, impact: impact(g) }); return false; }, LIMIT_MS).catch(() => {});
  /** Until updates stop: a checkout reaches the extension as several file events, possibly in more than one update. */
  const settle = async () => {
    for (;;) {
      const before = published;
      await new Promise((r) => setTimeout(r, 3000));
      if (published === before && api.isIdle()) return;
      while (!api.isIdle()) await api.waitForIdle(LIMIT_MS);
    }
  };

  // A pull-request-sized change to review: the files of [ref] as uncommitted changes.
  const ref = process.env.CODEMAP_BENCH_REF ?? 'HEAD~30';
  git(`checkout ${ref} -- .`);
  api.setCompareMode('head');
  let t = Date.now();
  await api.waitForGraph((g) => g.nodes.some((n) => n.kind === 'method'), LIMIT_MS);
  results.firstBoxesMs = Date.now() - t;
  await api.waitForIdle(LIMIT_MS);
  await settle();
  results.firstMapMs = Date.now() - t - 3000;
  results.firstMap = size(latest!, 'first');
  // A review is ready once the lines around the changes are (nearly) all there.
  const final = impact(latest!);
  results.reviewImpactLines = final;
  results.reviewReadyMs = timeline.find((p) => p.impact >= final * 0.9)?.ms;
  git('checkout HEAD -- .');
  await settle();
  try {
    for (const [name, target] of [['switch', ref], ['switchBack', start]] as const) {
      t = Date.now();
      const idle = api.waitForIdle(LIMIT_MS);
      git(`checkout -q ${target}`);
      await idle;
      await settle();
      results[`${name}Ms`] = Date.now() - t - 3000; // the last quiet 3 s is not work
      results[name] = size(latest!, name);
    }
  } finally {
    git(`checkout -q ${start}`);
  }
  console.log(JSON.stringify(results));
  fs.writeFileSync(process.env.CODEMAP_BENCH_OUT!, JSON.stringify(results, null, 2));
}
