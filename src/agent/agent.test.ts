import { describe, it, expect, vi } from "vitest";
import { dayNames, parseAction, parseFetch, parseSample, parseStatus, wrap, type RawSample } from "./protocol";
import { derive } from "./derive";
import { analyze, report, type Thresholds } from "./incidents";
import { agentRows, accumulate, series, windowFor } from "../history";
import { AgentAuto, AUTO_SYNC_EVERY_MS } from "./auto";
import { syncAgent, SyncError } from "./sync";
import type { Runtime, ServerCfg } from "../types";
import { agentEnd } from "./store";
import { agentAnalysis } from "../components/IncidentsPanel";

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const T = NOW / 1000;

const line = (ts: number, o: Partial<Record<string, string>> = {}) =>
  [
    "v1", String(ts), o.ct ?? "100000", o.ci ?? "80000", o.mt ?? "1000000", o.ma ?? "400000", o.dt ?? "2000000", o.du ?? "1000000",
    o.rx ?? "5000", o.tx ?? "7000", o.l1 ?? "0.50", o.l5 ?? "0.40", o.l15 ?? "0.30", o.up ?? "3600.12", o.boot ?? "a1b2c3d4", o.cpus ?? "2",
  ].join("\t");

const raw = (ts: number, o: Partial<RawSample> = {}): RawSample => ({
  ts, cpuTotal: 0, cpuIdle: 0, memTotal: 1000, memAvail: 500, diskTotal: 100, diskUsed: 50, rx: 0, tx: 0,
  load1: 0.5, load5: 0.4, load15: 0.3, uptime: 1000, boot: "aaaa", cpus: 2, ...o,
});

describe("sample validation", () => {
  it("parses a full line and missing fields as null", () => {
    const s = parseSample(line(T, { ma: "-", rx: "-", boot: "-" }), NOW);
    expect(s).toMatchObject({ ts: T, cpuTotal: 100000, memAvail: null, rx: null, boot: null, load1: 0.5, uptime: 3600.12, cpus: 2 });
  });
  it("rejects scientific notation, wrong shape, impossible ranges and bad times", () => {
    expect(parseSample(line(T, { ct: "1.2e+10" }), NOW)).toBe("format");
    expect(parseSample(line(T).replace(/\t2$/, ""), NOW)).toBe("format");
    expect(parseSample("v2" + line(T).slice(2), NOW)).toBe("format");
    expect(parseSample(line(T, { boot: "../../x" }), NOW)).toBe("format");
    expect(parseSample(line(T, { ma: "2000000" }), NOW)).toBe("range");
    expect(parseSample(line(T, { du: "3000000" }), NOW)).toBe("range");
    expect(parseSample(line(T, { ci: "200000" }), NOW)).toBe("range");
    expect(parseSample(line(T, { cpus: "0" }), NOW)).toBe("range");
    expect(parseSample(line(T + 3600), NOW)).toBe("time");
    expect(parseSample(line(T - 40 * 86400), NOW)).toBe("time");
  });
});

describe("fetch parsing", () => {
  const wrapOut = (lines: string[]) => ["noise", "@NA@ begin", ...lines, "@NA@ end", "stderr junk"].join("\n");
  it("dedups, filters by cursor and sorts", () => {
    const b = parseFetch(wrapOut([line(T - 60), line(T - 120), line(T - 60), line(T - 180)]), T - 150, NOW);
    expect(b.ok).toBe(true);
    expect(b.samples.map((s) => s.ts)).toEqual([T - 120, T - 60]);
    expect(b.next).toBe(T - 60);
  });
  it("advances the cursor past rejected lines but not past the future", () => {
    const b = parseFetch(wrapOut([line(T - 60, { ct: "x" }), line(T + 7200)]), 0, NOW);
    expect(b.samples).toHaveLength(0);
    expect(b.rejected).toEqual({ format: 1, time: 1, range: 0 });
    expect(b.next).toBe(T - 60);
  });
  it("fails without markers and accepts an empty agent", () => {
    expect(parseFetch("bash: base64: command not found", 0, NOW).ok).toBe(false);
    expect(parseFetch("@NA@ begin\n" + line(T), 0, NOW).ok).toBe(false);
    expect(parseFetch("@NA@ none", 5, NOW)).toMatchObject({ ok: true, samples: [], next: 5 });
  });
});

describe("status and actions", () => {
  it("parses status", () => {
    const out = ["@NA@ platform Linux", "@NA@ proc yes", "@NA@ version nimbus-agent 1", "@NA@ cron exact", "@NA@ crond notfound",
      "@NA@ state ok 1766059200", "@NA@ files 3", "@NA@ bytes 12345", "@NA@ first 1765800000", "@NA@ last 1766059200", "@NA@ end"].join("\n");
    expect(parseStatus(out)).toEqual({
      supported: true, links: false, installed: true, version: 1, cron: "exact", crond: "notfound",
      state: { kind: "ok", ts: 1766059200 }, files: 3, bytes: 12345, first: 1765800000, last: 1766059200,
    });
    expect(parseStatus("@NA@ platform Linux")).toBeNull();
    expect(parseStatus("@NA@ platform Darwin\n@NA@ proc no\n@NA@ version none\n@NA@ cron absent\n@NA@ end")).toMatchObject({ supported: false, installed: false });
  });
  it("parses action results", () => {
    expect(parseAction("@NA@ ok installed", "installed")).toEqual({ ok: true, detail: [] });
    expect(parseAction("@NA@ err cron-read", "installed")).toEqual({ ok: false, error: "cron-read", detail: [] });
    expect(parseAction("@NA@ cron removed\n@NA@ warn left", "removed")).toEqual({ ok: false, error: "left", detail: ["cron removed", "warn left"] });
    expect(parseAction("garbage", "removed")).toMatchObject({ ok: false, error: "no-answer" });
  });
  it("wraps scripts in shell-neutral base64", () => {
    const cmd = wrap("echo 'it''s' $HOME `x`");
    const b64 = /^echo (\S+) \| base64 -d \| sh -c '/.exec(cmd)![1];
    expect(b64).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))).toBe("echo 'it''s' $HOME `x`");
  });
  it("lists the day files to read", () => {
    const d = dayNames(T - 86400, NOW);
    expect(d[0]).toBe("20261216");
    expect(d[d.length - 1]).toBe("20261219");
    expect(dayNames(0, NOW)).toHaveLength(34);
  });
});

describe("derive", () => {
  it("computes cpu and rates only within one run", () => {
    const p = derive([
      raw(1000, { cpuTotal: 1000, cpuIdle: 800, rx: 0 }),
      raw(1060, { cpuTotal: 1100, cpuIdle: 850, rx: 6000, uptime: 1060 }),
      raw(1120, { cpuTotal: 50, cpuIdle: 40, rx: 10, boot: "bbbb", uptime: 5 }),
      raw(2000, { cpuTotal: 150, cpuIdle: 60, rx: 1000, boot: "bbbb", uptime: 885 }),
    ]);
    expect(p[0].cpu).toBeNull();
    expect(p[1].cpu).toBeCloseTo(50);
    expect(p[1].rx).toBeCloseTo(100);
    expect(p[2].cpu).toBeNull();
    expect(p[2].rx).toBeNull();
    expect(p[3].cpu).toBeNull();
    expect(p[1].ram).toBe(50);
    expect(p[1].disk).toBe(50);
  });
});

const TH: Thresholds = { cpu: 90, ram: 90, disk: 90, loadPerCpu: 2 };
const pts = (vals: (number | null)[], start = NOW - vals.length * 60_000, step = 60_000) =>
  vals.map((cpu, i) => ({ ts: start + i * step, cpu, ram: 40, disk: 50, rx: null, tx: null, load1: 0.2, cpus: 2, uptime: 10_000 + i * 60, boot: "aaaa" }));

describe("incidents", () => {
  it("finds a sustained breach with hysteresis and ignores short spikes", () => {
    const vals = [10, 95, ...Array(12).fill(10), ...Array(8).fill(96), 87, 97, 99, 50, 10, 10];
    const a = analyze(pts(vals), TH, NOW - 86400_000, NOW, "agent");
    const ev = a.events.filter((e) => e.kind === "threshold");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ metric: "cpu", samples: 11, peak: 99, ongoing: false, cut: false });
    expect(ev[0].start).toBe(NOW - vals.length * 60_000 + 14 * 60_000);
  });
  it("merges close episodes, marks gaps, reboots and ongoing breaches", () => {
    const base = NOW - 60 * 60_000;
    const first = pts([95, 95, 95, 95, 95, 10, 10, 95, 95, 95, 95, 95], base);
    const later = pts([95, 95, 95, 95, 95, 95], base + 40 * 60_000).map((p, i) => ({ ...p, boot: "bbbb", uptime: 60 + i * 60 }));
    const a = analyze([...first, ...later], TH, NOW - 86400_000, NOW - 13 * 60_000, "agent");
    const th = a.events.filter((e) => e.kind === "threshold");
    expect(th).toHaveLength(2);
    expect(th[0]).toMatchObject({ samples: 10, cut: true });
    expect(th[1]).toMatchObject({ ongoing: true });
    expect(a.events.filter((e) => e.kind === "gap")).toHaveLength(1);
    const rb = a.events.find((e) => e.kind === "reboot");
    expect(rb).toMatchObject({ exact: true, start: base + 40 * 60_000 - 60_000 });
  });
  it("reports a trailing gap and only metrics that exist", () => {
    const p = pts([10, 10, 10], NOW - 3 * 3600_000).map((x) => ({ ...x, disk: null }));
    const a = analyze(p, TH, NOW - 86400_000, NOW, "app");
    expect(a.checked).toEqual(["cpu", "ram", "load"]);
    expect(a.events).toEqual([expect.objectContaining({ kind: "gap", ongoing: true })]);
  });
  it("produces a sanitized report without SSH details", () => {
    const a = analyze(pts([10, ...Array(10).fill(97), 10]), TH, NOW - 86400_000, NOW, "agent");
    const tr = (ru: string) => ru;
    const text = report(a, "10.0.0.5 prod token=abc123", tr);
    expect(text).not.toContain("10.0.0.5");
    expect(text).not.toContain("abc123");
    expect(text).toContain("CPU ≥ 90%");
    expect(text).toContain("пик 97%");
    expect(text).toContain("Не проверялось");
    expect(text).toMatch(/2026-12-18 \d\d:\d\d — 2026-12-18 \d\d:\d\d UTC \(10 мин\)/);
  });
});

describe("history merge", () => {
  it("prefers agent buckets over app buckets and keeps app data elsewhere", () => {
    const { start, step } = windowFor(1, NOW);
    const live = [accumulate("a", 1, { ts: start, cpu: 5, ramPct: 5, diskPct: 5, rxRate: 5, load1: 5 }), accumulate("a", 1, { ts: start + step, cpu: 7, ramPct: 7, diskPct: 7, rxRate: 7, load1: 7 })];
    const s0 = (start + step) / 1000;
    const agent = agentRows("a", 1, [raw(s0, { cpuTotal: 0, cpuIdle: 0 }), raw(s0 + 60, { cpuTotal: 100, cpuIdle: 25, memAvail: 250 })]);
    const h = series([...live, ...agent], 1, NOW);
    expect(h.cpu[0]).toBe(5);
    expect(h.cpu[1]).toBe(75);
    expect(h.ram[1]).toBe(62.5);
  });
});

describe("sync", () => {
  const fakeServer = (n: number) => {
    const lines = Array.from({ length: n }, (_, i) => line(T - n * 60 + i * 60));
    return vi.fn(async (cmd: string) => {
      const b64 = /^echo (\S+) \|/.exec(cmd)![1];
      const script = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
      const since = Number(/-v s=(\d+)/.exec(script)![1]);
      const lim = Number(/head -n (\d+)/.exec(script)![1]);
      const body = lines.filter((l) => Number(l.split("\t")[1]) > since).slice(0, lim);
      return { out: ["@NA@ begin", ...body, "@NA@ end"].join("\n") };
    });
  };
  it("pages through history without duplicates and shares a running job", async () => {
    const run = fakeServer(1200);
    const saved: number[] = [];
    let cursor = 0;
    const deps = {
      run,
      cursor: async () => cursor,
      save: async (s: RawSample[], c: number) => {
        saved.push(...s.map((x) => x.ts));
        cursor = c;
      },
      now: () => NOW,
    };
    const [a, b] = [syncAgent("k", deps, 12, 500), syncAgent("k", deps, 12, 500)];
    expect(a).toBe(b);
    const r = await a;
    expect(r).toMatchObject({ added: 1200, pages: 3, more: false });
    expect(new Set(saved).size).toBe(1200);
    const again = await syncAgent("k", deps, 12, 500);
    expect(again.added).toBe(0);
  });
  it("stops at the page limit and reports more", async () => {
    let cursor = 0;
    const r = await syncAgent("m", { run: fakeServer(1200), cursor: async () => cursor, save: async (_s, c) => void (cursor = c), now: () => NOW }, 2, 500);
    expect(r).toMatchObject({ pages: 2, more: true });
  });
  it("rejects a fetch that reports a read error even with an end marker", async () => {
    const save = vi.fn();
    const out = ["@NA@ begin", line(T - 60), "@NA@ err read 20261218", "@NA@ end"].join("\n");
    await expect(syncAgent("e", { run: async () => ({ out }), cursor: async () => 0, save, now: () => NOW })).rejects.toBeInstanceOf(SyncError);
    expect(save).not.toHaveBeenCalled();
  });
  it("finishes on a sorted page of future rows instead of looping or blocking removal", async () => {
    const out = ["@NA@ begin", line(T + 3600), line(T + 3660), line(T + 3720), "@NA@ end"].join("\n");
    const r = await syncAgent("s", { run: async () => ({ out }), cursor: async () => 0, save: async () => {}, now: () => NOW }, 12, 2);
    expect(r).toMatchObject({ added: 0, more: false, cursor: 0 });
  });
  it("throws on an unexpected answer", async () => {
    await expect(syncAgent("x", { run: async () => ({ out: "sh: base64: not found" }), cursor: async () => 0, save: async () => {}, now: () => NOW })).rejects.toBeInstanceOf(SyncError);
  });
});

describe("auto sync", () => {
  const srv = (id: string) => ({ id, name: id, host: `${id}.h`, port: 22, user: "u", keyPath: "", auth: "key" }) as ServerCfg;
  const rt = (status: Runtime["status"]) => ({ status, hist: { cpu: [], ram: [], disk: [], net: [], load: [], ts: [] } }) as Runtime;
  it("syncs installed online servers once per interval", async () => {
    const sync = vi.fn(async () => {});
    const auto = new AgentAuto({ installed: async (s) => s.id !== "b", sync, key: (s) => s.id, onError: () => {} });
    const servers = [srv("a"), srv("b"), srv("c")];
    const runtimes = { a: rt("online"), b: rt("online"), c: rt("offline") };
    await Promise.all(auto.tick(servers, runtimes, NOW));
    await Promise.all(auto.tick(servers, runtimes, NOW + 1000));
    expect(sync).toHaveBeenCalledTimes(1);
    await Promise.all(auto.tick(servers, { ...runtimes, c: rt("online") }, NOW + AUTO_SYNC_EVERY_MS));
    expect(sync.mock.calls.map((c) => (c as unknown as [ServerCfg])[0].id)).toEqual(["a", "a", "c"]);
  });
  it("reports sync errors without throwing", async () => {
    const onError = vi.fn();
    const auto = new AgentAuto({ installed: async () => true, sync: async () => { throw new Error("x"); }, key: (s) => s.id, onError });
    await Promise.all(auto.tick([srv("a")], { a: rt("online") }, NOW));
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("agent data window", () => {
  it("ends the analysis at the last completed sync, not at now", () => {
    expect(agentEnd(null, null, NOW)).toBeNull();
    expect(agentEnd(NOW - 5000, null, NOW)).toBe(NOW - 5000);
    expect(agentEnd(NOW - 5000, NOW - 1000, NOW)).toBe(NOW - 1000);
    expect(agentEnd(NOW - 5000, NOW + 9000, NOW)).toBe(NOW);
  });
  it("does not invent a gap between auto-syncs and says what is not loaded yet", () => {
    const p = pts(Array(30).fill(10), NOW - 50 * 60_000);
    const lastPoint = p[p.length - 1].ts;
    const fresh = agentAnalysis(p, lastPoint + 30_000, TH, NOW - 86400_000, NOW, 2);
    expect(fresh.events).toEqual([]);
    expect(fresh.pendingFrom).toBe(lastPoint + 30_000);
    const now = agentAnalysis(p, NOW - 30_000, TH, NOW - 86400_000, NOW, 2);
    expect(now.pendingFrom).toBeNull();
    expect(now.events).toEqual([expect.objectContaining({ kind: "gap", start: lastPoint, end: NOW - 30_000 })]);
  });
});
it("keeps sparse agent observations separate and reports full-window coverage", () => {
  const values = pts([30, 30], NOW - 3600000, 3500000);
  const a = analyze(values, TH, NOW - 86400000, NOW, "agent");
  expect(a.events.some(e => e.kind === "gap")).toBe(true);
  expect(a.coverage).toBeCloseTo(2 / 1440, 5);
});
