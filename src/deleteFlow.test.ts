import { describe, expect, it } from "vitest";
import { checkInspect, itemLine, nearestRemaining, outcome, stillListed, toTargets } from "./deleteFlow";
import type { FileEntry, FsInfo, RemoveItem, RemoveReport } from "./types";

const fe = (name: string, ftype: FileEntry["ftype"]): FileEntry => ({ name, ftype, size: 0, mtime: 0, perms: "", owner: "", hidden: false });
const info = (name: string, ftype: FsInfo["ftype"], children: number | null = null, error: string | null = null): FsInfo => ({ name, path: "/" + name, ftype, size: 0, mtime: 0, mode: 0, perms: "", owner: "", children, target: null, error });
const item = (name: string, status: RemoveItem["status"], extra: Partial<RemoveItem> = {}): RemoveItem => ({ name, path: "/" + name, status, removed: 0, left: [], code: null, message: null, ...extra });
const rep = (items: RemoveItem[], unknown = false): RemoveReport => ({ items, removed: 0, unknown, cancelled: false });

describe("deleteFlow", () => {
  it("drops the up row, dots, duplicates and unknown types", () => {
    expect(toTargets([fe("..", "dir"), fe(".", "dir"), fe("a", "file"), fe("a", "file"), fe("l", "link")])).toEqual([
      { name: "a", ftype: "file" },
      { name: "l", ftype: "link" },
    ]);
  });

  it("inspect must match the list; non-empty folders are reported", () => {
    const t = [{ name: "d", ftype: "dir" as const }, { name: "f", ftype: "file" as const }];
    expect(checkInspect(t, [info("d", "dir", 2), info("f", "file")])).toEqual({ ok: true, nonEmpty: ["d"] });
    expect(checkInspect(t, [info("d", "dir", 0), info("f", "file")])).toEqual({ ok: true, nonEmpty: [] });
    expect(checkInspect(t, [info("d", "file"), info("f", "file")]).ok).toBe(false);
    expect(checkInspect(t, [info("d", "dir", 0), info("f", "other", null, "NOT_FOUND")]).ok).toBe(false);
    expect(checkInspect(t, [info("d", "dir", null)])).toEqual({ ok: false });
    expect(checkInspect([{ name: "d", ftype: "dir" }], [info("d", "dir", null)])).toEqual({ ok: true, nonEmpty: ["d"] });
  });

  it("the items must still be in the current list with the same type", () => {
    expect(stillListed([{ name: "a", ftype: "file" }], [fe("a", "file")])).toBe(true);
    expect(stillListed([{ name: "a", ftype: "file" }], [fe("a", "dir")])).toBe(false);
    expect(stillListed([{ name: "a", ftype: "file" }], [])).toBe(false);
  });

  it("picks the nearest remaining row", () => {
    const order = ["a", "b", "c", "d"];
    expect(nearestRemaining(order, ["b"], null)).toBe("c");
    expect(nearestRemaining(order, ["d"], null)).toBe("c");
    expect(nearestRemaining(order, ["b", "c"], rep([item("b", "removed"), item("c", "failed")]))).toBe("c");
    expect(nearestRemaining(["a"], ["a"], null)).toBeNull();
  });

  it("summarises and explains outcomes", () => {
    const r = rep([item("a", "removed"), item("b", "partial", { code: "DENIED", message: "/b/x", left: ["/b/x"] }), item("c", "unavailable", { code: "TRASH_UNAVAILABLE", message: "no trash" })]);
    const o = outcome(r);
    expect(o.gone).toBe(1);
    expect(o.problems.map((i) => i.name)).toEqual(["b", "c"]);
    expect(o.unavailable.map((i) => i.name)).toEqual(["c"]);
    expect(itemLine(r.items[1], (s) => s)).toContain("удалено частично");
    expect(itemLine(r.items[2], (s) => s)).toContain("Корзина недоступна");
    expect(outcome(rep([item("a", "unknown")])).unknown).toBe(true);
    expect(itemLine(item("a", "deleted_permanently"), (s) => s)).toContain("безвозвратно");
  });
});

import { withRecursive } from "./deleteFlow";

describe("recursive flag", () => {
  const items = [
    { name: "full", ftype: "dir" as const },
    { name: "empty", ftype: "dir" as const },
    { name: "f", ftype: "file" as const },
  ];

  it("is set only for folders that were non-empty and ticked", () => {
    expect(withRecursive(items, ["full"], true).map((i) => i.recursive)).toEqual([true, false, false]);
    expect(withRecursive(items, ["full"], false).map((i) => i.recursive)).toEqual([false, false, false]);
    expect(withRecursive(items, [], true).map((i) => i.recursive)).toEqual([false, false, false]);
  });

  it("explains not_empty", () => {
    expect(itemLine(item("a", "not_empty"), (s) => s)).toContain("папка не пуста");
  });
});
