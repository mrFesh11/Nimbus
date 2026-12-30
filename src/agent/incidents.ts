import { sanitize } from "../health/sanitize";
import type { Point } from "./derive";

export type MetricKey = "cpu" | "ram" | "disk" | "load";
export type Source = "agent" | "app";

export interface Thresholds {
  cpu: number;
  ram: number;
  disk: number;
  loadPerCpu: number;
}

export const DEFAULT_LOAD_PER_CPU = 2;

export interface DetectOpts {
  minDurationMs: number;
  mergeGapMs: number;
}

export const DEFAULT_OPTS: DetectOpts = { minDurationMs: 5 * 60_000, mergeGapMs: 10 * 60_000 };

const HYSTERESIS: Record<MetricKey, number> = { cpu: 5, ram: 5, disk: 2, load: 0.25 };

export interface Episode {
  kind: "threshold";
  metric: MetricKey;
  threshold: number;
  start: number;
  end: number;
  peak: number;
  avg: number;
  samples: number;
  ongoing: boolean;
  cut: boolean;
}

export interface Gap {
  kind: "gap";
  start: number;
  end: number;
  ongoing: boolean;
}

export interface Reboot {
  kind: "reboot";
  start: number;
  exact: boolean;
}

export type Event = Episode | Gap | Reboot;

export interface Analysis {
  source: Source;
  from: number;
  to: number;
  step: number | null;
  samples: number;
  coverage: number | null;
  thresholds: Thresholds;
  checked: MetricKey[];
  events: Event[];
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const k = Math.floor(s.length / 2);
  return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2;
}

export const gapLimit = (step: number) => Math.max(3 * step, 5 * 60_000);

function valueOf(p: Point, m: MetricKey, cpus: number | null): number | null {
  if (m === "load") {
    const n = p.cpus ?? cpus;
    return p.load1 !== null && n ? p.load1 / n : null;
  }
  return p[m];
}

function episodes(points: Point[], m: MetricKey, thr: number, step: number, to: number, cpus: number | null, opts: DetectOpts): Episode[] {
  const out: Episode[] = [];
  const limit = gapLimit(step);
  const hyst = HYSTERESIS[m];
  let cur: { start: number; end: number; peak: number; sum: number; n: number } | null = null;
  let prevTs: number | null = null;
  const close = (cut: boolean) => {
    if (cur) {
      const ongoing = !cut && cur.end === lastTs && to - cur.end <= limit;
      out.push({ kind: "threshold", metric: m, threshold: thr, start: cur.start, end: cur.end, peak: cur.peak, avg: cur.sum / cur.n, samples: cur.n, ongoing, cut });
    }
    cur = null;
  };
  const vals = points.map((p) => [p.ts, valueOf(p, m, cpus)] as const).filter((x): x is readonly [number, number] => x[1] !== null);
  const lastTs = vals.length ? vals[vals.length - 1][0] : null;
  for (const [ts, v] of vals) {
    if (cur && prevTs !== null && ts - prevTs > limit) close(true);
    if (!cur) {
      if (v >= thr) cur = { start: ts, end: ts, peak: v, sum: v, n: 1 };
    } else if (v >= thr - hyst) {
      cur.end = ts;
      cur.peak = Math.max(cur.peak, v);
      cur.sum += v;
      cur.n++;
    } else close(false);
    prevTs = ts;
  }
  close(false);
  const merged: Episode[] = [];
  for (const e of out) {
    const last = merged[merged.length - 1];
    if (last && !last.cut && e.start - last.end <= opts.mergeGapMs) {
      const n = last.samples + e.samples;
      merged[merged.length - 1] = {
        ...last,
        end: e.end,
        peak: Math.max(last.peak, e.peak),
        avg: (last.avg * last.samples + e.avg * e.samples) / n,
        samples: n,
        ongoing: e.ongoing,
        cut: e.cut,
      };
    } else merged.push(e);
  }
  return merged.filter((e) => e.end - e.start + step >= opts.minDurationMs || e.ongoing);
}

export function analyze(
  points: Point[],
  thresholds: Thresholds,
  from: number,
  to: number,
  source: Source,
  cpus: number | null = null,
  opts: DetectOpts = DEFAULT_OPTS,
  bucketMs?: number
): Analysis {
  const pts = points.filter((p) => p.ts >= from && p.ts <= to).sort((a, b) => a.ts - b.ts);
  const diffs = pts.slice(1).map((p, i) => p.ts - pts[i].ts).filter((d) => d > 0);
  const step = pts.length === 0 ? null : source === "agent" ? 60000 : bucketMs ?? median(diffs);
  const checked: MetricKey[] = (["cpu", "ram", "disk", "load"] as const).filter((m) => pts.some((p) => valueOf(p, m, cpus) !== null));
  const events: Event[] = [];
  if (step !== null) {
    const limit = gapLimit(step);
    for (const m of checked) {
      const thr = m === "load" ? thresholds.loadPerCpu : thresholds[m];
      events.push(...episodes(pts, m, thr, step, to, cpus, opts));
    }
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (b.ts - a.ts > limit) events.push({ kind: "gap", start: a.ts, end: b.ts, ongoing: false });
      const bootChanged = a.boot !== null && b.boot !== null && a.boot !== b.boot;
      const upBack = a.uptime !== null && b.uptime !== null && b.uptime < a.uptime;
      if (bootChanged || upBack) {
        const at = b.uptime !== null ? b.ts - b.uptime * 1000 : b.ts;
        events.push({ kind: "reboot", start: Math.max(a.ts, Math.min(b.ts, at)), exact: b.uptime !== null });
      }
    }
    const last = pts[pts.length - 1];
    if (to - last.ts > limit) events.push({ kind: "gap", start: last.ts, end: to, ongoing: true });
  }
  events.sort((x, y) => x.start - y.start);
  const span = to - from;
  const coverage = step !== null && span > 0 ? Math.min(1, (pts.length * step) / span) : null;
  return { source, from, to, step, samples: pts.length, coverage, thresholds, checked, events };
}

export type Tr = (ru: string, en: string) => string;

const pad = (n: number) => String(n).padStart(2, "0");
export function utc(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function dur(ms: number, tr: Tr): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return tr(`${m} мин`, `${m} min`);
  const h = Math.floor(m / 60);
  if (h < 48) return tr(`${h} ч ${m % 60} мин`, `${h}h ${m % 60}m`);
  return tr(`${Math.floor(h / 24)} д ${h % 24} ч`, `${Math.floor(h / 24)}d ${h % 24}h`);
}

export function metricLabel(m: MetricKey, tr: Tr): string {
  return { cpu: "CPU", ram: "RAM", disk: tr("Диск /", "Disk /"), load: tr("Load на vCPU", "Load per vCPU") }[m];
}

const num = (m: MetricKey, v: number) => (m === "load" ? v.toFixed(2) : `${Math.round(v)}%`);

export function describe(e: Event, a: Analysis, tr: Tr): string {
  const step = a.step ?? 0;
  if (e.kind === "reboot")
    return `${utc(e.start)} UTC · ${tr("перезагрузка", "reboot")}${e.exact ? tr(" (по uptime)", " (from uptime)") : tr(" (время примерное)", " (approximate time)")}`;
  if (e.kind === "gap")
    return `${utc(e.start)} — ${e.ongoing ? tr("сейчас", "now") : utc(e.end)} UTC (${dur(e.end - e.start, tr)}) · ${tr("нет замеров", "no samples")}`;
  const flags = [e.ongoing ? tr("продолжается", "ongoing") : "", e.cut ? tr("оборвано пропуском замеров", "cut off by missing samples") : ""].filter(Boolean);
  return (
    `${utc(e.start)} — ${utc(e.end + step)} UTC (${dur(e.end - e.start + step, tr)}) · ${metricLabel(e.metric, tr)} ≥ ${num(e.metric, e.threshold)} · ` +
    `${tr("пик", "peak")} ${num(e.metric, e.peak)}, ${tr("среднее", "avg")} ${num(e.metric, e.avg)}` +
    (flags.length ? ` · ${flags.join(", ")}` : "")
  );
}

export function report(a: Analysis, serverName: string, tr: Tr): string {
  const th = a.thresholds;
  const src =
    a.source === "agent"
      ? tr("агент на сервере (замер раз в минуту)", "on-server agent (one sample per minute)")
      : tr("опросы приложения, средние по интервалам", "app polls, interval averages");
  const step = a.step !== null ? ` · ${tr("шаг", "step")} ~${dur(a.step, tr)}` : "";
  const cov = a.coverage !== null ? ` · ${tr("покрытие", "coverage")} ${Math.round(a.coverage * 100)}%` : "";
  const thr = a.checked
    .map((m) => `${metricLabel(m, tr)} ≥ ${m === "load" ? th.loadPerCpu.toFixed(2) : `${th[m]}%`}`)
    .join(", ");
  const lines = [
    `${tr("Отчёт Nimbus по метрикам", "Nimbus metrics report")}: ${serverName}`,
    `${tr("Период", "Period")}: ${utc(a.from)} — ${utc(a.to)} UTC`,
    `${tr("Источник", "Source")}: ${src} · ${tr("замеров", "samples")} ${a.samples}${step}${cov}`,
    a.checked.length
      ? `${tr("Пороги", "Thresholds")}: ${thr}; ${tr("событие — от", "event from")} ${dur(DEFAULT_OPTS.minDurationMs, tr)}`
      : tr("Метрик для проверки порогов нет.", "No metrics to check thresholds against."),
    "",
    a.events.length ? `${tr("События", "Events")} (${a.events.length}):` : tr("Событий за период нет.", "No events in the period."),
    ...a.events.map((e) => `- ${describe(e, a, tr)}`),
    "",
    tr(
      "Не проверялось: доступность сервисов и портов снаружи, логи, сеть до клиентов и причины событий. Сеть в отчёте не оценивается.",
      "Not checked: external reachability of services and ports, logs, the network path to clients and the causes of events. Network traffic is not assessed."
    ),
  ];
  return sanitize(lines.join("\n"), tr("[скрыто]", "[redacted]"));
}
