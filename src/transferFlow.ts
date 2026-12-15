import type { DirResult, WriteInfo } from "./types";

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type DropTarget = "remote" | "local" | "none";

const inside = (b: Box | null | undefined, x: number, y: number): boolean => !!b && x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;

export function dropScale(dpr: number, platform: string): number {
  return /win/i.test(platform) && !/darwin/i.test(platform) && dpr > 0 ? dpr : 1;
}

export function osDropTarget(
  pos: { x: number; y: number } | null | undefined,
  scale: number,
  boxes: { local?: Box | null; remote?: Box | null; zone?: Box | null }
): DropTarget {
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return "remote";
  if (!boxes.local && !boxes.remote && !boxes.zone) return "remote";
  const k = scale > 0 ? scale : 1;
  const x = pos.x / k;
  const y = pos.y / k;
  if (inside(boxes.remote, x, y) || inside(boxes.zone, x, y)) return "remote";
  if (inside(boxes.local, x, y)) return "local";
  return "none";
}

export function paneAt<T extends string>(boxes: Record<T, Box | null | undefined>, x: number, y: number): T | null {
  for (const k of Object.keys(boxes) as T[]) if (inside(boxes[k], x, y)) return k;
  return null;
}

export const dragPast = (x0: number, y0: number, x: number, y: number, threshold = 5): boolean => Math.hypot(x - x0, y - y0) >= threshold;

export function fileClean(info: WriteInfo | undefined): boolean {
  return !!info && !info.warning;
}

export function dirClean(r: DirResult | undefined, expected: number | undefined): boolean {
  if (!r) return false;
  if (r.warnings?.length || r.skipped?.length) return false;
  return r.count === (r.total ?? expected ?? 0);
}
