import { errText } from "./execNote";
import type { FileEntry, FsInfo, RemoveItem, RemoveReport, RemoveTarget } from "./types";

export type Verdict = { ok: true; nonEmpty: string[] } | { ok: false };

export function checkInspect(items: readonly RemoveTarget[], infos: readonly FsInfo[]): Verdict {
  if (infos.length !== items.length) return { ok: false };
  const nonEmpty: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const info = infos[i];
    if (!info || info.error || info.name !== it.name || info.ftype !== it.ftype) return { ok: false };
    if (it.ftype === "dir" && info.children !== 0) nonEmpty.push(it.name);
  }
  return { ok: true, nonEmpty };
}

export function toTargets(entries: readonly FileEntry[]): RemoveTarget[] {
  const seen = new Set<string>();
  const out: RemoveTarget[] = [];
  for (const e of entries) {
    if (e.name === "." || e.name === ".." || !e.name || seen.has(e.name)) continue;
    if (e.ftype !== "dir" && e.ftype !== "file" && e.ftype !== "link") continue;
    seen.add(e.name);
    out.push({ name: e.name, ftype: e.ftype });
  }
  return out;
}

export function withRecursive(items: readonly RemoveTarget[], nonEmpty: readonly string[], consent: boolean): RemoveTarget[] {
  return items.map((it) => ({ ...it, recursive: it.ftype === "dir" && nonEmpty.includes(it.name) && consent }));
}

export function stillListed(items: readonly RemoveTarget[], files: readonly FileEntry[]): boolean {
  return items.every((it) => files.some((f) => f.name === it.name && f.ftype === it.ftype));
}

export const isGone = (it: RemoveItem): boolean => it.status === "removed" || it.status === "deleted_permanently";

export function nearestRemaining(order: readonly string[], targets: readonly string[], report: RemoveReport | null): string | null {
  const gone = new Set(report ? report.items.filter(isGone).map((i) => i.name) : targets);
  const first = order.findIndex((n) => gone.has(n));
  if (first < 0) return null;
  for (let i = first + 1; i < order.length; i++) if (!gone.has(order[i])) return order[i];
  for (let i = first - 1; i >= 0; i--) if (!gone.has(order[i])) return order[i];
  return null;
}

const STATUS_TEXT: Record<string, string> = {
  removed: "удалено",
  deleted_permanently: "Windows удалила безвозвратно (не поместилось в корзину)",
  partial: "удалено частично",
  failed: "не удалось",
  unknown: "результат неизвестен",
  not_started: "не тронуто",
  cancelled: "остановлено, не тронуто",
  changed: "объект изменился, пропущен",
  missing: "уже отсутствует",
  unavailable: "корзина недоступна",
  not_empty: "папка не пуста, ничего не удалено",
};

export function itemLine(it: RemoveItem, tr: (s: string) => string): string {
  const base = tr(STATUS_TEXT[it.status] ?? "не удалось");
  if (it.status === "removed" || it.status === "deleted_permanently") return base;
  const detail = it.code ? errText(`${it.code}\t${it.message ?? ""}`.trimEnd(), tr) : it.message ?? "";
  return detail ? `${base}: ${detail}` : base;
}

export interface Outcome {
  gone: number;
  total: number;
  unknown: boolean;
  problems: RemoveItem[];
  unavailable: RemoveItem[];
}

export function outcome(r: RemoveReport): Outcome {
  return {
    gone: r.items.filter(isGone).length,
    total: r.items.length,
    unknown: r.unknown || r.items.some((i) => i.status === "unknown"),
    problems: r.items.filter((i) => !isGone(i)),
    unavailable: r.items.filter((i) => i.status === "unavailable"),
  };
}
