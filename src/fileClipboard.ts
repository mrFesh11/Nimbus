import type { PathOps } from "./paths";
import type { FileEntry } from "./types";

export type ClipSide = "L" | "R";

export interface ClipItem {
  name: string;
  ftype: FileEntry["ftype"];
}

export interface Clip {
  op: "copy" | "cut";
  side: ClipSide;
  serverId: string;
  connKey: string;
  dir: string;
  items: ClipItem[];
}

let current: Clip | null = null;

export const getClip = (): Clip | null => current;
export const setClip = (c: Clip | null): void => {
  current = c;
};
export const clearClip = (): void => {
  current = null;
};

export function clipFrom(op: Clip["op"], side: ClipSide, serverId: string, connKey: string, dir: string, entries: readonly FileEntry[]): Clip | null {
  const items = entries.filter((e) => e.name !== ".." && e.name !== "." && e.ftype !== "other").map((e) => ({ name: e.name, ftype: e.ftype }));
  return items.length ? { op, side, serverId, connKey, dir, items } : null;
}

export const usable = (c: Clip, key: string): boolean => c.side === "L" || c.connKey === key;

export function insideSelf(ops: PathOps, srcDir: string, names: readonly string[], dest: string, ci = false): string | null {
  const fold = (s: string) => (ci ? s.toLowerCase() : s);
  const d = fold(ops.normalize(dest));
  for (const n of names) {
    const p = fold(ops.normalize(ops.join(srcDir, n)));
    const base = p.replace(/[\\/]+$/, "");
    if (d === p || d.startsWith(base + "/") || d.startsWith(base + "\\")) return n;
  }
  return null;
}

export function sameDir(ops: PathOps, a: string, b: string, ci = false): boolean {
  const fold = (s: string) => (ci ? s.toLowerCase() : s);
  return fold(ops.normalize(a)) === fold(ops.normalize(b));
}
