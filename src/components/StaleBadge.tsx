import { useT } from "../i18n";
import type { Runtime } from "../types";

export function staleMinutes(rt: Runtime | undefined, now: number): number | null {
  if (!rt?.stale || !rt.metrics) return null;
  return Math.max(1, Math.round((now - rt.metrics.ts) / 60000));
}

export function StaleBadge({ runtime }: { runtime: Runtime | undefined }) {
  const t = useT();
  const n = staleMinutes(runtime, Date.now());
  if (n === null) return null;
  return (
    <span className="mono" style={{ fontSize: 10.5, color: "var(--yellow)" }}>
      {t("данные устарели")} · {n} {t("мин")}
    </span>
  );
}
