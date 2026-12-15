import { describe, expect, it } from "vitest";
import { hiddenReason, sortRows, toggleSort, visibleRows } from "./fileSort";
import type { FileEntry } from "./types";

const f = (name: string, ftype: FileEntry["ftype"], size: number, mtime: number, hidden = false): FileEntry => ({ name, ftype, size, mtime, perms: "", owner: "", hidden });
const list = [f("b.txt", "file", 5, 30), f("a.txt", "file", 50, 10), f("dir", "dir", 0, 20), f(".env", "file", 1, 40, true)];

describe("fileSort", () => {
  it("keeps folders first for every key", () => {
    for (const key of ["name", "size", "mtime"] as const) expect(sortRows(list, { key, dir: -1 })[0].name).toBe("dir");
  });

  it("sorts by size and date in both directions", () => {
    expect(sortRows(list, { key: "size", dir: 1 }).map((x) => x.name)).toEqual(["dir", ".env", "b.txt", "a.txt"]);
    expect(sortRows(list, { key: "mtime", dir: -1 }).map((x) => x.name)).toEqual(["dir", ".env", "b.txt", "a.txt"]);
    expect(sortRows(list, { key: "name", dir: -1 }).map((x) => x.name)).toEqual(["dir", "b.txt", "a.txt", ".env"]);
  });

  it("toggle flips direction on the same key and resets on another", () => {
    expect(toggleSort({ key: "name", dir: 1 }, "name")).toEqual({ key: "name", dir: -1 });
    expect(toggleSort({ key: "name", dir: -1 }, "size")).toEqual({ key: "size", dir: 1 });
  });

  it("filters hidden and by substring", () => {
    expect(visibleRows(list, "", false, { key: "name", dir: 1 }).map((x) => x.name)).not.toContain(".env");
    expect(visibleRows(list, "A.T", true, { key: "name", dir: 1 }).map((x) => x.name)).toEqual(["a.txt"]);
  });

  it("explains why a result is not visible", () => {
    expect(hiddenReason(list, ".env", "", false)).toBe("hidden");
    expect(hiddenReason(list, "b.txt", "zzz", true)).toBe("filter");
    expect(hiddenReason(list, "b.txt", "", true)).toBeNull();
  });
});
