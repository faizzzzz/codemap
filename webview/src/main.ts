import cytoscape from 'cytoscape';
import type { Core, EdgeSingular, ElementDefinition, LayoutOptions, NodeSingular } from 'cytoscape';
import elk from 'cytoscape-elk';
import './styles.css';
import { connect } from './bridge';
import { buildView, drawLevel, GraphIndex, LAYOUT_LIMIT, type Level, type ViewState } from './views';
import { palette, stylesheet, type EdgeMode } from './style';
import type { CodeGraph, Comparison, CompareMode, DebugStack, GraphNode, HostMessage, PullRequest, Theme } from './model';

cytoscape.use(elk);

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const CLASS_KINDS = new Set(['class', 'interface', 'enum']);

let theme: Theme = { dark: matchMedia('(prefers-color-scheme: dark)').matches };
let index: GraphIndex | null = null;
let signature = '';
let firstGraph = true;
/** The git comparison the current graph's diff marks are relative to. */
let comparison: Comparison | null = null;
let selectedId: string | null = null;
/** What the inspector shows; usually the selection, but can be a method inside a selected class. */
let inspectedId: string | null = null;
let generatedAt = 0;
let edgeMode: EdgeMode = readEdgeMode();
/** Open pull requests, once the host has listed them; `checkingOut` is the PR being checked out. */
let prs: { list: PullRequest[] | null; error?: string; checkingOut?: number } = { list: null };
let noticeTimer = 0;
/** The paused debugger's call stack, or null while the program runs (or no debugger is attached). */
let debugStack: DebugStack | null = null;
const state: ViewState = { level: 'classes', scope: new Set(), review: false, depth: 2, showMethods: true, stack: [] };

const cy: Core = cytoscape({
  container: $('graph'),
  style: stylesheet(theme, edgeMode),
  minZoom: 0.05,
  maxZoom: 3,
  boxSelectionEnabled: true,
});

const host = connect(onHostMessage);
applyTheme(theme);

// In a plain browser (`npm run dev`) there is no IDE: show a sample PR instead.
if (import.meta.env.DEV) {
  (window as unknown as { cy: Core }).cy = cy; // for poking at the map from devtools
  setTimeout(() => {
    if (host.kind === 'browser' && !index) import('./sample').then((m) => setGraph(m.sampleGraph()));
  }, 300);
}

function onHostMessage(m: HostMessage) {
  if (m.type === 'graph') setGraph(m.graph);
  else if (m.type === 'theme') applyTheme(m);
  else if (m.type === 'focus') focusFromEditor(m.nodeId);
  else if (m.type === 'prs') { prs = { list: m.prs, error: m.error }; renderPrs(); }
  else if (m.type === 'notice') showNotice(m.text, m.error);
  else if (m.type === 'stack') setStack(m.stack ?? null);
}

function setGraph(g: CodeGraph) {
  index = new GraphIndex(g);
  generatedAt = g.generatedAt;
  // Open straight into review when the first graph already carries changes, and follow the
  // Compare setting when it changes; live edits afterwards leave the user's choice alone.
  const compare = g.comparison?.mode;
  if (firstGraph) state.review = index.hasChanges;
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
      'No Java or Kotlin sources found. Wait for the Maven/Gradle import and indexing to finish; ' +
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
    });
    runLayout(anchor);
  }
  highlight(selectedId, inspectedId); // also refreshes the side panels
  applyStack();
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
  const fit = !anchor;
  const options =
    cy.nodes().length > LAYOUT_LIMIT
      ? { name: 'grid', fit, padding: 30 }
      : {
          name: 'elk',
          fit,
          padding: 30,
          nodeDimensionsIncludeLabels: true,
          animate: false,
          elk: {
            algorithm: 'layered',
            // Top-down, so callers sit above and callees below: up/down the stack reads literally.
            'elk.direction': 'DOWN',
            'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
            'elk.layered.spacing.nodeNodeBetweenLayers': 45,
            'elk.spacing.nodeNode': 18,
            'elk.padding': '[top=30,left=12,bottom=12,right=12]',
          },
        };
  const layout = cy.layout(options as LayoutOptions);
  // ELK lays out asynchronously, so restore the view once positions are final.
  if (anchor) layout.one('layoutstop', () => restoreAnchor(anchor));
  layout.run();
}

function applyTheme(t: Theme) {
  theme = t;
  const p = palette(t);
  const root = document.documentElement.style;
  const vars: Record<string, string> = {
    bg: p.bg, fg: p.fg, muted: p.muted, border: p.containerBorder, panel: p.container,
    accent: p.accent, added: p.added, modified: p.modified, removed: p.removed, up: p.up, down: p.down, entry: p.entry, stack: p.stack,
  };
  for (const [k, v] of Object.entries(vars)) root.setProperty(`--${k}`, v);
  document.documentElement.classList.toggle('dark', t.dark);
  cy.style(stylesheet(t, edgeMode));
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
  if (!n?.fileUrl) return;
  if (host.kind === 'browser') {
    $('status').textContent = `Would open ${n.fileUrl} at offset ${n.offset ?? 0}`;
    return;
  }
  host.send({ type: 'navigate', fileUrl: n.fileUrl, offset: n.offset ?? 0 });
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
      for (const m of changedClasses.get(c)!) {
        const callers = ix.reach([m.id], ix.callers, Infinity).size;
        const callees = ix.reach([m.id], ix.callees, Infinity).size;
        html += `<div class="item fn" data-id="${esc(m.id)}" title="Double-click to open">${badge(m.diff)}${esc(m.name)}()
          <span class="impact"><span class="up">↑${callers}</span> <span class="down">↓${callees}</span></span></div>`;
      }
    }
  }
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
  if (ix.isEntry(n.id)) {
    html += `<p class="note">Entry point: nothing in this project calls it, so the framework or runtime most likely does${
      n.annotations?.length ? ` (${esc(annotationText(n))})` : ''}.</p>`;
  }

  if (n.kind === 'method') {
    html += methodBlock(ix, n);
  } else if (CLASS_KINDS.has(n.kind)) {
    const rel = (kind: string, outgoing: boolean) =>
      ix.graph.edges.filter((e) => e.kind === kind && (outgoing ? e.source : e.target) === n.id).map((e) => ref(outgoing ? e.target : e.source));
    const lines: [string, string[]][] = [
      ['extends', rel('extends', true)], ['implements', rel('implements', true)],
      ['extended by', rel('extends', false)], ['implemented by', rel('implements', false)],
    ];
    for (const [label, refs] of lines) if (refs.length) html += `<div class="rel"><span class="lbl">${label}</span>${refs.join('')}</div>`;
    const methods = (ix.children.get(n.id) ?? []).filter((c) => c.kind === 'method');
    html += `<div class="sec">Methods (${methods.length})
      ${methods.length ? `<button data-act="map" data-id="${esc(n.id)}" title="Show these methods and their neighbours on the map">Show on map</button>` : ''}</div>`;
    html += methods.length ? methods.map((m) => methodBlock(ix, m)).join('') : '<p class="meta">No methods.</p>';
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

/** Shows the side bar when either panel has content; the map canvas must be resized when it toggles. */
function updateSide() {
  const side = $('side');
  const hide = $('inspector').hidden && $('changes').hidden && $('stack').hidden;
  if (side.hidden !== hide) {
    side.hidden = hide;
    cy.resize();
  }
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
$('compare').addEventListener('change', (e) => {
  host.send({ type: 'compare', mode: (e.target as HTMLSelectElement).value as CompareMode });
  $('status').textContent = 'Comparing…';
});
$('edges').addEventListener('change', (e) => {
  edgeMode = (e.target as HTMLSelectElement).value as EdgeMode;
  try { localStorage.setItem('codemap.edges', edgeMode); } catch { /* storage may be unavailable */ }
  cy.style(stylesheet(theme, edgeMode));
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

const search = $<HTMLInputElement>('search');
search.addEventListener('input', () => {
  const q = search.value.trim().toLowerCase();
  cy.nodes().removeClass('match');
  if (q) cy.nodes().filter((n) => String(n.data('label')).toLowerCase().includes(q)).addClass('match');
});
search.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { const m = cy.$('.match'); if (m.nonempty()) cy.animate({ fit: { eles: m, padding: 60 } }, { duration: 250 }); }
  if (e.key === 'Escape') { search.value = ''; cy.nodes().removeClass('match'); search.blur(); }
});

document.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
  if (e.key === 'Enter') drillIn();
  else if (e.key === 'Backspace') goUp();
  else if (e.key === 'Escape') { cy.$(':selected').unselect(); highlight(null); }
  else if (e.key === '/') { e.preventDefault(); search.focus(); }
  else if (e.key === 'f') cy.fit(undefined, 30);
});

cy.on('tap', 'node', (e) => highlight(e.target.id()));
cy.on('tap', (e) => { if (e.target === cy) highlight(null); });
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

function readEdgeMode(): EdgeMode {
  try {
    const saved = localStorage.getItem('codemap.edges');
    if (saved === 'all' || saved === 'faint' || saved === 'selected') return saved;
  } catch { /* storage may be unavailable */ }
  return 'faint';
}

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
  if (!debugStack || !index) return;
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
