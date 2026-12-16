// A small right-click menu for boxes and lines on the map.

export type MenuEntry = { label: string; hint?: string; disabled?: boolean; run: () => void } | 'separator';

let open: HTMLElement | null = null;

export function closeMenu() {
  open?.remove();
  open = null;
}

/** Shows [entries] at the given page position; picking one (or clicking elsewhere) closes it. */
export function showMenu(x: number, y: number, entries: MenuEntry[]) {
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  for (const entry of entries) {
    if (entry === 'separator') {
      if (menu.lastElementChild && !menu.lastElementChild.classList.contains('sep')) menu.append(Object.assign(document.createElement('div'), { className: 'sep' }));
      continue;
    }
    const item = document.createElement('button');
    item.setAttribute('role', 'menuitem');
    item.disabled = !!entry.disabled;
    item.innerHTML = `<span></span>${entry.hint ? `<kbd></kbd>` : ''}`;
    item.querySelector('span')!.textContent = entry.label;
    if (entry.hint) item.querySelector('kbd')!.textContent = entry.hint;
    item.addEventListener('click', () => {
      closeMenu();
      entry.run();
    });
    menu.append(item);
  }
  if (menu.lastElementChild?.classList.contains('sep')) menu.lastElementChild.remove();
  document.body.append(menu);
  // Keep it on screen.
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  open = menu;
  (menu.querySelector('button:not(:disabled)') as HTMLButtonElement | null)?.focus();
}

document.addEventListener('mousedown', (e) => {
  if (open && !open.contains(e.target as Node)) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (!open) return;
  if (e.key === 'Escape') { closeMenu(); e.stopPropagation(); return; }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const items = [...open.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    e.stopPropagation();
  }
}, true);
window.addEventListener('blur', closeMenu);

/**
 * Asks for a line of text in a small box at the given position (window.prompt is not available
 * in VS Code webviews). Resolves null when cancelled.
 */
export function askText(x: number, y: number, label: string, initial = ''): Promise<string | null> {
  closeMenu();
  return new Promise((resolve) => {
    const box = document.createElement('form');
    box.className = 'menu ask';
    box.innerHTML = '<label></label><input type="text" spellcheck="false" /><div class="row"><button type="submit">OK</button><button type="button">Cancel</button></div>';
    box.querySelector('label')!.textContent = label;
    const input = box.querySelector('input')!;
    input.value = initial;
    const done = (value: string | null) => {
      box.remove();
      if (open === box) open = null;
      resolve(value);
    };
    box.addEventListener('submit', (e) => { e.preventDefault(); done(input.value.trim() || null); });
    box.querySelector('button[type=button]')!.addEventListener('click', () => done(null));
    input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } });
    document.body.append(box);
    const r = box.getBoundingClientRect();
    box.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
    box.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
    open = box;
    input.focus();
    input.select();
  });
}

/**
 * Asks the user to pick one of [items], filtering as they type (Enter takes the first match).
 * Resolves the picked item, or null when cancelled.
 */
export function pickFrom<T>(x: number, y: number, label: string, items: T[], text: (item: T) => string, detail?: (item: T) => string): Promise<T | null> {
  closeMenu();
  return new Promise((resolve) => {
    const box = document.createElement('div');
    box.className = 'menu ask pick';
    box.innerHTML = '<label></label><input type="text" spellcheck="false" placeholder="Type to filter" /><div class="list"></div>';
    box.querySelector('label')!.textContent = label;
    const input = box.querySelector('input')!;
    const list = box.querySelector<HTMLElement>('.list')!;
    let shown: T[] = [];
    const done = (value: T | null) => {
      box.remove();
      if (open === box) open = null;
      resolve(value);
    };
    const refresh = () => {
      const q = input.value.trim().toLowerCase();
      shown = items.filter((i) => text(i).toLowerCase().includes(q)).slice(0, 12);
      list.innerHTML = '';
      for (const item of shown) {
        const b = document.createElement('button');
        b.type = 'button';
        b.innerHTML = '<span></span><kbd></kbd>';
        b.querySelector('span')!.textContent = text(item);
        b.querySelector('kbd')!.textContent = detail?.(item) ?? '';
        b.addEventListener('click', () => done(item));
        list.append(b);
      }
      if (!shown.length) list.innerHTML = '<p class="none">No match</p>';
    };
    input.addEventListener('input', refresh);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); done(null); }
      if (e.key === 'Enter' && shown[0]) done(shown[0]);
    });
    refresh();
    document.body.append(box);
    const r = box.getBoundingClientRect();
    box.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
    box.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
    open = box;
    input.focus();
  });
}
