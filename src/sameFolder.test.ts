import { describe, expect, it, vi } from "vitest";
import { folderRelation, isLoopbackHost } from "./sameFolder";
import type { Side } from "./fileSide";

const mk = (over: Partial<Record<keyof Side, unknown>> = {}) =>
  ({
    createFile: vi.fn(async () => ({ direct: false, warning: null })),
    list: vi.fn(async () => []),
    remove: vi.fn(async () => ({})),
    ...over,
  }) as unknown as Side & { createFile: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };

describe("isLoopbackHost", () => {
  it.each(["localhost", "LOCALHOST", "127.0.0.1", "127.1.2.3", "::1", "[::1]", "a.localhost"])("%s is loopback", (h) => {
    expect(isLoopbackHost(h)).toBe(true);
  });
  it.each(["example.com", "128.0.0.1", "1127.0.0.1", "10.0.0.1", "localhost.example.com", "::2"])("%s is not", (h) => {
    expect(isLoopbackHost(h)).toBe(false);
  });
});

describe("folderRelation", () => {
  it("different folders: marker made in the destination, absent in the source, removed", async () => {
    const dst = mk();
    const src = mk();
    expect(await folderRelation(dst, "/d", src, "/s", ".nimbus-probe-x")).toBe("different");
    expect(dst.createFile).toHaveBeenCalledWith("/d", ".nimbus-probe-x");
    expect(src.list).toHaveBeenCalledWith("/s");
    expect(dst.remove).toHaveBeenCalledWith("/d", [{ name: ".nimbus-probe-x", ftype: "file", recursive: false }], expect.any(String));
    expect(src.remove).not.toHaveBeenCalled();
  });
  it("same folder: marker seen from the source, removed through both sides", async () => {
    const dst = mk();
    const src = mk({ list: vi.fn(async () => [{ name: ".nimbus-probe-x" }]) });
    expect(await folderRelation(dst, "/d", src, "/s", ".nimbus-probe-x")).toBe("same");
    expect(dst.remove).toHaveBeenCalledTimes(1);
    expect(src.remove).toHaveBeenCalledTimes(1);
  });
  it("a marker that cannot be created is unknown and nothing is removed", async () => {
    const dst = mk({ createFile: vi.fn(async () => Promise.reject("denied")) });
    const src = mk();
    expect(await folderRelation(dst, "/d", src, "/s")).toBe("unknown");
    expect(src.list).not.toHaveBeenCalled();
    expect(dst.remove).not.toHaveBeenCalled();
  });
  it("a failing source listing is unknown, the marker is still cleaned up and a failing cleanup is swallowed", async () => {
    const dst = mk({ remove: vi.fn(async () => Promise.reject("busy")) });
    const src = mk({ list: vi.fn(async () => Promise.reject("gone")), remove: vi.fn(async () => Promise.reject("busy")) });
    expect(await folderRelation(dst, "/d", src, "/s")).toBe("unknown");
    expect(dst.remove).toHaveBeenCalledTimes(1);
    expect(src.remove).toHaveBeenCalledTimes(1);
  });
  it("default marker names are random", async () => {
    const a = mk();
    const b = mk();
    await folderRelation(a, "/d", mk(), "/s");
    await folderRelation(b, "/d", mk(), "/s");
    expect(a.createFile.mock.calls[0][1]).toMatch(/^\.nimbus-probe-/);
    expect(a.createFile.mock.calls[0][1]).not.toBe(b.createFile.mock.calls[0][1]);
  });
});
