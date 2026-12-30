import type { RawSample } from "./protocol";

export const MAX_RATE_GAP_SEC = 600;

export interface Point {
  ts: number;
  cpu: number | null;
  ram: number | null;
  disk: number | null;
  rx: number | null;
  tx: number | null;
  load1: number | null;
  cpus: number | null;
  uptime: number | null;
  boot: string | null;
}

const pct = (used: number | null, total: number | null) =>
  used !== null && total !== null && total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : null;

export function sameRun(a: RawSample, b: RawSample): boolean {
  if (b.ts <= a.ts || b.ts - a.ts > MAX_RATE_GAP_SEC) return false;
  if (a.boot !== null && b.boot !== null && a.boot !== b.boot) return false;
  if (a.uptime !== null && b.uptime !== null && b.uptime < a.uptime) return false;
  return true;
}

const rate = (a: number | null, b: number | null, dt: number) => (a !== null && b !== null && b >= a ? (b - a) / dt : null);

export function derive(samples: RawSample[]): Point[] {
  const sorted = [...samples].sort((x, y) => x.ts - y.ts);
  return sorted.map((s, i) => {
    const p = i > 0 ? sorted[i - 1] : null;
    const linked = p !== null && sameRun(p, s);
    let cpu: number | null = null;
    if (linked && p.cpuTotal !== null && s.cpuTotal !== null && p.cpuIdle !== null && s.cpuIdle !== null) {
      const dt = s.cpuTotal - p.cpuTotal;
      const di = s.cpuIdle - p.cpuIdle;
      if (dt > 0 && di >= 0 && di <= dt) cpu = (1 - di / dt) * 100;
    }
    const dt = linked ? s.ts - p.ts : 0;
    return {
      ts: s.ts * 1000,
      cpu,
      ram: s.memTotal !== null && s.memAvail !== null ? pct(s.memTotal - s.memAvail, s.memTotal) : null,
      disk: pct(s.diskUsed, s.diskTotal),
      rx: linked ? rate(p.rx, s.rx, dt) : null,
      tx: linked ? rate(p.tx, s.tx, dt) : null,
      load1: s.load1,
      cpus: s.cpus,
      uptime: s.uptime,
      boot: s.boot,
    };
  });
}
