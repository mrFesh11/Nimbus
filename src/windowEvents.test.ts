import { afterEach, describe, expect, it, vi } from "vitest";

const { ipc } = vi.hoisted(() => ({
  ipc: { closeAck: vi.fn(async () => {}), closeDone: vi.fn(async () => {}), hideWindow: vi.fn(async () => {}), quitApp: vi.fn(async () => {}) },
}));
vi.mock("./ipc", () => ({ ipc }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ listen: async () => () => {} }) }));

import { BUSY_NOTICE, handleWindowEvent, setCloseNotice } from "./windowEvents";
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
    setNavGuard(async () => "busy");
    handleWindowEvent(5, "quit");
    await flush();
    expect(ipc.closeAck).toHaveBeenCalledWith(5);
    expect(ipc.closeDone).not.toHaveBeenCalled();
    expect(ipc.quitApp).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(BUSY_NOTICE);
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
    setNavGuard(async () => "busy");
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
    setNavGuard(async () => "busy");
    handleWindowEvent(10, "close");
    await flush();
    expect(ipc.closeDone).not.toHaveBeenCalled();
  });
});
