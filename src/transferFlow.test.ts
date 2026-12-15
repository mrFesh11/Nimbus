import { describe, expect, it } from "vitest";
import { dirClean, dragPast, dropScale, fileClean, osDropTarget, paneAt } from "./transferFlow";

const L = { left: 0, top: 0, right: 400, bottom: 600 };
const R = { left: 400, top: 0, right: 800, bottom: 600 };
const Z = { left: 400, top: 600, right: 800, bottom: 640 };

describe("osDropTarget", () => {
  it("routes by position and scale", () => {
    expect(osDropTarget({ x: 100, y: 100 }, 1, { local: L, remote: R, zone: Z })).toBe("local");
    expect(osDropTarget({ x: 600, y: 100 }, 1, { local: L, remote: R, zone: Z })).toBe("remote");
    expect(osDropTarget({ x: 600, y: 620 }, 1, { local: L, remote: R, zone: Z })).toBe("remote");
    expect(osDropTarget({ x: 900, y: 900 }, 1, { local: L, remote: R, zone: Z })).toBe("none");
    expect(osDropTarget({ x: 1200, y: 200 }, 2, { local: L, remote: R, zone: Z })).toBe("remote");
    expect(osDropTarget({ x: 200, y: 200 }, 2, { local: L, remote: R, zone: Z })).toBe("local");
  });
  it("without position or boxes goes to the remote pane like 0.3.1", () => {
    expect(osDropTarget(undefined, 1, { local: L, remote: R })).toBe("remote");
    expect(osDropTarget({ x: 1, y: 1 }, 1, {})).toBe("remote");
  });
});

describe("paneAt and dragPast", () => {
  it("finds the pane under the pointer", () => {
    expect(paneAt({ L, R }, 10, 10)).toBe("L");
    expect(paneAt({ L, R }, 500, 10)).toBe("R");
    expect(paneAt({ L, R }, 900, 10)).toBeNull();
    expect(paneAt({ L, R: null }, 500, 10)).toBeNull();
  });
  it("uses a 5 px threshold", () => {
    expect(dragPast(0, 0, 3, 3)).toBe(false);
    expect(dragPast(0, 0, 5, 0)).toBe(true);
  });
});

describe("clean results", () => {
  it("a file is clean without a warning", () => {
    expect(fileClean({ direct: false, warning: null })).toBe(true);
    expect(fileClean({ direct: false, warning: "x" })).toBe(false);
    expect(fileClean(undefined)).toBe(false);
  });
  it("a folder needs no warnings, no skipped and the same count", () => {
    expect(dirClean({ count: 3, direct: 0, warnings: [] }, 3)).toBe(true);
    expect(dirClean({ count: 3, direct: 0, warnings: [] }, undefined)).toBe(false);
    expect(dirClean({ count: 0, direct: 0, warnings: [] }, undefined)).toBe(true);
    expect(dirClean({ count: 2, direct: 0, warnings: [] }, 3)).toBe(false);
    expect(dirClean({ count: 3, direct: 0, warnings: [], total: 3 }, undefined)).toBe(true);
    expect(dirClean({ count: 0, direct: 0, warnings: [], total: 0 }, undefined)).toBe(true);
    expect(dirClean({ count: 2, direct: 0, warnings: [], total: 3 }, 2)).toBe(false);
    expect(dirClean({ count: 3, direct: 0, warnings: [], total: 3 }, 5)).toBe(true);
    expect(dirClean({ count: 3, direct: 0, warnings: ["t"] }, 3)).toBe(false);
    expect(dirClean({ count: 3, direct: 0, warnings: [], skipped: ["l"] }, 3)).toBe(false);
  });
});

describe("dropScale", () => {
  it("Windows reports physical pixels, macOS and Linux report logical ones", () => {
    expect(dropScale(2, "Win32")).toBe(2);
    expect(dropScale(1.5, "Windows")).toBe(1.5);
    expect(dropScale(2, "MacIntel")).toBe(1);
    expect(dropScale(2, "Darwin")).toBe(1);
    expect(dropScale(2, "Linux x86_64")).toBe(1);
    expect(dropScale(0, "Win32")).toBe(1);
    expect(dropScale(2, "")).toBe(1);
  });
  it("the same pointer lands in the same pane on every platform", () => {
    const boxes = { local: L, remote: R, zone: Z };
    const logical = { x: 600, y: 100 };
    const physical = { x: 1200, y: 200 };
    expect(osDropTarget(physical, dropScale(2, "Win32"), boxes)).toBe("remote");
    expect(osDropTarget(logical, dropScale(2, "MacIntel"), boxes)).toBe("remote");
    expect(osDropTarget(logical, dropScale(2, "Linux x86_64"), boxes)).toBe("remote");
    expect(osDropTarget({ x: 200, y: 200 }, dropScale(2, "MacIntel"), boxes)).toBe("local");
    expect(osDropTarget({ x: 200, y: 200 }, dropScale(2, "Linux x86_64"), boxes)).toBe("local");
  });
});
