import { describe, expect, it, vi } from "vitest";
import { folderRelation, isLoopbackHost, isStaleProbeName, probeName } from "./sameFolder";
import type { Side } from "./fileSide";

const mk = (over: Partial<Record<keyof Side, unknown>> = {}, kind: "local" | "remote" = "local") =>
  ({
    kind,
    createFile: vi.fn(async () => ({ direct: false, warning: null })),
    paths: { join: (d: string, n: string) => `${d}/${n}` },
    list: vi.fn(async () => []),
    stat: vi.fn(async () => ({ ftype: "file", error: null })),
    remove: vi.fn(async () => ({})),
    ...over,
  }) as unknown as Side & { createFile: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn>; stat: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };

describe("isLoopbackHost", () => {
  it.each(["localhost", "LOCALHOST", "127.0.0.1", "127.1.2.3", "::1", "[::1]", "a.localhost"])("%s is loopback", (h) => {
    expect(isLoopbackHost(h)).toBe(true);
  });
  it.each(["example.com", "128.0.0.1", "1127.0.0.1", "10.0.0.1", "localhost.example.com", "::2"])("%s is not", (h) => {
    expect(isLoopbackHost(h)).toBe(false);
  });
});

const A = ".nimbus-probe-aaaa-aaaaaaaa";
const B = ".nimbus-probe-bbbb-bbbbbbbb";
const rm = (n: string) => [{ name: n, ftype: "file", recursive: false }];
const NOW = Date.parse("2026-12-15T12:00:00Z");
const old = (ms: number, tail = "abcd1234") => `.nimbus-probe-${(NOW - ms).toString(36)}-${tail}`;
const H = 7 * 3600 * 1000;

describe("probe names", () => {
  it("strict format with base36 time and 8 chars", () => {
    for (let i = 0; i < 50; i++) expect(probeName(NOW)).toMatch(/^\.nimbus-probe-[0-9a-z]+-[a-z0-9]{8}$/);
    expect(probeName(NOW)).not.toBe(probeName(NOW));
  });
  it("stale only strictly older than 7 days and only in the exact format", () => {
    expect(isStaleProbeName(old(24 * H + 1), NOW)).toBe(true);
    expect(isStaleProbeName(old(24 * H), NOW)).toBe(false);
    expect(isStaleProbeName(old(H), NOW)).toBe(false);
    expect(isStaleProbeName(old(-H), NOW)).toBe(false);
    expect(isStaleProbeName(old(48 * H, "short"), NOW)).toBe(false);
    expect(isStaleProbeName(old(48 * H, "abcd12345"), NOW)).toBe(false);
    expect(isStaleProbeName(old(48 * H, "ABCD1234"), NOW)).toBe(false);
    expect(isStaleProbeName(`${old(48 * H)}.bak`, NOW)).toBe(false);
    expect(isStaleProbeName(`x${old(48 * H)}`, NOW)).toBe(false);
    expect(isStaleProbeName(".nimbus-probe-old", NOW)).toBe(false);
    expect(isStaleProbeName(".nimbus-probe-x", NOW)).toBe(false);
  });
});

describe("folderRelation", () => {
  it("both probes invisible on the other side: different, each probe removed by its own side only", async () => {
    const dst = mk();
    const src = mk({}, "remote");
    expect(await folderRelation(dst, "/d", src, "/s", [A, B])).toBe("different");
    expect(dst.createFile).toHaveBeenCalledWith("/d", A);
    expect(src.createFile).toHaveBeenCalledWith("/s", B);
    expect(src.list).toHaveBeenCalledWith("/s");
    expect(dst.list).toHaveBeenCalledWith("/d");
    expect(dst.remove).toHaveBeenCalledTimes(1);
    expect(dst.remove).toHaveBeenCalledWith("/d", rm(A), expect.any(String));
    expect(src.remove).toHaveBeenCalledTimes(1);
    expect(src.remove).toHaveBeenCalledWith("/s", rm(B), expect.any(String));
  });
  it("upload direction (dst is remote) makes the same probes on the same sides", async () => {
    const dst = mk({}, "remote");
    const src = mk();
    expect(await folderRelation(dst, "/d", src, "/s", [A, B])).toBe("different");
    expect(src.createFile).toHaveBeenCalledWith("/s", A);
    expect(dst.createFile).toHaveBeenCalledWith("/d", B);
    expect(dst.list).toHaveBeenCalledWith("/d");
    expect(src.list).toHaveBeenCalledWith("/s");
  });
  it("probe A seen in the server listing: same, A removed on both sides", async () => {
    const dst = mk();
    const src = mk({ list: vi.fn(async () => [{ name: A, ftype: "file" }]) }, "remote");
    expect(await folderRelation(dst, "/d", src, "/s", [A, B])).toBe("same");
    expect(dst.remove).toHaveBeenCalledWith("/d", rm(A), expect.any(String));
    expect(src.remove).toHaveBeenCalledWith("/s", rm(A), expect.any(String));
    expect(src.remove).toHaveBeenCalledWith("/s", rm(B), expect.any(String));
    expect(dst.remove).toHaveBeenCalledTimes(1);
  });
  it("probe B seen in the PC listing: same, B removed on both sides", async () => {
    const dst = mk({ list: vi.fn(async () => [{ name: B, ftype: "file" }]) });
    const src = mk({}, "remote");
    expect(await folderRelation(dst, "/d", src, "/s", [A, B])).toBe("same");
    expect(dst.remove).toHaveBeenCalledWith("/d", rm(B), expect.any(String));
    expect(dst.remove).toHaveBeenCalledWith("/d", rm(A), expect.any(String));
    expect(src.remove).toHaveBeenCalledWith("/s", rm(B), expect.any(String));
    expect(src.remove).toHaveBeenCalledTimes(1);
  });
  it("seen on one side wins over a listing failure on the other", async () => {
    const dst = mk({ list: vi.fn(async () => Promise.reject("gone")) });
    const src = mk({ list: vi.fn(async () => [{ name: A, ftype: "file" }]) }, "remote");
    expect(await folderRelation(dst, "/d", src, "/s", [A, B])).toBe("same");
  });
  it("a failing listing without a sighting is unknown and probes are still cleaned up on both sides", async () => {
    const dst = mk({ remove: vi.fn(async () => Promise.reject("busy")) });
    const src = mk({ list: vi.fn(async () => Promise.reject("gone")), remove: vi.fn(async () => Promise.reject("busy")) }, "remote");
    expect(await folderRelation(dst, "/d", src, "/s", [A, B])).toBe("unknown");
    expect(dst.remove).toHaveBeenCalledWith("/d", rm(A), expect.any(String));
    expect(src.remove).toHaveBeenCalledWith("/s", rm(B), expect.any(String));
    expect(src.remove).toHaveBeenCalledWith("/s", rm(A), expect.any(String));
  });
  it("the other listing failing makes it unknown even if the first one saw nothing", async () => {
    const dst = mk({ list: vi.fn(async () => Promise.reject("gone")) });
    const src = mk({}, "remote");
    expect(await folderRelation(dst, "/d", src, "/s", [A, B])).toBe("unknown");
  });
  it("a PC probe that cannot be created is unknown, nothing else is created or removed", async () => {
    const dst = mk({ createFile: vi.fn(async () => Promise.reject("denied")) });
    const src = mk({}, "remote");
    expect(await folderRelation(dst, "/d", src, "/s")).toBe("unknown");
    expect(src.createFile).not.toHaveBeenCalled();
    expect(src.list).toHaveBeenCalledTimes(1);
    expect(dst.remove).not.toHaveBeenCalled();
  });
  it("a server probe that cannot be created is unknown and the PC probe is removed", async () => {
    const dst = mk();
    const src = mk({ createFile: vi.fn(async () => Promise.reject("denied")) }, "remote");
    expect(await folderRelation(dst, "/d", src, "/s", [A, B])).toBe("unknown");
    expect(dst.remove).toHaveBeenCalledWith("/d", rm(A), expect.any(String));
    expect(src.list).toHaveBeenCalledTimes(1);
    expect(dst.list).toHaveBeenCalledTimes(1);
  });
  it("default probe names are random and strictly formatted", async () => {
    const a = mk();
    const b = mk();
    const ra = mk({}, "remote");
    await folderRelation(a, "/d", ra, "/s");
    await folderRelation(b, "/d", mk({}, "remote"), "/s");
    const re = /^\.nimbus-probe-[0-9a-z]+-[a-z0-9]{8}$/;
    expect(a.createFile.mock.calls[0][1]).toMatch(re);
    expect(ra.createFile.mock.calls[0][1]).toMatch(re);
    expect(a.createFile.mock.calls[0][1]).not.toBe(ra.createFile.mock.calls[0][1]);
    expect(a.createFile.mock.calls[0][1]).not.toBe(b.createFile.mock.calls[0][1]);
  });
});

describe("folderRelation leftovers", () => {
  const entry = (name: string, ftype = "file") => ({ name, ftype });
  const staleOk = old(25 * H);
  const staleOk2 = old(72 * H, "zzzz9999");

  it("removes strictly-formatted regular files older than 7 days in both folders, by the PC clock", async () => {
    const dst = mk({ list: vi.fn(async () => [entry(staleOk)]) });
    const src = mk({ list: vi.fn(async () => [entry(staleOk2)]) }, "remote");
    await folderRelation(dst, "/d", src, "/s", [A, B], NOW);
    expect(dst.remove).toHaveBeenCalledWith("/d", rm(staleOk), expect.any(String));
    expect(src.remove).toHaveBeenCalledWith("/s", rm(staleOk2), expect.any(String));
    expect(dst.stat).toHaveBeenCalledWith(`/d/${staleOk}`, false);
    expect(src.stat).toHaveBeenCalledWith(`/s/${staleOk2}`, false);
  });
  it("leaves wrong format, young, link, dir and non-regular files alone", async () => {
    const list = [
      entry(".nimbus-probe-old"),
      entry(old(48 * H, "short")),
      entry(`${old(48 * H)}x`),
      entry(old(2 * H, "aaaaaaaa")),
      entry(old(23 * H, "bbbbbbbb")),
      entry(old(48 * H, "cccccccc"), "link"),
      entry(old(48 * H, "dddddddd"), "dir"),
      entry(old(48 * H, "eeeeeeee"), "other"),
      entry("keep-old.txt"),
    ];
    const dst = mk({ list: vi.fn(async () => list) });
    const src = mk({ list: vi.fn(async () => list) }, "remote");
    await folderRelation(dst, "/d", src, "/s", [A, B], NOW);
    for (const side of [dst, src]) {
      expect(side.stat).not.toHaveBeenCalled();
      expect(side.remove.mock.calls.every((c) => c[1][0].name === A || c[1][0].name === B)).toBe(true);
    }
  });
  it("on the server a file is removed only when stat confirms a regular file with a known type", async () => {
    const links = mk({ list: vi.fn(async () => [entry(staleOk)]), stat: vi.fn(async () => ({ ftype: "link", error: null })) }, "remote");
    const noType = mk({ list: vi.fn(async () => [entry(staleOk)]), stat: vi.fn(async () => ({ ftype: "file", error: "no type" })) }, "remote");
    const failing = mk({ list: vi.fn(async () => [entry(staleOk)]), stat: vi.fn(async () => Promise.reject("x")) }, "remote");
    for (const src of [links, noType, failing]) {
      await folderRelation(mk(), "/d", src, "/s", [A, B], NOW);
      expect(src.remove.mock.calls.some((c) => c[1][0].name === staleOk)).toBe(false);
    }
  });
  it("removal and listing errors during the sweep are ignored", async () => {
    const dst = mk({ list: vi.fn(async () => Promise.reject("x")) });
    const src = mk({ list: vi.fn(async () => [entry(staleOk)]), remove: vi.fn(async () => Promise.reject("busy")) }, "remote");
    expect(await folderRelation(dst, "/d", src, "/s", [A, B], NOW)).toBe("unknown");
    expect(src.createFile).toHaveBeenCalledWith("/s", B);
  });
  it("the sweep runs before the probes are created", async () => {
    const order: string[] = [];
    const dst = mk({
      list: vi.fn(async () => [entry(staleOk)]),
      remove: vi.fn(async (_d: string, it: { name: string }[]) => void order.push(`rm:${it[0].name}`)),
      createFile: vi.fn(async () => void order.push("create")),
    });
    await folderRelation(dst, "/d", mk({}, "remote"), "/s", [A, B], NOW);
    expect(order.indexOf(`rm:${staleOk}`)).toBeLessThan(order.indexOf("create"));
  });
});
