import { describe, expect, it } from "vitest";
import { dropIndex, moveTo, ordered, stepMove } from "./serverOrder";

const s = (id: string, name = id) => ({ id, name });

describe("ordered", () => {
  it("follows the saved order, appends new, drops removed", () => {
    expect(ordered([s("a"), s("b"), s("c")], ["c", "a", "b"]).map((x) => x.id)).toEqual(["c", "a", "b"]);
    expect(ordered([s("a"), s("b"), s("c"), s("d")], ["c", "a"]).map((x) => x.id)).toEqual(["c", "a", "b", "d"]);
    expect(ordered([s("a"), s("c")], ["c", "gone", "b", "a"]).map((x) => x.id)).toEqual(["c", "a"]);
    expect(ordered([s("a"), s("b")], ["b", "b", "a"]).map((x) => x.id)).toEqual(["b", "a"]);
  });

  it("rename does not matter", () => {
    expect(ordered([s("a", "zzz"), s("b", "aaa")], ["a", "b"]).map((x) => x.id)).toEqual(["a", "b"]);
  });
});

describe("moveTo", () => {
  it("moves to an insertion index of the original list", () => {
    expect(moveTo(["a", "b", "c"], "c", 0)).toEqual(["c", "a", "b"]);
    expect(moveTo(["a", "b", "c"], "a", 3)).toEqual(["b", "c", "a"]);
    expect(moveTo(["a", "b", "c"], "a", 2)).toEqual(["b", "a", "c"]);
    expect(moveTo(["a", "b", "c"], "b", 1)).toEqual(["a", "b", "c"]);
    expect(moveTo(["a", "b", "c"], "b", 2)).toEqual(["a", "b", "c"]);
    expect(moveTo(["a", "b", "c"], "x", 0)).toEqual(["a", "b", "c"]);
  });

  it("step moves one place and stops at the edges", () => {
    expect(stepMove(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(stepMove(["a", "b", "c"], "a", -1)).toEqual(["a", "b", "c"]);
    expect(stepMove(["a", "b", "c"], "c", 1)).toEqual(["a", "b", "c"]);
  });
});

describe("dropIndex", () => {
  const list = ["a", "b", "c"].map((id, i) => ({ id, left: 0, top: i * 40, width: 200, height: 36 }));
  const grid = ["a", "b", "c", "d", "e"].map((id, i) => ({
    id,
    left: (i % 3) * 100,
    top: Math.floor(i / 3) * 80,
    width: 90,
    height: 70,
  }));

  it("list", () => {
    expect(dropIndex(list, 10, 5, "list")).toBe(0);
    expect(dropIndex(list, 10, 45, "list")).toBe(1);
    expect(dropIndex(list, 10, 500, "list")).toBe(3);
  });

  it("grid picks the nearest card and its side, across rows", () => {
    expect(dropIndex(grid, 5, 35, "grid")).toBe(0);
    expect(dropIndex(grid, 85, 35, "grid")).toBe(1);
    expect(dropIndex(grid, 20, 120, "grid")).toBe(3);
    expect(dropIndex(grid, 190, 120, "grid")).toBe(5);
  });
});
