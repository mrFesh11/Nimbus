import { describe, expect, it } from "vitest";
import { PaneMemory } from "./paneMemory";

describe("PaneMemory", () => {
  it("stores paths per tab", () => {
    const m = new PaneMemory();
    m.write("t1", "k", { local: "/home/docs" });
    m.write("t1", "k", { remote: "/var/log" });
    m.write("t2", "k", { remote: "/etc" });
    expect(m.read("t1", "k")).toMatchObject({ local: "/home/docs", remote: "/var/log" });
    expect(m.read("t2", "k")).toMatchObject({ local: null, remote: "/etc" });
  });

  it("resets when the connection key changes", () => {
    const m = new PaneMemory();
    m.write("t1", "k", { local: "/a", remote: "/b" });
    expect(m.read("t1", "other")).toMatchObject({ local: null, remote: null });
    expect(m.read("t1", "k")).toMatchObject({ local: null, remote: null });
  });

  it("clear and retain drop entries", () => {
    const m = new PaneMemory();
    m.write("t1", "k", { local: "/a" });
    m.write("t2", "k", { local: "/b" });
    m.write("t3", "k", { local: "/c" });
    m.clear("t1");
    m.retain(new Map([["t2", "k"], ["t3", "changed"]]));
    expect(m.read("t1", "k").local).toBeNull();
    expect(m.read("t2", "k").local).toBe("/b");
    expect(m.read("t3", "k").local).toBeNull();
  });
});
