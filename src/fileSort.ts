import type { FileEntry } from "./types";

export type SortKey = "name" | "size" | "mtime";

export interface SortSpec {
  key: SortKey;
  dir: 1 | -1;
}

export const DEFAULT_SORT: SortSpec = { key: "name", dir: 1 };

export function toggleSort(cur: SortSpec, key: SortKey): SortSpec {
  return { key, dir: cur.key === key ? ((-cur.dir) as 1 | -1) : 1 };
}

export function sortRows(list: readonly FileEntry[], spec: SortSpec): FileEntry[] {
  return [...list].sort((a, b) => {
    const da = a.ftype === "dir";
    const db = b.ftype === "dir";
    if (da !== db) return da ? -1 : 1;
    if (spec.key === "size" && !da && a.size !== b.size) return (a.size - b.size) * spec.dir;
    if (spec.key === "mtime" && a.mtime !== b.mtime) return (a.mtime - b.mtime) * spec.dir;
    const byName = a.name.localeCompare(b.name);
    return spec.key === "name" ? byName * spec.dir : byName;
  });
}

export function visibleRows(
  list: readonly FileEntry[],
  filter: string,
  showHidden: boolean,
  spec: SortSpec
): FileEntry[] {
  const q = filter.trim().toLowerCase();
  const kept = list.filter((f) => (showHidden || !f.hidden) && (!q || f.name.toLowerCase().includes(q)));
  return sortRows(kept, spec);
}

export function hiddenReason(list: readonly FileEntry[], name: string, filter: string, showHidden: boolean): "filter" | "hidden" | null {
  const f = list.find((x) => x.name === name);
  if (!f) return null;
  if (!showHidden && f.hidden) return "hidden";
  const q = filter.trim().toLowerCase();
  return q && !f.name.toLowerCase().includes(q) ? "filter" : null;
}
