import * as vscode from 'vscode';
import type { CallSite, CodeGraph, EdgeKind, GraphEdge, GraphNode } from '../../webview/src/model';
import { declarations, type Decl } from './symbols';

/** Where a call or supertype points: resolved against current declarations when the graph is assembled. */
interface Target {
  uri: string;
  line: number;
  character: number;
}

interface FileEntry {
  uri: vscode.Uri;
  relPath: string;
  version: number;
  text: string;
  pkgId: string;
  pkgName: string;
  decls: Decl[];
  /** method id → outgoing calls; null until computed. */
  calls: Map<string, Array<{ to: Target; weight: number; at: number[] }>> | null;
  /** class id → supertypes; null until computed. */
  supers: Map<string, Target[]> | null;
  /** class or interface id → where its subtypes are, when the language has no type hierarchy (from Go to Implementations). */
  subs: Map<string, Target[]> | null;
}

const CONCURRENCY = 8;

/**
 * Builds the code graph from whatever language support VS Code has: document symbols for
 * packages, classes and methods; call hierarchy for calls; type hierarchy for inheritance.
 * Works for any language whose extension provides those (Java with the Java extension,
 * TypeScript and JavaScript out of the box). Files are re-read only when they change.
 */
export class GraphBuilder {
  private readonly files = new Map<string, FileEntry>();

  constructor(private readonly log: vscode.LogOutputChannel) {}

  /** Declarations of a mapped file, by URI string. */
  entry(uri: string): { text: string; decls: Decl[]; relPath: string } | undefined {
    return this.files.get(uri);
  }

  entries(): IterableIterator<FileEntry> {
    return this.files.values();
  }

  /**
   * Brings the file set up to date. `all` lists every file that should be on the map;
   * `dirty` are files whose content may have changed. Returns how many files were re-read.
   */
  async update(all: vscode.Uri[], dirty: Set<string>, token: vscode.CancellationToken): Promise<number> {
    const wanted = new Set(all.map((u) => u.toString()));
    const removed = [...this.files.keys()].filter((k) => !wanted.has(k));
    removed.forEach((k) => this.files.delete(k));
    const changed = new Set<string>(removed);

    const toRead = all.filter((u) => !this.files.has(u.toString()) || dirty.has(u.toString()));
    await pool(toRead, CONCURRENCY, async (uri) => {
      if (token.isCancellationRequested) return;
      const key = uri.toString();
      const fresh = await this.read(uri);
      const old = this.files.get(key);
      if (!fresh) {
        if (old) { this.files.delete(key); changed.add(key); }
        return;
      }
      if (old && old.version === fresh.version && old.text === fresh.text) return;
      this.files.set(key, fresh);
      changed.add(key);
    });

    // A file's calls are re-asked when it changed, or when something it calls into changed
    // (positions there may have moved).
    const needCalls = [...this.files.values()].filter((f) =>
      !f.calls || changed.has(f.uri.toString()) || [...f.calls.values()].some((cs) => cs.some((c) => changed.has(c.to.uri))));
    await pool(needCalls, CONCURRENCY, async (f) => {
      if (token.isCancellationRequested) return;
      await this.relations(f);
    });
    return changed.size;
  }

  private async read(uri: vscode.Uri): Promise<FileEntry | null> {
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      const symbols = await vscode.commands.executeCommand<Array<vscode.DocumentSymbol | vscode.SymbolInformation> | undefined>(
        'vscode.executeDocumentSymbolProvider', uri);
      if (!symbols) return null;
      const relPath = vscode.workspace.asRelativePath(uri, false);
      const { pkgId, pkgName, decls } = declarations(doc, relPath, symbols);
      return { uri, relPath, version: doc.version, text: doc.getText(), pkgId, pkgName, decls, calls: null, supers: null, subs: null };
    } catch (e) {
      this.log.warn(`Could not read ${uri.toString()}: ${e}`);
      return null;
    }
  }

  private async relations(f: FileEntry) {
    const calls = new Map<string, Array<{ to: Target; weight: number; at: number[] }>>();
    const lines = lineStarts(f.text);
    const supers = new Map<string, Target[]>();
    const subs = new Map<string, Target[]>();
    for (const d of f.decls) {
      try {
        if (d.kind === 'method') {
          const items = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', f.uri, d.selection);
          if (!items?.length) continue;
          const out = await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', items[0]);
          calls.set(d.id, (out ?? []).map((c) => ({
            to: target(c.to.uri, c.to.selectionRange.start),
            weight: Math.max(1, c.fromRanges.length),
            // Where the calls are made in this file, for opening them from the line on the map: on the called
            // name, which some servers (TypeScript) report as part of a longer range like `this.calc.total`.
            at: c.fromRanges.map((r) => {
              const start = (lines[r.start.line] ?? 0) + r.start.character;
              const end = (lines[r.end.line] ?? 0) + r.end.character;
              const name = c.to.name.replace(/\(.*$/, "");
              const i = name ? f.text.slice(start, end).lastIndexOf(name) : -1;
              return i >= 0 ? start + i : start;
            }),
          })));
        } else if (!d.module) {
          const items = await vscode.commands.executeCommand<vscode.TypeHierarchyItem[]>('vscode.prepareTypeHierarchy', f.uri, d.selection);
          if (!items?.length) {
            // No type hierarchy (TypeScript, for one): its implementations are its subtypes.
            const impls = await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink>>('vscode.executeImplementationProvider', f.uri, d.selection);
            const at = (l: vscode.Location | vscode.LocationLink) => ('targetUri' in l ? target(l.targetUri, (l.targetSelectionRange ?? l.targetRange).start) : target(l.uri, l.range.start));
            const own = target(f.uri, d.selection);
            subs.set(d.id, (impls ?? []).map(at).filter((t) => t.uri !== own.uri || t.line !== own.line || t.character !== own.character));
            continue;
          }
          const sup = await vscode.commands.executeCommand<vscode.TypeHierarchyItem[]>('vscode.provideSupertypes', items[0]);
          supers.set(d.id, (sup ?? []).map((s) => target(s.uri, s.selectionRange.start)));
        }
      } catch {
        // No call or type hierarchy for this language: the map just has fewer edges.
      }
    }
    f.calls = calls;
    f.supers = supers;
    f.subs = subs;
  }

  /** The innermost declaration of `kind` around a position, for "follow caret". */
  enclosing(uri: string, pos: vscode.Position): string | undefined {
    const f = this.files.get(uri);
    if (!f) return undefined;
    let best: Decl | undefined;
    for (const d of f.decls) {
      if (d.module) continue;
      if (pos.line < d.startLine || pos.line > d.endLine) continue;
      if (!best || d.startLine > best.startLine || (d.startLine === best.startLine && d.endLine < best.endLine)) best = d;
    }
    return best?.id;
  }

  /** Assembles the graph from the current files. */
  graph(): CodeGraph {
    const nodes: GraphNode[] = [];
    const packages = new Map<string, string>();
    const byUri = new Map<string, Decl[]>();
    for (const f of this.files.values()) {
      if (!f.decls.length) continue;
      packages.set(f.pkgId, f.pkgName);
      byUri.set(f.uri.toString(), f.decls);
      for (const d of f.decls) {
        nodes.push({
          id: d.id, kind: d.kind, name: d.name, parent: d.parent, fileUrl: f.uri.toString(), offset: d.offset,
          language: undefined, annotations: d.annotations,
        });
      }
    }
    for (const [id, name] of packages) nodes.push({ id, kind: 'package', name: name || '(default)' });

    const find = (t: Target, wantMethod: boolean): Decl | undefined => {
      const decls = byUri.get(t.uri);
      if (!decls) return undefined;
      let best: Decl | undefined;
      for (const d of decls) {
        if ((d.kind === 'method') !== wantMethod) continue;
        if (d.selection.line === t.line && d.selection.character === t.character) return d;
        if (t.line >= d.startLine && t.line <= d.endLine && (!best || d.startLine >= best.startLine)) best = d;
      }
      return best;
    };

    const edges = new Map<string, GraphEdge>();
    const add = (source: string, targetId: string, kind: EdgeKind, weight: number, sites: CallSite[] = []) => {
      if (source === targetId) return;
      const id = `${kind}:${source}->${targetId}`;
      let e = edges.get(id);
      if (e) e.weight += weight;
      else edges.set(id, (e = { id, source, target: targetId, kind, weight }));
      if (sites.length) e.sites = [...(e.sites ?? []), ...sites].slice(0, MAX_SITES);
    };
    const kindOf = new Map(nodes.map((n) => [n.id, n.kind]));
    for (const f of this.files.values()) {
      for (const [from, calls] of f.calls ?? []) {
        for (const c of calls) {
          const to = find(c.to, true);
          if (to) add(from, to.id, 'calls', c.weight, c.at.map((offset) => ({ fileUrl: f.uri.toString(), offset })));
        }
      }
      for (const [from, sups] of f.supers ?? []) {
        for (const s of sups) {
          const to = find(s, false);
          if (!to) continue;
          const kind: EdgeKind = kindOf.get(to.id) === 'interface' && kindOf.get(from) !== 'interface' ? 'implements' : 'extends';
          add(from, to.id, kind, 1);
        }
      }
      for (const [to, subtypes] of f.subs ?? []) {
        for (const s of subtypes) {
          const from = find(s, false);
          if (!from || from.id === to) continue;
          const kind: EdgeKind = kindOf.get(to) === 'interface' && kindOf.get(from.id) !== 'interface' ? 'implements' : 'extends';
          add(from.id, to, kind, 1);
        }
      }
    }
    return { nodes, edges: [...edges.values()], generatedAt: Date.now() };
  }
}

function target(uri: vscode.Uri, pos: vscode.Position): Target {
  return { uri: uri.toString(), line: pos.line, character: pos.character };
}

/** Runs `fn` over `items`, at most `limit` at a time. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Call sites kept per edge, as in the IntelliJ plugin. */
const MAX_SITES = 50;

/** The offset where each line of [text] starts. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}
