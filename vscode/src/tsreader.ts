// Runs tsworker.ts: calls and inheritance for TypeScript and JavaScript from the compiler in one pass,
// instead of asking the language server method by method. Falls back to the language server (the
// caller's job) when no compiler can be loaded or the worker fails.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Worker } from 'worker_threads';
import type { TsRequest, TsResponse } from './tsworker';

/** Files the compiler reads. */
export const TS_FILES = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

/** The worker keeps the last program, so a branch switch re-parses only what changed; freed when unused this long. */
const IDLE_MS = 10 * 60_000;

export class TsReader {
  private worker: Worker | undefined;
  private idle: NodeJS.Timeout | undefined;
  /** Set once the compiler failed: the language server is used from then on. */
  broken = false;

  constructor(private readonly log: vscode.LogOutputChannel) {}

  /** VS Code's own TypeScript (what its TypeScript support runs), else the workspace's. CODEMAP_NO_COMPILER=1: none (to measure the language server). */
  static compilerPath(folder: string): string | undefined {
    if (process.env.CODEMAP_NO_COMPILER) return undefined;
    const ext = vscode.extensions.getExtension('vscode.typescript-language-features')?.extensionPath;
    const candidates = [
      ext && path.join(ext, '..', 'node_modules', 'typescript', 'lib', 'typescript.js'),
      ext && path.join(ext, 'node_modules', 'typescript', 'lib', 'typescript.js'),
      path.join(folder, 'node_modules', 'typescript', 'lib', 'typescript.js'),
    ];
    return candidates.find((p): p is string => !!p && fs.existsSync(p));
  }

  async read(req: TsRequest): Promise<TsResponse> {
    clearTimeout(this.idle);
    const worker = (this.worker ??= this.start());
    try {
      return await new Promise<TsResponse>((resolve, reject) => {
        const onMessage = (m: TsResponse) => { cleanup(); resolve(m); };
        const onError = (e: Error) => { cleanup(); this.worker = undefined; reject(e); };
        const onExit = (code: number) => { cleanup(); this.worker = undefined; reject(new Error(`the compiler worker stopped (${code})`)); };
        const cleanup = () => { worker.off('message', onMessage); worker.off('error', onError); worker.off('exit', onExit); };
        worker.on('message', onMessage);
        worker.on('error', onError);
        worker.on('exit', onExit);
        worker.postMessage(req);
      });
    } finally {
      this.idle = setTimeout(() => this.dispose(), IDLE_MS);
    }
  }

  private start(): Worker {
    // A big program needs room: the extension host's default heap can be small.
    return new Worker(path.join(__dirname, 'tsworker.js'), { resourceLimits: { maxOldGenerationSizeMb: 4096 } });
  }

  dispose() {
    clearTimeout(this.idle);
    void this.worker?.terminate();
    this.worker = undefined;
  }
}

/** The workspace folder's tsconfig.json (or jsconfig.json), for its paths and options. */
export function rootConfig(folder: string): string | undefined {
  return ['tsconfig.json', 'jsconfig.json'].map((n) => path.join(folder, n)).find((p) => fs.existsSync(p));
}
