import { execFile } from 'child_process';
import type { CompareMode } from '../../webview/src/model';

export interface ChangedFile {
  /** Path relative to the repository root, with forward slashes. */
  path: string;
  /** Path at the base revision (differs for renames). */
  basePath: string;
  /** A(dded), M(odified), D(eleted) or R(enamed). */
  status: string;
  /** File text at the base revision; null for added files. */
  baseText: string | null;
}

export interface GitSnapshot {
  mode: CompareMode;
  root?: string;
  /** Base commit. */
  base?: string;
  label: string;
  files: ChangedFile[];
  error?: string;
}

const GIT_TIMEOUT_MS = 15_000;

/** Runs git; resolves to stdout, or null if git failed or is not installed. */
function git(cwd: string, ...args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout) => resolve(error ? null : stdout),
    );
  });
}

/**
 * Finds what changed relative to a base revision: HEAD for uncommitted changes, or the
 * merge-base with the default branch for everything on this branch. Mirrors the IntelliJ
 * plugin's GitCompare so both IDEs mark the same things.
 */
export class GitCompare {
  /** Base texts never change for a given commit, so they are fetched once. */
  private readonly baseTexts = new Map<string, string | null>();

  /**
   * `onMap` says whether an absolute path (forward slashes) is on the map; only those files'
   * base texts are fetched. `unsaved` lists edited-but-unsaved files (absolute paths), which git cannot see.
   */
  async snapshot(mode: CompareMode, dir: string, onMap: (absPath: string) => boolean, unsaved: string[]): Promise<GitSnapshot> {
    if (mode === 'off') return { mode, label: '', files: [] };
    const root = (await git(dir, 'rev-parse', '--show-toplevel'))?.trim();
    if (!root) return { mode, label: '', files: [], error: 'Not a git repository (or git is not on the PATH)' };
    if (mode === 'pr') {
      return { mode, root, label: '', files: [], error: 'Pull requests are not available in VS Code yet: use Branch with the PR checked out' };
    }
    const resolved = await this.resolveBase(root, mode);
    if (!resolved) return { mode, root, label: '', files: [], error: 'The repository has no commits yet' };
    const [base, label] = resolved;
    const isMapped = (rel: string) => onMap(`${root}/${rel}`);
    const prefix = `${root}/`.toLowerCase();
    const dirty = unsaved
      .map((p) => p.replace(/\\/g, '/'))
      .filter((p) => p.toLowerCase().startsWith(prefix))
      .map((p) => p.slice(prefix.length));

    const files = new Map<string, ChangedFile>();
    for (const [status, basePath, path] of parseNameStatus((await git(root, 'diff', '--name-status', '-z', '-M', base)) ?? '')) {
      if (!isMapped(path) && !isMapped(basePath)) continue;
      files.set(path, { path, basePath, status, baseText: status === 'A' ? null : await this.show(root, base, basePath) });
    }
    for (const path of ((await git(root, 'ls-files', '--others', '--exclude-standard', '-z')) ?? '').split('\0')) {
      if (path && isMapped(path) && !files.has(path)) files.set(path, { path, basePath: path, status: 'A', baseText: null });
    }
    for (const path of dirty) {
      if (files.has(path) || !isMapped(path)) continue;
      const baseText = await this.show(root, base, path);
      files.set(path, { path, basePath: path, status: baseText === null ? 'A' : 'M', baseText });
    }
    return { mode, root, base, label, files: [...files.values()] };
  }

  private async resolveBase(root: string, mode: CompareMode): Promise<[string, string] | null> {
    const head = (await git(root, 'rev-parse', 'HEAD'))?.trim();
    if (!head) return null;
    if (mode === 'head') return [head, 'uncommitted changes'];
    const branch = await this.defaultBranch(root);
    if (!branch) return [head, 'uncommitted changes (no main or master branch found)'];
    const mergeBase = (await git(root, 'merge-base', 'HEAD', branch))?.trim();
    return mergeBase ? [mergeBase, `changes since ${branch}`] : [head, 'uncommitted changes'];
  }

  /** origin's default branch if known, else a local or remote main/master. */
  private async defaultBranch(root: string): Promise<string | null> {
    const remoteHead = (await git(root, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'))?.trim();
    if (remoteHead) return remoteHead;
    for (const name of ['main', 'master', 'origin/main', 'origin/master']) {
      if ((await git(root, 'rev-parse', '--verify', '--quiet', `${name}^{commit}`)) !== null) return name;
    }
    return null;
  }

  private async show(root: string, rev: string, path: string): Promise<string | null> {
    const key = `${rev}:${path}`;
    if (!this.baseTexts.has(key)) {
      // Document text in VS Code may use \r\n; lines are compared ignoring whitespace, so \r is harmless.
      this.baseTexts.set(key, await git(root, 'show', key));
    }
    return this.baseTexts.get(key) ?? null;
  }
}

/** Parses `git diff --name-status -z` output into [status, basePath, path]. */
function parseNameStatus(out: string): Array<[string, string, string]> {
  const tokens = out.split('\0').filter(Boolean);
  const result: Array<[string, string, string]> = [];
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i][0];
    if (status === 'R' || status === 'C') {
      if (i + 2 >= tokens.length) break;
      result.push([status === 'R' ? 'R' : 'A', tokens[i + 1], tokens[i + 2]]);
      i += 3;
    } else {
      if (i + 1 >= tokens.length) break;
      result.push([status, tokens[i + 1], tokens[i + 1]]);
      i += 2;
    }
  }
  return result;
}
