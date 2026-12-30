import { metricsCmd, metricsQuality, parseMetrics } from "./metrics";
import { errText } from "./execNote";
import type { Runtime, ServerCfg, Settings, Status } from "./types";

export const emptyRuntime = (): Runtime => ({
  status: "unknown",
  hist: { cpu: [], ram: [], disk: [], net: [], load: [], ts: [] },
});

export const connKey = (s: ServerCfg): string =>
  [s.host, s.port, s.user, s.auth, s.keyPath, s.jump ? JSON.stringify(s.jump) : ""].join("|");

export interface PollDeps {
  archive?: (id: string, metrics: ReturnType<typeof parseMetrics>) => void;
  fetch: (s: ServerCfg, cmd: string) => Promise<{ out: string; ms: number }>;
  publish: (runtimes: Record<string, Runtime>) => void;
  settings: () => Settings;
  notify: (title: string, body: string) => void;
  friendly: (s: ServerCfg, err: unknown) => string | null;
}

interface Ticket {
  id: string;
  gen: number;
  token: number;
  sleep: number;
}

export type SaveKind = "new" | "changed" | "same";

export const saveAction = (k: SaveKind): { disconnect: boolean; poll: boolean } => ({
  disconnect: k === "changed",
  poll: k !== "same",
});

interface AlertState {
  cpu: boolean;
  ram: boolean;
  disk: boolean;
}

export class PollEngine {
  runtimes: Record<string, Runtime> = {};
  private keys = new Map<string, string>();
  private gens = new Map<string, number>();
  private locks = new Map<string, Ticket>();
  private alerts = new Map<string, AlertState>();
  private wake = new Map<string, { online: boolean; fails: number }>();
  private counter = 0;
  private sleepSeq = 0;
  private lastCycle = 0;

  constructor(private deps: PollDeps) {}

  private emit(): void {
    this.deps.publish({ ...this.runtimes });
  }

  private reset(id: string): void {
    this.runtimes[id] = emptyRuntime();
    this.alerts.delete(id);
    this.wake.delete(id);
  }

  init(servers: readonly ServerCfg[]): void {
    this.runtimes = {};
    this.keys.clear();
    this.gens.clear();
    this.locks.clear();
    this.alerts.clear();
    this.wake.clear();
    servers.forEach((s) => this.register(s));
    this.emit();
  }

  register(s: ServerCfg): SaveKind {
    const key = connKey(s);
    const known = this.keys.has(s.id);
    const changed = known && this.keys.get(s.id) !== key;
    this.keys.set(s.id, key);
    if (!known || changed) {
      this.gens.set(s.id, ++this.counter);
      this.reset(s.id);
      this.locks.delete(s.id);
    }
    return !known ? "new" : changed ? "changed" : "same";
  }

  save(s: ServerCfg): SaveKind {
    const changed = this.register(s);
    this.emit();
    return changed;
  }

  remove(id: string): void {
    this.keys.delete(id);
    this.gens.delete(id);
    this.locks.delete(id);
    this.alerts.delete(id);
    this.wake.delete(id);
    delete this.runtimes[id];
    this.emit();
  }

  setStatus(id: string, status: Status, error?: string): void {
    if (!this.gens.has(id)) return;
    this.runtimes[id] = { ...(this.runtimes[id] ?? emptyRuntime()), status, error };
    this.emit();
  }

  beginCycle(now: number, intervalSec: number): boolean {
    const gap = this.lastCycle > 0 && now - this.lastCycle > 3 * Math.max(2, intervalSec) * 1000;
    this.lastCycle = now;
    if (!gap) return false;
    this.sleepSeq++;
    for (const id of Object.keys(this.runtimes)) {
      const rt = this.runtimes[id];
      if (!this.wake.has(id)) this.wake.set(id, { online: rt.status === "online", fails: 0 });
      this.runtimes[id] = {
        ...rt,
        stale: true,
        metrics: rt.metrics ? { ...rt.metrics, cpuSample: undefined, rxBytes: null, rxRate: null } : undefined,
      };
    }
    this.emit();
    return true;
  }

  private begin(id: string): Ticket | null {
    const gen = this.gens.get(id);
    if (gen === undefined) return null;
    const held = this.locks.get(id);
    if (held && held.gen === gen) return null;
    const t = { id, gen, token: ++this.counter, sleep: this.sleepSeq };
    this.locks.set(id, t);
    return t;
  }

  private current(t: Ticket): boolean {
    return this.gens.get(t.id) === t.gen;
  }

  private end(t: Ticket): void {
    if (this.locks.get(t.id)?.token === t.token) this.locks.delete(t.id);
  }

  async poll(s: ServerCfg, docker: boolean): Promise<void> {
    if (this.keys.get(s.id) !== connKey(s)) return;
    const t = this.begin(s.id);
    if (!t) return;
    const rt = this.runtimes[s.id] ?? emptyRuntime();
    const prevStatus = rt.status;
    const woke = this.wake.has(s.id);
    let refresh = false;
    try {
      if (rt.status !== "online") this.setStatus(s.id, "connecting");
      const res = await this.deps.fetch(s, metricsCmd(!rt.metrics?.cpuSample, docker));
      if (!this.current(t)) return;
      if (t.sleep !== this.sleepSeq) {
        refresh = true;
        return;
      }
      const m = parseMetrics(res.out, rt.metrics);
      this.deps.archive?.(s.id, m);
      const cfg = this.deps.settings();
      if (prevStatus === "offline" && !woke && cfg.notifyOffline)
        this.deps.notify(`🟢 ${s.name}`, "Сервер снова онлайн");
      if (cfg.notifyThresholds) {
        const al = this.alerts.get(s.id) ?? { cpu: false, ram: false, disk: false };
        const check = (key: keyof AlertState, val: number | null, thr: number, label: string) => {
          if (val === null) return;
          if (val >= thr && !al[key]) this.deps.notify(`⚠ ${s.name}`, `${label} ${Math.round(val)}% (порог ${thr}%)`);
          al[key] = val >= thr;
        };
        check("cpu", m.cpu, cfg.cpuThreshold, "CPU");
        check("ram", m.ramPct, cfg.ramThreshold, "RAM");
        check("disk", m.diskPct, cfg.diskThreshold, "Диск");
        this.alerts.set(s.id, al);
      }
      this.wake.delete(s.id);
      const cur = this.runtimes[s.id] ?? emptyRuntime();
      const push = <T,>(arr: T[], v: T) => [...arr.slice(-59), v];
      this.runtimes[s.id] = {
        ...cur,
        status: "online",
        stale: false,
        metrics: m,
        quality: metricsQuality(m),
        latency: res.ms,
        error: undefined,
        hist: {
          cpu: push(cur.hist.cpu, m.cpu),
          ram: push(cur.hist.ram, m.ramPct),
          disk: push(cur.hist.disk, m.diskPct),
          net: push(cur.hist.net, m.rxRate),
          load: push(cur.hist.load, m.load1),
          ts: push(cur.hist.ts, m.ts),
        },
      };
      this.emit();
    } catch (e) {
      if (!this.current(t)) return;
      if (t.sleep !== this.sleepSeq) {
        refresh = true;
        return;
      }
      const friendly = this.deps.friendly(s, e);
      const w = this.wake.get(s.id);
      const down = () => this.deps.settings().notifyOffline && this.deps.notify(`🔴 ${s.name}`, friendly ?? "Сервер недоступен");
      if (w) {
        w.fails++;
        if (w.fails >= 2) {
          this.wake.delete(s.id);
          if (w.online) down();
        }
      } else if (prevStatus === "online") down();
      this.setStatus(s.id, "offline", friendly ?? errText(e));
    } finally {
      this.end(t);
      if (refresh) void this.poll(s, docker);
    }
  }
}
