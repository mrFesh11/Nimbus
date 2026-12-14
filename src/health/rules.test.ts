import { describe, expect, it } from "vitest";
import demo from "./demo.json";
import { normalizeInput } from "./normalize";
import { cyclesOf, evaluate, makeTr, sourceView } from "./rules";
import type { DemoData, NodeInfo, Observation, ProbeStats } from "./types";

const data = normalizeInput(demo);
const NOW = "2026-03-12T18:00:00Z";
const node: NodeInfo = { id: "n1", name: "Узел", role: "Узел доступа", site: "A", address: "203.0.113.5", ids: {} };
const PTS = ["p1", "p2", "p3", "p4"];

const t = (min: number) => new Date(Date.parse(NOW) - min * 60000).toISOString().replace(".000Z", "Z");

function o(p: Partial<Observation> & Pick<Observation, "source" | "check">): Observation {
  return {
    nodeId: "n1",
    point: "x",
    measuredAt: t(1),
    receivedAt: t(1),
    ttlSec: 300,
    value: true,
    status: "ok",
    ...p,
  };
}

function cycle(minAgo: number, set: string, points: string[], failed: string[] = [], unknown: string[] = []): Observation[] {
  return points.map((point) =>
    o({
      source: "probe",
      check: "tcp443",
      probeSet: set,
      point,
      measuredAt: t(minAgo),
      ttlSec: 900,
      status: failed.includes(point) ? "fail" : unknown.includes(point) ? "unknown" : "ok",
      value: failed.includes(point) ? false : unknown.includes(point) ? null : true,
    })
  );
}

const panelOk = o({ source: "panel", check: "node_online", point: "панель" });
const run = (observations: Observation[], probeStats: ProbeStats[] = []) =>
  evaluate({ nodes: [node], observations, probeStats, now: NOW });

describe("R1 потеря телеметрии", () => {
  const sshOk = o({ source: "ssh", check: "ssh_login" });
  const staleReport = o({ source: "ops", check: "report", measuredAt: "2026-03-05T13:46:00Z", ttlSec: 600 });

  it("открывается при свежем SSH и отсутствии свежего отчёта", () => {
    const inc = run([sshOk, staleReport]).filter((i) => i.rule === "R1");
    expect(inc).toHaveLength(1);
    expect(inc[0].state).toBe("open");
    expect(inc[0].nextStep).toContain("доступ Ops");
  });

  it("подсказка про инвентарь — только если адрес в Ops отличается", () => {
    const addr = o({ source: "ops", check: "inventory_address", value: "198.51.100.9", ttlSec: 600 });
    const inc = run([sshOk, staleReport, addr]).filter((i) => i.rule === "R1");
    expect(inc[0].nextStep).toContain("инвентаре Ops");
    const same = o({ source: "ops", check: "inventory_address", value: node.address, ttlSec: 600 });
    expect(run([sshOk, staleReport, same]).filter((i) => i.rule === "R1")[0].nextStep).toContain("доступ Ops");
  });

  it("не открывается, если SSH отвечает ошибкой", () => {
    const bad = o({ source: "ssh", check: "ssh_login", status: "fail", value: false });
    expect(run([bad, staleReport]).filter((i) => i.rule === "R1")).toHaveLength(0);
  });

  it("свежий отчёт со сбоем — «пришёл с ошибкой»", () => {
    const failed = o({ source: "ops", check: "report", status: "fail", ttlSec: 600 });
    const inc = run([sshOk, failed]).filter((i) => i.rule === "R1");
    expect(inc[0].summary).toContain("с ошибкой");
  });

  it("«метрики в норме» пишется только при наличии метрик", () => {
    const txt = (obs: Observation[]) => run(obs).filter((i) => i.rule === "R1")[0].facts.join(" ");
    expect(txt([sshOk, staleReport])).not.toContain("Метрики");
    const m = ["cpu", "ram", "disk"].map((c) => o({ source: "ssh", check: c, value: 30 }));
    expect(txt([sshOk, staleReport, ...m])).toContain("Метрики узла в норме");
    const hot = [o({ source: "ssh", check: "cpu", value: 95 }), ...m.slice(1)];
    expect(txt([sshOk, staleReport, ...hot])).not.toContain("Метрики");
  });

  it("не открывается, если отчёт свежий", () => {
    const fresh = o({ source: "ops", check: "report", ttlSec: 600 });
    expect(run([sshOk, fresh]).filter((i) => i.rule === "R1")).toHaveLength(0);
  });

  it("не открывается без SSH-подтверждения", () => {
    const sshOld = o({ source: "ssh", check: "ssh_login", measuredAt: t(60) });
    const inc = run([sshOld, staleReport]).filter((i) => i.rule === "R1");
    expect(inc.every((i) => i.state !== "open")).toBe(true);
  });

  it("закрывается новым корректным отчётом", () => {
    const gap = o({ source: "ops", check: "report_gap", value: "2026-03-05T13:46:00Z", ttlSec: 600 });
    const fresh = o({ source: "ops", check: "report", ttlSec: 600 });
    const inc = run([sshOk, fresh, gap]).filter((i) => i.rule === "R1");
    expect(inc[0].state).toBe("resolved");
  });

  it("устаревший SSH не закрывает и не открывает, а даёт stale-data", () => {
    const gap = o({ source: "ops", check: "report_gap", value: "2026-03-05T13:46:00Z", status: "fail", ttlSec: 600 });
    const sshOld = o({ source: "ssh", check: "ssh_login", measuredAt: t(60) });
    const inc = run([sshOld, staleReport, gap]).filter((i) => i.rule === "R1");
    expect(inc[0].state).toBe("stale-data");
  });
});

describe("R2 частичная доступность", () => {
  const stats = (partial: number): ProbeStats => ({
    nodeId: "n1",
    probeSet: "G",
    windowFrom: "2026-03-12T01:00:00Z",
    windowTo: NOW,
    full: 0,
    partial,
    fail: 0,
    skipped: 0,
    points: PTS,
    baselinePoints: PTS,
  });

  it("открывается при отказе части точек и свежей панели", () => {
    const inc = run([panelOk, ...cycle(6, "G", PTS, ["p1"])]).filter((i) => i.rule === "R2");
    expect(inc).toHaveLength(1);
    expect(inc[0].state).toBe("open");
    expect(inc[0].openQuestion).toBeTruthy();
  });

  it("не открывается, если все циклы полные", () => {
    expect(run([panelOk, ...cycle(6, "G", PTS), ...cycle(12, "G", PTS)]).filter((i) => i.rule === "R2")).toHaveLength(0);
  });

  it("панель свежая и не видит ноду — открыт с отдельным текстом", () => {
    const bad = o({ source: "panel", check: "node_online", status: "fail", value: false });
    const inc = run([bad, ...cycle(6, "G", PTS, ["p1"])]).filter((i) => i.rule === "R2");
    expect(inc).toHaveLength(1);
    expect(inc[0].state).toBe("open");
    expect(inc[0].summary).toContain("Панель не видит узел");
  });

  it("панель offline, пробы устарели — stale-data, не пропадает", () => {
    const bad = o({ source: "panel", check: "node_online", status: "fail", value: false });
    const inc = run([bad, ...cycle(120, "G", PTS, ["p1"])]).filter((i) => i.rule === "R2");
    expect(inc).toHaveLength(1);
    expect(inc[0].state).toBe("stale-data");
    expect(inc[0].summary).toContain("Панель не видит узел");
  });

  it("панель offline и пробы без отказов — всё равно открыт", () => {
    const bad = o({ source: "panel", check: "node_online", status: "fail", value: false });
    const inc = run([bad, ...cycle(12, "G", PTS), ...cycle(6, "G", PTS)], [stats(10)]).filter((i) => i.rule === "R2");
    expect(inc).toHaveLength(1);
    expect(inc[0].state).toBe("open");
  });

  it("нет tcp443-наблюдений, но статистика с отказами — stale-data", () => {
    const inc = run([panelOk], [stats(10)]).filter((i) => i.rule === "R2");
    expect(inc).toHaveLength(1);
    expect(inc[0].state).toBe("stale-data");
  });

  it("нет наблюдений и чистая статистика — инцидента нет", () => {
    expect(run([panelOk], [stats(0)]).filter((i) => i.rule === "R2")).toHaveLength(0);
  });

  it("данных панели нет — отдельная формулировка", () => {
    const inc = run([...cycle(6, "G", PTS, ["p1"])]).filter((i) => i.rule === "R2");
    expect(inc[0].state).toBe("stale-data");
    expect(inc[0].summary).toContain("Данных панели нет");
  });

  it("панель устарела — инцидент не теряется, stale-data", () => {
    const old = o({ source: "panel", check: "node_online", measuredAt: t(60) });
    const inc = run([old, ...cycle(6, "G", PTS, ["p1"])]).filter((i) => i.rule === "R2");
    expect(inc).toHaveLength(1);
    expect(inc[0].state).toBe("stale-data");
    expect(inc[0].facts.join(" ")).toContain("Данные панели устарели");
  });

  it("точки цикла с разницей в 1–2 с — один цикл, partial", () => {
    const pts = ["p1", "p2", "p3"];
    const obs = pts.map((point, i) =>
      o({
        source: "probe",
        check: "tcp443",
        probeSet: "G",
        point,
        measuredAt: new Date(Date.parse(t(6)) + i * 1000).toISOString().replace(".000Z", "Z"),
        ttlSec: 900,
        status: point === "p2" ? "fail" : "ok",
        value: point !== "p2",
      })
    );
    const inc = run([panelOk, ...obs]).filter((i) => i.rule === "R2");
    expect(inc).toHaveLength(1);
    expect(inc[0].facts.join(" ")).toContain("доступно 2 из 3");
    expect(sourceView([panelOk, ...obs], "n1", "probe", NOW).state).toBe("partial");
  });

  it("закрывается после двух подряд полных циклов", () => {
    const obs = [panelOk, ...cycle(18, "G", PTS, ["p2"]), ...cycle(12, "G", PTS), ...cycle(6, "G", PTS)];
    const inc = run(obs, [stats(10)]).filter((i) => i.rule === "R2");
    expect(inc[0].state).toBe("resolved");
  });

  it("не закрывается после одного полного цикла", () => {
    const obs = [panelOk, ...cycle(12, "G", PTS, ["p2"]), ...cycle(6, "G", PTS)];
    expect(run(obs, [stats(10)]).filter((i) => i.rule === "R2")[0].state).toBe("open");
  });

  it("смена набора точек не закрывает инцидент", () => {
    const fewer = PTS.slice(0, 3);
    const obs = [panelOk, ...cycle(12, "G", PTS), ...cycle(6, "G", fewer)];
    const inc = run(obs, [{ ...stats(10), points: fewer }]).filter((i) => i.rule === "R2");
    expect(inc[0].state).toBe("open");
    expect(inc[0].facts.join(" ")).toContain("неполное");
  });

  it("устаревшие пробы не закрывают инцидент", () => {
    const obs = [panelOk, ...cycle(120, "G", PTS), ...cycle(114, "G", PTS)];
    const inc = run(obs, [stats(10)]).filter((i) => i.rule === "R2");
    expect(inc[0].state).toBe("stale-data");
  });

  it("unknown не считается fail", () => {
    const obs = [panelOk, ...cycle(6, "G", PTS, [], ["p1"])];
    expect(run(obs).filter((i) => i.rule === "R2")).toHaveLength(0);
    expect(sourceView(obs, "n1", "probe", NOW).state).toBe("unknown");
  });
});

describe("R3 контейнер пересоздан", () => {
  const id = (v: string, min: number) => o({ source: "panel", check: "container_id", value: v, measuredAt: t(min), ttlSec: 604800 });
  const img = (v: string, min: number) => o({ source: "panel", check: "container_image", value: v, measuredAt: t(min), ttlSec: 604800 });

  it("открывает событие при смене id", () => {
    const inc = run([id("aaa", 3000), id("bbb", 10), img("img:1", 3000), img("img:1", 10)]).filter((i) => i.rule === "R3");
    expect(inc).toHaveLength(1);
    expect(inc[0].kind).toBe("event");
    expect(inc[0].facts.join(" ")).toContain("Образ тот же");
  });

  it("образ неизвестен — без undefined и без «образ тот же»", () => {
    const inc = run([id("aaa", 3000), id("bbb", 10), img("img:1", 10)]).filter((i) => i.rule === "R3");
    const txt = inc[0].facts.join(" ") + inc[0].summary;
    expect(txt).toContain("Образ не известен");
    expect(txt).not.toContain("undefined");
    expect(txt).not.toContain("Образ тот же");
  });

  it("не срабатывает при том же id", () => {
    expect(run([id("aaa", 3000), id("aaa", 10)]).filter((i) => i.rule === "R3")).toHaveLength(0);
  });

  it("старое событие помечается как закрытое", () => {
    const inc = run([id("aaa", 9000), id("bbb", 8000)]).filter((i) => i.rule === "R3");
    expect(inc[0].state).toBe("resolved");
  });
});

describe("демо-сценарий", () => {
  const ev = (i: number) =>
    evaluate({ nodes: data.nodes, observations: data.snapshots[i].observations, probeStats: data.snapshots[i].probeStats, now: data.snapshots[i].now });

  it("первый снимок: три правила на node-d, остальные узлы чисты", () => {
    const inc = ev(0);
    expect(inc.every((i) => i.nodeId === "node-d")).toBe(true);
    expect(inc.map((i) => `${i.rule}:${i.state}`).sort()).toEqual(["R1:open", "R2:open", "R3:open"]);
  });

  it("второй снимок: R1 закрыт, R2 открыт и сравнение неполное", () => {
    const inc = ev(1);
    expect(inc.find((i) => i.rule === "R1")?.state).toBe("resolved");
    const r2 = inc.find((i) => i.rule === "R2");
    expect(r2?.state).toBe("open");
    expect(r2?.facts.join(" ")).toContain("неполное");
  });

  it("в демо-данных только документационные адреса", () => {
    const text = JSON.stringify(data);
    const ips = text.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [];
    expect(ips.length).toBeGreaterThan(0);
    expect(ips.every((ip) => ip.startsWith("203.0.113.") || ip.startsWith("198.51.100."))).toBe(true);
  });
});

describe("локаль чисел", () => {
  it("процент использует разделитель из перевода", () => {
    const s = data.snapshots[0];
    const input = { nodes: data.nodes, observations: s.observations, probeStats: s.probeStats, now: s.now };
    const ru = evaluate(input).find((i) => i.rule === "R2")!.facts.join(" ");
    const en = evaluate(input, makeTr((x) => (x === "," ? "." : x))).find((i) => i.rule === "R2")!.facts.join(" ");
    expect(ru).toContain("−70,4%");
    expect(en).toContain("−70.4%");
  });
});

describe("цикл проб", () => {
  it("повтор точки в цикле берёт последнее измерение", () => {
    const first = cycle(6, "G", ["p1", "p2"], ["p1"]);
    const retry = o({
      source: "probe",
      check: "tcp443",
      probeSet: "G",
      point: "p1",
      measuredAt: new Date(Date.parse(t(6)) + 5000).toISOString().replace(".000Z", "Z"),
      ttlSec: 900,
    });
    const c = cyclesOf([...first, retry], "n1", NOW);
    expect(c).toHaveLength(1);
    expect(c[0].points).toEqual(["p1", "p2"]);
    expect(c[0].kind).toBe("full");
  });

  it("offline-панель при доступных пробах задаёт отдельный вопрос", () => {
    const bad = o({ source: "panel", check: "node_online", status: "fail", value: false });
    const stats = [{ nodeId: "n1", probeSet: "G", windowFrom: t(600), windowTo: NOW, full: 1, partial: 5, fail: 0, skipped: 0, points: PTS, baselinePoints: PTS }];
    const inc = run([bad, ...cycle(12, "G", PTS), ...cycle(6, "G", PTS)], stats).filter((i) => i.rule === "R2");
    expect(inc[0].openQuestion).toContain("Почему панель не видит узел");
  });
});
