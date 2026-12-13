import { describe, expect, it } from "vitest";
import demo from "./demo.json";
import { buildReport, sanitize } from "./report";
import { evaluate } from "./rules";
import type { DemoData, Observation } from "./types";

const data = demo as unknown as DemoData;
const snap = data.snapshots[0];
const node = data.nodes.find((n) => n.id === "node-d")!;

function report(observations: Observation[]) {
  const incidents = evaluate({ nodes: data.nodes, observations, probeStats: snap.probeStats, now: snap.now });
  return buildReport({ node, incidents, observations, now: snap.now });
}

describe("отчёт", () => {
  it("содержит основные разделы и псевдоним узла", () => {
    const md = report(snap.observations);
    expect(md).toContain("# Разбор инцидента: node-d");
    expect(md).toContain("UTC");
    expect(md).toContain("## Факты по источникам");
    expect(md).toContain("## Гипотезы и открытые вопросы");
    expect(md).toContain("## Повторная проверка");
    expect(md).toContain("## Следующий шаг");
    expect(md).toContain("устарело");
  });

  it("не содержит IP-адресов в демо-отчёте", () => {
    const md = report(snap.observations);
    expect(md).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
  });

  it("вычищает искусственные секреты", () => {
    const evil: Observation = {
      source: "ops",
      nodeId: "node-d",
      check: "collector",
      point: "ops",
      measuredAt: snap.now,
      receivedAt: snap.now,
      ttlSec: 600,
      value: false,
      status: "fail",
      error:
        "connect 198.51.100.77 and 2001:db8::1 failed token=abc123def456ghi789 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig https://x.example/?k=v key=SECRETVALUE9",
    };
    const evil2: Observation = { ...evil, check: "collector2", error: "AAAAB3NzaC1yc2EAAAADAQABAAABAQC7vbqajDhA9Kq2Zp0xUe5Hn1Lm", measuredAt: snap.now };
    const md = report([...snap.observations, evil, evil2]);
    for (const bad of ["198.51.100.77", "2001:db8", "abc123def456", "eyJhbGci", "x.example", "k=v", "SECRETVALUE9", "AAAAB3NzaC1yc2E"]) {
      expect(md).not.toContain(bad);
    }
  });

  it("не пропускает многострочные сырые логи", () => {
    const log: Observation = {
      source: "ssh",
      nodeId: "node-d",
      check: "ssh_login",
      point: "x",
      measuredAt: "2026-03-01T00:00:00Z",
      receivedAt: "2026-03-01T00:00:00Z",
      ttlSec: 60,
      value: false,
      status: "fail",
      error: "line one of raw log\n" + "x".repeat(300),
    };
    const md = report([...snap.observations.filter((o) => o.check !== "ssh_login"), log]);
    expect(md).not.toContain("raw log");
  });

  it("sanitize закрывает расширенные формы секретов и адресов", () => {
    const bad = [
      "::ffff:10.1.2.3",
      "Authorization: Basic dXNlcjpwYXNz",
      'api_key: "abc def"',
      "node7.real-host.ru",
      "user@host.example",
      "a.b.example.com/path?token=1",
      "token=zzz",
      '"password": "hunter two"',
    ];
    const out = sanitize("x " + bad.join(" ; ") + " y connect node7.real-host.ru:443 end");
    for (const b of ["10.1.2.3", "dXNlcjpwYXNz", "abc def", "real-host", "host.example", "example.com", "hunter", "zzz", "ffff"]) {
      expect(out).not.toContain(b);
    }
  });

  it("sanitize не портит легитимный текст", () => {
    const ok = "node-d, remnawave/node:3.4.1, Globalping, Check-Host, 2026-03-12 18:00 UTC, TCP 443, 7 д 4 ч, ssh rc=255 (timeout)";
    expect(sanitize(ok)).toBe(ok);
  });

  it("sanitize обрабатывает IPv6 и префиксы", () => {
    expect(sanitize("a 2001:db8:0:0:0:0:0:1 b 203.0.113.0/24 c")).toBe("a [скрыто] b [скрыто] c");
    expect(sanitize("время 2026-03-12 01:00 UTC")).toBe("время 2026-03-12 01:00 UTC");
  });
});
