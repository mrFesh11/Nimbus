import { describe, expect, it, vi } from "vitest";
import { copyText, forClipboard, isCopyShortcut, isTerminalReply, osc52Gate, osc52Payload, type KeyLike } from "./termKeys";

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

describe("isTerminalReply", () => {
  it("recognizes answers xterm sends on its own", () => {
    for (const d of ["\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[24;80R", "\x1b[0n", "\x1b[8;24;80t", "\x1b[I", "\x1b[O", "\x1b]11;rgb:0b0b/0d0d/1010\x07", "\x1bP1$r0m\x1b\\", "\x1b[?2004;2$y", "\x1b[12;40R", "\x1b[1;1R", "\x1b[1;9R", "\x1b[1;2;3R", "\x1b[4;2$y", "\x1b[?2026;0$y"])
      expect(isTerminalReply(d)).toBe(true);
  });

  it("leaves real keys alone", () => {
    for (const d of ["l", "ls\r", "\x1b[A", "\x1b[3~", "\x1b", "\x03", "\x1bb", "\x1b[15~", "paste \x1b[200~x\x1b[201~", "\x1b[24;80Rx"])
      expect(isTerminalReply(d)).toBe(false);
  });

  it("cannot tell Shift/Alt/Ctrl+F3 from a cursor report by form alone", () => {
    for (const m of [2, 3, 4, 5, 6, 7, 8]) expect(isTerminalReply(`\x1b[1;${m}R`)).toBe(true);
  });

  it("passes arrows, Home, End, F-keys and paste", () => {
    for (const d of ["\x1b[H", "\x1b[F", "\x1b[1;5C", "\x1b[1;2A", "\x1bOP", "\x1b[24~", "\x1b[200~a\x1b[201~"])
      expect(isTerminalReply(d)).toBe(false);
  });
});
