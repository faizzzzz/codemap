// Runs the integration test: builds the TypeScript demo project in a temporary folder and opens it in
// VS Code with this extension loaded, in an isolated profile. `npm run test:integration`.
// Uses the installed VS Code when there is one (set CODEMAP_VSCODE to pick another), else downloads one.

import { runTests } from '@vscode/test-electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createDemo } from '../fixture';

export function installedVsCode(): string | undefined {
  const candidates = [
    process.env.CODEMAP_VSCODE,
    process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe') : undefined,
    process.platform === 'darwin' ? '/Applications/Visual Studio Code.app/Contents/MacOS/Electron' : undefined,
    process.platform === 'linux' ? '/usr/share/code/code' : undefined,
  ];
  return candidates.find((p): p is string => !!p && fs.existsSync(p));
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-it-'));
  const demo = createDemo(path.join(root, 'shop'));
  // The extension folder: out/vscode/src/test/integration → vscode/.
  const extensionDevelopmentPath = path.resolve(__dirname, '../../../../..');
  let passed = false;
  try {
    await runTests({
      vscodeExecutablePath: installedVsCode(),
      extensionDevelopmentPath,
      extensionTestsPath: path.join(__dirname, 'suite.js'),
      launchArgs: [
        demo,
        // An isolated profile: the user's own settings and extensions are untouched and not used.
        '--user-data-dir', path.join(root, 'user'),
        '--extensions-dir', path.join(root, 'extensions'),
        '--disable-extensions',
        // Restricted Mode would switch off TypeScript support.
        '--disable-workspace-trust',
        '--skip-welcome', '--skip-release-notes',
      ],
    });
    passed = true;
  } finally {
    // Kept after a failure: the demo, and the extension's log under user/logs/…/codemap.codemap/ReviewMap.log.
    if (passed) fs.rmSync(root, { recursive: true, force: true });
    else console.error(`Kept for a look: ${root}`);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
