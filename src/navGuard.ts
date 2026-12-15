export type NavGuard = () => Promise<boolean>;

let current: NavGuard | null = null;

export function setNavGuard(g: NavGuard | null): void {
  current = g;
}

export function clearNavGuard(g: NavGuard): void {
  if (current === g) current = null;
}

export function guarded(go: () => void): void {
  if (!current) return go();
  void current().then((ok) => ok && go());
}
