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
}

export function palette(t: Theme): Palette {
  return t.dark
    ? {
        bg: t.background || '#1e1f22', fg: t.foreground || '#dfe1e5', muted: '#868a91',
        container: '#2b2d30', containerBorder: '#4e5157',
        cls: '#2d3f57', iface: '#2f4434', enm: '#4a3f2c', method: '#393b40', edge: '#7a7e85',
        accent: '#548af7', added: '#5fb865', modified: '#e0a845', removed: '#e06c6c',
        up: '#4fb3e8', down: '#b18cf0', entry: '#3fc1b0', stack: '#f2709c',
      }
    : {
        bg: t.background || '#ffffff', fg: t.foreground || '#1e1f22', muted: '#6c707e',
        container: '#f2f3f5', containerBorder: '#c9ccd6',
        cls: '#dde8fb', iface: '#dff1df', enm: '#f6ead3', method: '#eceef2', edge: '#8c909c',
        accent: '#3574f0', added: '#2f9e44', modified: '#c27d0e', removed: '#d63c3c',
        up: '#1a8fcc', down: '#7c4dd6', entry: '#12968a', stack: '#d6336c',
      };
}

/** How call lines are drawn when nothing is selected: all, faint, or only for the selected or hovered node. */
export type EdgeMode = 'all' | 'faint' | 'selected';

export function stylesheet(t: Theme, edgeMode: EdgeMode = 'faint'): StylesheetJson {
  const p = palette(t);
  return [
    {
      selector: 'node',
      style: {
        label: 'data(label)', color: p.fg, 'font-size': 11, 'font-family': 'Inter, Segoe UI, system-ui, sans-serif',
        'text-valign': 'center', 'text-halign': 'center', shape: 'round-rectangle',
        width: 'data(w)', height: 28, 'background-color': p.cls, 'border-width': 1, 'border-color': p.containerBorder,
      },
    },
    { selector: 'node.package', style: { 'background-color': p.container, 'font-weight': 'bold' } },
    { selector: 'node.interface', style: { 'background-color': p.iface, 'border-style': 'dashed' } },
    { selector: 'node.enum', style: { 'background-color': p.enm } },
    { selector: 'node.method', style: { 'background-color': p.method, height: 22, 'font-size': 10 } },
    {
      selector: ':parent',
      style: {
        'text-valign': 'top', 'text-halign': 'center', 'text-margin-y': -4, 'background-opacity': 0.45,
        'background-color': p.container, 'border-color': p.containerBorder, padding: '14px', 'font-size': 11,
        color: p.muted, 'font-weight': 'bold',
      },
    },
    { selector: ':parent.class, :parent.interface, :parent.enum', style: { 'background-color': p.cls, 'background-opacity': 0.25 } },

    // Review roles: what changed, what calls it (up), what it calls (down).
    { selector: 'node.role-context', style: { opacity: 0.5 } },
    { selector: 'node.role-up', style: { 'border-color': p.up, 'border-width': 2 } },
    { selector: 'node.role-down', style: { 'border-color': p.down, 'border-width': 2 } },
    { selector: 'node.entry', style: { 'border-color': p.entry, 'border-style': 'double', 'border-width': 4 } },
    { selector: 'node.touched', style: { 'border-color': p.modified, 'border-style': 'dashed', 'border-width': 1.5 } },
    { selector: 'node.role-changed', style: { 'border-color': p.modified, 'border-width': 3, 'border-style': 'solid' } },
    { selector: 'node.modified', style: { 'border-color': p.modified, 'border-width': 3, 'border-style': 'solid' } },
    { selector: 'node.added', style: { 'border-color': p.added, 'border-width': 3, 'border-style': 'solid' } },
    { selector: 'node.removed', style: { 'border-color': p.removed, 'border-width': 3, 'border-style': 'dashed', opacity: 0.75 } },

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
    { selector: 'edge.added', style: { 'line-color': p.added, 'target-arrow-color': p.added, opacity: 1 } },
    { selector: 'edge.removed', style: { 'line-color': p.removed, 'target-arrow-color': p.removed, 'line-style': 'dashed', opacity: 1 } },

    // Interaction states.
    // Only leaf nodes fade (see reapplyHighlight): fading a container would also dim everything inside it.
    { selector: 'node.faded', style: { opacity: 0.38 } },
    { selector: 'edge.faded', style: { opacity: 0.15 } },
    { selector: 'edge.hl, edge.hover', style: { 'line-color': p.accent, 'target-arrow-color': p.accent, opacity: 1, 'z-index': 10, display: 'element' } },
    { selector: 'node:selected', style: { 'border-color': p.accent, 'border-width': 3 } },
    { selector: 'node.match', style: { 'underlay-color': p.accent, 'underlay-opacity': 0.25, 'underlay-padding': 5 } },
    { selector: 'node.caret', style: { 'underlay-color': p.accent, 'underlay-opacity': 0.35, 'underlay-padding': 4 } },

    // The paused debugger's call stack, drawn over everything else.
    { selector: 'node.stack', style: { 'underlay-color': p.stack, 'underlay-opacity': 0.3, 'underlay-padding': 5, opacity: 1 } },
    { selector: 'node.stack-top', style: { 'underlay-opacity': 0.65, 'underlay-padding': 7, 'border-color': p.stack, 'border-width': 3 } },
    {
      selector: 'edge.stack-edge',
      style: { display: 'element', 'line-color': p.stack, 'target-arrow-color': p.stack, width: 3, opacity: 1, 'z-index': 20 },
    },
    { selector: 'edge.stack-link', style: { 'line-style': 'dashed' } },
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
