export type NavGuard = () => Promise<boolean>;

let current: NavGuard | null = null;

export function setNavGuard(g: NavGuard | null): void {
  current = g;
}

export function clearNavGuard(g: NavGuard): void {
  if (current === g) current = null;
}

let pending = false;

export function guarded(go: () => void): void {
  const g = current;
  if (!g) return go();
  if (pending) return;
  pending = true;
  void g()
    .then((ok) => {
      pending = false;
      if (ok) go();
    })
    .catch(() => {
      pending = false;
    });
}
