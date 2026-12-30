import type { Container, Metrics, MetricsQuality } from "./types";

export function metricsCmd(baseline: boolean, docker: boolean): string {
  return `export LC_ALL=C LANG=C
echo @CPU@; head -1 /proc/stat${baseline ? "; sleep 0.4; head -1 /proc/stat" : ""}
echo @MEM@; free -b 2>/dev/null | grep -i '^mem:' || awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2;ok=1} END{if(t>0 && ok && a>=0 && a<=t) printf "Mem: %.0f %.0f\\n",t*1024,(t-a)*1024}' /proc/meminfo 2>/dev/null
echo @DISK@; df -Pk / 2>/dev/null | awk 'END{if(NF>=6 && $2+0>0) printf "root %.0f %.0f\\n",$2*1024,$3*1024}'
echo @LOAD@; cat /proc/loadavg 2>/dev/null
echo @UP@; cat /proc/uptime 2>/dev/null
echo @OS@; ( . /etc/os-release 2>/dev/null && echo "$PRETTY_NAME" ) || echo Linux; nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null
echo @NET@; IF=$(ip route show default 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="dev"){print $(i+1);exit}}')
[ -n "$IF" ] || IF=$(awk '$2=="00000000" && $8=="00000000"{print $1;exit}' /proc/net/route 2>/dev/null)
if [ -n "$IF" ]; then cat "/sys/class/net/$IF/statistics/rx_bytes" 2>/dev/null || true; fi ${
    docker
      ? "\necho @DOCKER@; docker ps -a --format '{{.Names}}\\t{{.Image}}\\t{{.State}}\\t{{.Status}}' 2>/dev/null || true"
      : ""
  }`;
}

export function section(out: string, marker: string): string {
  const re = new RegExp(`@${marker}@\\n?([\\s\\S]*?)(?=\\n?@[A-Z]+@|$)`);
  const m = out.match(re);
  return m ? m[1].trim() : "";
}

function num(s: string | undefined): number | null {
  const v = parseFloat(s ?? "");
  return Number.isFinite(v) ? v : null;
}

function cpuSample(line: string): { total: number; idle: number } | null {
  const p = line.trim().split(/\s+/);
  if (p[0] !== "cpu") return null;
  const v = p.slice(1, 9).map((x) => parseInt(x) || 0);
  const total = v.reduce((a, b) => a + b, 0);
  return { total, idle: v[3] + (v[4] || 0) };
}

function pctOf(used: number | null, total: number | null): number | null {
  return used !== null && total !== null && total > 0 ? (used / total) * 100 : null;
}

export function parseMetrics(out: string, prev?: Metrics): Metrics {
  const cpuLines = section(out, "CPU").split("\n").map(cpuSample).filter(Boolean) as {
    total: number;
    idle: number;
  }[];
  const cur = cpuLines[cpuLines.length - 1];
  const base = cpuLines.length > 1 ? cpuLines[0] : prev?.cpuSample;
  let cpu: number | null = null;
  if (cur && base && cur.total > base.total) {
    const dt = cur.total - base.total;
    cpu = Math.max(0, Math.min(100, (1 - (cur.idle - base.idle) / dt) * 100));
  }

  const mem = section(out, "MEM").split(/\s+/);
  const ramTotal = num(mem[1]);
  const ramUsed = num(mem[2]);

  const disk = section(out, "DISK").split(/\s+/);
  const diskTotal = num(disk[1]);
  const diskUsed = num(disk[2]);

  const load = section(out, "LOAD").split(/\s+/);
  const up = section(out, "UP").split(/\s+/);
  const osLines = section(out, "OS").split("\n");
  const cpus = parseInt(osLines[1]);
  const net = num(section(out, "NET"));

  const ts = Date.now();
  let rxRate: number | null = null;
  if (prev && prev.rxBytes !== null && net !== null && prev.rxBytes >= 0 && net >= prev.rxBytes && ts > prev.ts)
    rxRate = ((net - prev.rxBytes) / (ts - prev.ts)) * 1000;

  const containers: Container[] = out.includes("@DOCKER@")
    ? section(out, "DOCKER")
        .split("\n")
        .filter((l) => l.includes("\t"))
        .map((l) => {
          const [name, image, state, status] = l.split("\t");
          return { name, image, state, status };
        })
    : prev?.containers ?? [];

  return {
    cpu,
    cpuSample: cur ?? prev?.cpuSample,
    ramPct: pctOf(ramUsed, ramTotal),
    ramUsed,
    ramTotal,
    diskPct: pctOf(diskUsed, diskTotal),
    diskUsed,
    diskTotal,
    load1: num(load[0]),
    load5: num(load[1]),
    load15: num(load[2]),
    uptimeSec: num(up[0]),
    os: osLines[0] || "",
    cpus: Number.isFinite(cpus) && cpus > 0 ? cpus : null,
    rxBytes: net,
    rxRate,
    containers,
    ts,
  };
}

export function fmtPct(v: number | null): string {
  return v === null ? "—" : `${Math.round(v)}%`;
}

export function fmtNum(v: number | null, digits = 2): string {
  return v === null ? "—" : v.toFixed(digits);
}

export function fmtBytes(n: number | null, digits = 1): string {
  if (n === null) return "—";
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : digits)} ${u[i]}`;
}

export function fmtUptime(sec: number | null): string {
  if (sec === null) return "—";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  if (d > 0) return `${d}d ${h}h`;
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h ${m}m`;
}

const MONTHS = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

export function fmtMtime(sec: number): string {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getDate())} ${MONTHS[d.getMonth()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function sparkSegments(vals: (number | null)[], w = 110, h = 30, p = 3): string[] {
  const real = vals.filter((v): v is number => v !== null);
  if (real.length === 0 || vals.length < 2) return [];
  const mn = Math.min(...real);
  const mx = Math.max(...real);
  const r = mx - mn || 1;
  const segs: string[][] = [];
  let open = false;
  vals.forEach((v, i) => {
    if (v === null) {
      open = false;
      return;
    }
    const x = p + (i * (w - 2 * p)) / (vals.length - 1);
    const y = h - p - ((v - mn) / r) * (h - 2 * p);
    const pt = `${x.toFixed(1)},${y.toFixed(1)}`;
    if (!open) {
      segs.push([pt]);
      open = true;
    } else segs[segs.length - 1].push(pt);
  });
  return segs.map((sg) => (sg.length === 1 ? `${sg[0]} ${sg[0]}` : sg.join(" ")));
}

export function metricsQuality(m: Metrics): MetricsQuality {
  const keys = [m.ramPct, m.diskPct, m.load1, m.uptimeSec];
  const filled = keys.filter((v) => v !== null).length;
  if (filled === keys.length) return "full";
  return filled === 0 ? "none" : "partial";
}
