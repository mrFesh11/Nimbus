import { it, expect, vi, afterEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
const { ipc, drag } = vi.hoisted(() => ({ ipc: {}, drag: { on: {} } }));
vi.mock("./ipc", () => ({ ipc }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    listen: async (ev, fn) => {
      drag.on[ev] = fn;
      return () => {};
    },
  }),
}));
Object.assign(globalThis, { localStorage: { getItem: () => null, setItem() {} }, window: { location: { reload: vi.fn() } } });

let roots = [];
afterEach(async () => {
  for (const r of roots) await act(async () => r.unmount());
  roots = [];
});
const mount = async (el) => {
  let r;
  await act(async () => {
    r = create(el);
  });
  roots.push(r);
  return r;
};
const Boom = () => {
  throw new Error("render failed");
};

it("a render error shows the recovery screen with reload and quit, and the window events still work", async () => {
  Object.assign(ipc, { quitApp: vi.fn(async () => {}), hideWindow: vi.fn(async () => {}), closeAck: vi.fn(async () => {}), closeDone: vi.fn(async () => {}) });
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const { ErrorBoundary } = await import("./ErrorBoundary");
  const { WindowEvents } = await import("./windowEvents");
  await mount(<WindowEvents />);
  const ui = await mount(<ErrorBoundary><Boom /></ErrorBoundary>);
  spy.mockRestore();
  const text = JSON.stringify(ui.toJSON());
  expect(text).toContain("Ошибка интерфейса");
  const byLabel = (l) => ui.root.findAll((n) => n.type === "button" && n.children.includes(l))[0];
  await act(async () => byLabel("Перезагрузить интерфейс").props.onClick());
  expect(window.location.reload).toHaveBeenCalledTimes(1);
  await act(async () => byLabel("Выйти").props.onClick());
  expect(ipc.quitApp).toHaveBeenCalledTimes(1);
  await act(async () => drag.on["app-close"]({ payload: 9 }));
  expect(ipc.closeAck).toHaveBeenCalledWith(9);
  expect(ipc.hideWindow).toHaveBeenCalledTimes(1);
  await act(async () => drag.on["app-quit"]({ payload: 10 }));
  expect(ipc.quitApp).toHaveBeenCalledTimes(2);
});

it("a render error in a separate window offers to return the panel and never quits the app", async () => {
  Object.assign(ipc, { quitApp: vi.fn(async () => {}), panelInfo: vi.fn(async () => ({ label: "panel-3" })), panelReturn: vi.fn(async () => {}) });
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const { ErrorBoundary } = await import("./ErrorBoundary");
  const ui = await mount(<ErrorBoundary panel><Boom /></ErrorBoundary>);
  spy.mockRestore();
  const buttons = ui.root.findAllByType("button");
  expect(buttons.map((b) => b.children[0])).toEqual(["Перезагрузить интерфейс", "Вернуть в главное окно"]);
  await act(async () => buttons[1].props.onClick());
  expect(ipc.panelReturn).toHaveBeenCalledWith("panel-3");
  expect(ipc.quitApp).not.toHaveBeenCalled();
});

it("children render normally when nothing fails", async () => {
  const { ErrorBoundary } = await import("./ErrorBoundary");
  const ui = await mount(<ErrorBoundary><div>fine</div></ErrorBoundary>);
  expect(JSON.stringify(ui.toJSON())).toContain("fine");
});
