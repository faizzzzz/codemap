import { createHash } from 'crypto';
import * as vscode from 'vscode';
import type { CallSite, CodeGraph, EdgeKind, GraphEdge, GraphNode } from '../../webview/src/model';
import { declarations, type Decl } from './symbols';
import { rootConfig, TS_FILES, TsReader } from './tsreader';

/** Where a call or supertype points: resolved against current declarations when the graph is assembled. */
interface Target {
  uri: string;
  line: number;
  character: number;
  /** The declaration's name: finds it again after lines moved, so callers need not be asked again. */
  name?: string;
}

interface Call { to: Target; weight: number; at: number[] }

interface FileEntry {
  uri: vscode.Uri;
  relPath: string;
  version: number;
  text: string;
  pkgId: string;
  pkgName: string;
  decls: Decl[];
  /** method id → outgoing calls; null until computed. */
  calls: Map<string, Call[]> | null;
  /** class id → supertypes; null until computed. */
  supers: Map<string, Target[]> | null;
  /** class or interface id → where its subtypes are, when the language has no type hierarchy (from Go to Implementations). */
  subs: Map<string, Target[]> | null;
}

const CONCURRENCY = 8;
/** Versions of a file kept in the cache: switching back to a branch or commit seen before re-reads nothing. */
const VERSIONS_KEPT = 4;
/** Files no longer in the project (another branch's) kept in the cache, at most. */
const ABSENT_KEPT = 3000;
/** Lookups at most when reading the neighbourhood of a review's changes ahead of the full map. */
const NEIGHBOURHOOD_BUDGET = 600;
/** While calls are being read, the map so far is published this often. */
const PROGRESS_MS = 3000;

/**
 * Builds the code graph from whatever language support VS Code has: document symbols for
 * packages, classes and methods; call hierarchy for calls; type hierarchy for inheritance.
 * Works for any language whose extension provides those (Java with the Java extension,
 * TypeScript and JavaScript out of the box). Files are re-read only when they change.
 */
export class GraphBuilder {
  private readonly files = new Map<string, FileEntry>();
  /** Call or type lookups that failed even when asked again (a busy or failing language server). */
  failedLookups = 0;
  /** Files whose outline came back empty: asked again once the first pass is done (see MapService). */
  readonly emptyOutlines = new Set<string>();
  /** What a previous session read, by file URI, from [cacheFile]: used while a file's content is unchanged. */
  private cached = new Map<string, CachedFile[]>();
  /** Class and interface names that changed files extend or implement (old or new text): their subtypes are asked again. */
  private heritage = new Set<string>();
  /** Read ahead of the full map for a review (see [neighbourhood]): by method id, until its file's calls are read. */
  private incoming = new Map<string, Array<Call & { from: Target }>>();
  private outgoing = new Map<string, Call[]>();

  /**
   * [cacheFile] keeps what was read across sessions (outlines, calls, inheritance per file, with a
   * hash of the file's text), so reopening a big project re-asks the language server only about the
   * files that changed since. Without it, every session starts from scratch.
   */
  constructor(
    private readonly log: vscode.LogOutputChannel,
    private readonly cacheFile?: vscode.Uri,
    /** Reads TypeScript and JavaScript with the compiler in one pass (see tsreader.ts); else the language server. */
    private readonly compiler?: TsReader,
  ) {}

  /** Loads [cacheFile]; a missing or outdated one is simply ignored. */
  async loadCache(): Promise<void> {
    if (!this.cacheFile) return;
    try {
      const data = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(this.cacheFile)).toString('utf8')) as CacheData;
      if (data.version !== CACHE_VERSION) return;
      this.cached = new Map(Object.entries(data.files));
      const versions = [...this.cached.values()].reduce((n, l) => n + l.length, 0);
      this.log.info(`Cache: ${this.cached.size} files (${versions} versions) from earlier sessions`);
    } catch {
      // No cache yet.
    }
  }

  /** Writes what is known now to [cacheFile]. */
  async saveCache(): Promise<void> {
    if (!this.cacheFile) return;
    for (const f of this.files.values()) this.remember(f);
    // Files of other branches stay, up to a limit (the most recently read first).
    const absent = [...this.cached.keys()].filter((k) => !this.files.has(k));
    for (const k of absent.slice(0, Math.max(0, absent.length - ABSENT_KEPT))) this.cached.delete(k);
    const files: Record<string, CachedFile[]> = Object.fromEntries(this.cached);
    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(this.cacheFile, '..'));
      await vscode.workspace.fs.writeFile(this.cacheFile, Buffer.from(JSON.stringify({ version: CACHE_VERSION, files } satisfies CacheData)));
    } catch (e) {
      this.log.warn(`Could not save the map cache: ${e}`);
    }
  }

  /** Keeps a fully read file in the cache, as its newest version. */
  private remember(f: FileEntry) {
    if (!f.calls || !f.supers) return; // not fully read yet: nothing worth keeping
    const key = f.uri.toString();
    const entry: CachedFile = {
      hash: hash(f.text), relPath: f.relPath, pkgId: f.pkgId, pkgName: f.pkgName,
      decls: f.decls.map((d) => ({ ...d, start: pos(d.start), selection: pos(d.selection) })),
      calls: [...f.calls], supers: [...f.supers], subs: [...(f.subs ?? [])],
    };
    const older = (this.cached.get(key) ?? []).filter((c) => c.hash !== entry.hash);
    this.cached.delete(key); // re-inserted last: most recently used
    this.cached.set(key, [entry, ...older].slice(0, VERSIONS_KEPT));
  }

  /** The cached version of [uri] whose text is [text], else null. */
  private fromCache(uri: vscode.Uri, text: string): FileEntry | null {
    const h = hash(text);
    const c = this.cached.get(uri.toString())?.find((x) => x.hash === h);
    if (!c) return null;
    return {
      uri, relPath: c.relPath, version: -1, text, pkgId: c.pkgId, pkgName: c.pkgName,
      decls: c.decls.map((d) => ({ ...d, start: new vscode.Position(d.start.line, d.start.character), selection: new vscode.Position(d.selection.line, d.selection.character) })),
      calls: new Map(c.calls), supers: new Map(c.supers), subs: new Map(c.subs),
    };
  }

  /** Declarations of a mapped file, by URI string. */
  entry(uri: string): { text: string; decls: Decl[]; relPath: string } | undefined {
    return this.files.get(uri);
  }

  entries(): IterableIterator<FileEntry> {
    return this.files.values();
  }

  /**
   * Brings the files' declarations up to date: `all` lists every file that should be on the map,
   * `dirty` the files whose content may have changed. Quick: one outline request per changed file.
   * Returns the files that changed, for [updateRelations].
   */
  async updateDeclarations(all: vscode.Uri[], dirty: Set<string>, token: vscode.CancellationToken): Promise<Set<string>> {
    const wanted = new Set(all.map((u) => u.toString()));
    const removed = [...this.files.keys()].filter((k) => !wanted.has(k));
    removed.forEach((k) => this.files.delete(k));
    const changed = new Set<string>(removed);
    this.heritage = new Set();

    const toRead = all.filter((u) => !this.files.has(u.toString()) || dirty.has(u.toString()));
    await pool(toRead, CONCURRENCY, async (uri) => {
      if (token.isCancellationRequested) return;
      const key = uri.toString();
      const old = this.files.get(key);
      // A version read before (this session, an earlier one, another branch): restored with its calls.
      const text = await currentText(uri).catch(() => undefined);
      if (old && text !== undefined && old.text === text) return;
      const restored = text === undefined ? null : this.fromCache(uri, text);
      if (restored) {
        if (old) { this.remember(old); this.noteHeritage(old.text); this.noteHeritage(text!); changed.add(key); }
        this.files.set(key, restored);
        return;
      }
      const fresh = await this.read(uri);
      if (!fresh) {
        // No outline: the file has nothing to map, or the language server was still loading the project.
        // Remembered, so the service can ask once more when the first pass is done.
        if (!old) this.emptyOutlines.add(key);
        if (old) { this.files.delete(key); changed.add(key); }
        return;
      }
      this.emptyOutlines.delete(key);
      if (old && old.version === fresh.version && old.text === fresh.text) return;
      if (old) { this.remember(old); this.noteHeritage(old.text); }
      this.noteHeritage(fresh.text);
      this.files.set(key, fresh);
      changed.add(key);
    });
    if (changed.size) { this.incoming.clear(); this.outgoing.clear(); }
    return changed;
  }

  /** Notes the types [text] extends or implements: their subtypes may have changed (see [heritage]). */
  private noteHeritage(text: string) {
    for (const m of text.matchAll(/\b(?:extends|implements)\s+([^{;]+?)\s*\{/g)) {
      let list = m[1];
      while (/<[^<>]*>/.test(list)) list = list.replace(/<[^<>]*>/g, '');
      for (const part of list.split(/,|\bimplements\b|\bextends\b/)) {
        const name = part.trim().split('.').pop()?.trim();
        if (name && /^[A-Za-z_$][\w$]*$/.test(name)) this.heritage.add(name);
      }
    }
  }

  /**
   * Asks for the calls and inheritance of the files that need it: those that changed, those that
   * call into a changed file (positions there may have moved), and those never asked. This is the
   * slow part on a big project (one call-hierarchy request per method), so files [first] picks go
   * first, and [progress] is called every [PROGRESS_MS] with how far it got, to publish the map so far.
   */
  async updateRelations(
    token: vscode.CancellationToken,
    only: ((uri: string) => boolean) | undefined,
    progress: (done: number, total: number) => Promise<void>,
  ): Promise<number> {
    // Files never asked, and types whose subtypes may have changed (from Go to Implementations, so asked
    // on the supertype's side). A file calling into a changed one is not asked again: its calls name
    // what they call, which is found again however the lines moved.
    const needed = (f: FileEntry) => !f.calls || (!!f.subs?.size && f.decls.some((d) => d.kind !== 'method' && this.heritage.has(d.name)));
    // TypeScript and JavaScript: every file that needs it at once from the compiler, when it can be
    // loaded (building the program is the cost; reading a few more files hardly adds to it).
    const fromCompiler = await this.compilerRelations([...this.files.values()].filter(needed), token);
    const needCalls = fromCompiler.filter((f) => !only || only(f.uri.toString()));
    let done = 0;
    let lastReport = Date.now();
    await pool(needCalls, CONCURRENCY, async (f) => {
      if (token.isCancellationRequested) return;
      await this.relations(f);
      done++;
      if (Date.now() - lastReport > PROGRESS_MS && done < needCalls.length) {
        lastReport = Date.now();
        await progress(done, needCalls.length);
      }
    });
    if (!only) this.heritage.clear();
    return needCalls.length;
  }

  /**
   * Names that appear after `extends` or `implements` anywhere in the project: in languages that
   * declare inheritance that way, only these can have subtypes or supertypes worth asking about.
   */
  private derivedNames(): Set<string> {
    if (this.derivedCache?.files === this.files.size && this.derivedCache.at > Date.now() - 2000) return this.derivedCache.names;
    const saved = this.heritage;
    this.heritage = new Set();
    for (const f of this.files.values()) if (HERITAGE_KEYWORDS.test(f.uri.path)) this.noteHeritage(f.text);
    const names = this.heritage;
    this.heritage = saved;
    this.derivedCache = { files: this.files.size, at: Date.now(), names };
    return names;
  }
  private derivedCache: { files: number; at: number; names: Set<string> } | undefined;

  /**
   * Reads the calls and inheritance of [files] that the compiler can, in one pass over the whole project
   * (so calls between files resolve), and returns the files it could not (other languages, or all of
   * them when the compiler is unavailable).
   */
  private async compilerRelations(files: FileEntry[], token: vscode.CancellationToken): Promise<FileEntry[]> {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const ts = files.filter((f) => TS_FILES.test(f.uri.path));
    if (!this.compiler || this.compiler.broken || !folder || !ts.length || token.isCancellationRequested) return files;
    const tsPath = TsReader.compilerPath(folder);
    if (!tsPath) { this.compiler.broken = true; return files; }
    const all = [...this.files.values()].filter((f) => TS_FILES.test(f.uri.path));
    const overrides: Record<string, string> = {};
    for (const d of vscode.workspace.textDocuments) if (d.isDirty && TS_FILES.test(d.uri.path)) overrides[d.uri.fsPath] = d.getText();
    const started = Date.now();
    let res;
    try {
      res = await this.compiler.read({ tsPath, configPath: rootConfig(folder), files: all.map((f) => f.uri.fsPath), walk: ts.map((f) => f.uri.fsPath), overrides });
    } catch (e) {
      res = { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
    if (!res.ok) {
      this.compiler.broken = true;
      this.log.warn(`The TypeScript compiler could not read the project; asking the language server instead: ${res.error}`);
      return files;
    }
    const byPath = new Map(all.map((f) => [norm(f.uri.fsPath), f]));
    let calls = 0;
    for (const f of ts) {
      const read = res.files[f.uri.fsPath];
      if (!read) continue;
      const methods = f.decls.filter((d) => d.kind === 'method');
      const out = new Map<string, Map<string, Call>>(methods.map((d) => [d.id, new Map()]));
      for (const c of read.calls) {
        const owner = findDecl(methods, { uri: '', line: c.fromLine, character: c.fromChar }, true)
          ?? findDecl(methods, { uri: '', line: c.line, character: -1 }, true);
        const callee = byPath.get(norm(c.toFile));
        if (!owner || !callee) continue;
        const to = this.pin({ uri: callee.uri.toString(), line: c.toLine, character: c.toChar }, true);
        const key = `${to.uri}:${to.line}:${to.character}`;
        const m = out.get(owner.id)!;
        const call = m.get(key) ?? { to, weight: 0, at: [] };
        call.weight++;
        call.at.push(c.at);
        m.set(key, call);
        calls++;
      }
      f.calls = new Map([...out].map(([id, m]) => [id, [...m.values()]]));
      const supers = new Map<string, Target[]>();
      for (const sup of read.supers) {
        const cls = findDecl(f.decls, { uri: '', line: sup.line, character: sup.character }, false);
        const base = byPath.get(norm(sup.toFile));
        if (!cls || !base) continue;
        supers.set(cls.id, [...(supers.get(cls.id) ?? []), this.pin({ uri: base.uri.toString(), line: sup.toLine, character: sup.toChar }, false)]);
      }
      f.supers = supers;
      f.subs = new Map();
    }
    this.log.info(`TypeScript compiler: ${ts.length} files, ${calls} calls in ${Date.now() - started} ms (program ${res.programMs} ms, reading ${res.walkMs} ms)`);
    return files.filter((f) => !TS_FILES.test(f.uri.path) || !res.files[f.uri.fsPath]);
  }

  /**
   * [t] with the name of the declaration at its position, as the outline names it, to find it again
   * once lines move. Without one there (a file not read yet), it stays a position only, as before.
   */
  private pin(t: Target, method: boolean): Target {
    const d = findDecl(this.files.get(t.uri)?.decls, { ...t, name: undefined }, method);
    const exact = d && d.selection.line === t.line && d.selection.character === t.character;
    return { uri: t.uri, line: t.line, character: t.character, name: exact ? d.name : undefined };
  }

  /** Files whose calls have not been read yet. */
  unread(): number {
    let n = 0;
    for (const f of this.files.values()) if (!f.calls) n++;
    return n;
  }

  /**
   * For a review on a map still being read: the callers of [ids] and their callers, and what [ids]
   * call and those call, [depth] calls deep, asked method by method. A review then shows the impact
   * of a change in seconds rather than after the whole project is read.
   */
  async neighbourhood(ids: string[], depth: number, token: vscode.CancellationToken): Promise<number> {
    const declById = new Map<string, { f: FileEntry; d: Decl }>();
    for (const f of this.files.values()) for (const d of f.decls) declById.set(d.id, { f, d });
    let asked = 0;
    const ask = async (id: string, up: boolean): Promise<string[]> => {
      const at = declById.get(id);
      if (!at || asked >= NEIGHBOURHOOD_BUDGET || token.isCancellationRequested) return [];
      // A file whose calls are read already answers "what does it call" without asking.
      if (!up && at.f.calls) return (at.f.calls.get(id) ?? []).map((c) => findDecl(this.files.get(c.to.uri)?.decls, c.to, true)?.id).filter((x): x is string => !!x);
      asked++;
      try {
        const items = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', at.f.uri, at.d.selection);
        if (!items?.length) return [];
        const next: string[] = [];
        if (up) {
          const calls = await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>('vscode.provideIncomingCalls', items[0]);
          const list: Array<Call & { from: Target }> = [];
          for (const c of calls ?? []) {
            const from = this.pin(target(c.from.uri, c.from.selectionRange.start), true);
            const caller = this.files.get(from.uri);
            list.push({ from, to: target(at.f.uri, at.d.selection, at.d.name), weight: Math.max(1, c.fromRanges.length), at: caller ? siteOffsets(caller.text, c.fromRanges, at.d.name) : [] });
            const d = findDecl(caller?.decls, from, true);
            if (d) next.push(d.id);
          }
          this.incoming.set(id, list);
        } else {
          const calls = await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', items[0]);
          const list = (calls ?? []).map((c) => ({
            to: this.pin(target(c.to.uri, c.to.selectionRange.start), true),
            weight: Math.max(1, c.fromRanges.length),
            at: siteOffsets(at.f.text, c.fromRanges, plainName(c.to.name)),
          }));
          this.outgoing.set(id, list);
          for (const c of list) { const d = findDecl(this.files.get(c.to.uri)?.decls, c.to, true); if (d) next.push(d.id); }
        }
        return next;
      } catch {
        this.failedLookups++;
        return [];
      }
    };
    for (const up of [true, false]) {
      let frontier = ids;
      const seen = new Set(ids);
      for (let hop = 0; hop < depth && frontier.length; hop++) {
        const next: string[] = [];
        await pool(frontier, CONCURRENCY, async (id) => {
          for (const n of await ask(id, up)) if (!seen.has(n)) { seen.add(n); next.push(n); }
        });
        frontier = next;
      }
    }
    return asked;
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
    const calls = new Map<string, Call[]>();
    const lines = lineStarts(f.text);
    const supers = new Map<string, Target[]>();
    const subs = new Map<string, Target[]>();
    const derived = this.derivedNames();
    decls: for (const d of f.decls) {
      // Questions that cannot have an answer are not asked: on a big project that is half the time.
      if (d.kind === 'method' && !mayCall(f.text, lines, d)) { calls.set(d.id, []); continue; }
      if (d.kind !== 'method' && !d.module && HERITAGE_KEYWORDS.test(f.uri.path) && !derived.has(d.name) && !declaresHeritage(f.text, d)) { supers.set(d.id, []); subs.set(d.id, []); continue; }
      // A busy language server may cancel a request: ask once more, and count what still fails.
      for (let attempt = 1; ; attempt++) try {
        if (d.kind === 'method') {
          const items = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', f.uri, d.selection);
          if (!items?.length) continue decls;
          const out = await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', items[0]);
          calls.set(d.id, (out ?? []).map((c) => ({
            to: this.pin(target(c.to.uri, c.to.selectionRange.start), true),
            weight: Math.max(1, c.fromRanges.length),
            at: siteOffsets(f.text, c.fromRanges, plainName(c.to.name), lines),
          })));
        } else if (!d.module) {
          const items = await vscode.commands.executeCommand<vscode.TypeHierarchyItem[]>('vscode.prepareTypeHierarchy', f.uri, d.selection);
          if (!items?.length) {
            // No type hierarchy (TypeScript, for one): its implementations are its subtypes.
            const impls = await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink>>('vscode.executeImplementationProvider', f.uri, d.selection);
            const at = (l: vscode.Location | vscode.LocationLink) => ('targetUri' in l ? target(l.targetUri, (l.targetSelectionRange ?? l.targetRange).start) : target(l.uri, l.range.start));
            const own = target(f.uri, d.selection);
            subs.set(d.id, (impls ?? []).map(at).filter((t) => t.uri !== own.uri || t.line !== own.line || t.character !== own.character));
            continue decls;
          }
          const sup = await vscode.commands.executeCommand<vscode.TypeHierarchyItem[]>('vscode.provideSupertypes', items[0]);
          supers.set(d.id, (sup ?? []).map((s) => this.pin(target(s.uri, s.selectionRange.start), false)));
        }
        continue decls;
      } catch (e) {
        if (attempt < 2) { await new Promise((r) => setTimeout(r, 250)); continue; }
        // The map has fewer edges for it; the count shows in the log.
        this.failedLookups++;
        if (this.failedLookups <= 3) this.log.warn(`No calls for ${d.name} in ${f.relPath}: ${e instanceof Error ? e.message : e}`);
        continue decls;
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

    const find = (t: Target, wantMethod: boolean): Decl | undefined => findDecl(byUri.get(t.uri), t, wantMethod);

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
    // A review's neighbourhood, read ahead (see [neighbourhood]): only where the full read has not got to yet.
    const unreadFile = (uri: string) => { const f = this.files.get(uri); return !!f && !f.calls; };
    for (const [id, calls] of this.outgoing) {
      const from = nodes.find((n) => n.id === id);
      if (!from?.fileUrl || !unreadFile(from.fileUrl)) continue;
      for (const c of calls) {
        const to = find(c.to, true);
        if (to) add(id, to.id, 'calls', c.weight, c.at.map((offset) => ({ fileUrl: from.fileUrl!, offset })));
      }
    }
    for (const [id, calls] of this.incoming) {
      if (!kindOf.has(id)) continue;
      for (const c of calls) {
        if (!unreadFile(c.from.uri)) continue;
        const from = find(c.from, true);
        if (from) add(from.id, id, 'calls', c.weight, c.at.map((offset) => ({ fileUrl: c.from.uri, offset })));
      }
    }
    return { nodes, edges: [...edges.values()], generatedAt: Date.now() };
  }
}

function target(uri: vscode.Uri, pos: vscode.Position, name?: string): Target {
  return { uri: uri.toString(), line: pos.line, character: pos.character, name };
}

/** "total(base: number)" → "total": a call hierarchy item's name as the outline names the declaration. */
function plainName(name: string): string {
  return (/^([^(<:]*)/.exec(name)?.[1] ?? name).trim() || name;
}

/**
 * The declaration [t] points at among [decls]: the one at its position; else, the lines having moved,
 * the one of that name nearest its old line; else (no name recorded) the one around its line.
 */
function findDecl(decls: Decl[] | undefined, t: Target, wantMethod: boolean): Decl | undefined {
  if (!decls) return undefined;
  let around: Decl | undefined;
  let named: Decl | undefined;
  let namedDistance = Infinity;
  for (const d of decls) {
    if ((d.kind === 'method') !== wantMethod) continue;
    if (d.selection.line === t.line && d.selection.character === t.character) return d;
    if (t.name !== undefined && d.name === t.name) {
      const distance = Math.abs(d.selection.line - t.line);
      if (distance < namedDistance) { named = d; namedDistance = distance; }
    }
    if (t.line >= d.startLine && t.line <= d.endLine && (!around || d.startLine >= around.startLine)) around = d;
  }
  // A named target with no declaration of that name was removed or renamed: no edge.
  return t.name !== undefined ? named : around;
}

/**
 * Where calls are made in a file, for opening them from the line on the map: on the called name,
 * which some servers (TypeScript) report as part of a longer range like `this.calc.total`.
 */
function siteOffsets(text: string, ranges: readonly vscode.Range[], name: string, lines = lineStarts(text)): number[] {
  return ranges.map((r) => {
    const start = (lines[r.start.line] ?? 0) + r.start.character;
    const end = (lines[r.end.line] ?? 0) + r.end.character;
    const i = name ? text.slice(start, end).lastIndexOf(name) : -1;
    return i >= 0 ? start + i : start;
  });
}

/** Runs `fn` over `items`, at most `limit` at a time. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Languages that declare inheritance with `extends` / `implements` (not Python, Go, C# or Kotlin). */
const HERITAGE_KEYWORDS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|java)$/i;

/** Whether a class's own header (up to its `{`) says `extends` or `implements`. */
function declaresHeritage(text: string, d: Decl): boolean {
  const brace = text.indexOf('{', d.offset);
  return /\b(extends|implements)\b/.test(text.slice(d.offset, brace < 0 ? d.offset + 400 : brace));
}

/**
 * Whether a method's text could call anything: past its name there must be a parenthesis besides its
 * own parameter list. Interface members, abstract methods, overload signatures and plain getters have none.
 */
function mayCall(text: string, lines: number[], d: Decl): boolean {
  const from = d.offset;
  const to = d.endLine + 1 < lines.length ? lines[d.endLine + 1] : text.length;
  let parens = 0;
  for (let i = from; i < to; i++) if (text.charCodeAt(i) === 40 /* ( */ && ++parens > 1) return true;
  return false;
}

/** Call sites kept per edge, as in the IntelliJ plugin. */
const MAX_SITES = 50;

/** The offset where each line of [text] starts. */
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

/** Bumped when the cached shape changes: an old cache is then ignored. */
const CACHE_VERSION = 2;

interface CachedPosition { line: number; character: number }
type CachedDecl = Omit<Decl, 'start' | 'selection'> & { start: CachedPosition; selection: CachedPosition };
interface CachedFile {
  hash: string;
  relPath: string;
  pkgId: string;
  pkgName: string;
  decls: CachedDecl[];
  calls: Array<[string, Call[]]>;
  supers: Array<[string, Target[]]>;
  subs: Array<[string, Target[]]>;
}
/** By file URI: its versions, newest first. */
interface CacheData { version: number; files: Record<string, CachedFile[]> }

function hash(text: string): string {
  return createHash('sha1').update(text).digest('base64');
}

function pos(p: vscode.Position): CachedPosition {
  return { line: p.line, character: p.character };
}

function norm(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase();
}

/** A file's text as the editor has it (unsaved edits included), else as on disk. */
async function currentText(uri: vscode.Uri): Promise<string> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (open) return open.getText();
  return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
}
