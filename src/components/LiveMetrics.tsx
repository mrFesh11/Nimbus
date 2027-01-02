import { readHistory, minutes, periods, type Period } from "../history";
import { useEffect, useMemo, useRef, useState } from "react";
import { AgentPanel } from "./AgentPanel";
import { IncidentsPanel } from "./IncidentsPanel";
import { DEFAULT_LOAD_PER_CPU } from "../agent/incidents";
import { onAgentSynced } from "../agent/api";
import { useLang } from "../i18n";
import { fmtBytes, fmtNum, fmtPct, fmtUptime } from "../metrics";
import { DEFAULT_SETTINGS, type Runtime, type ServerCfg, type Status } from "../types";
import { statusColor } from "./Sidebar";

interface Props {
  pollIntervalSec: number;
  thresholds?: { cpu: number; ram: number; disk: number };
  servers: ServerCfg[];
  runtimes: Record<string, Runtime>;
  onRefresh: (s: ServerCfg) => void;
  onOpen: (id: string) => void;
}

type Tr = (ru: string, en: string) => string;

const W = 300;
const H = 72;
const P = 4;
const TICK_MS = 5000;

const STATUS: Record<Status, [string, string]> = {
  unknown: ["нет данных", "no data"],
  connecting: ["подключение", "connecting"],
  online: ["онлайн", "online"],
  offline: ["недоступен", "offline"],
};

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (ts: number) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

function ago(ms: number, tr: Tr): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return tr(`${s} с назад`, `${s}s ago`);
  const m = Math.round(s / 60);
  if (m < 60) return tr(`${m} мин назад`, `${m} min ago`);
  const h = Math.floor(m / 60);
  return tr(`${h} ч ${m % 60} мин назад`, `${h}h ${m % 60}m ago`);
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const k = Math.floor(s.length / 2);
  return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2;
}

interface Timeline {
  ts: number[];
  step: number | null;
  breaks: number[];
}

function timeline(ts: number[]): Timeline {
  const diffs = ts.slice(1).map((t, i) => t - ts[i]).filter((d) => d > 0);
  const step = median(diffs);
  const breaks: number[] = [];
  if (step !== null) ts.forEach((t, i) => i > 0 && t - ts[i - 1] > step * 3 && breaks.push(i));
  return { ts, step, breaks };
}

function withBreaks(vals: (number | null)[], tl: Timeline): { vals: (number | null)[]; ts: number[] } {
  const out: (number | null)[] = [];
  const ts: number[] = [];
  vals.forEach((v, i) => {
    if (tl.breaks.includes(i)) {
      out.push(null);
      ts.push(NaN);
    }
    out.push(v);
    ts.push(tl.ts[i]);
  });
  return { vals: out, ts };
}

function segments(vals: (number | null)[], lo: number, hi: number): string[] {
  const r = hi - lo || 1;
  const n = vals.length;
  const segs: string[][] = [];
  let open = false;
  vals.forEach((v, i) => {
    if (v === null) {
      open = false;
      return;
    }
    const x = n < 2 ? W / 2 : P + (i * (W - 2 * P)) / (n - 1);
    const y = H - P - ((Math.min(hi, Math.max(lo, v)) - lo) / r) * (H - 2 * P);
    const pt = `${x.toFixed(1)},${y.toFixed(1)}`;
    if (!open) {
      segs.push([pt]);
      open = true;
    } else segs[segs.length - 1].push(pt);
  });
  return segs.map((s) => (s.length === 1 ? `${s[0]} ${s[0]}` : s.join(" ")));
}

function Chart({
  label,
  vals,
  tl,
  fmt,
  current,
  sub,
  pct,
  tr,
}: {
  label: string;
  vals: (number | null)[];
  tl: Timeline;
  fmt: (v: number | null) => string;
  current: number | null;
  sub?: string;
  pct?: boolean;
  tr: Tr;
}) {
  const [idx, setIdx] = useState<number | null>(null);
  const ref = useRef<SVGSVGElement>(null);
  const series = withBreaks(vals, tl);
  const real = vals.filter((v): v is number => v !== null);
  const historical = (tl.step ?? 0) >= 300000 && vals.length > 60;
  const missing = vals.length - real.length;
  const stamp = (ts:number) => new Date(ts).toLocaleString(undefined, {day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"});
  if (historical) {
    current = real.length ? real[real.length-1] : null;
    const last = vals.lastIndexOf(current);
    sub = real.length ? tr("Последний интервал", "Last interval") + " · " + stamp(tl.ts[last]) : undefined;
  }
  const hi = pct ? 100 : Math.max(...real, 0) * 1.15 || 1;
  const n = series.vals.length;
  const xAt = (i: number) => (n < 2 ? W / 2 : P + (i * (W - 2 * P)) / (n - 1));

  const onMove = (e: React.MouseEvent) => {
    if (!ref.current || n < 1) return;
    const rect = ref.current.getBoundingClientRect();
    const rel = (e.clientX - rect.left) / rect.width;
    setIdx(Math.max(0, Math.min(n - 1, Math.round(rel * (n - 1)))));
  };

  const hv = idx !== null ? series.vals[idx] ?? null : null;
  const ht = idx !== null ? series.ts[idx] ?? NaN : NaN;

  return (
    <div className="card" style={{ gap: 8 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
        <span className="card-label" style={{ flex: 1 }}>{label}</span>
        <span className="mono" style={{ fontSize: 15, fontWeight: 600 }}>{fmt(current)}</span>
      </div>
      {real.length === 0 ? (
        <div className="card-sub" style={{ height: H, display: "flex", alignItems: "center" }}>
          {vals.length ? tr("в истории нет значений", "no values in history") : tr("истории пока нет", "no history yet")}
        </div>
      ) : (
        <svg
          ref={ref}
          viewBox={`0 0 ${W} ${H}`}
          width="100%"
          height={H}
          preserveAspectRatio="none"
          role="img"
          aria-label={`${label}: ${fmt(current)}`}
          style={{ display: "block", overflow: "visible", cursor: "crosshair" }}
          onMouseMove={onMove}
          onMouseLeave={() => setIdx(null)}
        >
          <line x1={P} y1={H - P} x2={W - P} y2={H - P} stroke="var(--border)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          {series.vals.map((v, i) =>
            v === null && Number.isNaN(series.ts[i]) ? (
              <line
                key={`b${i}`}
                x1={xAt(i)}
                y1={P}
                x2={xAt(i)}
                y2={H - P}
                stroke="var(--yellow)"
                strokeWidth="1"
                strokeDasharray="3 3"
                vectorEffect="non-scaling-stroke"
              />
            ) : null
          )}
          {segments(series.vals, 0, hi).map((pts, k) => (
            <polyline
              key={k}
              points={pts}
              fill="none"
              stroke="var(--accent)"
              strokeWidth="1.6"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {idx !== null && (
            <line x1={xAt(idx)} y1={0} x2={xAt(idx)} y2={H} stroke="#3a3f49" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          )}
        </svg>
      )}
      {historical && <div className="card-sub" style={{display:"flex", justifyContent:"space-between"}}>
        <span>{stamp(tl.ts[0])}</span><span>{stamp(tl.ts[tl.ts.length-1])}</span>
      </div>}
      <div className="card-sub" style={{ display: "flex", gap: 10, flexWrap: "wrap", minHeight: 15 }}>
        {idx !== null ? (
          Number.isNaN(ht) ? (
            <span style={{ color: "var(--yellow)" }}>{tr("разрыв: опросы не приходили", "gap: no polls arrived")}</span>
          ) : (
            <span>
              {historical ? stamp(ht) : clock(ht)} · {hv === null ? tr("нет значения", "no value") : fmt(hv)}
            </span>
          )
        ) : (
          <>
            {sub && <span>{sub}</span>}
            {missing > 0 && (
              <span style={{ color: "var(--yellow)" }}>
                {tr(`пропусков ${missing} из ${vals.length}`, `${missing} of ${vals.length} missing`)}
              </span>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function LiveMetrics({ pollIntervalSec, thresholds, servers, runtimes, onRefresh, onOpen }: Props) {
  const [rev, setRev] = useState(0);
  const th = useMemo(
    () => ({ cpu: thresholds?.cpu ?? DEFAULT_SETTINGS.cpuThreshold, ram: thresholds?.ram ?? DEFAULT_SETTINGS.ramThreshold, disk: thresholds?.disk ?? DEFAULT_SETTINGS.diskThreshold, loadPerCpu: DEFAULT_LOAD_PER_CPU }),
    [thresholds?.cpu, thresholds?.ram, thresholds?.disk]
  );
  const { lang } = useLang();
  const tr: Tr = (ru, en) => (lang === "ru" ? ru : en);
  const [selId, setSelId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(iv);
  }, []);

  const sel = servers.find((s) => s.id === selId) ?? servers.find((s) => runtimes[s.id]?.status === "online") ?? servers[0];
  useEffect(() => {
    setSelId(sel?.id ?? null);
  }, [sel?.id]);
  const shownId = sel?.id;
  useEffect(() => onAgentSynced((id) => id === shownId && setRev((r) => r + 1)), [shownId]);
  const rt = sel ? runtimes[sel.id] : undefined;
  const m = rt?.metrics;
  const st: Status = rt?.status ?? "unknown";

  const [period, setPeriod] = useState<Period | 0>(0);
  const [archive, setArchive] = useState<{key:string; data?:Runtime["hist"]}>();
  const key = JSON.stringify([sel?.id, sel?.host, sel?.port, period]);
  const boundary = period ? Math.floor(now / (minutes[period] * 60000)) : 0;
  const freshMinute = m ? Math.floor(m.ts / 60000) : 0;
  useEffect(() => {
    if (!period || !sel) return;
    let active = true;
    readHistory(sel.id, period).then(
      data => { if (active) setArchive({key, data}); },
      () => { if (active) setArchive({key}); }
    );
    return () => { active = false; };
  }, [key, boundary, freshMinute, rev]);
  const hist = period ? (archive?.key === key ? archive.data : undefined) : rt?.hist;
  const tl = useMemo(() => timeline(hist?.ts ?? []), [hist?.ts]);
  const len = tl.ts.length;
  const cut = (a: (number | null)[] | undefined) => (len ? (a ?? []).slice(-len) : []);
  const lastTs = m?.ts ?? null;
  const late = lastTs !== null && now - lastTs > Math.max(2, pollIntervalSec) * 3000;
  const online = servers.filter((s) => runtimes[s.id]?.status === "online").length;

  if (!sel)
    return (
      <div className="overview">
        <div className="ov-head">
          <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>{tr("Живые метрики", "Live metrics")}</h2>
        </div>
        <div className="card-sub">{tr("Серверов нет — добавьте сервер, чтобы видеть метрики.", "No servers — add one to see metrics.")}</div>
      </div>
    );

  return (
    <div className="overview">
      <div className="ov-head">
        <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>{tr("Живые метрики", "Live metrics")}</h2>
        <span className="mono" style={{ fontSize: 12, color: "var(--dim)" }}>
          {online} / {servers.length} online
        </span>
        <span className="mono" style={{ fontSize: 11, color: "var(--dim)" }}>
          {tr("данные по SSH из общего опроса", "SSH data from the shared poll")}
        </span>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(200px, 250px) 1fr", gap: 14, alignItems: "start" }}>
        <div className="card" style={{ padding: 6, gap: 2 }} role="listbox" aria-label={tr("Серверы", "Servers")}>
          {servers.map((s) => {
            const r = runtimes[s.id];
            const ss: Status = r?.status ?? "unknown";
            const t = r?.metrics?.ts;
            const active = s.id === sel.id;
            return (
              <div
                key={s.id}
                role="option"
                aria-selected={active}
                tabIndex={0}
                onClick={() => setSelId(s.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setSelId(s.id);
                  }
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "8px 9px",
                  borderRadius: 7,
                  cursor: "pointer",
                  background: active ? "var(--accent-soft)" : "transparent",
                }}
              >
                {ss === "connecting" ? <span className="spin" /> : <span className="dot" style={{ background: statusColor(ss) }} />}
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: "block", fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {s.name}
                  </span>
                  <span className="mono" style={{ display: "block", fontSize: 10, color: r?.stale ? "var(--yellow)" : "var(--dim)" }}>
                    {t ? ago(now - t, tr) : tr(STATUS[ss][0], STATUS[ss][1])}
                  </span>
                </span>
                {r?.metrics && ss === "online" && (
                  <span className="mono" style={{ fontSize: 10, color: "var(--muted)" }}>{fmtPct(r.metrics.cpu)}</span>
                )}
              </div>
            );
          })}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
          <div className="card" style={{ flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            {st === "connecting" ? <span className="spin" /> : <span className="dot" style={{ background: statusColor(st) }} />}
            <div style={{ flex: 1, minWidth: 180 }}>
              <div style={{ fontSize: 15, fontWeight: 600 }}>{sel.name}</div>
              <div className="mono" style={{ fontSize: 10.5, color: "var(--dim)" }}>
                {sel.user}@{sel.host}:{sel.port} · {tr(STATUS[st][0], STATUS[st][1])}
                {rt?.latency !== undefined && st === "online" ? ` · ${rt.latency}ms` : ""}
              </div>
              <div className="mono" style={{ fontSize: 10.5, color: rt?.stale || st === "offline" || late ? "var(--yellow)" : "var(--muted)", marginTop: 3 }}>
                {lastTs !== null
                  ? `${tr("обновлено", "updated")} ${clock(lastTs)} · ${ago(now - lastTs, tr)}`
                  : tr("метрик ещё не было", "no metrics yet")}
                {rt?.stale || st === "offline" ? ` · ${tr("данные устарели", "data is stale")}` : late ? ` · ${tr("новые данные задерживаются", "new data is late")}` : ""}
                {!period && tl.step !== null ? ` · ${tr("шаг", "step")} ~${Math.round(tl.step / 1000)} ${tr("с", "s")}` : ""}
              </div>
              {rt?.quality === "partial" && (
                <div className="mono" style={{ fontSize: 10.5, color: "var(--yellow)", marginTop: 3 }}>
                  {tr("сервер отдал не все метрики", "the server returned only part of the metrics")}
                </div>
              )}
              {rt?.quality === "none" && (
                <div className="mono" style={{ fontSize: 10.5, color: "var(--red)", marginTop: 3 }}>
                  {tr("сервер не отдал метрики", "the server returned no metrics")}
                </div>
              )}
              {st === "offline" && rt?.error && (
                <div className="mono" style={{ fontSize: 10.5, color: "var(--red)", marginTop: 3 }}>{rt.error}</div>
              )}
            </div>
            <button
              type="button"
              className="btn-ghost"
              style={{ padding: "7px 12px" }}
              disabled={st === "connecting"}
              aria-disabled={st === "connecting"}
              onClick={() => onRefresh(sel)}
            >
              {st === "connecting" ? tr("Обновляется…", "Refreshing…") : tr("Обновить", "Refresh")}
            </button>
            <button type="button" className="btn-primary" style={{ padding: "7px 12px" }} onClick={() => onOpen(sel.id)}>
              {tr("Открыть обзор", "Open overview")}
            </button>
          </div>

          <div className="history-range" role="group" aria-label={tr("Период", "Range")}>
            {([0, ...periods] as const).map(p => (
              <button type="button" key={p} aria-pressed={p === period} onClick={() => setPeriod(p)}>
                {p === 0 ? tr("Сейчас", "Live") : p === 1 ? tr("Сутки", "24 hours") : p === 7 ? tr("Неделя", "Week") : tr("Месяц", "Month")}
              </button>
            ))}
          </div>
          {period !== 0 && <div className="card-sub" role="status">
            {archive?.key !== key ? tr("Загрузка…", "Loading…") : !hist ? tr("Не удалось прочитать историю", "Could not read history") :
              tr(`Последние ${period} дн. · средние за ${minutes[period]} мин · пропуски означают отсутствие замеров`,
                 `Last ${period} days · ${minutes[period]} min averages · gaps indicate missing samples`)}
          </div>}
          {tl.breaks.length > 0 && (
            <div className="mono" style={{ fontSize: 10.5, color: "var(--yellow)" }}>
              {tr(
                `разрывов в истории: ${tl.breaks.length} (пунктир — опросы не приходили)`,
                `gaps in history: ${tl.breaks.length} (dashed line — no polls arrived)`
              )}
            </div>
          )}

          {(!period || hist) && <div key={key} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 12 }}>
            <Chart label="CPU" vals={cut(hist?.cpu)} tl={tl} fmt={fmtPct} current={m?.cpu ?? null} pct tr={tr}
              sub={m?.cpus ? `${m.cpus} vCPU` : undefined} />
            <Chart label="RAM" vals={cut(hist?.ram)} tl={tl} fmt={fmtPct} current={m?.ramPct ?? null} pct tr={tr}
              sub={m && m.ramTotal !== null ? `${fmtBytes(m.ramUsed)} / ${fmtBytes(m.ramTotal)}` : undefined} />
            <Chart label={tr("Диск /", "Disk /")} vals={cut(hist?.disk)} tl={tl} fmt={fmtPct} current={m?.diskPct ?? null} pct tr={tr}
              sub={m && m.diskTotal !== null ? `${fmtBytes(m.diskUsed)} / ${fmtBytes(m.diskTotal)}` : undefined} />
            <Chart label={tr("Сеть, приём", "Network, receive")} vals={cut(hist?.net)} tl={tl} tr={tr}
              fmt={(v) => (v === null ? "—" : `${fmtBytes(v)}/s`)} current={m?.rxRate ?? null}
              sub={tr("только входящий трафик основного интерфейса", "inbound traffic of the default interface only")} />
            <Chart label="Load 1m" vals={cut(hist?.load)} tl={tl} tr={tr} fmt={(v) => fmtNum(v)} current={m?.load1 ?? null}
              sub={m ? `5m ${fmtNum(m.load5)} · 15m ${fmtNum(m.load15)}` : undefined} />
            <div className="card" style={{ gap: 8 }}>
              <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                <span className="card-label" style={{ flex: 1 }}>Uptime</span>
                <span className="mono" style={{ fontSize: 15, fontWeight: 600 }}>{fmtUptime(m?.uptimeSec ?? null)}</span>
              </div>
              <div className="card-sub">{m?.os || tr("ОС не определена", "OS not detected")}</div>
              <div className="card-sub">{tr("история uptime не хранится — показано последнее значение", "uptime history is not kept — the last value is shown")}</div>
            </div>
          </div>}
          <AgentPanel key={`agent|${sel.id}|${sel.host}|${sel.port}|${sel.user}`} server={sel} online={st === "online"} tr={tr} />
          <IncidentsPanel key={`events|${sel.id}|${sel.host}|${sel.port}|${sel.user}`} server={sel} thresholds={th} cpus={m?.cpus ?? null} rev={rev} tr={tr} />
        </div>
      </div>
    </div>
  );
}
