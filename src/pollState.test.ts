import { describe, expect, it } from "vitest";
import { connKey, PollEngine, saveAction, type PollDeps } from "./pollState";
import { DEFAULT_SETTINGS, type Runtime, type ServerCfg, type Settings } from "./types";

const cfg = (over: Partial<ServerCfg> = {}): ServerCfg => ({
  id: "s1",
  name: "web",
  host: "192.0.2.1",
  port: 22,
  user: "root",
  auth: "key",
  keyPath: "",
  ...over,
});

const sample = (load: number, ram = 10): string =>
  `@MEM@\nMem: 1000 ${ram * 10} 0\n@DISK@\n/dev/x 1000 100 900 10% /\n@LOAD@\n${load} 0.5 0.5\n@UP@\n100 1\n@OS@\nX\n2\n@NET@\n1000`;

interface Pending {
  host: string;
  resolve: (out: string) => void;
  reject: (e: unknown) => void;
}

function setup(settings: Partial<Settings> = {}) {
  const pending: Pending[] = [];
  const notes: string[] = [];
  let published: Record<string, Runtime> = {};
  const deps: PollDeps = {
    fetch: (s) =>
      new Promise((resolve, reject) => {
        pending.push({ host: s.host, resolve: (out) => resolve({ out, ms: 5 }), reject });
      }),
    publish: (r) => (published = r),
    settings: () => ({ ...DEFAULT_SETTINGS, ...settings }),
    notify: (title, body) => void notes.push(`${title}|${body}`),
    friendly: () => null,
  };
  const engine = new PollEngine(deps);
  return { engine, pending, notes, get published() { return published; } };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("connKey", () => {
  it("ignores name, color and tags but not address", () => {
    expect(connKey(cfg())).toBe(connKey({ ...cfg(), name: "other" }));
    expect(connKey(cfg())).not.toBe(connKey(cfg({ host: "192.0.2.2" })));
    expect(connKey(cfg())).not.toBe(connKey(cfg({ port: 2222 })));
    expect(connKey(cfg())).not.toBe(connKey(cfg({ user: "ops" })));
    expect(connKey(cfg())).not.toBe(connKey(cfg({ keyPath: "~/k" })));
    expect(connKey(cfg())).not.toBe(connKey(cfg({ jump: { host: "j", port: 22, user: "u", auth: "key", keyPath: "" } })));
  });
});

describe("PollEngine", () => {
  it("keeps only the new address data when a slow old poll lands late", async () => {
    const h = setup();
    const a = cfg();
    const b = cfg({ host: "192.0.2.2" });
    h.engine.init([a]);
    const pa = h.engine.poll(a, false);
    await tick();
    expect(h.engine.save(b)).toBe("changed");
    const pb = h.engine.poll(b, false);
    await tick();
    expect(h.pending.map((p) => p.host)).toEqual(["192.0.2.1", "192.0.2.2"]);
    h.pending[1].resolve(sample(2));
    await pb;
    h.pending[0].resolve(sample(9));
    await pa;
    const rt = h.published.s1;
    expect(rt.metrics?.load1).toBe(2);
    expect(rt.hist.load).toEqual([2]);
    expect(rt.status).toBe("online");
  });

  it("ignores a failure of the old poll and keeps the new lock", async () => {
    const h = setup();
    const a = cfg();
    const b = cfg({ host: "192.0.2.2" });
    h.engine.init([a]);
    const pa = h.engine.poll(a, false);
    await tick();
    h.engine.save(b);
    const pb = h.engine.poll(b, false);
    await tick();
    h.pending[0].reject("old down");
    await pa;
    expect(h.published.s1.status).toBe("connecting");
    await h.engine.poll(b, false);
    expect(h.pending).toHaveLength(2);
    h.pending[1].resolve(sample(3));
    await pb;
    expect(h.published.s1.status).toBe("online");
    expect(h.published.s1.error).toBeUndefined();
  });

  it("rejects a stale caller still holding the old config", async () => {
    const h = setup();
    const a = cfg();
    h.engine.init([a]);
    h.engine.save(cfg({ host: "192.0.2.2" }));
    await h.engine.poll(a, false);
    expect(h.pending).toHaveLength(0);
  });

  it("does not recreate a removed server from a late answer", async () => {
    const h = setup();
    const a = cfg();
    h.engine.init([a]);
    const pa = h.engine.poll(a, false);
    await tick();
    h.engine.remove("s1");
    h.pending[0].resolve(sample(1));
    await pa;
    expect(h.published.s1).toBeUndefined();
    expect(h.engine.runtimes.s1).toBeUndefined();
  });

  it("does not turn a removed server's late error into a runtime", async () => {
    const h = setup();
    const a = cfg();
    h.engine.init([a]);
    const pa = h.engine.poll(a, false);
    await tick();
    h.engine.remove("s1");
    h.pending[0].reject("x");
    await pa;
    expect(h.engine.runtimes.s1).toBeUndefined();
  });

  it("keeps history and generation when only the name changes", async () => {
    const h = setup();
    const a = cfg();
    h.engine.init([a]);
    const p = h.engine.poll(a, false);
    await tick();
    h.pending[0].resolve(sample(1));
    await p;
    expect(h.engine.save({ ...a, name: "renamed" })).toBe("same");
    expect(h.published.s1.hist.load).toEqual([1]);
    expect(h.published.s1.status).toBe("online");
  });

  it("resets runtime, history and alert state on address change", async () => {
    const h = setup({ ramThreshold: 50 });
    const a = cfg();
    h.engine.init([a]);
    let p = h.engine.poll(a, false);
    await tick();
    h.pending[0].resolve(sample(1, 80));
    await p;
    expect(h.notes).toHaveLength(1);
    const b = cfg({ host: "192.0.2.2" });
    h.engine.save(b);
    expect(h.published.s1.status).toBe("unknown");
    expect(h.published.s1.hist.ram).toEqual([]);
    expect(h.published.s1.metrics).toBeUndefined();
    p = h.engine.poll(b, false);
    await tick();
    h.pending[1].resolve(sample(1, 80));
    await p;
    expect(h.notes).toHaveLength(2);
  });

  it("does not run two polls for the same generation", async () => {
    const h = setup();
    const a = cfg();
    h.engine.init([a]);
    const p1 = h.engine.poll(a, false);
    const p2 = h.engine.poll(a, false);
    await tick();
    expect(h.pending).toHaveLength(1);
    h.pending[0].resolve(sample(1));
    await Promise.all([p1, p2]);
  });

  it("marks values stale after sleep, skips the recovery notice and does not repeat thresholds", async () => {
    const h = setup({ ramThreshold: 50 });
    const a = cfg();
    h.engine.init([a]);
    expect(h.engine.beginCycle(1_000, 7)).toBe(false);
    let p = h.engine.poll(a, false);
    await tick();
    h.pending[0].resolve(sample(1, 80));
    await p;
    expect(h.notes).toHaveLength(1);
    h.engine.setStatus("s1", "offline", "gone");
    expect(h.engine.beginCycle(1_000 + 3 * 3600_000, 7)).toBe(true);
    expect(h.published.s1.stale).toBe(true);
    expect(h.published.s1.metrics?.cpuSample).toBeUndefined();
    expect(h.published.s1.metrics?.rxBytes).toBeNull();
    p = h.engine.poll(a, false);
    await tick();
    h.pending[1].resolve(sample(1, 80));
    await p;
    expect(h.notes).toHaveLength(1);
    expect(h.published.s1.stale).toBe(false);
    expect(h.published.s1.status).toBe("online");
  });

  it("still notifies recovery without a sleep gap", async () => {
    const h = setup();
    const a = cfg();
    h.engine.init([a]);
    h.engine.setStatus("s1", "offline", "x");
    const p = h.engine.poll(a, false);
    await tick();
    h.pending[0].resolve(sample(1));
    await p;
    expect(h.notes.some((n) => n.startsWith("🟢"))).toBe(true);
  });

  it("does not flag a normal cycle gap as sleep", () => {
    const h = setup();
    h.engine.init([cfg()]);
    h.engine.beginCycle(1_000, 7);
    expect(h.engine.beginCycle(8_000, 7)).toBe(false);
    expect(h.engine.beginCycle(8_000 + 20_000, 7)).toBe(false);
    expect(h.engine.beginCycle(8_000 + 20_000 + 22_000, 7)).toBe(true);
  });

  it("sends the offline notice only after a second failure following a sleep", async () => {
    const h = setup();
    const a = cfg();
    h.engine.init([a]);
    let p = h.engine.poll(a, false);
    await tick();
    h.pending[0].resolve(sample(1));
    await p;
    h.engine.beginCycle(1_000, 7);
    h.engine.beginCycle(1_000 + 3600_000, 7);
    for (let i = 1; i <= 3; i++) {
      p = h.engine.poll(a, false);
      await tick();
      h.pending[i].reject("down");
      await p;
      expect(h.notes.filter((n) => n.startsWith("🔴"))).toHaveLength(i >= 2 ? 1 : 0);
    }
  });

  it("sends nothing when the first failure after a sleep is followed by success", async () => {
    const h = setup();
    const a = cfg();
    h.engine.init([a]);
    let p = h.engine.poll(a, false);
    await tick();
    h.pending[0].resolve(sample(1));
    await p;
    h.engine.beginCycle(1_000, 7);
    h.engine.beginCycle(1_000 + 3600_000, 7);
    p = h.engine.poll(a, false);
    await tick();
    h.pending[1].reject("blip");
    await p;
    p = h.engine.poll(a, false);
    await tick();
    h.pending[2].resolve(sample(1));
    await p;
    expect(h.notes).toEqual([]);
    expect(h.published.s1.status).toBe("online");
  });

  it("reports the kind of save so the UI disconnects only on a changed connection", () => {
    const h = setup();
    const a = cfg();
    expect(h.engine.save(a)).toBe("new");
    expect(h.engine.save({ ...a, name: "x" })).toBe("same");
    expect(h.engine.save({ ...a, host: "192.0.2.9" })).toBe("changed");
    expect(saveAction("same")).toEqual({ disconnect: false, poll: false });
    expect(saveAction("new")).toEqual({ disconnect: false, poll: true });
    expect(saveAction("changed")).toEqual({ disconnect: true, poll: true });
  });

  it("ignores the failure of a poll that started before the sleep", async () => {
    const h = setup();
    const a = cfg();
    h.engine.init([a]);
    let p = h.engine.poll(a, false);
    await tick();
    h.pending[0].resolve(sample(1));
    await p;
    h.engine.beginCycle(1_000, 7);
    p = h.engine.poll(a, false);
    await tick();
    h.engine.beginCycle(1_000 + 3600_000, 7);
    h.pending[1].reject("socket died in sleep");
    await p;
    expect(h.notes).toEqual([]);
    expect(h.published.s1.status).not.toBe("offline");
    for (let i = 2; i <= 3; i++) {
      p = h.engine.poll(a, false);
      await tick();
      h.pending[i].reject("down");
      await p;
    }
    expect(h.notes.filter((n) => n.startsWith("🔴"))).toHaveLength(1);
  });

  it("keeps the online flag from the first wake when a second gap follows", async () => {
    const h = setup();
    const a = cfg();
    h.engine.init([a]);
    let p = h.engine.poll(a, false);
    await tick();
    h.pending[0].resolve(sample(1));
    await p;
    h.engine.beginCycle(1_000, 7);
    h.engine.beginCycle(1_000 + 3600_000, 7);
    h.engine.setStatus("s1", "offline", "x");
    h.engine.beginCycle(1_000 + 7200_000, 7);
    for (let i = 1; i <= 2; i++) {
      p = h.engine.poll(a, false);
      await tick();
      h.pending[i].reject("down");
      await p;
    }
    expect(h.notes.filter((n) => n.startsWith("🔴"))).toHaveLength(1);
  });

  it("discards a success that started before the sleep and polls again once", async () => {
    const h = setup();
    const a = cfg();
    h.engine.init([a]);
    let p = h.engine.poll(a, false);
    await tick();
    h.pending[0].resolve(sample(1));
    await p;
    h.engine.beginCycle(1_000, 7);
    p = h.engine.poll(a, false);
    await tick();
    h.engine.beginCycle(1_000 + 3600_000, 7);
    expect(h.published.s1.stale).toBe(true);
    h.pending[1].resolve(sample(9));
    await p;
    expect(h.published.s1.stale).toBe(true);
    expect(h.published.s1.hist.load).toEqual([1]);
    await tick();
    expect(h.pending).toHaveLength(3);
    h.pending[2].resolve(sample(2));
    await tick();
    expect(h.published.s1.stale).toBe(false);
    expect(h.published.s1.hist.load).toEqual([1, 2]);
    expect(h.pending).toHaveLength(3);
  });
});
