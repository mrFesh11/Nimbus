export interface Selection {
  names: string[];
  anchor: string | null;
}

export const EMPTY_SELECTION: Selection = { names: [], anchor: null };

export interface ClickMods {
  ctrl: boolean;
  shift: boolean;
}

const UP = "..";

export function clickSelect(sel: Selection, visible: readonly string[], name: string, mods: ClickMods): Selection {
  if (name === UP) return mods.ctrl || mods.shift ? sel : EMPTY_SELECTION;
  if (!visible.includes(name)) return sel;
  if (mods.shift && sel.anchor !== null && visible.includes(sel.anchor)) {
    const a = visible.indexOf(sel.anchor);
    const b = visible.indexOf(name);
    const range = visible.slice(Math.min(a, b), Math.max(a, b) + 1).filter((n) => n !== UP);
    const names = mods.ctrl ? [...sel.names.filter((n) => !range.includes(n)), ...range] : range;
    return { names, anchor: sel.anchor };
  }
  if (mods.ctrl) {
    const has = sel.names.includes(name);
    return { names: has ? sel.names.filter((n) => n !== name) : [...sel.names, name], anchor: name };
  }
  return { names: [name], anchor: name };
}

export function selectAll(visible: readonly string[], sel: Selection): Selection {
  const names = visible.filter((n) => n !== UP);
  const anchor = sel.anchor !== null && names.includes(sel.anchor) ? sel.anchor : names[0] ?? null;
  return { names, anchor };
}

export function contextSelect(sel: Selection, name: string): Selection {
  if (name === UP) return EMPTY_SELECTION;
  return sel.names.includes(name) ? sel : { names: [name], anchor: name };
}

export function effective(sel: Selection, visible: readonly string[]): string[] {
  const set = new Set(sel.names);
  return visible.filter((n) => n !== UP && set.has(n));
}

export function stepSelect(sel: Selection, visible: readonly string[], delta: 1 | -1, extend: boolean): Selection {
  const rows = visible.filter((n) => n !== UP);
  if (rows.length === 0) return EMPTY_SELECTION;
  const live = effective(sel, rows);
  const focus = live.length ? live[live.length - 1] : null;
  const from = focus !== null ? rows.indexOf(focus) : -1;
  const idx = from < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, from + delta));
  const next = rows[idx];
  if (extend && sel.anchor !== null && rows.includes(sel.anchor)) {
    const a = rows.indexOf(sel.anchor);
    return { names: rows.slice(Math.min(a, idx), Math.max(a, idx) + 1), anchor: sel.anchor };
  }
  return { names: [next], anchor: next };
}
