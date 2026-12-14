import type { FileEntry } from "./types";

export function localCaseInsensitive(): boolean {
  const p = typeof navigator === "undefined" ? "" : `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
  return /mac|win/i.test(p);
}

const fold = (s: string, ci: boolean): string => (ci ? s.toLowerCase() : s);

export function findEntry<T extends { name: string }>(entries: readonly T[], name: string, ci: boolean): T | undefined {
  const k = fold(name, ci);
  return entries.find((e) => fold(e.name, ci) === k);
}

export function copyName(name: string, taken: Iterable<string>, ci = false): string {
  const used = new Set([...taken].map((n) => fold(n, ci)));
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0;
  const stem = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : "";
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!used.has(fold(candidate, ci))) return candidate;
  }
}

export interface TargetPick {
  entries: FileEntry[];
  ci: boolean;
  srcIsDir: boolean | null;
}

export function replaceAllowed(hit: FileEntry, srcIsDir: boolean | null): boolean {
  return hit.ftype === "dir" ? srcIsDir === true : srcIsDir !== true;
}

export function splitDest(dest: string): { dir: string; name: string } {
  const i = Math.max(dest.lastIndexOf("/"), dest.lastIndexOf("\\"));
  const dir = i <= 0 ? dest.slice(0, i + 1) || "/" : dest.slice(0, i);
  return { dir: /^[A-Za-z]:$/.test(dir) ? dest.slice(0, i + 1) : dir, name: dest.slice(i + 1) };
}

export function downloadMode(entries: readonly FileEntry[], name: string, ci: boolean): "create" | "replace" {
  const hit = findEntry(entries, name, ci);
  return hit && hit.ftype !== "dir" ? "replace" : "create";
}
