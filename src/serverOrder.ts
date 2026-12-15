export function ordered<T extends { id: string }>(items: readonly T[], order: readonly string[]): T[] {
  const byId = new Map(items.map((i) => [i.id, i]));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const id of order) {
    const item = byId.get(id);
    if (item && !seen.has(id)) {
      seen.add(id);
      out.push(item);
    }
  }
  for (const item of items) if (!seen.has(item.id)) out.push(item);
  return out;
}

export function moveTo(ids: readonly string[], id: string, index: number): string[] {
  const from = ids.indexOf(id);
  if (from < 0) return [...ids];
  const rest = ids.filter((x) => x !== id);
  const at = Math.max(0, Math.min(rest.length, index > from ? index - 1 : index));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

export function stepMove(ids: readonly string[], id: string, delta: -1 | 1): string[] {
  const from = ids.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= ids.length) return [...ids];
  const next = [...ids];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

export interface Box {
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

export function dropIndex(boxes: readonly Box[], x: number, y: number, axis: "list" | "grid"): number {
  if (axis === "list") return boxes.filter((b) => b.top + b.height / 2 < y).length;
  let best = 0;
  let bestD = Infinity;
  boxes.forEach((b, i) => {
    const d = Math.hypot(b.left + b.width / 2 - x, b.top + b.height / 2 - y);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  const b = boxes[best];
  return b ? best + (x > b.left + b.width / 2 ? 1 : 0) : 0;
}
