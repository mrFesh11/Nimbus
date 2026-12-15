import { describe, expect, it } from "vitest";
import { EMPTY_SELECTION, clickSelect, contextSelect, effective, selectAll, stepSelect } from "./selection";

const rows = ["..", "a", "b", "c", "d", "e"];
const none = { ctrl: false, shift: false };

describe("selection", () => {
  it("plain click selects one, ctrl toggles", () => {
    let s = clickSelect(EMPTY_SELECTION, rows, "b", none);
    expect(s.names).toEqual(["b"]);
    s = clickSelect(s, rows, "d", { ctrl: true, shift: false });
    expect(s.names).toEqual(["b", "d"]);
    s = clickSelect(s, rows, "b", { ctrl: true, shift: false });
    expect(s.names).toEqual(["d"]);
  });

  it("shift selects a range from the anchor in either direction", () => {
    let s = clickSelect(EMPTY_SELECTION, rows, "b", none);
    s = clickSelect(s, rows, "d", { ctrl: false, shift: true });
    expect(s.names).toEqual(["b", "c", "d"]);
    s = clickSelect(s, rows, "a", { ctrl: false, shift: true });
    expect(s.names).toEqual(["a", "b"]);
  });

  it("range through the up row never includes it", () => {
    let s = clickSelect(EMPTY_SELECTION, rows, "b", none);
    s = clickSelect(s, rows, "a", { ctrl: false, shift: true });
    s = clickSelect(s, rows, "..", { ctrl: false, shift: true });
    expect(s.names).not.toContain("..");
    expect(clickSelect(s, rows, "..", none)).toEqual(EMPTY_SELECTION);
    expect(clickSelect(s, rows, "..", { ctrl: true, shift: false })).toBe(s);
  });

  it("select all skips the up row", () => {
    expect(selectAll(rows, EMPTY_SELECTION).names).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("right click keeps a group and replaces it for an outside item", () => {
    const g = { names: ["a", "b"], anchor: "a" };
    expect(contextSelect(g, "b")).toBe(g);
    expect(contextSelect(g, "d").names).toEqual(["d"]);
    expect(contextSelect(g, "..")).toEqual(EMPTY_SELECTION);
  });

  it("items hidden by a filter fall out of the group", () => {
    const g = { names: ["a", "b", "c"], anchor: "a" };
    expect(effective(g, ["..", "a", "c"])).toEqual(["a", "c"]);
  });

  it("arrows move and extend", () => {
    let s = stepSelect(EMPTY_SELECTION, rows, 1, false);
    expect(s.names).toEqual(["a"]);
    s = stepSelect(s, rows, 1, false);
    expect(s.names).toEqual(["b"]);
    s = stepSelect(s, rows, 1, true);
    expect(s.names).toEqual(["b", "c"]);
    s = stepSelect(s, rows, -1, false);
    expect(s.names).toEqual(["b"]);
  });
});
