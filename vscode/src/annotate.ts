import * as vscode from 'vscode';
import type { CodeGraph, Comparison, DiffStatus, GraphNode } from '../../webview/src/model';
import { diffLines, normalizeLines } from './diff';
import type { GitSnapshot } from './git';
import { declarations, type Decl } from './symbols';

export const BASE_SCHEME = 'codemap-base';

/** Serves files' base-revision text, so language support can read their symbols. */
export class BaseTextProvider implements vscode.TextDocumentContentProvider {
  private readonly texts = new Map<string, string>();

  uriFor(relPath: string, rev: string, text: string): vscode.Uri {
    const uri = vscode.Uri.from({ scheme: BASE_SCHEME, path: `/${relPath}`, query: rev });
    this.texts.set(uri.toString(), text);
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.texts.get(uri.toString()) ?? '';
  }
}

interface MappedFile {
  uri: string;
  text: string;
  decls: Decl[];
}

/**
 * Marks the graph with what changed since the base revision, with the same rules as the
 * IntelliJ plugin's DiffAnnotator:
 *  - every line of a method new → added; some lines changed → modified;
 *  - a class is modified only by changes outside its methods;
 *  - a base method whose lines were all deleted, with no namesake left, → removed ("ghost" node);
 *  - a file whose only changes are outside every declaration (imports) marks its top-level classes modified.
 * Removed methods need the language's symbols for the base text; without them, none are reported.
 */
/** A line (whitespace removed) that only closes a block. */
const CLOSER = /^([})\]];?,?)+$|^end;?$/;

export async function annotate(
  graph: CodeGraph,
  snap: GitSnapshot,
  fileAt: (relPath: string) => MappedFile | undefined,
  base: BaseTextProvider,
  workspaceRel: (gitPath: string) => string,
  log: vscode.LogOutputChannel,
): Promise<CodeGraph> {
  const comparison: Comparison = { mode: snap.mode, label: snap.label, base: snap.base?.slice(0, 8), files: 0, error: snap.error };
  if (snap.mode === 'off' || snap.error || !snap.root) return { ...graph, comparison };

  const nodeIds = new Set(graph.nodes.map((n) => n.id));
  const diffs = new Map<string, DiffStatus>();
  const ghosts = new Map<string, GraphNode>();
  const liveMethodKeys = new Map<string, string[]>();
  for (const n of graph.nodes) {
    if (n.kind !== 'method' || !n.parent) continue;
    const key = `${n.parent.replace(/^cls:/, '')}#${n.name}`;
    liveMethodKeys.set(key, [...(liveMethodKeys.get(key) ?? []), n.id]);
  }
  const rewritten = new Set<string>();
  let files = 0;
  let importOnly = 0;

  for (const f of snap.files) {
    const mapped = f.status === 'D' ? undefined : fileAt(f.path);
    if (f.status !== 'D' && !mapped) continue;
    const current = mapped?.text ?? '';
    const baseText = f.baseText ?? '';
    const curLines = normalizeLines(current);
    const baseLines = normalizeLines(baseText);
    const hunks = diffLines(baseLines, curLines);
    if (!hunks.length) continue;

    // Blank lines added or removed between declarations are not changes worth reviewing.
    const added = new Set<number>();
    const deletedBase = new Set<number>();
    const deletionPoints: number[] = [];
    for (const h of hunks) {
      for (let i = h.b0; i < h.b1; i++) if (curLines[i]) added.add(i);
      let removedText = false;
      for (let i = h.a0; i < h.a1; i++) if (baseLines[i]) { deletedBase.add(i); removedText = true; }
      if (h.b0 === h.b1 && removedText) deletionPoints.push(h.b0);
    }
    if (!added.size && !deletedBase.size) continue;
    files++;
    const marksBefore = diffs.size + ghosts.size + rewritten.size;

    if (mapped) {
      const real = mapped.decls.filter((d) => !d.module);
      const nonBlank = (from: number, to: number) => { let c = 0; for (let i = from; i <= to; i++) if (curLines[i]) c++; return c; };
      const addedIn = (from: number, to: number, skip?: (line: number) => boolean) => {
        let c = 0;
        for (let i = from; i <= to; i++) if (added.has(i) && !skip?.(i)) c++;
        return c;
      };
      for (const d of mapped.decls) {
        if (d.module) {
          // A file's box of top-level functions changes only through its functions.
          continue;
        }
        const total = nonBlank(d.startLine, d.endLine);
        const changed = addedIn(d.startLine, d.endLine);
        if (d.kind === 'method') {
          if (total > 0 && changed === total) diffs.set(d.id, 'added');
          else if (changed > 0 || deletionPoints.some((p) => p > d.startLine && p <= d.endLine)) diffs.set(d.id, 'modified');
        } else if (total > 0 && changed === total) {
          diffs.set(d.id, 'added');
        } else {
          // Only changes outside the class's own methods and nested classes count for the class.
          const inner = real.filter((o) => o !== d && o.startLine >= d.startLine && o.endLine <= d.endLine);
          const inInner = (line: number) => inner.some((o) => line >= o.startLine && line <= o.endLine);
          const own = addedIn(d.startLine, d.endLine, inInner);
          const ownDeletion = deletionPoints.some((p) => p > d.startLine && p <= d.endLine && !inInner(p));
          if (own > 0 || ownDeletion) diffs.set(d.id, 'modified');
        }
      }
    }

    if (f.baseText !== null && deletedBase.size) {
      const baseDecls = await baseDeclarations(workspaceRel(f.basePath), snap.base!, baseText, base);
      for (const b of baseDecls) {
        if (b.module) continue;
        let nonBlankCount = 0;
        let deletedCount = 0;
        for (let i = b.startLine; i <= b.endLine; i++) {
          // Blank lines, and lines that only close a block ("}", ");", "end"): a diff may pair those
          // with any other such line, so they say nothing about whether the declaration survived.
          if (!baseLines[i] || CLOSER.test(baseLines[i])) continue;
          nonBlankCount++;
          if (deletedBase.has(i)) deletedCount++;
        }
        if (!nonBlankCount || deletedCount !== nonBlankCount) continue;
        if (!nodeIds.has(b.parent) && !ghosts.has(b.parent) && b.kind !== 'method') {
          ghosts.set(b.parent, { id: b.parent, kind: 'package', name: b.parent.replace(/^pkg:/, '') });
        }
        if (b.kind !== 'method') {
          if (!nodeIds.has(b.id) && !ghosts.has(b.id)) ghosts.set(b.id, { id: b.id, kind: b.kind, name: b.name, parent: b.parent, diff: 'removed' });
          continue;
        }
        const key = `${b.qname}#${b.name}`;
        if (liveMethodKeys.has(key)) { rewritten.add(key); continue; }
        const classId = b.parent;
        if (!nodeIds.has(classId) && !ghosts.has(classId)) {
          ghosts.set(classId, { id: classId, kind: 'class', name: b.qname.split(/[.:/]/).pop() ?? b.qname, diff: 'removed' });
        }
        let id = `fn:${b.qname}#${b.name}(removed)`;
        for (let n = 2; ghosts.has(id); n++) id = `fn:${b.qname}#${b.name}(removed ${n})`;
        ghosts.set(id, { id, kind: 'method', name: b.name, parent: classId, diff: 'removed' });
      }
    }

    // Only imports or the package line changed: that changes what the file's classes depend on,
    // so mark its top-level classes modified rather than leave a changed file invisible on the map.
    if (mapped && diffs.size + ghosts.size + rewritten.size === marksBefore) {
      const classes = mapped.decls.filter((d) => d.kind !== 'method' && !d.module);
      const topLevel = classes.filter((c) => !classes.some((o) => o !== c && o.startLine <= c.startLine && o.endLine >= c.endLine));
      topLevel.forEach((c) => diffs.set(c.id, 'modified'));
      if (topLevel.length) importOnly++;
    }
  }

  // A method that reads as entirely new but whose namesake was deleted was moved or rewritten.
  for (const key of rewritten) liveMethodKeys.get(key)?.forEach((id) => { if (diffs.get(id) === 'added') diffs.set(id, 'modified'); });

  // A ghost class's package may also be gone.
  for (const g of [...ghosts.values()]) {
    if (g.kind !== 'method' && g.parent && !nodeIds.has(g.parent) && !ghosts.has(g.parent)) {
      ghosts.set(g.parent, { id: g.parent, kind: 'package', name: g.parent.replace(/^pkg:/, '') });
    }
  }

  const nodes = [...graph.nodes.map((n) => (diffs.has(n.id) ? { ...n, diff: diffs.get(n.id) } : n)), ...ghosts.values()];
  const edges = graph.edges.map((e) => (diffs.get(e.source) === 'added' || diffs.get(e.target) === 'added' ? { ...e, diff: 'added' as const } : e));
  const counts = new Map<string, number>();
  for (const d of diffs.values()) counts.set(d, (counts.get(d) ?? 0) + 1);
  const removed = [...ghosts.values()].filter((g) => g.diff === 'removed').length;
  log.info(`Comparison: ${snap.label} @${comparison.base}: ${files} files, ${[...counts].map(([k, v]) => `${v} ${k}`).concat(`${removed} removed`, `${importOnly} import-only`).join(', ')}`);
  return { ...graph, nodes, edges, comparison: { ...comparison, files } };
}

/**
 * Declarations in a file's base revision, read through the language's symbol provider. The old text
 * is opened as an unsaved document in the file's language: language servers such as TypeScript's
 * only read real and unsaved files, not the codemap-base: documents the diff editor shows.
 */
export async function baseDeclarations(relPath: string, rev: string, text: string, base: BaseTextProvider): Promise<Decl[]> {
  try {
    const language = await languageOf(relPath);
    const doc = language
      ? await vscode.workspace.openTextDocument({ language, content: text })
      : await vscode.workspace.openTextDocument(base.uriFor(relPath, rev, text));
    const symbols = await symbolsOf(doc.uri);
    return symbols ? declarations(doc, relPath, symbols).decls : [];
  } catch {
    return [];
  }
}

/** A language server answers once it has read the document: ask again briefly while it says nothing. */
async function symbolsOf(uri: vscode.Uri) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const symbols = await vscode.commands.executeCommand<Array<vscode.DocumentSymbol | vscode.SymbolInformation> | undefined>(
      'vscode.executeDocumentSymbolProvider', uri);
    if (symbols?.length) return symbols;
    await new Promise((r) => setTimeout(r, 300));
  }
  return undefined;
}

/** The language of the workspace file at [relPath], or of another workspace file with its extension. */
async function languageOf(relPath: string): Promise<string | undefined> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return undefined;
  try {
    return (await vscode.workspace.openTextDocument(vscode.Uri.joinPath(folder.uri, relPath))).languageId;
  } catch {
    // Deleted since the base revision: any open file with the same extension tells the language.
    const ext = relPath.slice(relPath.lastIndexOf('.'));
    return vscode.workspace.textDocuments.find((d) => d.uri.path.endsWith(ext))?.languageId;
  }
}
