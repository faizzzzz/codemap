import type { StylesheetJson } from 'cytoscape';
import type { Theme } from './model';

export interface Palette {
  bg: string;
  fg: string;
  muted: string;
  container: string;
  containerBorder: string;
  cls: string;
  iface: string;
  enm: string;
  method: string;
  edge: string;
  accent: string;
  added: string;
  modified: string;
  removed: string;
  up: string;
  down: string;
  entry: string;
  stack: string;
  path: string;
}

/** Colours for the theme; [scheme] 'colorblind' swaps the change colours for a colour-blind-safe set (Okabe–Ito). */
export function palette(t: Theme, scheme: 'standard' | 'colorblind' = 'standard'): Palette {
  const p = basePalette(t);
  if (scheme === 'colorblind') {
    Object.assign(p, t.dark
      ? { added: '#56b4e9', modified: '#e69f00', removed: '#cc79a7', up: '#2fbf8f', down: '#f0e442' }
      : { added: '#0072b2', modified: '#c77c00', removed: '#a6528a', up: '#009e73', down: '#8c7d00' });
  }
  return p;
}

function basePalette(t: Theme): Palette {
  return t.dark
    ? {
        bg: t.background || '#1e1f22', fg: t.foreground || '#dfe1e5', muted: '#868a91',
        container: '#2b2d30', containerBorder: '#4e5157',
        cls: '#2d3f57', iface: '#2f4434', enm: '#4a3f2c', method: '#393b40', edge: '#7a7e85',
        accent: '#548af7', added: '#5fb865', modified: '#e0a845', removed: '#e06c6c',
        up: '#4fb3e8', down: '#b18cf0', entry: '#3fc1b0', stack: '#f2709c', path: '#f0b429',
      }
    : {
        bg: t.background || '#ffffff', fg: t.foreground || '#1e1f22', muted: '#6c707e',
        container: '#f2f3f5', containerBorder: '#c9ccd6',
        cls: '#dde8fb', iface: '#dff1df', enm: '#f6ead3', method: '#eceef2', edge: '#8c909c',
        accent: '#3574f0', added: '#2f9e44', modified: '#c27d0e', removed: '#d63c3c',
        up: '#1a8fcc', down: '#7c4dd6', entry: '#12968a', stack: '#d6336c', path: '#c27c00',
      };
}

/** How call lines are drawn when nothing is selected: all, faint, or only for the selected or hovered node. */
export type EdgeMode = 'all' | 'faint' | 'selected';

/** [a] blended toward [b] by [t] (0..1); both #rrggbb. Cytoscape has no color-mix(). */
function mix(a: string, b: string, t: number): string {
  const ch = (hex: string, i: number) => parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16);
  return '#' + [0, 1, 2].map((i) => Math.round(ch(a, i) + (ch(b, i) - ch(a, i)) * t).toString(16).padStart(2, '0')).join('');
}

const BREAKPOINT_DOT = `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="4" fill="#e5534b"/></svg>')}`;

/** How the map is drawn; [scheme] picks the change colours, [textScale] the text and box size. */
export function stylesheet(t: Theme, edgeMode: EdgeMode = 'faint', scheme: 'standard' | 'colorblind' = 'standard', textScale = 1): StylesheetJson {
  const p = palette(t, scheme);
  const z = (n: number) => Math.round(n * textScale * 10) / 10;
  // How strongly a change colours a box's fill: light themes need less to read as coloured.
  const tint = t.dark ? 0.42 : 0.26;
  return [
    {
      selector: 'node',
      style: {
        label: 'data(label)', color: p.fg, 'font-size': z(11), 'font-family': 'Inter, Segoe UI, system-ui, sans-serif',
        'text-valign': 'center', 'text-halign': 'center', shape: 'round-rectangle',
        width: 'data(w)', height: z(28), 'background-color': p.cls, 'border-width': 1, 'border-color': p.containerBorder,
      },
    },
    { selector: 'node.package', style: { 'background-color': p.container, 'font-weight': 'bold' } },
    { selector: 'node.interface', style: { 'background-color': p.iface, 'border-style': 'dashed' } },
    { selector: 'node.enum', style: { 'background-color': p.enm } },
    { selector: 'node.method', style: { 'background-color': p.method, height: z(22), 'font-size': z(10) } },
    { selector: 'node.field', style: { shape: 'rectangle', height: z(18), 'font-size': z(9.5), 'font-style': 'italic', 'background-color': p.container, 'border-style': 'dashed' } },
    {
      selector: ':parent',
      style: {
        'text-valign': 'top', 'text-halign': 'center', 'text-margin-y': 17, 'compound-sizing-wrt-labels': 'exclude', 'background-opacity': 0.45,
        'background-color': p.container, 'border-color': p.containerBorder, padding: '14px', 'font-size': z(11),
        color: p.muted, 'font-weight': 'bold',
      },
    },
    { selector: ':parent.class, :parent.interface, :parent.enum', style: { 'background-color': p.cls, 'background-opacity': 0.25 } },
    // Zoomed far out, a container's name sits large in its middle (sized in main.ts), so the map stays readable.
    {
      selector: ':parent.far',
      style: {
        'text-valign': 'center', 'text-margin-y': 0, color: p.fg, 'text-background-color': p.bg, 'text-background-opacity': 0.75,
        'text-background-padding': '3px', 'text-background-shape': 'roundrectangle',
      },
    },

    // Review roles: what changed, what calls it (up), what it calls (down).
    { selector: 'node.role-context', style: { opacity: 0.5 } },
    { selector: 'node.role-up', style: { 'border-color': p.up, 'border-width': 2 } },
    { selector: 'node.role-down', style: { 'border-color': p.down, 'border-width': 2 } },
    { selector: 'node.entry', style: { 'border-color': p.entry, 'border-style': 'double', 'border-width': 4 } },
    // Methods nothing calls (not entry points or overrides): candidates for deletion.
    { selector: 'node.unused', style: { 'border-style': 'dotted', 'border-width': 2, 'border-color': p.muted, color: p.muted } },
    // Boxes added by hand (Show callers / callees, paths).
    { selector: 'node.pinned', style: { 'underlay-color': p.accent, 'underlay-opacity': 0.12, 'underlay-padding': 4 } },
    // A breakpoint inside the method: a red dot at the box's left edge, like the editor's gutter.
    {
      selector: 'node.breakpoint',
      style: {
        'background-image': BREAKPOINT_DOT, 'background-width': '8px', 'background-height': '8px', 'background-fit': 'none',
        'background-position-x': '7px', 'background-position-y': '50%', 'background-clip': 'none', 'background-image-containment': 'over',
        'padding-left': '8px',
      },
    },
    { selector: 'node.touched', style: { 'border-color': p.modified, 'border-style': 'dashed', 'border-width': 1.5 } },
    { selector: 'node.role-changed', style: { 'border-color': p.modified, 'border-width': 3, 'border-style': 'solid' } },
    { selector: 'node.modified', style: { 'border-color': p.modified, 'border-width': 3, 'border-style': 'solid' } },
    { selector: 'node.added', style: { 'border-color': p.added, 'border-width': 3, 'border-style': 'solid' } },
    { selector: 'node.removed', style: { 'border-color': p.removed, 'border-width': 3, 'border-style': 'dashed', opacity: 0.75 } },
    // A changed box is also tinted inside, so its change still shows when selected (the selection takes the border).
    // Containers keep just the border: a tinted class box would drown out the methods in it.
    { selector: 'node.modified:childless', style: { 'background-color': mix(p.method, p.modified, tint) } },
    { selector: 'node.added:childless', style: { 'background-color': mix(p.method, p.added, tint) } },
    { selector: 'node.removed:childless', style: { 'background-color': mix(p.method, p.removed, tint) } },

    {
      selector: 'edge',
      style: {
        width: 'data(width)', 'line-color': p.edge, 'target-arrow-color': p.edge, 'target-arrow-shape': 'triangle',
        'arrow-scale': 0.8, 'curve-style': 'bezier', opacity: 0.75,
      },
    },
    ...edgeModeRules(edgeMode),
    { selector: 'edge.extends', style: { 'target-arrow-fill': 'hollow', 'target-arrow-shape': 'triangle' } },
    { selector: 'edge.implements', style: { 'target-arrow-fill': 'hollow', 'line-style': 'dashed' } },
    { selector: 'edge.overrides', style: { 'target-arrow-fill': 'hollow', 'line-style': 'dotted' } },
    // A method using a field: dotted to read it, solid with a square end to write it.
    { selector: 'edge.reads', style: { 'line-style': 'dotted', 'target-arrow-shape': 'circle', 'arrow-scale': 0.6, width: 1 } },
    { selector: 'edge.writes', style: { 'target-arrow-shape': 'square', 'arrow-scale': 0.6, width: 1.5 } },
    // Naming a class without calling it: a faint, long-dashed line with an open arrow.
    { selector: 'edge.uses', style: { 'line-style': 'dashed', 'line-dash-pattern': [7, 4], 'target-arrow-shape': 'vee', 'arrow-scale': 0.7, width: 1, opacity: 0.55 } },
    { selector: 'edge.added', style: { 'line-color': p.added, 'target-arrow-color': p.added, opacity: 1 } },
    { selector: 'edge.removed', style: { 'line-color': p.removed, 'target-arrow-color': p.removed, 'line-style': 'dashed', opacity: 1 } },

    // Interaction states.
    // Only leaf nodes fade (see reapplyHighlight): fading a container would also dim everything inside it.
    { selector: 'node.faded', style: { opacity: 0.38 } },
    { selector: 'edge.faded', style: { opacity: 0.15 } },
    { selector: 'edge.hl, edge.hover', style: { 'line-color': p.accent, 'target-arrow-color': p.accent, opacity: 1, 'z-index': 10, display: 'element' } },
    // No grey press overlay: it darkens the box's fill (and can stay on when the click moves the editor).
    { selector: 'node:active, edge:active', style: { 'overlay-opacity': 0 } },
    { selector: 'core', style: { 'active-bg-opacity': 0, 'selection-box-color': p.accent, 'selection-box-opacity': 0.15, 'selection-box-border-color': p.accent } } as StylesheetJson[number],
    { selector: 'node.match', style: { 'underlay-color': p.accent, 'underlay-opacity': 0.25, 'underlay-padding': 5 } },
    { selector: 'node.caret', style: { 'underlay-color': p.accent, 'underlay-opacity': 0.35, 'underlay-padding': 4 } },
    // Selection is a blue glow around the box, so its own border (added, modified, removed) keeps its colour.
    { selector: 'node:selected', style: { 'underlay-color': p.accent, 'underlay-opacity': 0.55, 'underlay-padding': 5, 'underlay-shape': 'round-rectangle' } },

    // The paused debugger's call stack, drawn over everything else.
    { selector: 'node.stack', style: { 'underlay-color': p.stack, 'underlay-opacity': 0.3, 'underlay-padding': 5, opacity: 1 } },
    { selector: 'node.stack-top', style: { 'underlay-opacity': 0.65, 'underlay-padding': 7, 'border-color': p.stack, 'border-width': 3 } },
    {
      selector: 'edge.stack-edge',
      style: { display: 'element', 'line-color': p.stack, 'target-arrow-color': p.stack, width: 3, opacity: 1, 'z-index': 20 },
    },
    { selector: 'edge.stack-link', style: { 'line-style': 'dashed' } },
    // A traced path (Trace paths to…, Flow from an entry point): gold, over the selection highlight.
    { selector: 'node.on-path', style: { 'underlay-color': p.path, 'underlay-opacity': 0.35, 'underlay-padding': 5, opacity: 1 } },
    { selector: 'node.path-end', style: { 'border-color': p.path, 'border-width': 3 } },
    { selector: 'edge.on-path', style: { display: 'element', 'line-color': p.path, 'target-arrow-color': p.path, width: 3, opacity: 1, 'z-index': 15 } },
  ];
}

function edgeModeRules(mode: EdgeMode): StylesheetJson {
  if (mode === 'faint') return [{ selector: 'edge', style: { opacity: 0.2 } }];
  if (mode === 'selected') {
    // Changes in review stay visible; everything else appears on hover or selection.
    return [
      { selector: 'edge', style: { display: 'none' } },
      { selector: 'edge.added, edge.removed', style: { display: 'element' } },
    ];
  }
  return [];
}
