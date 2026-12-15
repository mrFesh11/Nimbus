export type NavGuard = () => Promise<boolean>;

let current: NavGuard | null = null;

export function setNavGuard(g: NavGuard | null): void {
  current = g;
}

export function clearNavGuard(g: NavGuard): void {
  if (current === g) current = null;
}

interface Pending {
  rank: number;
  go: () => void;
  cancels: (() => void)[];
}

let pending: Pending | null = null;

export function guarded(go: () => void, opts: { rank?: number; cancelled?: () => void } = {}): void {
  const g = current;
  if (!g) return go();
  const rank = opts.rank ?? 0;
  if (pending) {
    if (rank > pending.rank) {
      pending.rank = rank;
      pending.go = go;
    }
    if (opts.cancelled) pending.cancels.push(opts.cancelled);
    return;
  }
  const p: Pending = { rank, go, cancels: opts.cancelled ? [opts.cancelled] : [] };
  pending = p;
  const settle = (ok: boolean) => {
    if (pending === p) pending = null;
    if (ok) p.go();
    else p.cancels.forEach((c) => c());
  };
  void g().then(settle, () => settle(false));
}
