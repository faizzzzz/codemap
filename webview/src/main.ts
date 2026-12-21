import cytoscape from 'cytoscape';
import type { Core, EdgeSingular, ElementDefinition, LayoutOptions, NodeSingular } from 'cytoscape';
import './styles.css';
import { connect } from './bridge';
import { buildView, drawLevel, GraphIndex, LAYOUT_LIMIT, type Level, type ViewState } from './views';
import { palette, stylesheet, type EdgeMode } from './style';
import { flowLayout, layoutPrefs, restoreRoutes, saveRoutes, unroute } from './layout';
import { actionFor, openSettingsDialog, readSettings, type ActionId, type Settings } from './settings';
import { askText, closeMenu, showMenu, type MenuEntry } from './menu';
import { findSymbols, type Match } from './goto';
import type { CallSite, Capabilities, CodeGraph, Comparison, CompareMode, DebugStack, GraphNode, HostMessage, PullRequest, ReviewComment, TestRef, Theme } from './model';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const CLASS_KINDS = new Set(['class', 'interface', 'enum']);
/** The IDE's theme, as it last reported it; Settings › Theme may override it. */
let ideTheme: Theme = { dark: matchMedia('(prefers-color-scheme: dark)').matches };
let theme: Theme = ideTheme;
let index: GraphIndex | null = null;
let signature = '';
let firstGraph = true;
/** The git comparison the current graph's diff marks are relative to. */
let comparison: Comparison | null = null;
let selectedId: string | null = null;
/** What the inspector shows; usually the selection, but can be a method inside a selected class. */
let inspectedId: string | null = null;
let generatedAt = 0;
let edgeMode: EdgeMode = 'all';
/** The user's settings (⚙); applied by applySettings. */
let settings: Settings = readSettings(undefined);
/** Open pull requests, once the host has listed them; `checkingOut` is the PR being checked out. */
let prs: { list: PullRequest[] | null; error?: string; checkingOut?: number } = { list: null };
let noticeTimer = 0;
/** The paused debugger's call stack, or null while the program runs (or no debugger is attached). */
let debugStack: DebugStack | null = null;
const state: ViewState = { level: 'classes', scope: new Set(), review: false, depth: 2, showMethods: true, stack: [], pinned: new Set(), showFields: false, showUses: false, textScale: 1 };

const cy: Core = cytoscape({
  container: $('graph'),
  style: stylesheet(theme, edgeMode),
  minZoom: 0.05,
  maxZoom: 3,
  boxSelectionEnabled: true,
});

const host = connect(onHostMessage);

// In a plain browser (`npm run dev`) there is no IDE: show a sample PR instead.
if (import.meta.env.DEV) {
  (window as unknown as { cy: Core }).cy = cy; // for poking at the map from devtools
  setTimeout(() => {
    if (host.kind === 'browser' && !index) import('./sample').then((m) => setGraph(m.sampleGraph()));
  }, 300);
}

function onHostMessage(m: HostMessage) {
  if (m.type === 'graph') setGraph(m.graph);
  else if (m.type === 'theme') { ideTheme = { dark: m.dark, background: m.background, foreground: m.foreground }; applyTheme(); }
  else if (m.type === 'focus') focusFromEditor(m.nodeId);
  else if (m.type === 'prs') { prs = { list: m.prs, error: m.error }; renderPrs(); }
  else if (m.type === 'notice') showNotice(m.text, m.error);
  else if (m.type === 'stack') setStack(m.stack ?? null);
  else if (m.type === 'capabilities') { const { type: _t, ...c } = m; caps = c; renderInspector(); renderStack(); }
  else if (m.type === 'stored') { stored = { ...m.data }; userStored = { ...(m.user ?? {}) }; applySettings(readSettings(userStored.settings)); }
  else if (m.type === 'breakpoints') setBreakpoints(m.nodeIds);
  else if (m.type === 'comments') setComments(m.comments, m.error);
  else if (m.type === 'tests') setTests(m.tests, m.error);
}

/** What the host can do beyond showing the map (see Capabilities); the browser preview can do none of it. */
let caps: Capabilities = {};

// ---------------------------------------------------------------- per-project storage

/** Values the UI keeps for this project (saved views...): in the IDE's project settings, or localStorage in a browser. */
let stored: Record<string, string> = (() => {
  if (host.kind !== 'browser') return {};
  try { return JSON.parse(localStorage.getItem('codemap.store') ?? '{}'); } catch { return {}; }
})();

/** Values kept for the user across all projects (Settings): the IDE's application settings, or localStorage. */
let userStored: Record<string, string> = (() => {
  if (host.kind !== 'browser') return {};
  try { return JSON.parse(localStorage.getItem('codemap.user') ?? '{}'); } catch { return {}; }
})();

function store(key: string, value: string | null, scope: 'project' | 'user' = 'project') {
  const into = scope === 'user' ? userStored : stored;
  if (value === null) delete into[key];
  else into[key] = value;
  if (host.kind === 'browser') {
    try { localStorage.setItem(scope === 'user' ? 'codemap.user' : 'codemap.store', JSON.stringify(into)); } catch { /* storage may be unavailable */ }
  } else host.send({ type: 'store', key, value, scope });
}

// ---------------------------------------------------------------- saved views

/** A named slice of the map to come back to, such as "checkout flow". */
interface SavedView {
  name: string;
  level: Level;
  scope: string[];
  review: boolean;
  depth: number;
  showMethods: boolean;
  pinned: string[];
  selected: string | null;
}

function savedViews(): SavedView[] {
  try { return JSON.parse(stored.views ?? '[]'); } catch { return []; }
}

function saveView(name: string) {
  const view: SavedView = {
    name, level: state.level, scope: [...state.scope], review: state.review, depth: state.depth,
    showMethods: state.showMethods, pinned: [...state.pinned], selected: selectedId,
  };
  store('views', JSON.stringify([...savedViews().filter((v) => v.name !== name), view].sort((a, b) => a.name.localeCompare(b.name))));
  showNotice(`Saved view “${name}”.`);
}

function applyView(v: SavedView) {
  state.level = v.level;
  state.scope = new Set(v.scope);
  state.review = v.review && !!index?.hasChanges;
  state.depth = v.depth;
  state.showMethods = v.showMethods;
  state.pinned = new Set(v.pinned);
  selectedId = v.selected;
  inspectedId = v.selected;
  clearPath();
  render(true);
}

$('views').addEventListener('click', (e) => {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const views = savedViews();
  showMenu(r.left, r.bottom + 4, [
    ...views.map((v): MenuEntry => ({ label: v.name, run: () => applyView(v) })),
    ...(views.length ? (['separator'] as MenuEntry[]) : []),
    {
      label: 'Save this view…',
      run: async () => {
        const name = await askText(r.left, r.bottom + 4, 'Name this view, e.g. “checkout flow”');
        if (name) saveView(name);
      },
    },
    {
      label: 'Delete a view…',
      disabled: !views.length,
      run: () => showMenu(r.left, r.bottom + 4, views.map((v) => ({
        label: `Delete “${v.name}”`,
        run: () => store('views', JSON.stringify(savedViews().filter((x) => x.name !== v.name))),
      }))),
    },
    'separator',
    {
      label: 'Start from an entry point…',
      hint: 'main, handlers',
      disabled: !entryPoints().length,
      run: () => showMenu(r.left, r.bottom + 4, entryPoints().slice(0, 40).map((id) => {
        const n = index!.nodes.get(id)!;
        const owner = n.parent ? index!.nodes.get(n.parent)?.name : undefined;
        return { label: `${owner ? `${owner}.` : ''}${n.name}()`, hint: n.annotations?.map((a) => `@${a}`).join(' '), run: () => showFlow(id) };
      })),
    },
  ]);
});

/** Methods nothing in the project calls but a framework or the runtime does (handlers, main...). */
function entryPoints(): string[] {
  if (!index) return [];
  const ix = index;
  return ix.graph.nodes.filter((n) => n.kind === 'method' && ix.isEntry(n.id))
    .sort((a, b) => ix.reach([b.id], ix.callees, Infinity).size - ix.reach([a.id], ix.callees, Infinity).size)
    .map((n) => n.id);
}

/** Draws what an entry point runs, a few calls deep, and lights that flow up from the top. */
function showFlow(id: string, depth = FLOW_DEPTH) {
  if (!index) return;
  const seeds = index.methodsIn(id);
  const flow = new Set([...seeds, ...index.reach(seeds, index.callees, depth)]);
  clearPath();
  flow.forEach((m) => state.pinned.add(m));
  pathMethods = flow;
  pathEnds = [id];
  render(false, true);
  applyPath();
  reveal(id);
  const name = esc(index.nodes.get(id)?.name ?? id);
  showBanner(`What <b>${name}</b> runs: <b>${flow.size - seeds.length}</b> methods within ${depth} calls of it. Esc or a click on the background clears it.`);
}
const FLOW_DEPTH = 3;

function setGraph(g: CodeGraph) {
  index = new GraphIndex(g);
  // Uses lines come from the IntelliJ extractors; VS Code's language servers don't give them.
  const hasUses = g.edges.some((e) => e.kind === 'uses');
  $<HTMLInputElement>('show-uses').disabled = !hasUses;
  $('show-uses-label').title = hasUses ? 'Draw lines to classes the code names without calling them: types, isinstance checks, classes kept in variables or attributes'
    : 'Not available here: this IDE does not report which classes the code names';
  generatedAt = g.generatedAt;
  // Open straight into review when the first graph already carries changes, and follow the
  // Compare setting when it changes; live edits afterwards leave the user's choice alone.
  const compare = g.comparison?.mode;
  if (firstGraph) {
    state.review = index.hasChanges;
    // A large project opens on its packages: its classes are too many to lay out as a flowchart at once.
    // Select a package and press Enter (or double-click it) to see its classes.
    if (!state.review && g.nodes.filter((n) => CLASS_KINDS.has(n.kind)).length > settings.packagesAbove) state.level = 'packages';
  }
  else if (compare !== comparison?.mode) state.review = compare !== 'off' && index.hasChanges;
  firstGraph = false;
  comparison = g.comparison ?? null;
  updatePrLink();
  if (!$('prs').hidden) renderPrs();
  for (const id of state.scope) if (!index.nodes.has(id)) state.scope.delete(id);
  renderChanges();
  // A new graph from the IDE (a live edit) keeps the user's zoom; only the first one fits.
  render(false, signature !== '');
}

// ---------------------------------------------------------------- rendering

/**
 * Redraws the current view. User actions (changing level, scope, review) fit the result to the
 * screen; a live update passes `keepView` so the zoom stays put and the part of the map being
 * looked at stays where it was.
 */
function render(forceLayout = false, keepView = false) {
  if (!index) return;
  syncControls();
  state.stack = stackMethods();
  const view = buildView(index, state);
  if (!index.graph.nodes.length) {
    view.hint =
      'No source files found. Wait for the project import and indexing to finish; ' +
      'if the import failed, fix it and the map will fill in on its own.';
  }
  const hint = $('hint');
  hint.hidden = !view.hint;
  hint.textContent = view.hint ?? '';

  if (!forceLayout && view.signature === signature) {
    // Same nodes and edges as before (typical for a live edit): refresh data, keep positions.
    cy.batch(() => {
      for (const def of view.elements) {
        const { parent: _parent, ...data } = def.data;
        const ele = cy.getElementById(data.id!);
        ele.data(data);
        ele.classes(def.classes as string);
      }
    });
  } else {
    const anchor = keepView && !forceLayout ? captureAnchor() : null;
    signature = view.signature;
    cy.batch(() => {
      cy.elements().remove();
      cy.add(view.elements);
      // Dragging on a box moves the view (boxes are locked unless moved on purpose: Alt-drag, Show › Move boxes).
      // Every box, containers included, must be pannable for the drag to pass through to the view.
      boxesMovable(moveBoxes);
    });
    runLayout(anchor);
  }
  highlight(selectedId, inspectedId); // also refreshes the side panels
  applyStack();
  applyMarks();
  applyFarTitles();
  updateStatus();
}

/** A node on screen and where it is drawn, so a re-layout can put it back in the same spot. */
interface Anchor {
  id: string | null;
  rendered: { x: number; y: number };
  zoom: number;
  pan: { x: number; y: number };
}

function captureAnchor(): Anchor | null {
  if (cy.elements().empty()) return null;
  const zoom = cy.zoom();
  const pan = { ...cy.pan() };
  // Prefer the selection; otherwise the leaf node closest to the middle of the screen.
  let id: string | null = selectedId && cy.getElementById(selectedId).nonempty() ? selectedId : null;
  if (!id) {
    const cx = cy.width() / 2;
    const cyy = cy.height() / 2;
    let best = Infinity;
    cy.nodes().filter((n) => !n.isParent()).forEach((n) => {
      const p = n.renderedPosition();
      const d = (p.x - cx) ** 2 + (p.y - cyy) ** 2;
      if (d < best) { best = d; id = n.id(); }
    });
  }
  return id
    ? { id, rendered: { ...cy.getElementById(id).renderedPosition() }, zoom, pan }
    : { id: null, rendered: { x: 0, y: 0 }, zoom, pan };
}

function restoreAnchor(a: Anchor) {
  cy.zoom(a.zoom);
  const node = a.id ? cy.getElementById(a.id) : cy.collection();
  if (node.empty()) {
    cy.pan(a.pan);
    return;
  }
  const p = node.position();
  cy.pan({ x: a.rendered.x - p.x * a.zoom, y: a.rendered.y - p.y * a.zoom });
}

function runLayout(anchor: Anchor | null = null) {
  const done = () => {
    if (anchor) restoreAnchor(anchor);
    else fitReadable();
  };
  if (cy.nodes().length > LAYOUT_LIMIT) {
    cy.layout({ name: 'grid', fit: false, padding: 30 } as LayoutOptions).run();
    done();
    return;
  }
  // ELK lays out asynchronously; a newer layout supersedes this one (flowLayout then resolves false).
  const started = performance.now();
  flowLayout(cy)
    .then((applied) => {
      if (!applied) return;
      done();
      applyStack(); // stack links are drawn after the routes, between the new positions
      reportRendering();
      const ms = Math.round(performance.now() - started);
      // Slow layouts go to the host's log, to see where big maps spend their time.
      if (ms > SLOW_LAYOUT_MS && host.kind !== 'browser') {
        host.send({ type: 'log', level: 'info', text: `layout: ${cy.nodes().length} boxes, ${cy.edges().length} lines in ${ms} ms` });
      }
    })
    .catch((e: unknown) => {
      console.error('ReviewMap layout failed', e);
      host.send({ type: 'log', text: `Layout failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}` });
    });
}

let renderingReported = false;
/** A layout slower than this is reported to the host's log. */
const SLOW_LAYOUT_MS = 500;

/** Once per page: how the map is drawn, to the host's log, for telling rendering apart from layout problems. */
function reportRendering() {
  if (renderingReported || host.kind === 'browser') return;
  renderingReported = true;
  const canvases = [...document.querySelectorAll<HTMLCanvasElement>('#graph canvas')].map((c) => `${c.width}x${c.height}/${c.clientWidth}x${c.clientHeight}`);
  const routed = cy.edges().filter((e) => e.style('curve-style') === 'round-segments').length;
  host.send({
    type: 'log',
    level: 'info',
    text: `rendering: devicePixelRatio=${devicePixelRatio} window=${innerWidth}x${innerHeight} canvas(px/css)=${canvases.join(',')} ` +
      `zoom=${cy.zoom().toFixed(2)} edges=${cy.edges().length} routed=${routed} ua=${navigator.userAgent}`,
  });
}

function applyTheme() {
  const t: Theme = settings.theme === 'ide' ? ideTheme : { dark: settings.theme === 'dark' };
  theme = t;
  const p = palette(t, settings.changeColors);
  const root = document.documentElement.style;
  const vars: Record<string, string> = {
    bg: p.bg, fg: p.fg, muted: p.muted, border: p.containerBorder, panel: p.container,
    accent: p.accent, added: p.added, modified: p.modified, removed: p.removed, up: p.up, down: p.down, entry: p.entry, stack: p.stack,
  };
  for (const [k, v] of Object.entries(vars)) root.setProperty(`--${k}`, v);
  document.documentElement.classList.toggle('dark', t.dark);
  cy.style(stylesheet(t, edgeMode, settings.changeColors, state.textScale));
}

// ---------------------------------------------------------------- selection

/** Selects `id` on the map and shows `inspect` (default: the same node) in the inspector. */
function highlight(id: string | null, inspect: string | null = id) {
  selectedId = id;
  inspectedId = inspect;
  reapplyHighlight();
  renderInspector();
  document.querySelectorAll('#side .item.active').forEach((e) => e.classList.remove('active'));
  const active = inspect ?? id;
  if (active) document.querySelectorAll(`#side .item[data-id="${CSS.escape(active)}"]`).forEach((e) => e.classList.add('active'));
}

function reapplyHighlight() {
  cy.elements().removeClass('faded hl');
  // A traced path stays lit over the selection until it is cleared.
  if (pathMethods) return applyPath();
  if (!selectedId) return;
  const node = cy.getElementById(selectedId);
  if (node.empty()) return;
  const core = node.union(node.descendants());
  // In review, trace the whole chain up and down the stack; otherwise just one hop.
  const related = state.review
    ? core.union(core.predecessors()).union(core.successors())
    : core.union(core.closedNeighborhood());
  const keep = related.union(related.ancestors());
  cy.elements().not(keep).not(':parent').addClass('faded');
  related.edges().addClass('hl');
}

function centerOn(id: string, onlyIfHidden = false) {
  const node = cy.getElementById(id);
  if (node.empty()) return;
  if (onlyIfHidden) {
    const bb = node.renderedBoundingBox();
    if (bb.x1 >= 0 && bb.y1 >= 0 && bb.x2 <= cy.width() && bb.y2 <= cy.height()) return;
  }
  cy.animate({ center: { eles: node } }, { duration: 200 });
}

function navigate(n: GraphNode | undefined) {
  if (n?.fileUrl) openAt(n.fileUrl, n.offset ?? 0);
}

function openAt(fileUrl: string, offset: number, note?: string) {
  if (host.kind === 'browser') {
    $('status').textContent = `Would open ${fileUrl} at offset ${offset}${note ? ` · ${note}` : ''}`;
    return;
  }
  host.send({ type: 'navigate', fileUrl, offset });
  if (note) updateStatus(note);
}

// ---------------------------------------------------------------- lines

/** The line last clicked, and which of its call sites was opened, so the next click opens the next one. */
let lineClick: { id: string; index: number } | null = null;

function lineLabel(e: EdgeSingular): string {
  const name = (n: NodeSingular) => n.data('label') ?? n.id().replace(/^\w+:/, '');
  return `${name(e.source())} → ${name(e.target())}`;
}

/**
 * A click on a line selects it (its two ends stay lit, the rest fades) and opens the code where the
 * call is made. Clicking it again opens the next call site, for a line that stands for several calls.
 */
function openLine(e: EdgeSingular) {
  highlight(null);
  const keep = e.union(e.connectedNodes());
  cy.elements().not(keep.union(keep.ancestors())).not(':parent').addClass('faded');
  e.addClass('hl');

  const sites = (e.data('sites') as CallSite[] | undefined) ?? [];
  if (!sites.length) {
    // Inheritance has no call site: open the subclass, where the relation is declared.
    navigate(index?.nodes.get(e.source().id()));
    return;
  }
  const index_ = lineClick?.id === e.id() ? (lineClick.index + 1) % sites.length : 0;
  lineClick = { id: e.id(), index: index_ };
  const site = sites[index_];
  const more = sites.length > 1 ? ` · call ${index_ + 1} of ${sites.length}, click the line again for the next` : '';
  openAt(site.fileUrl, site.offset, `${lineLabel(e)}${more}`);
}

function focusFromEditor(nodeId: string) {
  if (!index || !$<HTMLInputElement>('follow').checked) return;
  const rep = index.repAt(drawLevel(index, state), nodeId);
  if (!rep) return;
  if (cy.getElementById(rep).empty() && !state.review && state.level !== 'packages') {
    const container = state.level === 'classes' ? index.packageOf(nodeId) : index.classOf(nodeId);
    if (!container) return;
    state.scope = new Set([container]);
    render();
  }
  cy.$('.caret').removeClass('caret');
  const node = cy.getElementById(rep);
  if (node.empty()) return;
  node.addClass('caret');
  centerOn(rep, true);
}

// ---------------------------------------------------------------- navigation between levels

function setLevel(level: Level) {
  if (!index || level === state.level) return;
  if (!state.review) state.scope.clear();
  state.level = level;
  if (selectedId) selectedId = index.repAt(drawLevel(index, state), selectedId) ?? null;
  render();
}

function drillIn() {
  if (!index || state.level === 'methods') return;
  const ids = cy.$('node:selected').map((n) => n.id());
  if (!ids.length && selectedId) ids.push(selectedId);
  if (state.review) {
    // Review ignores scope: just look one level closer, keeping the selection.
    state.level = state.level === 'packages' ? 'classes' : 'methods';
    render();
    if (selectedId) centerOn(selectedId);
    return;
  }
  if (!ids.length) return;
  const scope = new Set<string>();
  if (state.level === 'packages') {
    ids.forEach((id) => { const p = index!.packageOf(id); if (p) scope.add(p); });
    state.level = 'classes';
  } else {
    for (const id of ids) {
      const n = index.nodes.get(id);
      if (n?.kind === 'package') index.children.get(id)?.forEach((c) => scope.add(c.id));
      else { const c = index.classOf(id); if (c) scope.add(c); }
    }
    state.level = 'methods';
  }
  state.scope = scope;
  selectedId = null;
  render();
}

function goUp() {
  if (!index || state.level === 'packages') return;
  const next: Level = state.level === 'methods' ? 'classes' : 'packages';
  if (!state.review) {
    const scope = new Set<string>();
    if (next === 'classes') state.scope.forEach((c) => { const p = index!.packageOf(c); if (p) scope.add(p); });
    state.scope = scope;
  }
  state.level = next;
  if (selectedId) selectedId = index.repAt(drawLevel(index, state), selectedId) ?? null;
  render();
}

// ---------------------------------------------------------------- changes panel

/** A changed method with at least this many dependents is flagged as risky in the Changes panel. */
const RISKY_DEPENDENTS = 5;

function renderChanges() {
  const panel = $('changes');
  if (!index || !index.hasChanges) {
    panel.hidden = true;
    updateSide();
    return;
  }
  const ix = index;
  panel.hidden = false;

  const changedClasses = new Map<string, GraphNode[]>(); // class id → changed methods
  for (const n of ix.graph.nodes) {
    if (!n.diff) continue;
    if (n.kind === 'method' && n.parent) {
      if (!changedClasses.has(n.parent)) changedClasses.set(n.parent, []);
      changedClasses.get(n.parent)!.push(n);
    } else if (CLASS_KINDS.has(n.kind) && !changedClasses.has(n.id)) {
      changedClasses.set(n.id, []);
    }
  }
  const counts = { added: 0, modified: 0, removed: 0 };
  ix.graph.nodes.forEach((n) => { if (n.diff && n.kind === 'method') counts[n.diff]++; });
  const { up, down } = ix.impact(Infinity);

  const byPackage = new Map<string, string[]>();
  for (const c of changedClasses.keys()) {
    const p = ix.nodes.get(c)?.parent ?? '';
    if (!byPackage.has(p)) byPackage.set(p, []);
    byPackage.get(p)!.push(c);
  }

  let html = `<h3>Changes</h3>
    <p class="summary">${counts.added} added · ${counts.modified} modified · ${counts.removed} removed methods<br>
    Affects <span class="up">↑ ${up.size} callers</span> · <span class="down">↓ ${down.size} callees</span></p>`;
  for (const p of [...byPackage.keys()].sort()) {
    html += `<div class="pkg">${esc(ix.nodes.get(p)?.name ?? '(default)')}</div>`;
    for (const c of byPackage.get(p)!.sort()) {
      const cls = ix.nodes.get(c)!;
      html += `<div class="item cls" data-id="${esc(c)}">${badge(cls.diff)}${esc(cls.name)}</div>`;
      // Riskiest first: the more code depends on a change, the more a mistake in it can break.
      const methods = [...changedClasses.get(c)!].sort((a, b) => ix.dependents(b.id) - ix.dependents(a.id));
      for (const m of methods) {
        const callers = ix.dependents(m.id);
        const callees = ix.reach([m.id], ix.callees, Infinity).size;
        const risky = callers >= RISKY_DEPENDENTS ? ' risky' : '';
        html += `<div class="item fn${risky}" data-id="${esc(m.id)}" title="${callers} methods depend on it (callers at any depth) · double-click to open">${badge(m.diff)}${esc(m.name)}()
          <span class="impact"><span class="up">↑${callers}</span> <span class="down">↓${callees}</span></span></div>`;
      }
    }
  }
  html += testsSection();
  panel.innerHTML = html;
  updateSide();
}

// ---------------------------------------------------------------- inspector panel

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
}
function badge(d?: string): string {
  return d ? `<b class="badge ${d}">${d[0].toUpperCase()}</b>` : '<b class="badge"></b>';
}

/** "save(Owner)" — parameter types shortened, so overloads stay distinguishable. */
function methodLabel(m: GraphNode): string {
  const open = m.id.indexOf('(');
  const params = open < 0 ? '' : m.id.slice(open + 1, -1).split(',').filter(Boolean).map((p) => p.split('.').pop()).join(', ');
  return `${m.name}(${params})`;
}

/** A clickable reference; methods in another class are prefixed with that class. */
function ref(id: string, fromClass?: string): string {
  const n = index?.nodes.get(id);
  if (!n) return '';
  let text = n.kind === 'method' ? methodLabel(n) : n.name;
  if (n.kind === 'method' && n.parent && n.parent !== fromClass) text = `${index!.nodes.get(n.parent)?.name ?? ''}.${text}`;
  return `<a class="ref${index!.isEntry(id) ? ' entry' : ''}" data-id="${esc(id)}" title="Click to show, double-click to open">${esc(text)}</a>`;
}

const annotationText = (n: GraphNode) => (n.annotations ?? []).map((a) => `@${a}`).join(' ');

function methodBlock(ix: GraphIndex, m: GraphNode): string {
  const byName = (a: string, b: string) => (ix.nodes.get(a)?.name ?? '').localeCompare(ix.nodes.get(b)?.name ?? '');
  const calls = [...(ix.callees.get(m.id) ?? [])].sort(byName);
  const callers = [...(ix.callers.get(m.id) ?? [])].sort(byName);
  const list = (ids: string[]) => (ids.length ? ids.map((id) => ref(id, m.parent)).join('') : '<span class="none">none in this project</span>');
  const tags = [ix.isEntry(m.id) ? '<span class="tag entry">entry</span>' : '', m.annotations?.length ? `<span class="ann">${esc(annotationText(m))}</span>` : ''].join('');
  return `<div class="method">
    <div class="item fn" data-id="${esc(m.id)}" title="Click to show, double-click to open">${badge(m.diff)}<span class="name">${esc(methodLabel(m))}</span>${tags}
      <span class="impact"><span class="up">↑${callers.length}</span> <span class="down">↓${calls.length}</span></span></div>
    <div class="rel"><span class="lbl up">↑ called by</span>${list(callers)}</div>
    <div class="rel"><span class="lbl down">↓ calls</span>${list(calls)}</div>
    ${fieldUse(ix, m.id)}
  </div>`;
}

function renderInspector() {
  const panel = $('inspector');
  const n = index && inspectedId ? index.nodes.get(inspectedId) : undefined;
  if (!index || !n) {
    panel.hidden = true;
    updateSide();
    return;
  }
  const ix = index;
  const parent = n.parent ? ix.nodes.get(n.parent) : undefined;
  let html = `<div class="head"><span class="kind">${n.kind}</span>
    <h3>${badge(n.diff)}${esc(n.kind === 'method' ? methodLabel(n) : n.name)}</h3>
    <button data-act="close" title="Close (Esc)">✕</button></div>`;
  const meta = [
    parent ? `in ${ref(parent.id)}` : '',
    n.annotations?.length ? `<span class="ann">${esc(annotationText(n))}</span>` : '',
    n.fileUrl ? `<a data-act="open" data-id="${esc(n.id)}">Open source</a>` : '',
  ].filter(Boolean);
  if (meta.length) html += `<p class="meta">${meta.join(' · ')}</p>`;
  if (n.diff === 'removed' && !n.fileUrl) {
    html += '<p class="note removed">Removed since the base revision: it is no longer in the code.</p>';
  }
  if (ix.isUnused(n.id)) {
    html += '<p class="note unused">Unused: nothing in this project calls it, and it is not an entry point or an override. A candidate for deletion.</p>';
  }
  if (ix.isEntry(n.id)) {
    html += `<p class="note">Entry point: nothing in this project calls it, so the framework or runtime most likely does${
      n.annotations?.length ? ` (${esc(annotationText(n))})` : ''}.</p>`;
  }

  if (n.kind === 'method') {
    html += methodBlock(ix, n);
    html += diffSection(n);
    html += commentSection(n);
  } else if (CLASS_KINDS.has(n.kind)) {
    const rel = (kind: string, outgoing: boolean) =>
      ix.graph.edges.filter((e) => e.kind === kind && (outgoing ? e.source : e.target) === n.id).map((e) => ref(outgoing ? e.target : e.source));
    const lines: [string, string[]][] = [
      ['extends', rel('extends', true)], ['implements', rel('implements', true)],
      ['extended by', rel('extends', false)], ['implemented by', rel('implements', false)],
    ];
    // Uses, by class: what this class's code names, and which classes name it (whether or not Show › Uses is on).
    const ownedBy = (id: string) => ix.classOf(id);
    const usesOut = new Set<string>();
    const usedBy = new Set<string>();
    for (const e of ix.graph.edges) {
      if (e.kind !== 'uses') continue;
      const s = ownedBy(e.source);
      if (s === n.id && e.target !== n.id) usesOut.add(e.target);
      else if (e.target === n.id && s && s !== n.id) usedBy.add(s);
    }
    const capped = (ids: Set<string>) => {
      const list = [...ids].sort((a, b) => (ix.nodes.get(a)?.name ?? '').localeCompare(ix.nodes.get(b)?.name ?? ''));
      return list.slice(0, 12).map((id) => ref(id)).concat(list.length > 12 ? [`<span class="none">+${list.length - 12} more</span>`] : []);
    };
    lines.push(['uses', capped(usesOut)], ['used by', capped(usedBy)]);
    for (const [label, refs] of lines) if (refs.length) html += `<div class="rel"><span class="lbl">${label}</span>${refs.join('')}</div>`;
    const methods = (ix.children.get(n.id) ?? []).filter((c) => c.kind === 'method');
    html += `<div class="sec">Methods (${methods.length})
      ${methods.length ? `<button data-act="map" data-id="${esc(n.id)}" title="Show these methods and their neighbours on the map">Show on map</button>` : ''}</div>`;
    html += methods.length ? methods.map((m) => methodBlock(ix, m)).join('') : '<p class="meta">No methods.</p>';
  } else if (n.kind === 'field') {
    const by = (kind: string) => ix.graph.edges.filter((e) => e.kind === kind && e.target === n.id).map((e) => ref(e.source, n.parent));
    const none = '<span class="none">nothing in this project</span>';
    html += `<div class="rel"><span class="lbl">read by</span>${by('reads').join('') || none}</div>`;
    html += `<div class="rel"><span class="lbl">written by</span>${by('writes').join('') || none}</div>`;
  } else if (n.kind === 'package') {
    const classes = (ix.children.get(n.id) ?? []).filter((c) => CLASS_KINDS.has(c.kind)).sort((a, b) => a.name.localeCompare(b.name));
    html += `<div class="sec">Classes (${classes.length})</div>`;
    for (const c of classes) {
      const count = (ix.children.get(c.id) ?? []).filter((m) => m.kind === 'method').length;
      html += `<div class="item cls" data-id="${esc(c.id)}">${badge(c.diff)}${esc(c.name)}
        ${ix.isEntry(c.id) ? '<span class="tag entry">entry</span>' : ''}<span class="impact">${count} methods</span></div>`;
    }
  }
  html += '<p class="foot">Calls into libraries and the JDK are not shown.</p>';
  panel.innerHTML = html;
  panel.hidden = false;
  updateSide();
}

/** The side panel can be put away with the Panel button, e.g. in a narrow tool window. */
let sideClosed = (() => {
  try { return localStorage.getItem('codemap.side') === 'closed'; } catch { return false; }
})();

/** Shows the side bar when either panel has content; the map canvas must be resized when it toggles. */
function updateSide() {
  const side = $('side');
  const empty = $('inspector').hidden && $('changes').hidden && $('stack').hidden;
  const hide = empty || sideClosed;
  $('side-toggle').classList.toggle('active', !sideClosed);
  $('splitter').hidden = hide;
  if (side.hidden !== hide) {
    side.hidden = hide;
    cy.resize();
  }
}

// Dragging the divider resizes the side panel: its width beside the map, its height under it (narrow windows).
{
  const side = $('side');
  const splitter = $('splitter');
  const narrow = () => matchMedia('(max-width: 720px)').matches;
  /** The map always keeps at least this much room, however wide the panel was dragged in a bigger window. */
  const MIN_MAP = 320;
  const apply = (size: number | null) => {
    const room = narrow() ? innerHeight - MIN_MAP / 2 : innerWidth - MIN_MAP;
    const fit = size ? Math.max(180, Math.min(size, room)) : null;
    side.style.width = fit && !narrow() ? `${fit}px` : '';
    side.style.height = fit && narrow() ? `${fit}px` : '';
    side.style.maxHeight = fit && narrow() ? 'none' : '';
  };
  const saved = () => { try { return Number(localStorage.getItem(narrow() ? 'codemap.sideHeight' : 'codemap.sideWidth')) || null; } catch { return null; } };
  apply(saved());
  window.addEventListener('resize', () => { apply(saved()); cy.resize(); });
  splitter.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add('dragging');
    const body = $('body').getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      const size = narrow() ? body.bottom - ev.clientY : body.right - ev.clientX;
      const max = narrow() ? body.height - MIN_MAP / 2 : body.width - MIN_MAP;
      apply(Math.round(Math.max(180, Math.min(size, max))));
      cy.resize();
    };
    const up = () => {
      splitter.classList.remove('dragging');
      splitter.removeEventListener('pointermove', move);
      const size = narrow() ? side.offsetHeight : side.offsetWidth;
      try { localStorage.setItem(narrow() ? 'codemap.sideHeight' : 'codemap.sideWidth', String(size)); } catch { /* storage may be unavailable */ }
    };
    splitter.addEventListener('pointermove', move);
    splitter.addEventListener('pointerup', up, { once: true });
  });
}

$('side-toggle').addEventListener('click', () => {
  sideClosed = !sideClosed;
  try { localStorage.setItem('codemap.side', sideClosed ? 'closed' : 'open'); } catch { /* storage may be unavailable */ }
  updateSide();
});

/** Below this zoom, box names and lines are too small to read. */
const READABLE_ZOOM = 0.6;

/**
 * Fits the map, unless that would shrink it past reading (a big map in a narrow tool window):
 * then it stays readable and starts at the changes under review, or at the top of the map.
 * The Fit button still fits everything.
 */
function fitReadable() {
  cy.fit(undefined, 30);
  if (cy.zoom() >= READABLE_ZOOM) return;
  const changed = cy.nodes('.added, .modified, .removed, .role-changed').filter((n) => !n.isParent());
  const bb = (changed.nonempty() ? changed : cy.elements()).boundingBox();
  cy.zoom(READABLE_ZOOM);
  const z = cy.zoom();
  const x = bb.w * z < cy.width() ? (bb.x1 + bb.x2) / 2 : bb.x1 + cy.width() / 2 / z - 30 / z;
  cy.pan({ x: cy.width() / 2 - x * z, y: 30 - bb.y1 * z });
}

/** Inspects `id` and shows it on the map, widening the drill-down scope if it is not visible. */
function reveal(id: string) {
  if (!index) return;
  let rep = index.repAt(drawLevel(index, state), id) ?? id;
  if (cy.getElementById(rep).empty() && !state.review && state.level !== 'packages') {
    const container = state.level === 'classes' ? index.packageOf(id) : index.classOf(id);
    if (container) {
      state.scope = new Set([container]);
      render();
      rep = index.repAt(drawLevel(index, state), id) ?? id;
    }
  }
  highlight(cy.getElementById(rep).empty() ? null : rep, id);
  if (selectedId) centerOn(selectedId, true);
}

$('side').addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (!index) return;
  const act = target.closest<HTMLElement>('[data-act]');
  if (act?.dataset.act === 'close') return highlight(null);
  if (act?.dataset.act === 'open') return navigate(index.nodes.get(act.dataset.id!));
  if (act?.dataset.act === 'map') {
    const id = act.dataset.id!;
    state.review = false;
    state.level = 'methods';
    state.scope = new Set([id]);
    selectedId = id;
    render();
    return;
  }
  const el = target.closest<HTMLElement>('.ref, .item');
  if (!el?.dataset.id) return;
  // Items in the Changes panel switch to review; everything else just navigates the map.
  if (el.closest('#changes') && !state.review) {
    state.review = true;
    render();
  }
  reveal(el.dataset.id);
});
$('side').addEventListener('dblclick', (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('.ref, .item');
  // A stack frame opens at the line it is paused on, not at the start of the method.
  const frame = el?.dataset.frame !== undefined ? debugStack?.frames[Number(el.dataset.frame)] : undefined;
  if (frame?.fileUrl && host.kind !== 'browser') return host.send({ type: 'navigate', fileUrl: frame.fileUrl, offset: frame.offset ?? 0 });
  if (el?.dataset.id && index) navigate(index.nodes.get(el.dataset.id));
});

// ---------------------------------------------------------------- toolbar, status, input

function syncControls() {
  document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) =>
    b.classList.toggle('active', b.dataset.level === state.level));
  $<HTMLInputElement>('review').checked = state.review;
  $<HTMLInputElement>('review').disabled = !index?.hasChanges && !state.review;
  $<HTMLSelectElement>('depth').disabled = !state.review;
  $<HTMLInputElement>('show-methods').checked = state.showMethods;
  $<HTMLInputElement>('show-methods').disabled = state.level !== 'classes';
  $<HTMLSelectElement>('edges').value = edgeMode;
  const compareSelect = $<HTMLSelectElement>('compare');
  compareSelect.value = comparison?.mode ?? 'off';
  compareSelect.disabled = host.kind === 'browser';
  compareSelect.title = host.kind === 'browser' ? 'Comparing needs the IDE' : compareSelect.title;
  $<HTMLButtonElement>('drill').disabled = state.level === 'methods';
  $<HTMLButtonElement>('up').disabled = state.level === 'packages';

  const scope = $('scope');
  if (!state.review && state.scope.size && index) {
    const names = [...state.scope].map((id) => index!.nodes.get(id)?.name ?? id);
    const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : '');
    scope.innerHTML = `<span>in ${shown}</span><button id="clear-scope" title="Show everything at this level">✕</button>`;
    $('clear-scope').onclick = () => { state.scope.clear(); render(); };
  } else scope.innerHTML = '';
}

function updateStatus(extra?: string) {
  const nodes = cy.nodes().filter((n) => !n.isParent()).length;
  const time = generatedAt ? new Date(generatedAt).toLocaleTimeString() : '–';
  $('status').textContent = extra ?? `${nodes} nodes · ${cy.edges().length} edges · updated ${time}${comparisonText()}`;
}

document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) =>
  b.addEventListener('click', () => setLevel(b.dataset.level as Level)));
$('review').addEventListener('change', (e) => { state.review = (e.target as HTMLInputElement).checked; render(); });
$('show-methods').addEventListener('change', (e) => { state.showMethods = (e.target as HTMLInputElement).checked; render(); });
$('show-fields').addEventListener('change', (e) => { state.showFields = (e.target as HTMLInputElement).checked; render(); });
$('show-uses').addEventListener('change', (e) => {
  state.showUses = (e.target as HTMLInputElement).checked;
  $('legend-uses').hidden = $('legend-uses-text').hidden = !state.showUses;
  render(true);
});
$('compare').addEventListener('change', (e) => {
  host.send({ type: 'compare', mode: (e.target as HTMLSelectElement).value as CompareMode });
  $('status').textContent = 'Comparing…';
});
$('edges').addEventListener('change', (e) => {
  changeSettings({ ...settings, lines: (e.target as HTMLSelectElement).value as EdgeMode });
});
$('depth').addEventListener('change', (e) => {
  const v = (e.target as HTMLSelectElement).value;
  state.depth = v === 'all' ? Infinity : Number(v);
  render();
});
$('drill').addEventListener('click', drillIn);
$('up').addEventListener('click', goUp);
$('fit').addEventListener('click', () => cy.fit(undefined, 30));
$('relayout').addEventListener('click', () => render(true));
$('refresh').addEventListener('click', () => host.send({ type: 'refresh' }));

// ---------------------------------------------------------------- go to symbol

const search = $<HTMLInputElement>('search');
const results = $('goto');
let matches: Match[] = [];
let matchIndex = 0;

function renderMatches() {
  results.hidden = !matches.length;
  results.innerHTML = matches.map((m, i) => `<div class="hit${i === matchIndex ? ' active' : ''}" data-i="${i}">
    <span class="k ${m.node.kind}">${m.node.kind[0].toUpperCase()}</span>${esc(m.node.kind === 'method' ? `${m.node.name}()` : m.node.name)}
    <span class="ctx">${esc(m.context)}</span></div>`).join('');
  results.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
}

function closeSearch() {
  matches = [];
  renderMatches();
}

/** Jumps to a symbol: shown on the map (its scope widened if needed) and inspected. */
function goTo(m: Match) {
  search.value = '';
  closeSearch();
  search.blur();
  const id = m.node.id;
  if (!index) return;
  // In review, a symbol outside the impact set is added to the view rather than leaving review.
  if (state.review && cy.getElementById(index.repAt(drawLevel(index, state), id) ?? id).empty()) {
    state.pinned.add(id);
    render();
  }
  reveal(id);
}

search.addEventListener('input', () => {
  matches = index ? findSymbols(index, search.value) : [];
  matchIndex = 0;
  renderMatches();
});
search.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (matches.length) matchIndex = (matchIndex + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length;
    renderMatches();
  } else if (e.key === 'Enter' && matches[matchIndex]) goTo(matches[matchIndex]);
  else if (e.key === 'Escape') { search.value = ''; closeSearch(); search.blur(); }
});
search.addEventListener('blur', () => setTimeout(closeSearch, 150)); // after a click on a result
results.addEventListener('mousedown', (e) => {
  const hit = (e.target as HTMLElement).closest<HTMLElement>('.hit');
  if (hit) { e.preventDefault(); goTo(matches[Number(hit.dataset.i)]); }
});

// ---------------------------------------------------------------- keyboard

/** The last arrow-key step, so Left/Right can try the other callers or callees of the same method. */
let step: { from: string; options: string[]; i: number } | null = null;

/** ↑ goes to a caller, ↓ to a callee; ← and → switch between the alternatives of that step. */
function walk(key: string) {
  if (!index) return;
  const current = inspectedId ?? selectedId;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    if (!step || !step.options.length) return;
    step.i = (step.i + (key === 'ArrowRight' ? 1 : step.options.length - 1)) % step.options.length;
  } else {
    if (!current) return;
    const methods = index.methodsIn(current);
    const next = new Set<string>();
    for (const m of methods) for (const n of (key === 'ArrowUp' ? index.callers : index.callees).get(m) ?? []) next.add(n);
    const options = [...next].sort((a, b) => (index!.nodes.get(a)?.name ?? '').localeCompare(index!.nodes.get(b)?.name ?? ''));
    if (!options.length) {
      updateStatus(key === 'ArrowUp' ? 'Nothing in this project calls it.' : 'It calls nothing in this project.');
      return;
    }
    step = { from: current, options, i: 0 };
  }
  const target = step.options[step.i];
  if (cy.getElementById(index.repAt(drawLevel(index, state), target) ?? target).empty()) {
    state.pinned.add(target);
    render();
  }
  reveal(target);
  const n = index.nodes.get(target);
  if (step.options.length > 1) updateStatus(`${n?.name}() · ${step.i + 1} of ${step.options.length}, ← → for the others`);
}

document.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
  if (document.getElementById('settings-dialog')) return;
  const action = actionFor(settings, e);
  if (!action) return;
  e.preventDefault();
  runAction(action);
});

/** What each shortcut does (Settings › Keyboard binds keys to these). */
function runAction(action: ActionId) {
  const inspected = inspectedId ? index?.nodes.get(inspectedId) : undefined;
  switch (action) {
    case 'caller': walk('ArrowUp'); break;
    case 'callee': walk('ArrowDown'); break;
    case 'prevAlt': walk('ArrowLeft'); break;
    case 'nextAlt': walk('ArrowRight'); break;
    // Opens a method's code; on a class or package it drills in.
    case 'open': if (inspected?.kind === 'method') navigate(inspected); else drillIn(); break;
    case 'up': goUp(); break;
    case 'clear': cy.$(':selected').unselect(); clearPath(); highlight(null); break;
    case 'goto': search.focus(); break;
    case 'fit': cy.fit(undefined, 30); break;
    case 'undo': undoMove(); break;
    case 'relayout': render(true); break;
    case 'panel': $('side-toggle').click(); break;
    case 'review': {
      const box = $<HTMLInputElement>('review');
      if (!box.disabled) { box.checked = !box.checked; box.dispatchEvent(new Event('change')); }
      break;
    }
    case 'settings': openSettings(); break;
  }
}

// ---------------------------------------------------------------- expanding the view, paths

/** Adds the callers (or callees) of `id` to the view, one level. */
function expand(id: string, up: boolean) {
  if (!index) return;
  const added: string[] = [];
  for (const m of index.methodsIn(id)) {
    for (const n of (up ? index.callers : index.callees).get(m) ?? []) if (!state.pinned.has(n)) { state.pinned.add(n); added.push(n); }
  }
  if (!added.length) {
    updateStatus(up ? 'Nothing in this project calls it.' : 'It calls nothing in this project.');
    return;
  }
  render(false, true);
  highlight(selectedId, inspectedId);
  updateStatus(`Added ${added.length} ${up ? 'caller' : 'callee'}${added.length === 1 ? '' : 's'} · right-click › Clear added boxes to undo`);
}

/** Tracing paths: the first end, while waiting for the user to click the second. */
let pathFrom: string | null = null;
/** The methods on the traced paths, kept lit until Esc or a click on the background. */
let pathMethods: Set<string> | null = null;

/** The ends of a traced path (or the entry point of a flow), outlined in gold. */
let pathEnds: string[] = [];

function startPath(id: string) {
  clearPath();
  pathFrom = id;
  pathEnds = [id];
  if (index) cy.getElementById(index.repAt(drawLevel(index, state), id) ?? id).addClass('path-end');
  showBanner(`Tracing call paths with <b>${esc(index?.nodes.get(id)?.name ?? id)}</b>: now click the other box, one it calls or one that calls it. Esc cancels.`);
}

/**
 * Lights the call paths between the two boxes, whichever way they run: down the stack (the first box
 * calls the second, through any chain) or up it (the second calls the first). Both when they call each other.
 */
function finishPath(to: string) {
  if (!index || !pathFrom) return;
  const from = pathFrom;
  pathFrom = null;
  hideBanner();
  const down = index.paths(from, to);
  const up = index.paths(to, from);
  const name = (id: string) => `<b>${esc(index!.nodes.get(id)?.name ?? id)}</b>`;
  if (!down.size && !up.size) {
    cy.nodes().removeClass('path-end');
    pathEnds = [];
    showNotice(`Neither calls the other in this project: no call path between ${index.nodes.get(from)?.name} and ${index.nodes.get(to)?.name}.`);
    return;
  }
  const on = new Set([...down, ...up]);
  on.forEach((m) => state.pinned.add(m));
  pathMethods = on;
  pathEnds = [from, to];
  render(false, true);
  applyPath();
  const how = down.size && up.size ? `${name(from)} and ${name(to)} call each other`
    : down.size ? `${name(from)} calls ${name(to)} (down the stack)`
    : `${name(from)} is called by ${name(to)} (up the stack)`;
  showBanner(`${how}: <b>${on.size}</b> methods on the paths. Esc or a click on the background clears it.`);
}

function applyPath() {
  if (!pathMethods || !index) return;
  const level = drawLevel(index, state);
  const reps = new Set([...pathMethods].map((m) => index!.repAt(level, m)).filter(Boolean) as string[]);
  const nodes = cy.nodes().filter((n) => reps.has(n.id()));
  const edges = cy.edges().filter((e) => e.data('kind') === 'calls' && reps.has(e.source().id()) && reps.has(e.target().id()));
  const keep = nodes.union(edges);
  cy.elements().not(keep.union(nodes.ancestors())).not(':parent').addClass('faded');
  nodes.addClass('on-path');
  edges.addClass('on-path');
  for (const end of pathEnds) cy.getElementById(index.repAt(level, end) ?? end).addClass('path-end');
}

function clearPath() {
  const had = pathFrom || pathMethods;
  pathFrom = null;
  pathMethods = null;
  pathEnds = [];
  if (!had) return;
  hideBanner();
  cy.elements().removeClass('faded hl on-path path-end');
}

/** A message over the map for a step the user has to finish or can undo, such as a traced path. */
function showBanner(html: string) {
  const b = $('banner');
  b.innerHTML = html;
  b.hidden = false;
}
function hideBanner() {
  $('banner').hidden = true;
}

// ---------------------------------------------------------------- context menu

function nodeMenu(id: string, x: number, y: number): MenuEntry[] {
  const n = index?.nodes.get(id);
  if (!n) return [];
  const isMethod = n.kind === 'method';
  const isClass = CLASS_KINDS.has(n.kind);
  const inCode = !!n.fileUrl; // a removed method has no code left to act on
  const can = (a: 'rename' | 'safeDelete') => !!caps.refactor?.includes(a) && inCode;
  const refactor = (action: 'rename' | 'safeDelete', name?: string) => host.send({ type: 'refactor', action, nodeId: id, name });
  const entries: MenuEntry[] = [
    { label: 'Open code', hint: 'Enter', disabled: !inCode, run: () => navigate(n) },
    ...(caps.diff && n.diff && comparison?.mode !== 'off' ? [{ label: 'Show diff', run: () => showDiff(id) } as MenuEntry] : []),
    'separator',
    { label: 'Show callers', hint: '↑', disabled: n.kind === 'package', run: () => expand(id, true) },
    { label: 'Show callees', hint: '↓', disabled: n.kind === 'package', run: () => expand(id, false) },
    { label: 'Show what it runs', hint: '3 calls deep', disabled: n.kind === 'package', run: () => showFlow(id) },
    { label: 'Trace paths with…', hint: 'then click a box', run: () => startPath(id) },
    { label: 'Clear added boxes', disabled: !state.pinned.size, run: () => { state.pinned.clear(); clearPath(); render(false, true); } },
  ];
  if (caps.refactor?.length && (isMethod || isClass)) {
    entries.push('separator');
    if (can('rename')) {
      entries.push({
        label: 'Rename…',
        hint: 'Shift+F6',
        run: async () => {
          const name = await askText(x, y, `Rename ${n.name} to`, n.name);
          if (name && name !== n.name) refactor('rename', name);
        },
      });
    }
    if (can('safeDelete')) entries.push({ label: index?.isUnused(id) ? 'Safe delete… (unused)' : 'Safe delete…', run: () => refactor('safeDelete') });
  }
  if (isMethod && inCode && (caps.breakpoints || (caps.comments && comparison?.mode === 'pr'))) {
    entries.push('separator');
    if (caps.breakpoints) {
      entries.push({ label: breakpoints.has(id) ? 'Remove breakpoint' : 'Add breakpoint', hint: 'Ctrl+F8', run: () => host.send({ type: 'breakpoint', nodeId: id }) });
    }
    if (caps.comments && comparison?.mode === 'pr') {
      entries.push({
        label: 'Comment on the pull request…',
        run: async () => {
          const body = await askText(x, y, `Review comment on ${n.name}() (posted to GitHub)`);
          if (body) host.send({ type: 'comment', nodeId: id, body });
        },
      });
    }
  }
  return entries;
}

cy.on('cxttap', 'node', (e) => {
  if (Date.now() < menuSuppressedUntil) return; // the right button was dragging the view, not asking for a menu
  const id = (e.target as NodeSingular).id();
  highlight(id);
  const ev = e.originalEvent as MouseEvent;
  showMenu(ev.clientX, ev.clientY, nodeMenu(id, ev.clientX, ev.clientY));
});

cy.on('cxttap', (e) => { if (e.target === cy) closeMenu(); });

cy.on('tap', 'node', (e) => {
  lineClick = null;
  if (pathFrom) return finishPath(e.target.id());
  clearPath();
  highlight(e.target.id());
  previewCode(e.target.id());
});
cy.on('tap', (e) => { if (e.target === cy) { lineClick = null; clearPath(); highlight(null); } });
cy.on('tap', 'edge', (e) => openLine(e.target as EdgeSingular));
cy.on('mouseover', 'edge', (e) => {
  const edge = e.target as EdgeSingular;
  edge.addClass('hover');
  const calls = ((edge.data('sites') as CallSite[] | undefined) ?? []).length;
  const what = calls ? `${calls === 1 ? '1 call' : `${calls} calls`} · click to open` : `${edge.data('kind')} · click to open`;
  updateStatus(`${lineLabel(edge)} · ${what}`);
});
cy.on('mouseout', 'edge', (e) => {
  if (!(e.target as EdgeSingular).hasClass('hl')) (e.target as EdgeSingular).removeClass('hover');
  updateStatus();
});
cy.on('dbltap', 'node', (e) => {
  const n = e.target as NodeSingular;
  if (n.data('kind') === 'package' && state.level === 'packages') {
    selectedId = n.id();
    drillIn();
  } else navigate(index?.nodes.get(n.id()));
});
cy.on('mouseover', 'node', (e) => {
  const hovered = e.target as NodeSingular;
  hovered.union(hovered.descendants()).connectedEdges().addClass('hover');
  const n = e.target as NodeSingular;
  const id = n.id();
  const kind = n.data('kind');
  const qualified = id.replace(/^\w+:/, '');
  if (kind === 'method' && index) {
    updateStatus(`${qualified}   ↑${index.callers.get(id)?.size ?? 0} direct callers  ↓${index.callees.get(id)?.size ?? 0} direct callees`);
  } else updateStatus(`${kind} ${qualified}`);
});
cy.on('mouseout', 'node', () => {
  cy.edges('.hover').removeClass('hover');
  updateStatus();
});
// A dragged box leaves ELK's routes behind: its edges go back to plain curves until the next layout.
// 'drag' rather than 'grab': a box is grabbed by every click, but only dragged when it moves.
cy.on('drag', 'node', (e) => {
  const n = e.target as NodeSingular;
  unroute(n.union(n.descendants()).connectedEdges());
});

/** " · changes since main @1a2b3c4d · 3 files", or the reason comparing failed. */
function comparisonText(): string {
  const c = comparison;
  if (!c || c.mode === 'off') return '';
  if (c.error) return ` · compare: ${c.error}`;
  return ` · ${c.label}${c.base ? ` @${c.base}` : ''} · ${c.files} changed file${c.files === 1 ? '' : 's'}`;
}

// ---------------------------------------------------------------- pull requests

/** Opens or closes the list of open pull requests; opening asks the host for a fresh list. */
function togglePrs(open: boolean = $('prs').hidden === true) {
  $('prs').hidden = !open;
  $('prs-button').classList.toggle('active', open);
  if (!open) return;
  if (host.kind !== 'browser') {
    prs = { list: prs.list, checkingOut: prs.checkingOut };
    host.send({ type: 'listPrs' });
  }
  renderPrs(true);
}

function renderPrs(loading = false) {
  const el = $('prs');
  const current = comparison?.pr?.number;
  let body: string;
  if (host.kind === 'browser' && !prs.list) body = '<div class="msg">Pull requests need the IDE (and the GitHub CLI).</div>';
  else if (prs.error) body = `<div class="msg error">${esc(prs.error)}</div>`;
  else if (!prs.list) body = '<div class="msg">Loading…</div>';
  else if (!prs.list.length) body = '<div class="msg">No open pull requests.</div>';
  else {
    body = (loading ? '<div class="msg">Refreshing…</div>' : '') + prs.list.map((p) => {
      const isCurrent = p.number === current;
      const busy = prs.checkingOut === p.number;
      const action = isCurrent
        ? '<button disabled title="This pull request is checked out and on the map">On map</button>'
        : `<button data-pr="${p.number}" ${prs.checkingOut ? 'disabled' : ''} title="Check out this pull request (gh pr checkout ${p.number}) and review it on the map">${busy ? 'Checking out…' : 'Review'}</button>`;
      return `<div class="pr${isCurrent ? ' current' : ''}">
        <div class="text">
          <div class="title" title="${esc(p.title)}"><span class="num">#${p.number}</span>${esc(p.title)}${p.draft ? '<span class="draft">draft</span>' : ''}</div>
          <div class="sub">${p.author ? `@${esc(p.author)} · ` : ''}${esc(p.headRef)} → ${esc(p.baseRef)}</div>
        </div>${action}</div>`;
    }).join('');
  }
  el.innerHTML = `<div class="head"><h3>Open pull requests</h3>
    <button id="prs-reload" title="List again">⟳</button><button id="prs-close" title="Close (Esc)">✕</button></div>${body}`;
}

$('prs-button').addEventListener('click', () => togglePrs());
$('prs').addEventListener('click', (e) => {
  const t = e.target as HTMLElement;
  if (t.id === 'prs-close') togglePrs(false);
  else if (t.id === 'prs-reload') togglePrs(true);
  else if (t.dataset.pr) {
    prs.checkingOut = Number(t.dataset.pr);
    host.send({ type: 'checkoutPr', number: prs.checkingOut });
    renderPrs();
  }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('prs').hidden) togglePrs(false); });

/** Shows a host outcome (e.g. of a checkout) in the footer for a few seconds. */
function showNotice(text: string, error?: boolean) {
  if (prs.checkingOut) {
    prs.checkingOut = undefined;
    if (error) prs.error = undefined;
    if (!error) togglePrs(false);
    else if (!$('prs').hidden) {
      renderPrs();
      $('prs').insertAdjacentHTML('beforeend', `<div class="msg error">${esc(text)}</div>`);
    }
  }
  const el = $('notice');
  el.textContent = text;
  el.classList.toggle('error', !!error);
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => { el.hidden = true; }, error ? 12000 : 5000);
}

/** The reviewed PR's title in the footer, linking to it on GitHub. */
function updatePrLink() {
  const link = $<HTMLAnchorElement>('pr-link');
  const pr = comparison?.mode === 'pr' ? comparison.pr : undefined;
  link.hidden = !pr;
  if (!pr) return;
  link.textContent = `“${pr.title}”${pr.author ? ` by @${pr.author}` : ''} ↗`;
  link.title = pr.url ? `Open PR #${pr.number} on GitHub` : `PR #${pr.number}`;
}
$('pr-link').addEventListener('click', (e) => {
  e.preventDefault();
  const url = comparison?.pr?.url;
  if (url) host.send({ type: 'openUrl', url });
});

// ---------------------------------------------------------------- debugger call stack

/** Stack methods that are on the map (library and JDK frames are not). */
function stackMethods(): string[] {
  if (!debugStack || !index) return [];
  return debugStack.frames.map((f) => f.nodeId).filter((id): id is string => !!id && index!.nodes.has(id));
}

function setStack(s: DebugStack | null) {
  const before = debugStack;
  debugStack = s;
  if (!index) return;
  // Stepping inside one method changes nothing on the map: skip the redraw.
  const ids = stackMethods();
  if (ids.join('|') !== state.stack.join('|')) render(false, true);
  else applyStack();
  renderStack();
  // Bring the frame the debugger is on into view when it moves.
  const cur = currentFrameRep();
  const prevCur = before ? before.frames[before.current]?.nodeId : undefined;
  if (cur && s?.frames[s.current]?.nodeId !== prevCur) centerOn(cur, true);
}

/** The map node standing for the debugger's selected frame (or the innermost project frame). */
function currentFrameRep(): string | undefined {
  if (!debugStack || !index) return undefined;
  const level = drawLevel(index, state);
  const known = (id?: string) => (id && index!.nodes.has(id) ? index!.repAt(level, id) : undefined);
  return known(debugStack.frames[debugStack.current]?.nodeId) ?? debugStack.frames.map((f) => known(f.nodeId)).find(Boolean);
}

/**
 * Outlines the stack's nodes and joins them caller → callee. A call the map already draws is
 * highlighted; one it doesn't know (through a lambda, a library or reflection) gets a dashed link.
 */
function applyStack() {
  cy.remove(cy.$('.stack-link'));
  cy.$('.stack, .stack-top, .stack-edge').removeClass('stack stack-top stack-edge');
  if (!debugStack || !index) { $('callout').hidden = true; return; }
  const ix = index;
  const level = drawLevel(ix, state);
  const reps = debugStack.frames.map((f) => (f.nodeId && ix.nodes.has(f.nodeId) ? ix.repAt(level, f.nodeId) : undefined));
  const drawn = new Map<string, EdgeSingular>();
  cy.edges().forEach((e) => { drawn.set(`${e.source().id()}->${e.target().id()}`, e); });
  const links: ElementDefinition[] = [];
  let callee: string | undefined;
  for (const rep of reps) {
    if (!rep || cy.getElementById(rep).empty()) continue;
    cy.getElementById(rep).addClass('stack');
    if (callee && rep !== callee) {
      const key = `${rep}->${callee}`;
      const edge = drawn.get(key);
      if (edge) edge.addClass('stack-edge');
      else if (!links.some((l) => l.data.id === `stack:${key}`)) {
        links.push({ group: 'edges', data: { id: `stack:${key}`, source: rep, target: callee, kind: 'stack', width: 2 }, classes: 'stack-link stack-edge' });
      }
    }
    callee = rep;
  }
  if (links.length) cy.add(links);
  const cur = currentFrameRep();
  if (cur) cy.getElementById(cur).addClass('stack-top');
  placeCallout();
}

/** The Stack panel: frames innermost first; runs of library frames fold into one line. */
function renderStack() {
  const panel = $('stack');
  if (!debugStack) {
    panel.hidden = true;
    updateSide();
    return;
  }
  const s = debugStack;
  let html = `<h3>Call stack</h3><p class="summary">Paused in thread “${esc(s.thread)}”${s.session ? ` · ${esc(s.session)}` : ''}</p>`;
  if (caps.debugControls) {
    html += `<div class="debug-controls">
      <button data-debug="resume" title="Resume (F9)">▶ Resume</button>
      <button data-debug="stepOver" title="Step over (F8)">Step over</button>
      <button data-debug="stepInto" title="Step into (F7)">Step into</button>
      <button data-debug="stepOut" title="Step out (Shift+F8)">Step out</button></div>`;
  }
  const vars = s.frames[s.current]?.variables;
  if (vars?.length) {
    html += `<div class="vars">${vars.map((v) => `<div class="var"><span class="vn">${esc(v.name)}</span> = <span class="vv" title="${esc(v.type ?? '')}">${esc(v.value)}</span></div>`).join('')}</div>`;
  }
  let libRun = 0;
  const flush = () => {
    if (libRun) html += `<div class="frame lib">⋯ ${libRun} library frame${libRun === 1 ? '' : 's'}</div>`;
    libRun = 0;
  };
  s.frames.forEach((f, i) => {
    const known = !!f.nodeId && !!index?.nodes.has(f.nodeId);
    const isCurrent = i === s.current;
    if (!known && !isCurrent) { libRun++; return; }
    flush();
    html += `<div class="item frame${isCurrent ? ' current' : ''}${known ? '' : ' lib'}" data-frame="${i}"${known ? ` data-id="${esc(f.nodeId!)}"` : ''}
      title="${known ? 'Click to show on the map, double-click to open at this line' : 'Not in this project'}">
      <span class="arrow">${isCurrent ? '▶' : ''}</span><span class="name">${esc(f.label)}</span></div>`;
  });
  flush();
  panel.innerHTML = html;
  panel.hidden = false;
  updateSide();
}

// ---------------------------------------------------------------- breakpoints, review comments: marks on the boxes

let breakpoints = new Set<string>();
let comments: ReviewComment[] = [];

function setBreakpoints(ids: string[]) {
  breakpoints = new Set(ids);
  applyMarks();
}

function setComments(list: ReviewComment[], error?: string) {
  comments = list;
  if (error) showNotice(error, true);
  applyMarks();
  renderInspector();
}

/** Breakpoint dots and review-comment counts on the boxes; re-applied after every redraw. */
function applyMarks() {
  if (!index) return;
  const level = drawLevel(index, state);
  cy.nodes('.breakpoint').removeClass('breakpoint');
  for (const id of breakpoints) {
    const rep = index.repAt(level, id);
    if (rep) cy.getElementById(rep).addClass('breakpoint');
  }
  const counts = new Map<string, number>();
  for (const c of comments) {
    const rep = c.nodeId ? index.repAt(level, c.nodeId) : undefined;
    if (rep && !c.replyTo) counts.set(rep, (counts.get(rep) ?? 0) + 1);
  }
  cy.nodes().forEach((n) => {
    if (n.isParent() && !counts.has(n.id())) return;
    const base = n.data('baseLabel') ?? n.data('label');
    const count = counts.get(n.id());
    n.data({ baseLabel: base, label: count ? `${base}  💬${count}` : base });
  });
}

function commentSection(n: GraphNode): string {
  const own = comments.filter((c) => c.nodeId === n.id);
  if (!own.length) return '';
  const byThread = own.filter((c) => !c.replyTo);
  const replies = (id: number) => comments.filter((c) => c.replyTo === id);
  const one = (c: ReviewComment, reply = false) => `<div class="comment${reply ? ' reply' : ''}">
    <div class="who">${esc(c.author ?? 'someone')}${c.line ? ` · line ${c.line}` : ''}${c.url ? ` · <a data-url="${esc(c.url)}">GitHub</a>` : ''}</div>
    <div class="body">${esc(c.body)}</div></div>`;
  return `<div class="sec">Review comments (${own.length})</div>${byThread.map((c) => one(c) + replies(c.id).map((r) => one(r, true)).join('')).join('')}`;
}

// ---------------------------------------------------------------- tests that reach the changes

let tests: { list: TestRef[]; error?: string; loading?: boolean } | null = null;

function setTests(list: TestRef[], error?: string) {
  tests = { list, error };
  renderChanges();
}

/** The Changes panel's tests: which tests reach the changes, and which changes no test reaches. */
function testsSection(): string {
  if (!caps.tests || !index) return '';
  if (!tests) return '<div class="tests"><button data-act="tests" title="Find the tests that call the changed methods, directly or through their callers">Find tests for these changes</button></div>';
  if (tests.loading) return '<div class="tests"><p class="meta">Looking for tests…</p></div>';
  if (tests.error) return `<div class="tests"><p class="meta">${esc(tests.error)}</p></div>`;
  const reached = new Set(tests.list.flatMap((t) => t.reaches));
  const untested = [...index.changedMethods].filter((m) => index!.nodes.get(m)?.diff !== 'removed' && !reached.has(m));
  let html = `<div class="tests"><div class="sec">Tests to run (${tests.list.length})</div>`;
  html += tests.list.length
    ? tests.list.map((t, i) => `<div class="item test" data-test="${i}" title="Double-click to open">🧪 ${esc(t.name)}</div>`).join('')
    : '<p class="meta">No test reaches these changes.</p>';
  if (untested.length) {
    html += `<div class="sec">Not reached by any test (${untested.length})</div>`;
    html += untested.map((m) => `<div class="item fn untested" data-id="${esc(m)}">${esc(index!.nodes.get(m)?.name ?? m)}()</div>`).join('');
  }
  return html + '</div>';
}

$('side').addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (target.closest('[data-act="tests"]')) {
    tests = { list: [], loading: true };
    renderChanges();
    host.send({ type: 'tests' });
    return;
  }
  const debug = target.closest<HTMLElement>('[data-debug]');
  if (debug) host.send({ type: 'debug', action: debug.dataset.debug as 'resume' | 'stepOver' | 'stepInto' | 'stepOut' });
  const url = target.closest<HTMLElement>('[data-url]')?.dataset.url;
  if (url) host.send({ type: 'openUrl', url });
}, true);
$('side').addEventListener('dblclick', (e) => {
  const t = (e.target as HTMLElement).closest<HTMLElement>('[data-test]');
  const test = t && tests?.list[Number(t.dataset.test)];
  if (test) openAt(test.fileUrl, test.offset);
});

// ---------------------------------------------------------------- variables beside the paused box

/** The selected frame's first few variables, in a callout next to its box on the map. */
function placeCallout() {
  const callout = $('callout');
  const vars = debugStack?.frames[debugStack.current]?.variables;
  const rep = currentFrameRep();
  const node = rep ? cy.getElementById(rep) : cy.collection();
  if (!vars?.length || node.empty()) {
    callout.hidden = true;
    return;
  }
  const shown = vars.slice(0, CALLOUT_VARIABLES);
  callout.innerHTML = shown.map((v) => `<div><span class="vn">${esc(v.name)}</span> = ${esc(v.value)}</div>`).join('') +
    (vars.length > shown.length ? `<div class="more">+${vars.length - shown.length} more in the Call stack panel</div>` : '');
  const bb = node.renderedBoundingBox({ includeLabels: false });
  callout.hidden = false;
  callout.style.left = `${Math.round(bb.x2 + 10)}px`;
  callout.style.top = `${Math.round(bb.y1)}px`;
}
const CALLOUT_VARIABLES = 6;
cy.on('viewport position', () => { if (!$('callout').hidden || debugStack) placeCallout(); });

/** "reads x, y · writes z" for a method, when it touches any fields. */
function fieldUse(ix: GraphIndex, methodId: string): string {
  const of = (kind: string) => ix.graph.edges.filter((e) => e.kind === kind && e.source === methodId).map((e) => ref(e.target));
  const reads = of('reads');
  const writes = of('writes');
  return (reads.length ? `<div class="rel"><span class="lbl">reads</span>${reads.join('')}</div>` : '') +
    (writes.length ? `<div class="rel"><span class="lbl">writes</span>${writes.join('')}</div>` : '');
}

// ---------------------------------------------------------------- Show ▾

$('show-button').addEventListener('click', (e) => {
  e.stopPropagation();
  const panel = $('show-panel');
  panel.hidden = !panel.hidden;
  $('show-button').classList.toggle('active', !panel.hidden);
});
const closeShow = () => { $('show-panel').hidden = true; $('show-button').classList.remove('active'); };
// Capture phase: the map's canvas swallows the mouse events it handles.
document.addEventListener('pointerdown', (e) => { if (!(e.target as HTMLElement).closest('.popover-wrap')) closeShow(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeShow(); }, true);

// ---------------------------------------------------------------- code in the editor

/** A changed box offers the IDE's diff viewer, at the box, against the base revision. */
function diffSection(n: GraphNode): string {
  if (!caps.diff || !n.diff || !comparison || comparison.mode === 'off') return '';
  const what = n.diff === 'removed' ? 'what was removed' : n.diff === 'added' ? 'the new code' : 'what changed';
  return `<p class="meta"><button data-act="diff" data-id="${esc(n.id)}" title="Open the IDE's diff viewer at this ${n.kind}">Show diff</button> to see ${what}.</p>`;
}

function showDiff(id: string) {
  if (host.kind === 'browser') updateStatus(`Would show the diff for ${id}`);
  else host.send({ type: 'diff', nodeId: id });
}

/** Single click: the code appears in the editor while the map keeps focus (Show ▾ › Open code on click). */
function previewCode(id: string) {
  const n = index?.nodes.get(id);
  if (!n?.fileUrl || !$<HTMLInputElement>('open-on-click').checked || n.kind === 'package') return;
  if (host.kind === 'browser') updateStatus(`Would show ${n.name} in the editor`);
  else host.send({ type: 'navigate', fileUrl: n.fileUrl, offset: n.offset ?? 0, focus: false });
}

$('side').addEventListener('click', (e) => {
  const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act="diff"]');
  if (act?.dataset.id) { e.stopPropagation(); showDiff(act.dataset.id); }
}, true);

// ---------------------------------------------------------------- moving around the map

// Boxes are locked: dragging anywhere moves the view. A box moves only on purpose: Alt-drag, or with
// Show › Move boxes on. Right-drag and middle-drag also move the view; a right-click that does not
// move still opens the box's menu.
let moveBoxes = false;

/** Boxes either move the view when dragged (pannable, locked) or move themselves (grabbable). */
function boxesMovable(on: boolean) {
  cy.autoungrabify(!on);
  if (on) cy.nodes().unpanify();
  else cy.nodes().panify();
}
boxesMovable(false);
$('move-boxes').addEventListener('change', (e) =>
  changeSettings({ ...settings, drag: (e.target as HTMLInputElement).checked ? 'boxes' : 'view' }));
$('open-on-click').addEventListener('change', (e) => changeSettings({ ...settings, openOnClick: (e.target as HTMLInputElement).checked }));
$('follow').addEventListener('change', (e) => changeSettings({ ...settings, followCaret: (e.target as HTMLInputElement).checked }));

/** Until when a right-click is the end of a drag, not a request for the menu. */
let menuSuppressedUntil = 0;

{
  const graph = $('graph');
  let pan: { x: number; y: number; moved: boolean } | null = null;
  graph.addEventListener('pointerdown', (e) => {
    if (e.button === 0) {
      // Alt-drag moves the box under the mouse, even while boxes are locked.
      if (e.altKey && !moveBoxes) boxesMovable(true);
    } else if ((e.button === 1 && settings.middleDragPans) || (e.button === 2 && settings.rightDragPans)) {
      pan = { x: e.clientX, y: e.clientY, moved: false };
      if (e.button === 1) e.preventDefault(); // no autoscroll
    }
  }, true);
  window.addEventListener('pointermove', (e) => {
    if (!pan) return;
    const dx = e.clientX - pan.x;
    const dy = e.clientY - pan.y;
    if (!pan.moved && Math.hypot(dx, dy) < 4) return;
    pan.moved = true;
    pan.x = e.clientX;
    pan.y = e.clientY;
    cy.panBy({ x: dx, y: dy });
  }, true);
  window.addEventListener('pointerup', (e) => {
    if (e.button === 0 && !moveBoxes && !cy.autoungrabify()) boxesMovable(false);
    if (pan?.moved) menuSuppressedUntil = Date.now() + 300;
    if (e.button === 1 || e.button === 2) pan = null;
  }, true);
  graph.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
  graph.addEventListener('contextmenu', (e) => e.preventDefault());
  // Settings › Mouse wheel › Scrolls: the wheel moves the map, Ctrl+wheel (and pinch) still zooms.
  window.addEventListener('wheel', (e) => {
    if (settings.wheel !== 'scroll' || e.ctrlKey || !graph.contains(e.target as Node)) return;
    e.preventDefault();
    e.stopPropagation();
    const line = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? graph.clientHeight : 1;
    cy.panBy({ x: -e.deltaX * line, y: -e.deltaY * line });
  }, { capture: true, passive: false });
}

// Moving a box can be undone (Ctrl+Z): it goes back, and its lines get their routes back.
const moves: Array<{ positions: Map<string, { x: number; y: number }>; routes: Map<string, Record<string, string>> }> = [];
let grabbed: (typeof moves)[number] | null = null;

cy.on('grab', 'node', (e) => {
  const n = e.target as NodeSingular;
  const boxes = n.union(n.descendants()).nodes().filter((b) => !b.isParent());
  grabbed = {
    positions: new Map(boxes.map((b) => [b.id(), { ...(b as NodeSingular).position() }])),
    routes: saveRoutes(n.union(n.descendants()).connectedEdges()),
  };
});
cy.on('free', 'node', () => {
  if (!grabbed) return;
  const moved = [...grabbed.positions].some(([id, p]) => {
    const now = cy.getElementById(id).position();
    return Math.abs(now.x - p.x) > 0.5 || Math.abs(now.y - p.y) > 0.5;
  });
  if (moved) {
    moves.push(grabbed);
    if (moves.length > 50) moves.shift();
    updateStatus('Moved · Ctrl+Z puts it back');
  }
  grabbed = null;
});

function undoMove() {
  const last = moves.pop();
  if (!last) return;
  cy.batch(() => { for (const [id, p] of last.positions) cy.getElementById(id).position(p); });
  restoreRoutes(cy, last.routes);
  updateStatus(moves.length ? `Moved back · ${moves.length} more to undo` : 'Moved back');
}

// Zoomed far out, a container's name is drawn large in its middle, so the map can be read before zooming in.
const FAR_ZOOM = 0.45;
let farTimer = 0;

function applyFarTitles() {
  const z = cy.zoom();
  const far = z < FAR_ZOOM;
  cy.batch(() => {
    cy.nodes(':parent').forEach((n) => {
      if (!far) {
        if (n.hasClass('far')) { n.removeClass('far'); n.removeStyle('font-size'); }
        return;
      }
      const label = String(n.data('label') ?? '');
      // About 13 px on screen, but never wider than the box.
      const size = Math.max(11, Math.min(13 / z, (n.width() / Math.max(label.length, 1)) * 1.6));
      n.addClass('far');
      n.style('font-size', `${Math.round(size)}px`);
    });
  });
}
cy.on('zoom', () => {
  clearTimeout(farTimer);
  farTimer = window.setTimeout(applyFarTitles, 120);
});

// ---------------------------------------------------------------- settings

const TEXT_SCALE: Record<Settings['textSize'], number> = { small: 0.85, normal: 1, large: 1.2 };

/** Puts [next] into effect; lays the map out again only when something that shapes the layout changed. */
function applySettings(next: Settings) {
  const textScale = TEXT_SCALE[next.textSize] ?? 1;
  const relayout = next.direction !== layoutPrefs.direction || next.density !== layoutPrefs.density
    || next.lineStyle !== layoutPrefs.lineStyle || textScale !== state.textScale;
  settings = next;
  edgeMode = next.lines;
  state.textScale = textScale;
  layoutPrefs.direction = next.direction;
  layoutPrefs.density = next.density;
  layoutPrefs.lineStyle = next.lineStyle;
  applyTheme();
  moveBoxes = next.drag === 'boxes';
  boxesMovable(moveBoxes);
  $<HTMLInputElement>('move-boxes').checked = moveBoxes;
  $<HTMLInputElement>('open-on-click').checked = next.openOnClick;
  $<HTMLInputElement>('follow').checked = next.followCaret;
  $<HTMLSelectElement>('edges').value = edgeMode;
  showKeys(next);
  if (relayout && index) render(true);
}

/** Toolbar tooltips name the shortcuts as they are bound now: "Fit to view (F)". */
function showKeys(s: Settings) {
  const buttons: Array<[string, ActionId]> = [['drill', 'open'], ['up', 'up'], ['fit', 'fit'], ['relayout', 'relayout'], ['side-toggle', 'panel'], ['settings-button', 'settings']];
  for (const [id, action] of buttons) {
    const el = $(id);
    const base = (el.dataset.title ??= el.title.replace(/ \([^)]*\)$/, ''));
    el.title = s.keys[action].length ? `${base} (${s.keys[action].join(', ')})` : base;
  }
  search.placeholder = s.keys.goto.length ? `Go to symbol  ${s.keys.goto[0]}` : 'Go to symbol';
}

/** A change the user made: applied, and kept for the user (all projects), not just this project. */
function changeSettings(next: Settings) {
  applySettings(next);
  store('settings', JSON.stringify(next), 'user');
}

function openSettings() {
  closeMenu();
  openSettingsDialog(settings, changeSettings);
}

$('settings-button').addEventListener('click', openSettings);
applySettings(readSettings(userStored.settings));
