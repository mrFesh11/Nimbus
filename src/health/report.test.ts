import { describe, expect, it } from "vitest";
import demo from "./demo.json";
import { normalizeInput } from "./normalize";
import { buildReport, sanitize } from "./report";
import { classifyError, evaluate } from "./rules";
import type { DemoData, Observation } from "./types";

const data = normalizeInput(demo);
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

  it("секреты во всех строковых полях наблюдений не попадают в отчёт", () => {
    const secret = "token=SECRETVAL123 Bearer abcdefgh12345678 203.0.113.99 host.leak.example ~/.ssh/id_rsa";
    const mk = (over: Partial<Observation>): Observation => ({
      source: "ops",
      nodeId: "node-d",
      check: "collector",
      point: "ops",
      measuredAt: snap.now,
      receivedAt: snap.now,
      ttlSec: 600,
      value: secret,
      unit: secret,
      status: "fail",
      error: secret,
      note: secret,
      since: secret,
      probeSet: secret,
      ...over,
    });
    const extra = [
      mk({}),
      mk({ source: "panel", check: "container_image", value: secret, ttlSec: 604800 }),
      mk({ source: "panel", check: "container_created", value: secret, ttlSec: 604800 }),
      mk({ source: "ops", check: "report_gap", value: secret }),
      mk({ source: "probe", check: "vpn_latency_max", value: 9999 }),
      mk({ source: "ssh", check: "ssh_login", value: secret, status: "ok", error: secret }),
    ];
    const md = report([...snap.observations, ...extra]);
    for (const bad of ["SECRETVAL123", "abcdefgh12345678", "203.0.113.99", "leak.example", "id_rsa", "token="]) {
      expect(md).not.toContain(bad);
    }
  });

  it("ошибки классифицируются, а не вставляются как есть", () => {
    expect(classifyError("ssh rc=255 (timeout)")).toBe("timeout");
    expect(classifyError("connect ECONNREFUSED")).toBe("refused");
    expect(classifyError("TLS handshake failed")).toBe("tls");
    expect(classifyError("getaddrinfo ENOTFOUND")).toBe("dns");
    expect(classifyError("Permission denied (publickey)")).toBe("auth");
    expect(classifyError("No route to host")).toBe("unreachable");
    expect(classifyError("что-то странное")).toBe("other");
    const md = report(snap.observations);
    expect(md).not.toContain("rc=255");
    expect(md).toContain("тайм-аут");
  });

  it("интервал отчёта начинается с самого раннего инцидента узла", () => {
    expect(report(snap.observations)).toContain("2026-03-05 13:46 UTC — 2026-03-12 18:00 UTC");
    expect(report(snap.observations)).not.toContain("(UTC)");
  });

  it("образ показывается, если он стандартного вида", () => {
    expect(report(snap.observations)).toContain("remnawave/node:3.4.1");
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

});
