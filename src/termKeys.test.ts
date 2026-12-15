import { describe, expect, it, vi } from "vitest";
import { copyText, forClipboard, isCopyShortcut, osc52Gate, osc52Payload, type KeyLike } from "./termKeys";

const key = (over: Partial<KeyLike>): KeyLike => ({
  code: "KeyC",
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...over,
});

describe("isCopyShortcut", () => {
  it("Ctrl+Shift+C on Windows and Linux", () => {
    expect(isCopyShortcut(key({ ctrlKey: true, shiftKey: true }), false)).toBe(true);
  });

  it("plain Ctrl+C always goes to the session", () => {
    expect(isCopyShortcut(key({ ctrlKey: true }), false)).toBe(false);
    expect(isCopyShortcut(key({ ctrlKey: true }), true)).toBe(false);
  });

  it("Cmd+C on macOS only", () => {
    expect(isCopyShortcut(key({ metaKey: true }), true)).toBe(true);
    expect(isCopyShortcut(key({ metaKey: true }), false)).toBe(false);
    expect(isCopyShortcut(key({ ctrlKey: true, shiftKey: true }), true)).toBe(false);
  });

  it("works on a Russian layout because it checks the physical key", () => {
    expect(isCopyShortcut(key({ ctrlKey: true, shiftKey: true }), false)).toBe(true);
    expect(isCopyShortcut(key({ code: "KeyB", ctrlKey: true }), false)).toBe(false);
  });
});

describe("forClipboard", () => {
  it("keeps text as is on Unix and uses CRLF on Windows", () => {
    expect(forClipboard("a\n  b\n", false)).toBe("a\n  b\n");
    expect(forClipboard("a\n  b", true)).toBe("a\r\n  b");
    expect(forClipboard("a\r\nb", true)).toBe("a\r\nb");
  });
});

describe("osc52Payload", () => {
  it("takes the payload and ignores queries and oversized data", () => {
    expect(osc52Payload("c;aGVsbG8=")).toBe("aGVsbG8=");
    expect(osc52Payload("c;?")).toBeNull();
    expect(osc52Payload("c;")).toBeNull();
    expect(osc52Payload("c;" + "A".repeat(1_500_000))).toBeNull();
  });
});

describe("osc52Gate", () => {
  it("lets one write per second and one toast per three seconds", () => {
    const g = osc52Gate();
    expect(g.allowWrite(0)).toBe(true);
    expect(g.allowWrite(500)).toBe(false);
    expect(g.allowWrite(1000)).toBe(true);
    expect(g.allowToast(0)).toBe(true);
    expect(g.allowToast(2999)).toBe(false);
    expect(g.allowToast(3000)).toBe(true);
  });
});

describe("copyText fallback", () => {
  it("returns focus to the element that had it", async () => {
    const xtermArea = { focus: vi.fn(() => (doc.activeElement = xtermArea)) };
    const area = { style: {}, select: vi.fn(() => (doc.activeElement = area)), remove: vi.fn() };
    const doc: any = {
      activeElement: xtermArea,
      body: {},
      createElement: () => area,
      execCommand: () => true,
    };
    doc.body.appendChild = () => {};
    vi.stubGlobal("document", doc);
    vi.stubGlobal("navigator", { clipboard: { writeText: () => Promise.reject(new Error("denied")) } });
    expect(await copyText("x")).toBe(true);
    expect(xtermArea.focus).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(xtermArea);
    vi.unstubAllGlobals();
  });
});
