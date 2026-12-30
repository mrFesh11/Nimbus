import { useEffect, useState } from "react";
import type { Runtime, ServerCfg } from "../types";
import { readHistory, minutes, type Period } from "../history";
import { agentEnd, readAgent } from "../agent/store";
import { metaOf } from "../agent/api";
import { derive, type Point } from "../agent/derive";
import { analyze, describe, gapLimit, report, utc, type Analysis, type Thresholds } from "../agent/incidents";
import { copyText } from "../termKeys";

type Tr = (ru: string, en: string) => string;

export function pointsFromHist(h: Runtime["hist"]): Point[] {
  return h.ts
    .map((ts, i) => ({
      ts,
      cpu: h.cpu[i] ?? null,
      ram: h.ram[i] ?? null,
      disk: h.disk[i] ?? null,
      rx: h.net[i] ?? null,
      tx: null,
      load1: h.load[i] ?? null,
      cpus: null,
      uptime: null,
      boot: null,
    }))
    .filter((p) => p.cpu !== null || p.ram !== null || p.disk !== null || p.load1 !== null);
}

export type Loaded = Analysis & { pendingFrom: number | null };

export function agentAnalysis(points: Point[], lastSync: number | null, thresholds: Thresholds, from: number, now: number, cpus: number | null): Loaded {
  const to = agentEnd(points.length ? points[points.length - 1].ts : null, lastSync, now) ?? now;
  const a = analyze(points, thresholds, from, to, "agent", cpus);
  return { ...a, pendingFrom: now - to > gapLimit(a.step ?? 60_000) ? to : null };
}

export const pendingText = (at: number, tr: Tr) =>
  tr(`Данные агента догружены до ${utc(at)} UTC — более поздние ещё не загружены, это не пропуск замеров.`, `Agent data is loaded up to ${utc(at)} UTC — later samples are not loaded yet, this is not a gap.`);

export async function loadAnalysis(server: ServerCfg, period: Period, thresholds: Thresholds, cpus: number | null, now = Date.now()): Promise<Loaded> {
  const from = now - period * 86400_000;
  const [raw, meta] = await Promise.all([readAgent(server.id, from / 1000 - 600, now / 1000), metaOf(server)]);
  const points = derive(raw).filter((p) => p.ts >= from);
  if (points.length >= 2) return agentAnalysis(points, meta.lastSync, thresholds, from, now, cpus);
  return { ...analyze(pointsFromHist(await readHistory(server.id, period, now)), thresholds, from, now, "app", cpus, undefined, minutes[period] * 60000), pendingFrom: null };
}

export function IncidentsPanel({ server, thresholds, cpus, rev, tr }: {
  server: ServerCfg; thresholds: Thresholds; cpus: number | null; rev: number; tr: Tr;
}) {
  const [period, setPeriod] = useState<Period>(1);
  const [state, setState] = useState<{ key: string; a?: Loaded; error?: boolean }>();
  const [note, setNote] = useState<string | null>(null);
  const key = JSON.stringify([server.id, server.host, server.port, period, thresholds, cpus, rev]);

  useEffect(() => {
    if (typeof indexedDB === "undefined") return;
    let live = true;
    setNote(null);
    loadAnalysis(server, period, thresholds, cpus).then(
      (a) => live && setState({ key, a }),
      () => live && setState({ key, error: true })
    );
    return () => {
      live = false;
    };
  }, [key]);

  const a = state?.key === key ? state.a : undefined;
  const copy = async () => {
    if (!a) return;
    const ok = await copyText(report(a, server.name, tr) + (a.pendingFrom !== null ? `\n${pendingText(a.pendingFrom, tr)}` : ""));
    setNote(ok ? tr("отчёт скопирован", "report copied") : tr("не удалось скопировать", "could not copy"));
  };

  return (
    <div className="card" style={{ gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span className="card-label" style={{ flex: 1 }}>{tr("События по метрикам", "Metric events")}</span>
        <div className="history-range" role="group" aria-label={tr("Период событий", "Event range")}>
          {([1, 7, 30] as const).map((p) => (
            <button type="button" key={p} aria-pressed={p === period} onClick={() => setPeriod(p)}>
              {p === 1 ? tr("Сутки", "24 hours") : p === 7 ? tr("Неделя", "Week") : tr("Месяц", "Month")}
            </button>
          ))}
        </div>
        <button type="button" className="btn-ghost" style={{ padding: "6px 11px" }} disabled={!a} aria-disabled={!a} onClick={() => void copy()}>
          {tr("Скопировать отчёт", "Copy report")}
        </button>
      </div>
      {state?.key !== key ? (
        <div className="card-sub">{tr("Загрузка…", "Loading…")}</div>
      ) : state.error || !a ? (
        <div className="card-sub" style={{ color: "var(--red)" }}>{tr("Не удалось прочитать историю", "Could not read history")}</div>
      ) : (
        <>
          <div className="card-sub">
            {a.source === "agent"
              ? tr(`по данным агента · замеров ${a.samples}`, `from agent data · ${a.samples} samples`)
              : tr(`по средним из опросов приложения · интервалов ${a.samples} — короткие пики могут сгладиться`, `from app poll averages · ${a.samples} intervals — short spikes may be smoothed out`)}
            {a.coverage !== null ? ` · ${tr("покрытие", "coverage")} ${Math.round(a.coverage * 100)}%` : ""}
          </div>
          <div className="card-sub">
            {tr(
              `Пороги из настроек: CPU ${thresholds.cpu}%, RAM ${thresholds.ram}%, диск ${thresholds.disk}%; load ${thresholds.loadPerCpu} на vCPU; событие — от 5 мин.`,
              `Thresholds from settings: CPU ${thresholds.cpu}%, RAM ${thresholds.ram}%, disk ${thresholds.disk}%; load ${thresholds.loadPerCpu} per vCPU; event from 5 min.`
            )}
          </div>
          {a.pendingFrom !== null && (
            <div className="card-sub" style={{ color: "var(--yellow)" }}>{pendingText(a.pendingFrom, tr)}</div>
          )}
          {a.samples === 0 ? (
            <div className="card-sub">{tr("За период нет замеров — проверять нечего.", "No samples in the period — nothing to check.")}</div>
          ) : a.events.length === 0 ? (
            <div className="card-sub">{tr("Превышений порогов, пропусков и перезагрузок не найдено.", "No threshold breaches, gaps or reboots found.")}</div>
          ) : (
            <ul style={{ margin: 0, paddingLeft: 16, display: "flex", flexDirection: "column", gap: 3 }}>
              {a.events.slice(-50).reverse().map((e, i) => (
                <li key={`${e.kind}-${e.start}-${i}`} className="mono" style={{ fontSize: 10.5, color: e.kind === "threshold" ? "var(--yellow)" : "var(--muted)" }}>
                  {describe(e, a, tr)}
                </li>
              ))}
            </ul>
          )}
          {a.events.length > 50 && <div className="card-sub">{tr(`показаны последние 50 из ${a.events.length}, полный список — в отчёте`, `showing the last 50 of ${a.events.length}, the full list is in the report`)}</div>}
        </>
      )}
      {note && <div role="status" className="card-sub">{note}</div>}
    </div>
  );
}
