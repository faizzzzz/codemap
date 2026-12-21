// Times the map on a real project in a throwaway VS Code: the first map from nothing, then a switch to
// another commit and back, as when changing branches or checking out a pull request.
//   npm run bench -- <git folder> [<ref to switch to>]      (default ref: HEAD~30)
// The folder must be a git checkout; it is left on the commit it started on. Results: bench.json there.

import { runTests } from '@vscode/test-electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { installedVsCode } from '../integration/run';

async function main() {
  const [folder, ref = 'HEAD~30'] = process.argv.slice(2);
  if (!folder || !fs.existsSync(path.join(folder, '.git'))) throw new Error('usage: npm run bench -- <git folder> [<ref>]');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-bench-'));
  try {
    await runTests({
      vscodeExecutablePath: installedVsCode(),
      extensionDevelopmentPath: path.resolve(__dirname, '../../../../..'),
      extensionTestsPath: path.join(__dirname, 'suite.js'),
      extensionTestsEnv: { CODEMAP_BENCH_REF: ref, CODEMAP_BENCH_OUT: path.join(root, 'bench.json'), CODEMAP_NO_COMPILER: process.env.CODEMAP_NO_COMPILER },
      launchArgs: [
        path.resolve(folder),
        '--user-data-dir', path.join(root, 'user'),
        '--extensions-dir', path.join(root, 'extensions'),
        '--disable-extensions',
        '--disable-workspace-trust',
        '--skip-welcome', '--skip-release-notes',
      ],
    });
    console.log(fs.readFileSync(path.join(root, 'bench.json'), 'utf8'));
  } finally {
    // CODEMAP_BENCH_KEEP=<folder>: keep the results, each stage's map and the extension's log there.
    const keep = process.env.CODEMAP_BENCH_KEEP;
    if (keep) {
      fs.mkdirSync(keep, { recursive: true });
      for (const f of fs.readdirSync(root)) if (f.endsWith('.json')) fs.copyFileSync(path.join(root, f), path.join(keep, f));
      const logs = path.join(root, 'user', 'logs');
      const find = (dir: string): string | undefined => {
        for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) { const f = find(p); if (f) return f; } else if (e.name === 'ReviewMap.log') return p;
        }
        return undefined;
      };
      const log = find(logs);
      if (log) fs.copyFileSync(log, path.join(keep, 'ReviewMap.log'));
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
