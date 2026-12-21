// The user's settings: how the map looks, lays out, and answers the mouse and keyboard. Kept by the
// host for the user (not the project), so they follow the user to every project.

import type { EdgeMode } from './style';

export type ActionId =
  | 'goto' | 'fit' | 'open' | 'up' | 'undo' | 'caller' | 'callee' | 'prevAlt' | 'nextAlt'
  | 'clear' | 'relayout' | 'panel' | 'review' | 'settings';

export interface Settings {
  theme: 'ide' | 'light' | 'dark';
  /** Colours for added / modified / removed: the usual green, orange, red, or a colour-blind-safe set. */
  changeColors: 'standard' | 'colorblind';
  textSize: 'small' | 'normal' | 'large';
  lineStyle: 'rounded' | 'square' | 'curved';
  /** Box spacing: tighter on big maps (auto), or always one or the other. */
  density: 'auto' | 'comfortable' | 'compact';
  /** Callers above callees (down), or to their left (right). */
  direction: 'down' | 'right';
  lines: EdgeMode;
  /** What a drag on a box does: move the view, or move the box. */
  drag: 'view' | 'boxes';
  rightDragPans: boolean;
  middleDragPans: boolean;
  /** The mouse wheel zooms, or scrolls the map (Ctrl+wheel zooms). */
  wheel: 'zoom' | 'scroll';
  openOnClick: boolean;
  followCaret: boolean;
  /** A project with more classes than this opens on the Packages view. */
  packagesAbove: number;
  keys: Record<ActionId, string[]>;
}

/** What each shortcut does, in the order the Settings dialog lists them. */
export const ACTIONS: Array<[ActionId, string]> = [
  ['goto', 'Go to symbol'],
  ['open', 'Open the code (a method) or drill in (a package or class)'],
  ['up', 'Up one level'],
  ['caller', 'Go to a caller'],
  ['callee', 'Go to a callee'],
  ['prevAlt', 'Previous caller or callee'],
  ['nextAlt', 'Next caller or callee'],
  ['fit', 'Fit the map to the view'],
  ['relayout', 'Lay out again'],
  ['undo', 'Undo moving a box'],
  ['clear', 'Clear the selection, path or menu'],
  ['panel', 'Show or hide the side panel'],
  ['review', 'Review changes on or off'],
  ['settings', 'Open Settings'],
];

export const DEFAULTS: Settings = {
  theme: 'ide',
  changeColors: 'standard',
  textSize: 'normal',
  lineStyle: 'rounded',
  density: 'auto',
  direction: 'down',
  lines: 'all',
  drag: 'view',
  rightDragPans: true,
  middleDragPans: true,
  wheel: 'zoom',
  openOnClick: true,
  followCaret: true,
  packagesAbove: 300,
  keys: {
    goto: ['/', 'Ctrl+N'],
    open: ['Enter'],
    up: ['Backspace'],
    caller: ['ArrowUp'],
    callee: ['ArrowDown'],
    prevAlt: ['ArrowLeft'],
    nextAlt: ['ArrowRight'],
    fit: ['F'],
    relayout: ['L'],
    undo: ['Ctrl+Z'],
    clear: ['Escape'],
    panel: ['P'],
    review: ['R'],
    settings: ['Ctrl+,'],
  },
};

/** Saved settings over the defaults: a missing or unknown value falls back to its default. */
export function readSettings(json: string | undefined): Settings {
  let saved: Partial<Settings> = {};
  try { saved = json ? JSON.parse(json) : {}; } catch { /* ignore a damaged value */ }
  return { ...DEFAULTS, ...saved, keys: { ...DEFAULTS.keys, ...(saved.keys ?? {}) } };
}

/** "Ctrl+Shift+K" for a key press: modifiers in a fixed order, a letter in upper case. */
export function keyName(e: KeyboardEvent): string {
  const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && key.length > 1 && 'Shift', e.metaKey && 'Meta'].filter(Boolean);
  return [...mods, key === ' ' ? 'Space' : key].join('+');
}

/** The action [e] is bound to, if any. A bare "/" also matches with Shift held (keyboards that need it). */
export function actionFor(s: Settings, e: KeyboardEvent): ActionId | undefined {
  const name = keyName(e);
  return (Object.keys(s.keys) as ActionId[]).find((a) => s.keys[a].some((k) => k === name || (k.length === 1 && k === e.key)));
}

const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta']);

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

/**
 * Opens the Settings dialog. Every change is applied and reported through [onChange] at once;
 * closing just closes. [onChange] gets the whole new settings.
 */
export function openSettingsDialog(current: Settings, onChange: (s: Settings) => void) {
  document.getElementById('settings-dialog')?.remove();
  let s: Settings = structuredClone(current);
  const box = document.createElement('div');
  box.id = 'settings-dialog';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', 'ReviewMap settings');

  const select = (key: keyof Settings, label: string, options: Array<[string, string]>, hint = '') =>
    `<label class="row"><span>${label}${hint ? `<small>${hint}</small>` : ''}</span><select data-key="${key}">${options
      .map(([v, t]) => `<option value="${v}"${String(s[key]) === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`;
  const check = (key: keyof Settings, label: string, hint = '') =>
    `<label class="row"><span>${label}${hint ? `<small>${hint}</small>` : ''}</span><input type="checkbox" data-key="${key}"${s[key] ? ' checked' : ''} /></label>`;

  const render = () => {
    box.innerHTML = `<div class="panel">
      <div class="head"><h2>Settings</h2><button data-act="close" title="Close (Esc)">✕</button></div>
      <div class="body">
        <h3>Appearance</h3>
        ${select('theme', 'Theme', [['ide', 'Follow the IDE'], ['light', 'Light'], ['dark', 'Dark']])}
        ${select('changeColors', 'Change colours', [['standard', 'Green, orange, red'], ['colorblind', 'Colour-blind safe (blue, orange, purple)']])}
        ${select('textSize', 'Text size', [['small', 'Small'], ['normal', 'Normal'], ['large', 'Large']])}
        ${select('lineStyle', 'Lines', [['rounded', 'Right angles, rounded'], ['square', 'Right angles, square'], ['curved', 'Curves (faster on very big maps)']])}
        ${select('lines', 'Show lines', [['all', 'All'], ['faint', 'Faint until hovered'], ['selected', 'Only for the selection']])}
        ${select('density', 'Spacing', [['auto', 'Automatic (tighter on big maps)'], ['comfortable', 'Comfortable'], ['compact', 'Compact']])}
        <h3>Layout</h3>
        ${select('direction', 'Direction', [['down', 'Top to bottom (callers above)'], ['right', 'Left to right (callers on the left)']])}
        <label class="row"><span>Open big projects on the Packages view<small>above this many classes</small></span><input type="number" min="0" step="50" data-key="packagesAbove" value="${s.packagesAbove}" /></label>
        <h3>Mouse</h3>
        ${select('drag', 'Dragging on a box', [['view', 'Moves the view (Alt-drag moves the box)'], ['boxes', 'Moves the box']])}
        ${check('rightDragPans', 'Right-drag moves the view', 'a right-click without moving still opens the menu')}
        ${check('middleDragPans', 'Middle-drag moves the view')}
        ${select('wheel', 'Mouse wheel', [['zoom', 'Zooms'], ['scroll', 'Scrolls the map (Ctrl+wheel zooms)']])}
        <h3>Behaviour</h3>
        ${check('openOnClick', 'Clicking a box shows its code in the editor')}
        ${check('followCaret', 'Follow the editor caret on the map')}
        <h3>Keyboard</h3>
        <p class="note">Click a shortcut to remove it; <b>+</b> records a new one (press the keys).</p>
        ${ACTIONS.map(([id, label]) => `<div class="row keys"><span>${label}</span><span class="chips">${s.keys[id]
          .map((k, i) => `<button class="chip" data-act="unbind" data-action="${id}" data-i="${i}" title="Remove">${esc(k)}</button>`).join('')}
          <button class="chip add" data-act="record" data-action="${id}" title="Add a shortcut">+</button></span></div>`).join('')}
      </div>
      <div class="foot"><button data-act="reset">Reset all to defaults</button><button data-act="close">Done</button></div>
    </div>`;
  };

  const commit = () => onChange(structuredClone(s));
  box.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const key = el.dataset.key as keyof Settings | undefined;
    if (!key) return;
    const value = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked
      : el instanceof HTMLInputElement && el.type === 'number' ? Math.max(0, Number(el.value) || 0) : el.value;
    s = { ...s, [key]: value };
    commit();
  });
  box.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (!btn) { if (e.target === box) close(); return; }
    const act = btn.dataset.act;
    const action = btn.dataset.action as ActionId | undefined;
    if (act === 'close') close();
    else if (act === 'reset') { s = structuredClone(DEFAULTS); render(); commit(); }
    else if (act === 'unbind' && action) {
      s.keys[action] = s.keys[action].filter((_, i) => i !== Number(btn.dataset.i));
      render(); commit();
    } else if (act === 'record' && action) {
      btn.textContent = 'press keys…';
      btn.classList.add('recording');
      const onKey = (k: KeyboardEvent) => {
        if (MODIFIER_KEYS.has(k.key)) return;
        k.preventDefault();
        k.stopPropagation();
        window.removeEventListener('keydown', onKey, true);
        if (k.key !== 'Escape') {
          const name = keyName(k);
          // A key does one thing: taken from whatever had it before.
          for (const id of Object.keys(s.keys) as ActionId[]) s.keys[id] = s.keys[id].filter((x) => x !== name);
          s.keys[action] = [...s.keys[action], name];
          commit();
        }
        render();
      };
      window.addEventListener('keydown', onKey, true);
    }
  });
  const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !box.querySelector('.recording')) { e.stopPropagation(); close(); } };
  const close = () => { box.remove(); window.removeEventListener('keydown', onEsc, true); };
  window.addEventListener('keydown', onEsc, true);
  render();
  document.body.append(box);
}
