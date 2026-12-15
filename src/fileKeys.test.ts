import { describe, expect, it } from "vitest";
import { fileKey } from "./fileKeys";

const list = { tagName: "DIV" };
const key = (o: Record<string, unknown>) => fileKey({ key: "", target: list, ...o } as never);

describe("fileKey", () => {
  it("maps list shortcuts", () => {
    expect(key({ key: "F2" })).toBe("rename");
    expect(key({ key: "N", code: "KeyN", ctrlKey: true, shiftKey: true })).toBe("newFolder");
    expect(key({ key: "N", code: "KeyN", metaKey: true, shiftKey: true })).toBe("newFolder");
    expect(key({ key: "a", code: "KeyA", ctrlKey: true })).toBe("selectAll");
    expect(key({ key: "c", code: "KeyC", ctrlKey: true })).toBe("copy");
    expect(key({ key: "x", code: "KeyX", metaKey: true })).toBe("cut");
    expect(key({ key: "v", code: "KeyV", ctrlKey: true })).toBe("paste");
    expect(key({ key: "с", code: "KeyC", ctrlKey: true })).toBe("copy");
    expect(key({ key: "C", code: "KeyC", ctrlKey: true, shiftKey: true })).toBeNull();
    expect(key({ key: "Enter" })).toBe("open");
    expect(key({ key: "Escape" })).toBe("clear");
    expect(key({ key: "ArrowDown", shiftKey: true })).toBe("extendNext");
  });

  it("works with a Russian layout through the physical key", () => {
    expect(key({ key: "т", code: "KeyN", ctrlKey: true, shiftKey: true })).toBe("newFolder");
    expect(key({ key: "ф", code: "KeyA", ctrlKey: true })).toBe("selectAll");
  });

  it("ignores everything inside inputs, editors and the terminal", () => {
    for (const target of [
      { tagName: "INPUT" },
      { tagName: "TEXTAREA" },
      { tagName: "SELECT" },
      { tagName: "DIV", isContentEditable: true },
      { tagName: "DIV", closest: (s: string) => (s.includes(".xterm") ? {} : null) },
    ]) {
      for (const k of [{ key: "F2" }, { key: "Enter" }, { key: "a", code: "KeyA", ctrlKey: true }, { key: "N", code: "KeyN", ctrlKey: true, shiftKey: true }])
        expect(key({ ...k, target })).toBeNull();
    }
  });

  it("does not take unrelated combinations", () => {
    expect(key({ key: "z", code: "KeyZ", ctrlKey: true })).toBeNull();
    expect(key({ key: "F2", altKey: true })).toBeNull();
    expect(key({ key: "x" })).toBeNull();
  });
});
