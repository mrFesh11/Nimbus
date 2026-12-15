import { describe, expect, it } from "vitest";
import { forClipboard, isCopyShortcut, osc52Payload, type KeyLike } from "./termKeys";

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
