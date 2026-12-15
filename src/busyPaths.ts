import { localPaths, remotePaths } from "./paths";

export type BusySide = "local" | "remote";

interface Slot {
  scope: string;
  path: string;
}

const within = (inner: string, outer: string): boolean => {
  if (inner === outer) return true;
  const base = outer.replace(/[\\/]+$/, "");
  return inner.startsWith(base + "/") || inner.startsWith(base + "\\");
};

export class BusyPaths {
  private slots = new Map<string, Slot>();

  constructor(private readonly caseInsensitive: boolean) {}

  private slot(side: BusySide, serverId: string, path: string): [string, Slot] {
    const ops = side === "local" ? localPaths : remotePaths;
    const norm = ops.normalize(path);
    const folded = side === "local" && this.caseInsensitive ? norm.toLowerCase() : norm;
    const scope = `${side}:${side === "remote" ? serverId : ""}`;
    return [`${scope}:${folded}`, { scope, path: folded }];
  }

  has(side: BusySide, serverId: string, path: string): boolean {
    const [, s] = this.slot(side, serverId, path);
    for (const o of this.slots.values())
      if (o.scope === s.scope && (within(s.path, o.path) || within(o.path, s.path))) return true;
    return false;
  }

  claim(side: BusySide, serverId: string, path: string): boolean {
    if (this.has(side, serverId, path)) return false;
    const [key, s] = this.slot(side, serverId, path);
    this.slots.set(key, s);
    return true;
  }

  release(side: BusySide, serverId: string, path: string): void {
    this.slots.delete(this.slot(side, serverId, path)[0]);
  }

  get size(): number {
    return this.slots.size;
  }
}
