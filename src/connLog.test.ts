import { describe, expect, it, vi } from "vitest";
import { askClear, buildReport, cancelClear, confirmClear, type ConnLogExport } from "./connLog";

const markers = [
  "192.0.2.77",
  "2001:db8::dead:beef",
  "https://example.invalid/path?token=SECRETTOKEN",
  "login-marker-user",
  "SECRETPASS9",
  "/home/marker/.ssh/id_key",
];

describe("buildReport", () => {
  it("keeps allowed fields and aliases servers by list order", () => {
    const data: ConnLogExport = {
      version: "0.3.1",
      os: "linux",
      now: 1_700_000_000_000,
      records: [
        { ts: 1_700_000_000_000, stage: "tcp", class: "timeout", server: "b" },
        { ts: 1_700_000_001_000, stage: "auth", class: "ok", server: "a" },
      ],
    };
    const text = buildReport(data, ["a", "b"]);
    expect(text).toContain("Nimbus 0.3.1");
    expect(text).toContain("tcp timeout server-2");
    expect(text).toContain("auth ok server-1");
  });

  it("never lets address, URL, login, secret or path markers through", () => {
    const hostile = {
      version: markers[0],
      os: markers[1],
      now: 1,
      records: markers.flatMap((m) => [
        { ts: 1, stage: m, class: m, server: m, host: m, err: m },
        { ts: m as unknown as number, stage: "tcp", class: "ok", server: m },
      ]),
    } as unknown as ConnLogExport;
    const text = buildReport(hostile, markers);
    markers.forEach((m) => expect(text).not.toContain(m));
    expect(text).not.toContain("SECRET");
  });

  it("marks unknown servers without exposing their id", () => {
    const text = buildReport(
      { version: "1", os: "linux", now: 1, records: [{ ts: 1, stage: "tcp", class: "ok", server: "gone" }] },
      ["a"]
    );
    expect(text).toContain("server-?");
    expect(text).not.toContain("gone");
  });
});

describe("clear flow", () => {
  it("cancel does not clear", async () => {
    const clear = vi.fn(async () => {});
    const s = cancelClear(askClear("idle"));
    expect(s).toBe("idle");
    expect((await confirmClear(s, clear)).cleared).toBe(false);
    expect(clear).not.toHaveBeenCalled();
  });

  it("confirm clears once", async () => {
    const clear = vi.fn(async () => {});
    const r = await confirmClear(askClear("idle"), clear);
    expect(r).toEqual({ state: "idle", cleared: true });
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("a click on clear alone only asks", () => {
    expect(askClear("idle")).toBe("confirm");
    expect(askClear("busy")).toBe("busy");
  });

  it("reports a failed clear", async () => {
    const r = await confirmClear("confirm", async () => Promise.reject("denied"));
    expect(r).toMatchObject({ cleared: false, error: "denied" });
  });
});

describe("jump stage", () => {
  it("keeps the jump stage in the report", () => {
    const text = buildReport(
      { version: "0.3.1", os: "linux", now: 1, records: [{ ts: 1, stage: "jump", class: "timeout", server: "a" }] },
      ["a"]
    );
    expect(text).toContain("jump timeout server-1");
  });
});
