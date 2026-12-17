// Flowchart layout: ELK places the boxes top-down and routes every edge orthogonally, with its own
// lane and its own attachment point, and Cytoscape draws each edge along ELK's route. Cytoscape's
// own edge styles (bezier, taxi) cannot avoid boxes or keep parallel edges apart.

import ELK from 'elkjs/lib/elk-api.js';
import BundledELK from 'elkjs/lib/elk.bundled.js';
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
// ELK compiled for a worker, inlined into the page: layout runs off the main thread, so a big map never freezes it.
import ElkWorker from 'elkjs/lib/elk-worker.min.js?worker&inline';
import type { Core, EdgeCollection, EdgeSingular, NodeSingular } from 'cytoscape';

type ElkShape = ElkNode;
type ElkEdge = ElkExtendedEdge;

/**
 * ELK in a worker when the page can start one; otherwise (or once the worker has failed) on the main
 * thread. A worker's failure arrives as an event, not an exception, so it is watched for.
 */
const elk = (() => {
  let broken = false;
  let failPending: ((e: Error) => void) | undefined;
  let inPage: { layout(g: ElkNode): Promise<ElkNode> } | undefined;
  const onPage = (g: ElkNode) => (inPage ??= new BundledELK()).layout(g);
  let viaWorker: { layout(g: ElkNode): Promise<ElkNode> } | undefined;
  try {
    viaWorker = new ELK({
      workerFactory: () => {
        const w = new ElkWorker();
        w.addEventListener('error', () => { broken = true; failPending?.(new Error('layout worker failed')); });
        return w;
      },
    });
  } catch {
    broken = true;
  }
  return {
    async layout(g: ElkNode): Promise<ElkNode> {
      if (broken || !viaWorker) return onPage(g);
      try {
        return await new Promise<ElkNode>((resolve, reject) => {
          failPending = reject;
          viaWorker!.layout(g).then(resolve, reject);
        });
      } catch (e) {
        if (broken) return onPage(g);
        throw e;
      }
    },
  };
})();

/** Padding inside a container box; the top leaves room for its title, drawn inside the box. */
export const BOX_PADDING = 14;
const TITLE_ROOM = 18;
/** A big map packs its boxes tighter, so more of it is readable on screen at once. */
const COMPACT_PADDING = 7;
const COMPACT_NODES = 120;
const COMPACT: Record<string, string> = {
  'elk.spacing.nodeNode': '12',
  'elk.layered.spacing.nodeNodeBetweenLayers': '26',
  'elk.spacing.edgeNode': '8',
};
/** The padding inside container boxes in the current layout: [BOX_PADDING], or [COMPACT_PADDING] on a big map. */
let pad = BOX_PADDING;
const containerPadding = () => `[top=${pad + TITLE_ROOM},left=${pad},bottom=${pad},right=${pad}]`;

const OPTIONS: Record<string, string> = {
  'elk.algorithm': 'layered',
  // Top-down, so callers sit above callees: up and down the stack read literally.
  'elk.direction': 'DOWN',
  'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
  'elk.edgeRouting': 'ORTHOGONAL',
  'elk.layered.mergeEdges': 'false',
  'elk.layered.spacing.nodeNodeBetweenLayers': '40',
  'elk.layered.spacing.edgeNodeBetweenLayers': '14',
  'elk.layered.spacing.edgeEdgeBetweenLayers': '8',
  'elk.spacing.nodeNode': '22',
  'elk.spacing.edgeNode': '12',
  'elk.spacing.edgeEdge': '8',
  'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
  'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
  'elk.layered.unnecessaryBendpoints': 'false',
  'elk.padding': '[top=0,left=0,bottom=0,right=0]',
  // Report every coordinate relative to the root, so nothing has to be offset by its container.
  'elk.json.shapeCoords': 'ROOT',
  'elk.json.edgeCoords': 'ROOT',
};

/** Past this many lines or boxes, [FAST] settings: ELK's best ones grow much faster than the map. */
const BIG_EDGES = 150;
const BIG_NODES = 300;
const FAST: Record<string, string> = {
  'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
  'elk.layered.thoroughness': '1',
};

let generation = 0;

/**
 * Lays out every visible element. Resolves false if a newer layout started meanwhile
 * (its result is then discarded), true once positions and routes are applied.
 */
/** The user's layout settings (Settings › Layout, Lines, Spacing), read at every layout. */
export const layoutPrefs = {
  direction: 'down' as 'down' | 'right',
  density: 'auto' as 'auto' | 'comfortable' | 'compact',
  lineStyle: 'rounded' as 'rounded' | 'square' | 'curved',
};
const radius = () => (layoutPrefs.lineStyle === 'rounded' ? 6 : 0);

export async function flowLayout(cy: Core): Promise<boolean> {
  const gen = ++generation;
  const shapes = new Map<string, ElkShape>();
  const root: ElkShape = { id: '__root', children: [], edges: [], layoutOptions: OPTIONS };

  const nodes = cy.nodes();
  const compact = layoutPrefs.density === 'compact' || (layoutPrefs.density === 'auto' && nodes.length > COMPACT_NODES);
  pad = compact ? COMPACT_PADDING : BOX_PADDING;
  nodes.forEach((n) => {
    const shape: ElkShape = { id: n.id() };
    if (!n.isParent()) {
      const d = n.layoutDimensions({ nodeDimensionsIncludeLabels: true });
      shape.width = d.w;
      shape.height = d.h;
    } else {
      shape.children = [];
      // Padding is a per-box option: the root's does not carry down to nested boxes.
      shape.layoutOptions = { 'elk.padding': containerPadding() };
    }
    shapes.set(n.id(), shape);
  });
  // Children before parents is not guaranteed, so attach in a second pass.
  nodes.forEach((n) => {
    const parent = n.parent().first();
    const holder = parent.nonempty() ? shapes.get(parent.id()) : root;
    (holder?.children ?? root.children!).push(shapes.get(n.id())!);
  });
  cy.edges().forEach((e) => {
    // Synthetic and self edges are drawn straight; ELK routes only real relations.
    if (e.source().id() === e.target().id() || e.hasClass('stack-link')) return;
    root.edges!.push({ id: e.id(), sources: [e.source().id()], targets: [e.target().id()] });
  });
  // A big map gets the quicker settings: the best ones take tens of seconds past a few hundred lines.
  const fast = root.edges!.length > BIG_EDGES || nodes.length > BIG_NODES;
  root.layoutOptions = {
    ...OPTIONS, ...(fast ? FAST : {}), ...(compact ? COMPACT : {}),
    'elk.direction': layoutPrefs.direction === 'right' ? 'RIGHT' : 'DOWN',
  };

  const result = (await elk.layout(root)) as ElkShape;
  if (gen !== generation || cy.destroyed()) return false;

  const placed = new Map<string, ElkShape>();
  const walk = (s: ElkShape) => {
    placed.set(s.id, s);
    s.children?.forEach(walk);
  };
  walk(result);

  cy.batch(() => {
    nodes.forEach((n) => {
      const s = placed.get(n.id());
      if (!s || n.isParent()) return;
      n.position({ x: s.x! + s.width! / 2, y: s.y! + s.height! / 2 });
    });
    // A container is sized to ELK's box, not just around its children: ELK may leave room for
    // edges running inside it, and the routes depend on its exact border.
    nodes.filter((n) => n.isParent()).forEach((n) => sizeContainer(n, placed));
  });
  // Edges are routed against the boxes as ELK placed them.
  const routes = new Map<string, ElkEdge>();
  const collect = (s: ElkShape) => {
    s.edges?.forEach((r) => routes.set(r.id, r));
    s.children?.forEach(collect);
  };
  collect(result);
  cy.batch(() => cy.edges().forEach((e) => applyRoute(e, routes.get(e.id()), placed)));
  return true;
}

/**
 * Drops ELK's route. It is only right while the boxes stay where ELK put them, so the edges of a
 * dragged box fall back to Cytoscape's rounded right-angled "taxi" lines: still a flowchart, though they
 * may cross boxes until the next layout. The route is a style bypass rather than a class, because
 * a live update resets every element's classes.
 */
export function unroute(edges: EdgeCollection | EdgeSingular, taxi = true) {
  edges.removeStyle(ROUTE_STYLES.join(' '));
  if (taxi) edges.style({ 'curve-style': 'round-taxi', 'taxi-direction': layoutPrefs.direction === 'right' ? 'horizontal' : 'vertical', 'taxi-turn': '50%', 'taxi-turn-min-distance': 12, 'taxi-radius': radius() });
}

const ROUTE_STYLES = [
  'curve-style', 'segment-radius', 'edge-distances', 'source-endpoint', 'target-endpoint', 'segment-distances', 'segment-weights',
  'taxi-direction', 'taxi-turn', 'taxi-turn-min-distance', 'taxi-radius',
];

function sizeContainer(n: NodeSingular, placed: Map<string, ElkShape>) {
  const s = placed.get(n.id());
  if (!s) return;
  n.scratch("elkBox", { x: s.x, y: s.y, w: s.width, h: s.height }); // for debugging: compare with n.boundingBox()
  // The span of the children as ELK placed them (Cytoscape sizes the box from the same span).
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const c of s.children ?? []) {
    x1 = Math.min(x1, c.x!);
    y1 = Math.min(y1, c.y!);
    x2 = Math.max(x2, c.x! + c.width!);
    y2 = Math.max(y2, c.y! + c.height!);
  }
  if (!isFinite(x1)) return;
  const extraLeft = Math.max(0, x1 - pad - s.x!);
  const extraRight = Math.max(0, s.x! + s.width! - (x2 + pad));
  const extraTop = Math.max(0, y1 - pad - s.y!);
  const extraBottom = Math.max(0, s.y! + s.height! - (y2 + pad));
  const pct = (a: number, b: number) => (a + b > 0 ? `${(100 * a) / (a + b)}%` : '50%');
  n.style({
    // Cytoscape's minimum size is the body inside the padding.
    'min-width': `${s.width! - 2 * pad}px`,
    'min-height': `${s.height! - 2 * pad}px`,
    padding: `${pad}px`,
    'min-width-bias-left': pct(extraLeft, extraRight),
    'min-width-bias-right': pct(extraRight, extraLeft),
    'min-height-bias-top': pct(extraTop, extraBottom),
    'min-height-bias-bottom': pct(extraBottom, extraTop),
  });
}

/**
 * Draws [e] along ELK's route: the end points are pinned relative to the boxes' centres and the
 * bends are expressed as Cytoscape segment weights and distances along the end-to-end line.
 */
function applyRoute(e: EdgeSingular, route: ElkEdge | undefined, placed: Map<string, ElkShape>) {
  const section = route?.sections?.[0];
  // Curves (Settings › Lines): ELK places the boxes, Cytoscape draws plain curves between them.
  if (!section || layoutPrefs.lineStyle === 'curved') {
    unroute(e, false);
    return;
  }
  const s = section.startPoint;
  const t = section.endPoint;
  const sc = centre(e.source(), placed);
  const tc = centre(e.target(), placed);
  const dx = t.x - s.x;
  const dy = t.y - s.y;
  const len2 = dx * dx + dy * dy;
  const weights: number[] = [];
  const distances: number[] = [];
  if (len2 > 0) {
    const len = Math.sqrt(len2);
    for (const p of section.bendPoints ?? []) {
      weights.push(((p.x - s.x) * dx + (p.y - s.y) * dy) / len2);
      // Cytoscape measures segment distances perpendicular to the source → target line, positive to its left.
      distances.push(((p.y - s.y) * dx - (p.x - s.x) * dy) / len);
    }
  }
  e.scratch('elkRoute', section); // for debugging: compare with e.segmentPoints()
  e.style({
    'curve-style': 'round-segments',
    'segment-radius': radius(),
    'edge-distances': 'endpoints',
    'source-endpoint': `${s.x - sc.x}px ${s.y - sc.y}px`,
    'target-endpoint': `${t.x - tc.x}px ${t.y - tc.y}px`,
    'segment-weights': weights.length ? weights.join(' ') : '0.5',
    'segment-distances': distances.length ? distances.join(' ') : '0',
  });
}

/**
 * A box's centre, which its end-point offsets are relative to. Taken from ELK's box (which the
 * Cytoscape box was sized to match), because a container's position and bounds are derived from
 * its children lazily and read stale right after they moved.
 */
function centre(n: NodeSingular, placed: Map<string, ElkShape>) {
  const s = placed.get(n.id());
  return s ? { x: s.x! + s.width! / 2, y: s.y! + s.height! / 2 } : n.position();
}

/** The routed look of [edges] (curve, ends, bends), to put back with [restoreRoutes] after a box is moved back. */
export function saveRoutes(edges: EdgeCollection): Map<string, Record<string, string>> {
  const saved = new Map<string, Record<string, string>>();
  edges.forEach((e) => {
    saved.set(e.id(), Object.fromEntries(ROUTE_STYLES.map((p) => [p, e.style(p) as string])));
  });
  return saved;
}

export function restoreRoutes(cy: Core, saved: Map<string, Record<string, string>>) {
  cy.batch(() => {
    for (const [id, styles] of saved) {
      const e = cy.getElementById(id);
      if (e.nonempty()) e.style(styles);
    }
  });
}
