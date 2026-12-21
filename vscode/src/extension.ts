import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { CodeGraph, CompareMode, HostMessage, UiMessage } from '../../webview/src/model';
import { annotate, BASE_SCHEME, BaseTextProvider, baseDeclarations } from './annotate';
import { GitCompare, type GitSnapshot } from './git';
import { GraphBuilder } from './graph';
import { TsReader } from './tsreader';
import type { Decl } from './symbols';

const DEBOUNCE_MS = 500;
const CARET_DEBOUNCE_MS = 250;
const COMPARE_KEY = 'codemap.compare';
/** What the web UI stores for this workspace (saved views...). */
const STORE_KEY = 'codemap.ui.store';
/** Language servers can take a while to start; an empty first map is retried. */
const EMPTY_RETRIES = 8;
const EMPTY_RETRY_MS = 4000;
/** A first build re-reading more files than this publishes the boxes before the calls are in. */
const PUBLISH_EARLY_FILES = 50;
/** During a long first read, what was read so far is saved this often. */
const CACHE_SAVE_MS = 30_000;
/** Calls each way around a change read ahead of the full map, for a review (the map's default depth). */
const REVIEW_DEPTH = 2;

/** What the extension gives back from activate(), for the integration tests. */
export interface CodeMapApi {
  /** Builds the map (without opening it) and resolves with the first one [accept] takes, or rejects after [timeoutMs]. */
  waitForGraph(accept: (g: CodeGraph) => boolean, timeoutMs: number): Promise<CodeGraph>;
  setCompareMode(mode: CompareMode): void;
  /** Resolves when the next map update has finished and no other is due (for the benchmark). */
  waitForIdle(timeoutMs: number): Promise<void>;
  /** No map update running or due. */
  isIdle(): boolean;
}

export function activate(context: vscode.ExtensionContext): CodeMapApi {
  const log = vscode.window.createOutputChannel('ReviewMap', { log: true });
  const service = new MapService(context, log);
  context.subscriptions.push(
    log,
    service,
    vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, service.baseTexts),
    vscode.commands.registerCommand('codemap.open', () => MapPanel.show(context, service, log)),
    vscode.commands.registerCommand('codemap.refresh', () => service.refresh()),
    vscode.window.registerWebviewPanelSerializer(MapPanel.viewType, {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel) {
        MapPanel.revive(panel, context, service, log);
      },
    }),
  );
  // Running from source (F5 or --extensionDevelopmentPath): open the map straight away.
  if (context.extensionMode === vscode.ExtensionMode.Development && vscode.workspace.workspaceFolders?.length && !MapPanel.current) {
    MapPanel.show(context, service, log);
  }
  return {
    waitForGraph(accept, timeoutMs) {
      service.start();
      return new Promise((resolve, reject) => {
        let last: CodeGraph | undefined;
        const timer = setTimeout(() => {
          sub.dispose();
          const count = (xs: { kind: string }[]) => Object.entries(xs.reduce<Record<string, number>>((m, x) => ({ ...m, [x.kind]: (m[x.kind] ?? 0) + 1 }), {}));
          const seen = last ? `last map: nodes ${JSON.stringify(count(last.nodes))}, edges ${JSON.stringify(count(last.edges))}, comparison ${JSON.stringify(last.comparison)}, changed ${last.nodes.filter((n) => n.diff).map((n) => `${n.name}:${n.diff}`).join(' ')}` : 'no map at all';
          reject(new Error(`no matching map within ${timeoutMs} ms; ${seen}`));
        }, timeoutMs);
        const sub = service.onGraph((g) => {
          last = g;
          if (!accept(g)) return;
          clearTimeout(timer);
          setTimeout(() => sub.dispose());
          resolve(g);
        });
      });
    },
    setCompareMode: (mode) => service.setCompareMode(mode),
    waitForIdle: (timeoutMs) => service.waitForIdle(timeoutMs),
    isIdle: () => service.isIdle(),
  };
}

export function deactivate() {}

/**
 * Owns the workspace's code graph and keeps it current: edits, saves, new and deleted files
 * and git activity schedule a debounced rebuild, which re-reads only files that changed.
 */
class MapService implements vscode.Disposable {
  readonly baseTexts = new BaseTextProvider();
  private readonly builder: GraphBuilder;
  private readonly git = new GitCompare();
  private readonly compiler: TsReader;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly listeners = new Set<(g: CodeGraph) => void>();
  private readonly dirty = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private again = false;
  private started = false;
  private emptyRetries = 0;
  private cacheLoaded = false;
  private askedEmptyAgain = false;
  private cancel = new vscode.CancellationTokenSource();
  graph: CodeGraph | undefined;

  /** What the current graph was compared against, for peeking at base versions. */
  private snap: GitSnapshot | undefined;
  /** A method's code now and at the base revision (see Peek in the web UI's model). */
  /**
   * What to show for a changed box in VS Code's diff editor: its file at the base revision (through the
   * codemap-base scheme) against the file now, and the line to start at.
   */
  async diffTarget(nodeId: string): Promise<{ base: vscode.Uri; now: vscode.Uri; title: string; line: number } | string> {
    const n = this.graph?.nodes.find((x) => x.id === nodeId);
    if (!n) return 'Not on the map any more.';
    const snap = this.snap;
    if (!snap?.root || !snap.base) return 'Not comparing: set Compare first.';
    const root = snap.root;
    const entry = n.fileUrl ? this.builder.entry(n.fileUrl) : undefined;
    const rel = n.fileUrl ? normalize(vscode.Uri.parse(n.fileUrl).fsPath).replace(normalize(root) + '/', '') : undefined;
    const nowLine = entry?.decls.find((d) => d.id === nodeId)?.startLine;
    for (const f of snap.files.filter((x) => !rel || normalize(x.path) === rel)) {
      let baseLine: number | undefined;
      if (f.baseText !== null) {
        const base = await baseDeclarations(f.basePath, snap.base, f.baseText, this.baseTexts);
        baseLine = (base.find((d) => d.id === nodeId) ?? base.find((d) => d.kind === 'method' && d.name === n.name && d.parent === n.parent))?.startLine;
        if (!rel && baseLine === undefined) continue; // a removed method: keep looking for the file that had it
      }
      const now = n.fileUrl ? vscode.Uri.parse(n.fileUrl) : vscode.Uri.file(`${root}/${f.path}`);
      const base = this.baseTexts.uriFor(f.basePath, snap.base, f.baseText ?? '');
      return { base, now, title: `${n.name} · ${snap.label}`, line: (n.diff === 'removed' ? baseLine : nowLine) ?? 0 };
    }
    return 'No diff for it.';
  }

  /** The declaration's range in its file, for renames and breakpoints. */
  declaration(nodeId: string): { uri: vscode.Uri; decl: Decl } | undefined {
    const n = this.graph?.nodes.find((x) => x.id === nodeId);
    const entry = n?.fileUrl ? this.builder.entry(n.fileUrl) : undefined;
    const decl = entry?.decls.find((d) => d.id === nodeId);
    return entry && decl && n?.fileUrl ? { uri: vscode.Uri.parse(n.fileUrl), decl } : undefined;
  }

  constructor(private readonly context: vscode.ExtensionContext, private readonly log: vscode.LogOutputChannel) {
    this.compiler = new TsReader(log);
    // What was read is kept between sessions, per workspace: reopening a big project is quick.
    this.builder = new GraphBuilder(log, context.storageUri ? vscode.Uri.joinPath(context.storageUri, 'graph-cache.json') : undefined, this.compiler);
  }

  get compareMode(): CompareMode {
    return this.context.workspaceState.get<CompareMode>(COMPARE_KEY) ?? vscode.workspace.getConfiguration('codemap').get<CompareMode>('compare', 'off');
  }

  /** Starts watching the workspace. Safe to call more than once. */
  start() {
    if (this.started) return;
    this.started = true;
    const markDirty = (uri: vscode.Uri) => {
      if (uri.scheme !== 'file') return;
      this.dirty.add(uri.toString());
      this.schedule();
    };
    const config = vscode.workspace.getConfiguration('codemap');
    const watcher = vscode.workspace.createFileSystemWatcher(config.get<string>('include')!);
    this.disposables.push(
      watcher,
      watcher.onDidCreate(markDirty),
      watcher.onDidChange(markDirty),
      watcher.onDidDelete(markDirty),
      vscode.workspace.onDidChangeTextDocument((e) => { if (e.contentChanges.length && this.builder.entry(e.document.uri.toString())) markDirty(e.document.uri); }),
      vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('codemap')) this.schedule(0); }),
      // Language servers start only once the folder is trusted, or once their extension is installed.
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.refresh()),
      vscode.extensions.onDidChange(() => this.refresh()),
    );
    // Commits, checkouts and resets change what the map is compared against.
    const gitState = vscode.workspace.createFileSystemWatcher('**/.git/{HEAD,index,ORIG_HEAD,FETCH_HEAD,refs/**}');
    const onGit = () => { if (this.compareMode !== 'off') this.schedule(); };
    this.disposables.push(gitState, gitState.onDidCreate(onGit), gitState.onDidChange(onGit), gitState.onDidDelete(onGit));
    this.schedule(0);
  }

  onGraph(listener: (g: CodeGraph) => void): vscode.Disposable {
    this.listeners.add(listener);
    if (this.graph) listener(this.graph);
    return new vscode.Disposable(() => this.listeners.delete(listener));
  }

  refresh() {
    this.emptyRetries = 0;
    for (const f of this.builder.entries()) this.dirty.add(f.uri.toString());
    this.schedule(0);
  }

  setCompareMode(mode: CompareMode) {
    void this.context.workspaceState.update(COMPARE_KEY, mode).then(() => this.schedule(0));
  }

  /** The innermost declaration at a position, for "follow caret". */
  enclosing(uri: vscode.Uri, pos: vscode.Position): string | undefined {
    return this.builder.enclosing(uri.toString(), pos);
  }

  private schedule(delay = DEBOUNCE_MS) {
    clearTimeout(this.timer);
    this.due = true;
    this.timer = setTimeout(() => { this.due = false; void this.rebuild(); }, delay);
  }

  /** An update is scheduled but has not started. */
  private due = false;
  private idleWaiters: Array<() => void> = [];

  isIdle(): boolean {
    return !this.running && !this.due;
  }

  waitForIdle(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the map was still updating after ${timeoutMs} ms`)), timeoutMs);
      this.idleWaiters.push(() => { clearTimeout(timer); resolve(); });
    });
  }

  private async rebuild() {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'ReviewMap: updating the map' }, () => this.build());
    } catch (e) {
      this.log.error(`Map update failed: ${e instanceof Error ? e.stack : e}`);
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        this.schedule(0);
      } else if (!this.due) {
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        waiters.forEach((w) => w());
      }
    }
  }

  private async build() {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return;
    const config = vscode.workspace.getConfiguration('codemap');
    const started = Date.now();
    const found = await vscode.workspace.findFiles(
      new vscode.RelativePattern(folder, config.get<string>('include')!),
      config.get<string>('exclude'),
      config.get<number>('maxFiles'),
    );
    const uris = found.filter((u) => !/\.d\.ts$/.test(u.path));
    const dirty = new Set(this.dirty);
    this.dirty.clear();
    this.cancel = new vscode.CancellationTokenSource();
    const token = this.cancel.token;

    if (!this.cacheLoaded) { await this.builder.loadCache(); this.cacheLoaded = true; }

    // 1. Outlines: quick, and enough for the map's boxes.
    const changed = await this.builder.updateDeclarations(uris, dirty, token);
    const byPath = new Map<string, { uri: string; text: string; decls: Decl[] }>();
    for (const f of this.builder.entries()) byPath.set(normalize(f.uri.fsPath), { uri: f.uri.toString(), text: f.text, decls: f.decls });
    // 2. What changed, against git. Unsaved edits are on the map already; git cannot see them, so name them.
    const unsaved = vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === 'file').map((d) => d.uri.fsPath);
    const snap = await this.git.snapshot(this.compareMode, folder.uri.fsPath, (abs) => byPath.has(normalize(abs)), unsaved);
    this.snap = snap;
    const changedFiles = new Set(snap.root ? snap.files.map((f) => normalize(`${snap.root}/${f.path}`)) : []);

    const publish = async (note: string) => {
      let graph = this.builder.graph();
      if (snap.root) {
        const root = snap.root;
        graph = await annotate(
          graph,
          snap,
          (rel) => byPath.get(normalize(`${root}/${rel}`)),
          this.baseTexts,
          (rel) => vscode.workspace.asRelativePath(vscode.Uri.file(`${root}/${rel}`), false),
          this.log,
        );
      } else {
        graph = { ...graph, comparison: { mode: snap.mode, label: snap.label, files: 0, error: snap.error } };
      }
      const failed = this.builder.failedLookups ? `; ${this.builder.failedLookups} lookups failed, those calls are missing` : '';
      this.log.info(`Map: ${uris.length} files (${changed.size} re-read), ${graph.nodes.length} nodes, ${graph.edges.length} edges in ${Date.now() - started} ms${note}${failed}`);
      this.graph = graph;
      this.listeners.forEach((l) => l(graph));
      return graph;
    };

    // 3. Calls and inheritance: the slow part on a big project. The map is published as it fills in,
    // and the changed files (what a review looks at) are asked first.
    const first = !this.graph || changed.size > 0;
    let lastSave = Date.now();
    if (first && changed.size > PUBLISH_EARLY_FILES) await publish(' (outlines; calls still being read)');
    const progress = async (done: number, total: number) => {
      await publish(` (calls read for ${done} of ${total} files)`);
      // A long first read is saved as it goes: closing VS Code midway keeps what was read.
      if (Date.now() - lastSave > CACHE_SAVE_MS) { lastSave = Date.now(); await this.builder.saveCache(); }
    };
    const isChanged = (uri: string) => changedFiles.has(normalize(vscode.Uri.parse(uri).fsPath));
    // 3a. The changed files first: what a review looks at.
    let asked = changedFiles.size ? await this.builder.updateRelations(token, isChanged, progress) : 0;
    // 3b. While the rest of the project is still unread, a review needs the changes' callers and callees
    // now: asked method by method, a few seconds, instead of waiting for every file.
    if (changedFiles.size && this.builder.unread() > 0 && !token.isCancellationRequested) {
      const g = await publish(' (changed files read)');
      const methods = g.nodes.filter((n) => n.kind === 'method' && (n.diff === 'added' || n.diff === 'modified')).map((n) => n.id);
      const lookups = await this.builder.neighbourhood(methods, REVIEW_DEPTH, token);
      if (lookups) await publish(` (changes and ${REVIEW_DEPTH} calls around them, ${lookups} lookups; the rest still being read)`);
    }
    // 3c. Everything else.
    asked += await this.builder.updateRelations(token, undefined, progress);
    if (token.isCancellationRequested) return;
    const graph = await publish(asked ? ` (calls read for ${asked} files)` : '');
    if (asked || changed.size) await this.builder.saveCache();
    // Outlines that came back empty while the language server was still loading: one more pass for them.
    if (this.builder.emptyOutlines.size && !this.askedEmptyAgain) {
      this.askedEmptyAgain = true;
      this.log.info(`${this.builder.emptyOutlines.size} files had no outline: asking again`);
      this.schedule(EMPTY_RETRY_MS);
    }

    // A language server that is still starting answers with nothing: try again shortly.
    if (!graph.nodes.some((n) => n.kind === 'method') && uris.length && this.emptyRetries < EMPTY_RETRIES) {
      this.emptyRetries++;
      uris.forEach((u) => this.dirty.add(u.toString()));
      this.schedule(EMPTY_RETRY_MS);
    }
  }

  dispose() {
    clearTimeout(this.timer);
    this.cancel.cancel();
    this.compiler.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}

function normalize(p: string): string {
  const slashes = p.replace(/\\/g, '/');
  return process.platform === 'win32' ? slashes.toLowerCase() : slashes;
}

/** The map in an editor tab: the shared web UI (webview/) in a VS Code webview. */
class MapPanel {
  static readonly viewType = 'codemap.map';
  static current: MapPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private ready = false;
  private caretTimer: NodeJS.Timeout | undefined;

  static show(context: vscode.ExtensionContext, service: MapService, log: vscode.LogOutputChannel) {
    if (MapPanel.current) {
      MapPanel.current.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(MapPanel.viewType, 'ReviewMap', vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
    });
    MapPanel.revive(panel, context, service, log);
  }

  static revive(panel: vscode.WebviewPanel, context: vscode.ExtensionContext, service: MapService, log: vscode.LogOutputChannel) {
    // One map per window: a tab restored from an earlier session is dropped when a map is already open.
    if (MapPanel.current) {
      panel.dispose();
      return;
    }
    MapPanel.current = new MapPanel(panel, context, service, log);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private readonly service: MapService,
    private readonly log: vscode.LogOutputChannel,
  ) {
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')] };
    const html = path.join(context.extensionPath, 'media', 'index.html');
    panel.webview.html = fs.existsSync(html)
      ? fs.readFileSync(html, 'utf8')
      : '<html><body>The ReviewMap UI was not built. Run <code>npm run build</code> in the vscode folder.</body></html>';

    this.disposables.push(
      panel.webview.onDidReceiveMessage((m: UiMessage) => this.handle(m)),
      panel.onDidDispose(() => this.dispose()),
      service.onGraph((graph) => { if (this.ready) this.post({ type: 'graph', graph }); }),
      vscode.window.onDidChangeTextEditorSelection((e) => this.scheduleFocus(e.textEditor)),
      vscode.window.onDidChangeActiveTextEditor((e) => { if (e) this.scheduleFocus(e); }),
      vscode.debug.onDidChangeBreakpoints(() => this.sendBreakpoints()),
      service.onGraph(() => this.sendBreakpoints()),
    );
    service.start();
  }

  private handle(m: UiMessage) {
    switch (m.type) {
      case 'ready':
        this.ready = true;
        // VS Code's APIs cover rename, breakpoints and stepping; move, safe delete, tests and PR comments are IntelliJ-only.
        this.post({ type: 'capabilities', refactor: ['rename'], breakpoints: true, debugControls: true, diff: true });
        this.post({
          type: 'stored',
          data: this.context.workspaceState.get<Record<string, string>>(STORE_KEY) ?? {},
          user: this.context.globalState.get<Record<string, string>>(STORE_KEY) ?? {},
        });
        if (this.service.graph) this.post({ type: 'graph', graph: this.service.graph });
        this.sendBreakpoints();
        break;
      case 'navigate':
        void this.navigate(m.fileUrl, m.offset, m.line, m.focus ?? true);
        break;
      case 'store': {
        // Saved views belong to the workspace; settings to the user, in every workspace.
        const memento = m.scope === 'user' ? this.context.globalState : this.context.workspaceState;
        const all = { ...(memento.get<Record<string, string>>(STORE_KEY) ?? {}) };
        if (m.value === null) delete all[m.key];
        else all[m.key] = m.value;
        void memento.update(STORE_KEY, all);
        break;
      }
      case 'diff':
        void this.showDiff(m.nodeId);
        break;
      case 'refactor':
        if (m.action === 'rename' && m.name) void this.rename(m.nodeId, m.name);
        break;
      case 'breakpoint':
        this.toggleBreakpoint(m.nodeId);
        break;
      case 'debug': {
        const command = { resume: 'continue', stepOver: 'stepOver', stepInto: 'stepInto', stepOut: 'stepOut' }[m.action];
        void vscode.commands.executeCommand(`workbench.action.debug.${command}`);
        break;
      }
      case 'refresh':
        this.service.refresh();
        break;
      case 'compare':
        this.service.setCompareMode(m.mode);
        break;
      case 'listPrs':
        this.post({ type: 'prs', prs: [], error: 'Pull requests are not available in VS Code yet.' });
        break;
      case 'checkoutPr':
        this.post({ type: 'notice', text: 'Pull requests are not available in VS Code yet.', error: true });
        break;
      case 'openUrl':
        if (m.url.startsWith('https://')) void vscode.env.openExternal(vscode.Uri.parse(m.url));
        break;
      case 'log':
        if (m.level === 'info') this.log.info(`Page: ${m.text}`);
        else this.log.error(`Page error: ${m.text}`);
        break;
    }
  }

  private async navigate(fileUrl: string, offset: number, line?: number, focus = true) {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(fileUrl));
    const pos = line ? new vscode.Position(Math.max(0, line - 1), 0) : doc.positionAt(offset);
    // Open beside the map, not in place of it.
    const column = vscode.window.visibleTextEditors.find((e) => e.viewColumn !== this.panel.viewColumn)?.viewColumn ?? vscode.ViewColumn.One;
    await vscode.window.showTextDocument(doc, { viewColumn: column, selection: new vscode.Range(pos, pos), preserveFocus: !focus, preview: !focus });
  }

  private async showDiff(nodeId: string) {
    const t = await this.service.diffTarget(nodeId);
    if (typeof t === 'string') return this.post({ type: 'notice', text: t, error: true });
    const column = vscode.window.visibleTextEditors.find((e) => e.viewColumn !== this.panel.viewColumn)?.viewColumn ?? vscode.ViewColumn.One;
    const at = new vscode.Range(t.line, 0, t.line, 0);
    await vscode.commands.executeCommand('vscode.diff', t.base, t.now, t.title, { viewColumn: column, selection: at });
  }

  /** Renames through the language's rename provider, so every reference changes with it. */
  private async rename(nodeId: string, name: string) {
    const at = this.service.declaration(nodeId);
    if (!at) return this.post({ type: 'notice', text: 'Cannot find that code any more.', error: true });
    try {
      const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>('vscode.executeDocumentRenameProvider', at.uri, at.decl.selection, name);
      if (!edit || !(await vscode.workspace.applyEdit(edit))) this.post({ type: 'notice', text: `Could not rename to ${name}.`, error: true });
    } catch (e) {
      this.post({ type: 'notice', text: `Rename failed: ${e instanceof Error ? e.message : e}`, error: true });
    }
  }

  /** Removes the breakpoints inside a method, or adds one on its first line of code. */
  private toggleBreakpoint(nodeId: string) {
    const at = this.service.declaration(nodeId);
    if (!at) return;
    const inside = vscode.debug.breakpoints.filter((b): b is vscode.SourceBreakpoint =>
      b instanceof vscode.SourceBreakpoint && b.location.uri.toString() === at.uri.toString() &&
      b.location.range.start.line >= at.decl.startLine && b.location.range.start.line <= at.decl.endLine);
    if (inside.length) return vscode.debug.removeBreakpoints(inside);
    const line = Math.min(at.decl.selection.line + 1, at.decl.endLine);
    vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(new vscode.Location(at.uri, new vscode.Position(line, 0)))]);
  }

  /** The methods holding a breakpoint, for the dots on the map. */
  private sendBreakpoints() {
    if (!this.ready) return;
    const ids = new Set<string>();
    for (const b of vscode.debug.breakpoints) {
      if (!(b instanceof vscode.SourceBreakpoint)) continue;
      const id = this.service.enclosing(b.location.uri, b.location.range.start);
      if (id?.startsWith('fn:')) ids.add(id);
    }
    this.post({ type: 'breakpoints', nodeIds: [...ids] });
  }

  private scheduleFocus(editor: vscode.TextEditor) {
    clearTimeout(this.caretTimer);
    this.caretTimer = setTimeout(() => {
      if (!this.ready) return;
      const id = this.service.enclosing(editor.document.uri, editor.selection.active);
      if (id) this.post({ type: 'focus', nodeId: id });
    }, CARET_DEBOUNCE_MS);
  }

  private post(m: HostMessage) {
    void this.panel.webview.postMessage(m);
  }

  private dispose() {
    MapPanel.current = undefined;
    clearTimeout(this.caretTimer);
    this.disposables.forEach((d) => d.dispose());
  }
}
