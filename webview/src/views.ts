import type { ElementDefinition } from 'cytoscape';
import type { CodeGraph, DiffStatus, GraphNode } from './model';

export type Level = 'packages' | 'classes' | 'methods';

export interface ViewState {
  level: Level;
  /** Drill-down scope: package ids in the Classes view, class ids in the Methods view. */
  scope: Set<string>;
  /** Review mode: show only changes and their up/down-stack impact. */
  review: boolean;
  /** How many call hops of impact to show around each change (Infinity = all). */
  depth: number;
  /** Classes view: draw each class as a box holding its methods, with method-level calls. */
  showMethods: boolean;
  /** Methods on the paused debugger's call stack: always drawn, whatever the view. */
  stack: string[];
}

export interface View {
  elements: ElementDefinition[];
  signature: string;
  hint?: string;
}

/** A node's part in the current view. */
type Role = 'core' | 'context' | 'changed' | 'up' | 'down';
/** Own diff, or 'touched' for a container that holds changes. */
type DisplayDiff = DiffStatus | 'touched';

const CLASS_KINDS = new Set(['class', 'interface', 'enum']);
export const METHOD_LIMIT = 500;
export const LAYOUT_LIMIT = 1500;

export class GraphIndex {
  readonly nodes = new Map<string, GraphNode>();
  readonly children = new Map<string, GraphNode[]>();
  /** method → methods that call it (one hop up the stack). */
  readonly callers = new Map<string, Set<string>>();
  /** method → methods it calls (one hop down the stack). */
  readonly callees = new Map<string, Set<string>>();
  /** Methods that changed, including every method of a changed class. */
  readonly changedMethods = new Set<string>();
  /** Classes that something in another class uses (calls, extends, implements). */
  private readonly classIncoming = new Set<string>();
  private readonly touched = new Set<string>();

  constructor(readonly graph: CodeGraph) {
    for (const n of graph.nodes) this.nodes.set(n.id, n);
    for (const n of graph.nodes) {
      if (!n.parent) continue;
      let list = this.children.get(n.parent);
      if (!list) this.children.set(n.parent, (list = []));
      list.push(n);
    }
    // Impact follows removed call edges too: a caller of a deleted method is affected.
    for (const e of graph.edges) {
      if (e.kind === 'calls') {
        addTo(this.callees, e.source, e.target);
        addTo(this.callers, e.target, e.source);
      } else if (e.kind === 'overrides') {
        // Virtual dispatch: a call to the overridden method may run the override.
        addTo(this.callees, e.target, e.source);
        addTo(this.callers, e.source, e.target);
      }
      const s = this.classOf(e.source);
      const t = this.classOf(e.target);
      if (s && t && s !== t) this.classIncoming.add(t);
    }
    for (const n of graph.nodes) {
      if (!n.diff) continue;
      if (n.kind === 'method') this.changedMethods.add(n.id);
      else if (CLASS_KINDS.has(n.kind)) {
        for (const m of this.children.get(n.id) ?? []) if (m.kind === 'method') this.changedMethods.add(m.id);
      }
      for (let p = n.parent; p; p = this.nodes.get(p)?.parent) this.touched.add(p);
    }
  }

  get hasChanges(): boolean {
    return this.changedMethods.size > 0 || this.graph.nodes.some((n) => n.diff);
  }

  diffOf(id: string): DisplayDiff | undefined {
    return this.nodes.get(id)?.diff ?? (this.touched.has(id) ? 'touched' : undefined);
  }

  /**
   * Annotated code that nothing in the project calls, such as a @Controller,
   * a @GetMapping handler or a @Configuration class: the framework invokes it.
   */
  isEntry(id: string): boolean {
    const n = this.nodes.get(id);
    if (!n) return false;
    if (n.kind === 'method') return (!!n.annotations?.length || n.name === 'main') && !this.callers.get(id)?.size;
    if (CLASS_KINDS.has(n.kind)) return !!n.annotations?.length && !this.classIncoming.has(id);
    return false;
  }

  classOf(id: string): string | undefined {
    const n = this.nodes.get(id);
    if (!n) return undefined;
    if (n.kind === 'method') return n.parent;
    return CLASS_KINDS.has(n.kind) ? n.id : undefined;
  }

  packageOf(id: string): string | undefined {
    const n = this.nodes.get(id);
    if (n?.kind === 'package') return id;
    const c = this.classOf(id);
    return c ? this.nodes.get(c)?.parent : undefined;
  }

  /** The node that stands for `id` at the given level. */
  repAt(level: Level, id: string): string | undefined {
    if (level === 'packages') return this.packageOf(id);
    if (level === 'classes') return this.classOf(id);
    return this.nodes.get(id)?.kind === 'method' ? id : this.classOf(id);
  }

  /** Methods reachable from `seeds` within `depth` hops along `adjacency`. */
  reach(seeds: Iterable<string>, adjacency: Map<string, Set<string>>, depth: number): Set<string> {
    const seen = new Set<string>(seeds);
    const found = new Set<string>();
    let frontier = [...seen];
    for (let hop = 0; hop < depth && frontier.length; hop++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const nb of adjacency.get(id) ?? []) {
          if (seen.has(nb)) continue;
          seen.add(nb);
          found.add(nb);
          next.push(nb);
        }
      }
      frontier = next;
    }
    return found;
  }

  /** Up-stack (callers) and down-stack (callees) impact of the change set. */
  impact(depth: number): { up: Set<string>; down: Set<string> } {
    return {
      up: this.reach(this.changedMethods, this.callers, depth),
      down: this.reach(this.changedMethods, this.callees, depth),
    };
  }
}

/** Classes in the Classes view's drill-down scope (all classes when unscoped). */
function classesInScope(ix: GraphIndex, st: ViewState): GraphNode[] {
  return ix.graph.nodes.filter((n) => CLASS_KINDS.has(n.kind) && (!st.scope.size || st.scope.has(n.parent ?? '')));
}

const methodsOf = (ix: GraphIndex, classId: string) => (ix.children.get(classId) ?? []).filter((m) => m.kind === 'method');

/**
 * The granularity actually drawn. The Classes view with "methods in classes" on draws
 * methods (inside their class boxes), unless there are too many to lay out.
 */
export function drawLevel(ix: GraphIndex, st: ViewState): Level {
  if (st.level !== 'classes' || !st.showMethods) return st.level;
  if (st.review) return 'methods';
  const count = classesInScope(ix, st).reduce((sum, c) => sum + methodsOf(ix, c.id).length, 0);
  return count <= METHOD_LIMIT ? 'methods' : 'classes';
}

export function buildView(ix: GraphIndex, st: ViewState): View {
  if (st.review) return reviewView(ix, st);
  const visible = new Map<string, Role>();
  const ofKind = (pred: (n: GraphNode) => boolean) => ix.graph.nodes.filter(pred).map((n) => n.id);

  if (st.level === 'packages') {
    for (const id of ofKind((n) => n.kind === 'package')) visible.set(id, 'core');
    return emit(st, ix, st.level, visible);
  }

  if (st.level === 'classes') {
    const classes = classesInScope(ix, st);
    if (drawLevel(ix, st) === 'methods') {
      // Each class becomes a box of its methods; a class without methods stays a plain box.
      for (const c of classes) {
        const methods = methodsOf(ix, c.id);
        if (methods.length) methods.forEach((m) => visible.set(m.id, 'core'));
        else visible.set(c.id, 'core');
      }
      if (st.scope.size) addContext(ix, 'methods', visible);
      return emit(st, ix, 'methods', visible, true);
    }
    classes.forEach((c) => visible.set(c.id, 'core'));
    if (st.scope.size) addContext(ix, 'classes', visible);
    const view = emit(st, ix, st.level, visible);
    if (st.showMethods) {
      view.hint = 'Too many methods to draw inside classes. Select a package and press Enter to see its classes with their methods.';
    }
    return view;
  }

  const methods = ofKind((n) => n.kind === 'method' && (!st.scope.size || st.scope.has(n.parent ?? '')));
  if (!st.scope.size && methods.length > METHOD_LIMIT) {
    return {
      elements: [],
      signature: 'empty',
      hint: `${methods.length} methods is too many to draw at once. Select classes in the Classes view and press Enter (Drill in), or turn on Review.`,
    };
  }
  for (const id of methods) visible.set(id, 'core');
  if (st.scope.size) addContext(ix, 'methods', visible);
  return emit(st, ix, st.level, visible);
}

function reviewView(ix: GraphIndex, st: ViewState): View {
  if (!ix.hasChanges) {
    return { elements: [], signature: 'empty', hint: 'No changes in this comparison. Turn off Review to see the whole map.' };
  }
  const { up, down } = ix.impact(st.depth);
  const level = drawLevel(ix, st);
  // Strongest role wins when several methods map to the same node.
  const rank: Record<Role, number> = { changed: 3, up: 2, down: 1, core: 0, context: 0 };
  const visible = new Map<string, Role>();
  const put = (methodId: string, role: Role) => {
    const rep = ix.repAt(level, methodId);
    if (!rep) return;
    const prev = visible.get(rep);
    if (!prev || rank[role] > rank[prev]) visible.set(rep, role);
  };
  down.forEach((m) => put(m, 'down'));
  up.forEach((m) => put(m, 'up'));
  ix.changedMethods.forEach((m) => put(m, 'changed'));
  // Changed classes or packages with no method-level change (e.g. a new empty interface).
  for (const n of ix.graph.nodes) if (n.diff && n.kind !== 'method') {
    const rep = ix.repAt(level, n.id);
    if (rep) visible.set(rep, 'changed');
  }
  const view = emit(st, ix, level, visible, st.level === 'classes');
  if (level === 'methods' && visible.size > METHOD_LIMIT) {
    view.hint = `${visible.size} methods in the impact set. Lower the depth, or review at the Classes level first.`;
  }
  return view;
}

/** Adds one hop of neighbours around the core nodes, marked as context. */
function addContext(ix: GraphIndex, level: Level, visible: Map<string, Role>) {
  const core = new Set(visible.keys());
  for (const e of ix.graph.edges) {
    if (!edgeShown(level, e.kind)) continue;
    const s = ix.repAt(level, e.source);
    const t = ix.repAt(level, e.target);
    if (!s || !t || s === t) continue;
    if (core.has(s) && !visible.has(t)) visible.set(t, 'context');
    if (core.has(t) && !visible.has(s)) visible.set(s, 'context');
  }
}

/** Turns the chosen nodes into Cytoscape elements: containers, nodes and rolled-up edges. */
function emit(st: ViewState, ix: GraphIndex, level: Level, visible: Map<string, Role>, inheritance = false): View {
  const elements: ElementDefinition[] = [];
  const containers = new Set<string>();
  // The debugger's call stack is drawn even when the view would leave it out (scope, review).
  for (const id of st.stack) {
    const rep = ix.repAt(level, id);
    if (rep && !visible.has(rep)) visible.set(rep, 'context');
  }

  // Nesting: Classes view = package ⊃ class; Methods view = package ⊃ class ⊃ method.
  const parentOf = (n: GraphNode, isContainer: boolean): string | undefined => {
    if (level === 'packages') return undefined;
    if (!isContainer) return n.parent;
    return level === 'methods' && CLASS_KINDS.has(n.kind) ? n.parent : undefined;
  };

  const nodeElement = (n: GraphNode, role: Role | undefined, isContainer: boolean): ElementDefinition => {
    const label = n.kind === 'method' ? `${n.name}()` : n.name;
    return {
      group: 'nodes',
      data: {
        id: n.id,
        label,
        kind: n.kind,
        parent: parentOf(n, isContainer),
        w: Math.max(56, label.length * 6.6 + 24),
        fileUrl: n.fileUrl,
        offset: n.offset,
      },
      classes: [n.kind, ix.diffOf(n.id), role && `role-${role}`, ix.isEntry(n.id) && 'entry'].filter(Boolean).join(' '),
    };
  };

  for (const [id, role] of visible) {
    const n = ix.nodes.get(id);
    if (!n) continue;
    elements.push(nodeElement(n, role, false));
    if (level === 'packages' || !n.parent) continue;
    containers.add(n.parent);
    const grand = ix.nodes.get(n.parent)?.parent;
    if (level === 'methods' && grand) containers.add(grand);
  }
  for (const id of containers) {
    const n = ix.nodes.get(id);
    if (n && !visible.has(id)) elements.push(nodeElement(n, undefined, true));
  }

  type Agg = { source: string; target: string; kind: string; weight: number; diffs: Set<string> };
  const edges = new Map<string, Agg>();
  // Inheritance edges connect class boxes, which may be containers rather than visible leaves.
  const present = (id: string) => visible.has(id) || containers.has(id);
  for (const e of ix.graph.edges) {
    if (!edgeShown(level, e.kind, inheritance)) continue;
    const s = ix.repAt(level, e.source);
    const t = ix.repAt(level, e.target);
    if (!s || !t || s === t || !present(s) || !present(t)) continue;
    const kind = level === 'packages' ? 'depends' : e.kind;
    const key = `${kind}:${s}->${t}`;
    let agg = edges.get(key);
    if (!agg) edges.set(key, (agg = { source: s, target: t, kind, weight: 0, diffs: new Set() }));
    agg.weight += e.weight;
    agg.diffs.add(e.diff ?? 'same');
  }
  for (const [id, a] of edges) {
    // A rolled-up edge is added/removed only if every underlying edge is.
    const diff = a.diffs.size === 1 && !a.diffs.has('same') ? [...a.diffs][0] : undefined;
    elements.push({
      group: 'edges',
      data: { id, source: a.source, target: a.target, kind: a.kind, weight: a.weight, width: 1 + Math.log2(a.weight) },
      classes: [a.kind, diff].filter(Boolean).join(' '),
    });
  }

  const signature = elements.map((e) => e.data.id).sort().join('|');
  return { elements, signature };
}

function addTo(map: Map<string, Set<string>>, key: string, value: string) {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(value);
}

/**
 * Methods show calls and overrides (plus class inheritance when drawn inside the Classes view);
 * coarser levels show calls and inheritance, since overrides would repeat it.
 */
function edgeShown(level: Level, kind: string, inheritance = false): boolean {
  if (level !== 'methods') return kind !== 'overrides';
  return kind === 'calls' || kind === 'overrides' || (inheritance && (kind === 'extends' || kind === 'implements'));
}
