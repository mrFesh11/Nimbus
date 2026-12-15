import { describe, expect, it } from "vitest";
import { clipFrom, insideSelf, sameDir, usable } from "./fileClipboard";
import { localPaths, remotePaths } from "./paths";

const e = (name: string, ftype = "file") => ({ name, ftype, size: 0, perms: "", owner: "", mtime: 0, hidden: false }) as never;

describe("clipFrom", () => {
  it("drops .. and unsupported types and returns null when nothing is left", () => {
    const c = clipFrom("copy", "L", "s", "k", "/h", [e(".."), e("a"), e("p", "other"), e("d", "dir")]);
    expect(c?.items).toEqual([{ name: "a", ftype: "file" }, { name: "d", ftype: "dir" }]);
    expect(clipFrom("cut", "R", "s", "k", "/", [e("..")])).toBeNull();
  });
});

describe("usable", () => {
  it("a server buffer works only on the same connection, a local one anywhere", () => {
    const base = { op: "copy" as const, serverId: "a", dir: "/", items: [] };
    expect(usable({ ...base, side: "R", connKey: "k1" }, "k1")).toBe(true);
    expect(usable({ ...base, side: "R", connKey: "k1" }, "k2")).toBe(false);
    expect(usable({ ...base, side: "L", connKey: "k1" }, "k2")).toBe(true);
  });
});

describe("insideSelf", () => {
  it("detects the folder itself and its descendants", () => {
    expect(insideSelf(remotePaths, "/a", ["b"], "/a/b")).toBe("b");
    expect(insideSelf(remotePaths, "/a", ["b"], "/a/b/c/d")).toBe("b");
    expect(insideSelf(remotePaths, "/a", ["b"], "/a/bc")).toBeNull();
    expect(insideSelf(remotePaths, "/a", ["b", "c"], "/a/c/x")).toBe("c");
    expect(insideSelf(remotePaths, "/a", ["b"], "/other")).toBeNull();
  });
  it("handles Windows paths and case", () => {
    expect(insideSelf(localPaths, "C:\\Users\\Me", ["Docs"], "C:\\Users\\Me\\Docs\\sub")).toBe("Docs");
    expect(insideSelf(localPaths, "C:\\Users\\Me", ["Docs"], "c:\\users\\me\\docs", true)).toBe("Docs");
    expect(insideSelf(localPaths, "C:\\Users\\Me", ["Docs"], "C:\\Users\\Me\\Docs2")).toBeNull();
  });
});

describe("sameDir", () => {
  it("compares lexically", () => {
    expect(sameDir(remotePaths, "/a/b", "/a/b/")).toBe(true);
    expect(sameDir(remotePaths, "/a/b", "/a/c")).toBe(false);
    expect(sameDir(localPaths, "C:\\A", "c:\\a", true)).toBe(true);
  });
});
