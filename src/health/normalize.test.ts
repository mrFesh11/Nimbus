import { describe, expect, it } from "vitest";
import demo from "./demo.json";
import { normalizeInput } from "./normalize";
import { buildReport } from "./report";
import { classifyError, evaluate } from "./rules";
import type { DemoData, Observation } from "./types";

const clean = normalizeInput(demo);
const SECRET = "token=SECRETVAL123 Bearer abcdefgh12345678 203.0.113.99 host.leak.example ~/.ssh/id_rsa";

function verdicts(data: DemoData, i: number) {
  const s = data.snapshots[i];
  return evaluate({ nodes: data.nodes, observations: s.observations, probeStats: s.probeStats, now: s.now })
    .map((x) => `${x.nodeId}:${x.rule}:${x.state}`)
    .sort();
}

function hostile(): unknown {
  const copy = JSON.parse(JSON.stringify(demo)) as { snapshots: { observations: Record<string, unknown>[]; probeStats: Record<string, unknown>[] }[] };
  for (const snap of copy.snapshots) {
    for (const o of snap.observations) {
      if (o.check === "traffic_delta") o.value = SECRET;
      if (["cpu", "ram", "disk", "vpn_latency_max", "vpn_tunnel"].includes(o.check as string)) o.value = SECRET;
      if (o.check === "container_image") o.value = "registry.leak.example:5000/team/node:3.4.1";
      if (o.check === "container_created" || o.check === "report_gap") o.value = SECRET;
      o.baseline = SECRET;
      o.total = SECRET;
      o.since = SECRET;
    }
    for (const s of snap.probeStats) {
      s.firstFailAt = SECRET;
    }
    snap.observations.push(
      { source: "panel", nodeId: "ghost", check: "traffic_delta", point: "панель", measuredAt: "2026-03-12T17:58:00Z", receivedAt: "2026-03-12T17:58:00Z", ttlSec: 3600, value: 99, status: "ok" },
      { source: "probe", nodeId: "node-d", check: "tcp443", point: "x", probeSet: SECRET, measuredAt: "2026-03-12T17:58:00Z", receivedAt: "2026-03-12T17:58:00Z", ttlSec: 900, value: false, status: "fail" },
      { source: "probe", nodeId: "node-d", check: "tcp443", point: "y", probeSet: "Globalping", measuredAt: SECRET, receivedAt: SECRET, ttlSec: 900, value: false, status: "fail" },
      { source: SECRET, nodeId: "node-d", check: "cpu", point: "z", measuredAt: "2026-03-12T17:58:00Z", receivedAt: "2026-03-12T17:58:00Z", ttlSec: 60, value: 1, status: "ok" }
    );
  }
  return copy;
}

describe("normalizeInput", () => {
  it("чистое демо проходит без потерь", () => {
    const raw = demo as unknown as DemoData;
    expect(clean.snapshots).toHaveLength(2);
    clean.snapshots.forEach((s, i) => {
      expect(s.observations).toHaveLength(raw.snapshots[i].observations.length);
      expect(s.probeStats).toHaveLength(raw.snapshots[i].probeStats.length);
    });
    expect(clean.nodes).toHaveLength(7);
  });

  it("вердикты на чистом демо", () => {
    expect(verdicts(clean, 0)).toEqual(["node-d:R1:open", "node-d:R2:open", "node-d:R3:open"]);
    expect(verdicts(clean, 1)).toEqual(["node-d:R1:resolved", "node-d:R2:open", "node-d:R3:open"]);
  });

  it("враждебные строки в числовых полях, чужие узлы и наборы не попадают в результат", () => {
    const h = normalizeInput(hostile());
    for (const s of h.snapshots) {
      expect(s.observations.every((o) => o.nodeId !== "ghost")).toBe(true);
      expect(s.observations.some((o) => o.probeSet === SECRET)).toBe(false);
      expect(s.observations.every((o) => typeof o.baseline !== "string" && typeof o.total !== "string")).toBe(true);
      const img = s.observations.filter((o) => o.check === "container_image");
      expect(img.every((o) => o.value === null)).toBe(true);
    }
    const node = h.nodes.find((n) => n.id === "node-d")!;
    for (let i = 0; i < h.snapshots.length; i++) {
      const s = h.snapshots[i];
      const inc = evaluate({ nodes: h.nodes, observations: s.observations, probeStats: s.probeStats, now: s.now });
      const md = buildReport({ node, incidents: inc, observations: s.observations, now: s.now });
      const dump = JSON.stringify(inc) + md;
      for (const bad of ["SECRETVAL123", "abcdefgh12345678", "203.0.113.99", "leak.example", "id_rsa", "token=", "registry"]) {
        expect(dump).not.toContain(bad);
      }
      expect(md).toContain("Образ не известен");
    }
  });

  it("численные проверки с мусором становятся unknown", () => {
    const h = normalizeInput(hostile());
    const cpu = h.snapshots[0].observations.filter((o) => o.check === "cpu");
    expect(cpu.length).toBeGreaterThan(0);
    expect(cpu.every((o: Observation) => o.value === null && o.status === "unknown")).toBe(true);
  });

  it("мусор на входе не роняет нормализацию", () => {
    expect(normalizeInput(null).nodes).toEqual([]);
    expect(normalizeInput("x").snapshots).toEqual([]);
    expect(normalizeInput({ nodes: [1, null], snapshots: [{}] }).snapshots).toEqual([]);
  });

  it("stale-ошибка классифицируется отдельно", () => {
    expect(classifyError("report_stale")).toBe("stale");
  });
});
