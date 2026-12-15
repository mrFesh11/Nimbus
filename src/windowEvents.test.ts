import { afterEach, describe, expect, it, vi } from "vitest";

const { ipc } = vi.hoisted(() => ({
  ipc: { closeAck: vi.fn(async () => {}), closeDone: vi.fn(async () => {}), hideWindow: vi.fn(async () => {}), quitApp: vi.fn(async () => {}) },
}));
vi.mock("./ipc", () => ({ ipc }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ listen: async () => () => {} }) }));

import { busyNotice, handleWindowEvent, setCloseNotice } from "./windowEvents";
import { setNavGuard } from "./navGuard";

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  setNavGuard(null);
  setCloseNotice(null);
  Object.values(ipc).forEach((f) => f.mockClear());
});

describe("window events and the editor guard", () => {
  it("a busy refusal is not a cancel: no closeDone, a notice is shown, quit is not run", async () => {
    const notice = vi.fn();
    setCloseNotice(notice);
    setNavGuard(async () => "saving");
    handleWindowEvent(5, "quit");
    await flush();
    expect(ipc.closeAck).toHaveBeenCalledWith(5);
    expect(ipc.closeDone).not.toHaveBeenCalled();
    expect(ipc.quitApp).not.toHaveBeenCalled();
    const mac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform ?? "");
    expect(notice).toHaveBeenCalledWith(busyNotice("quit", "saving", mac));
  });
  it("an explicit cancel calls closeDone and shows no notice", async () => {
    const notice = vi.fn();
    setCloseNotice(notice);
    setNavGuard(async () => false);
    handleWindowEvent(6, "quit");
    await flush();
    expect(ipc.closeDone).toHaveBeenCalledTimes(1);
    expect(notice).not.toHaveBeenCalled();
  });
  it("a repeated quit while busy asks again each time, the repeat decision is the backend's", async () => {
    setNavGuard(async () => "saving");
    handleWindowEvent(7, "quit");
    await flush();
    handleWindowEvent(8, "quit");
    await flush();
    expect((ipc.closeAck.mock.calls as unknown as number[][]).map((c) => c[0])).toEqual([7, 8]);
    expect(ipc.closeDone).not.toHaveBeenCalled();
  });
  it("a granted guard runs the action and no notice", async () => {
    const notice = vi.fn();
    setCloseNotice(notice);
    setNavGuard(async () => true);
    handleWindowEvent(9, "close");
    await flush();
    expect(ipc.hideWindow).toHaveBeenCalledTimes(1);
    expect(notice).not.toHaveBeenCalled();
  });
  it("without a notifier a busy refusal is harmless", async () => {
    setNavGuard(async () => "saving");
    handleWindowEvent(10, "close");
    await flush();
    expect(ipc.closeDone).not.toHaveBeenCalled();
  });

  it("texts differ by reason and by kind, and macOS names the shortcut", () => {
    expect(busyNotice("close", "saving", false)).toBe("Идёт сохранение…");
    expect(busyNotice("close", "asking", false)).toBe("В редакторе открыт вопрос — ответьте на него");
    expect(busyNotice("close", "asking", true)).not.toContain("Выход");
    expect(busyNotice("quit", "saving", false)).toContain("«Выход»");
    expect(busyNotice("quit", "saving", true)).toContain("⌘Q");
    expect(busyNotice("quit", "saving", true)).not.toContain("Выход");
    expect(busyNotice("quit", "asking", false)).toContain("ответьте на него");
    expect(busyNotice("quit", "asking", true)).toContain("⌘Q");
  });
  it("the close notice has no quit hint and a second busy close within 10 s hides the window", async () => {
    const base = Date.now() + 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(base);
      const notice = vi.fn();
      setCloseNotice(notice);
      setNavGuard(async () => "asking");
      handleWindowEvent(20, "close");
      await flush();
      expect(notice).toHaveBeenCalledWith("В редакторе открыт вопрос — ответьте на него");
      expect(ipc.hideWindow).not.toHaveBeenCalled();
      vi.setSystemTime(base + 9_000);
      handleWindowEvent(21, "close");
      await flush();
      expect(ipc.hideWindow).toHaveBeenCalledTimes(1);
      expect(notice).toHaveBeenCalledTimes(1);
      vi.setSystemTime(base + 10_000);
      handleWindowEvent(22, "close");
      await flush();
      expect(notice).toHaveBeenCalledTimes(2);
      vi.setSystemTime(base + 30_000);
      handleWindowEvent(23, "close");
      await flush();
      expect(notice).toHaveBeenCalledTimes(3);
      expect(ipc.hideWindow).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("a close with a changed reason shows the new text instead of hiding, and the new reason then arms the repeat", async () => {
    const base = Date.now() + 7_200_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(base);
      const notice = vi.fn();
      setCloseNotice(notice);
      setNavGuard(async () => "saving");
      handleWindowEvent(40, "close");
      await flush();
      setNavGuard(async () => "asking");
      vi.setSystemTime(base + 2_000);
      handleWindowEvent(41, "close");
      await flush();
      expect(ipc.hideWindow).not.toHaveBeenCalled();
      expect(notice).toHaveBeenNthCalledWith(1, busyNotice("close", "saving", false));
      expect(notice).toHaveBeenNthCalledWith(2, busyNotice("close", "asking", false));
      vi.setSystemTime(base + 4_000);
      handleWindowEvent(42, "close");
      await flush();
      expect(ipc.hideWindow).toHaveBeenCalledTimes(1);
      expect(notice).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it("a busy quit never hides the window on repeat", async () => {
    setNavGuard(async () => "saving");
    handleWindowEvent(30, "quit");
    await flush();
    handleWindowEvent(31, "quit");
    await flush();
    expect(ipc.hideWindow).not.toHaveBeenCalled();
    expect(ipc.quitApp).not.toHaveBeenCalled();
  });
});
