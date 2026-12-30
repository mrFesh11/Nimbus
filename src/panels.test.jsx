import { it, expect, vi, afterEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
const { ipc, xt, bus, store } = vi.hoisted(() => ({
  ipc: {},
  xt: { list: [] },
  bus: { handlers: {} },
  store: { tabs: null },
}));
vi.mock("./ipc", () => ({
  ipc,
  b64decode: (s) => Uint8Array.from(Buffer.from(s, "base64")),
  b64encode: (x) => x,
}));
vi.mock("./components/UpdateBanner", () => ({ UpdateBanner: () => null }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name, fn) => {
    bus.handlers[name] = fn;
    return () => {
      if (bus.handlers[name] === fn) delete bus.handlers[name];
    };
  },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ listen: async () => () => {}, onDragDropEvent: async () => () => {} }),
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    written = [];
    gone = false;
    constructor() {
      xt.list.push(this);
    }
    open() {}
    loadAddon() {}
    focus() {}
    attachCustomKeyEventHandler() {}
    onData() {
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    onSelectionChange() {
      return { dispose() {} };
    }
    get modes() {
      return { mouseTrackingMode: "none" };
    }
    parser = { registerOscHandler: () => ({ dispose() {} }) };
    write(b) {
      this.written.push(Buffer.from(b).toString());
    }
    writeln(s) {
      this.written.push(s);
    }
    reset() {
      this.written = [];
    }
    hasSelection() {
      return false;
    }
    getSelection() {
      return "";
    }
    dispose() {
      this.gone = true;
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
const winKeys = new Set();
const doc = {
  innerWidth: 1000,
  innerHeight: 700,
  addEventListener: (type, fn) => type === "keydown" && winKeys.add(fn),
  removeEventListener: (type, fn) => winKeys.delete(fn),
  documentElement: { style: { setProperty() {} } },
};
Object.assign(globalThis, {
  localStorage: { getItem: (k) => (k === "sd-tabs" && store.tabs ? JSON.stringify(store.tabs) : null), setItem() {} },
  window: doc,
  document: doc,
  ResizeObserver: class { observe() {} disconnect() {} },
  requestAnimationFrame: (fn) => fn(),
});
const a = { id: "a", host: "a.example", name: "A", user: "ops", auth: "key", port: 22, keyPath: "" };
const b = { ...a, id: "b", host: "b.example", name: "B" };
const noop = async () => {};
const b64 = (s) => Buffer.from(s).toString("base64");
let ui;
const by = (className) => ui.root.findAllByProps({ className });
const step = async (fn) => act(async () => { await fn(); });
const text = () => JSON.stringify(ui.toJSON());
const metrics = (os, ts = 1) => ({
  cpu: 10, ramPct: 20, ramUsed: 1, ramTotal: 2, diskPct: 30, diskUsed: 1, diskTotal: 2,
  load1: 0.1, load5: 0.2, load15: 0.3, uptimeSec: 100, os, cpus: 2, rxBytes: 1, rxRate: 1, containers: [], ts,
});
const runtime = (os) => ({
  status: "online",
  metrics: metrics(os),
  hist: { cpu: [], ram: [], disk: [], net: [], load: [], ts: [] },
});
const detachBtn = () => ui.root.findAllByProps({ title: "Открыть в отдельном окне" })[0];
const stubBtn = (label) => by("btn-ghost").find((n) => n.children.join("") === label);

function mockIpc() {
  xt.list.length = 0;
  bus.handlers = {};
  winKeys.clear();
  Object.assign(ipc, {
    loadConfig: async () => ({ servers: [a, b] }),
    saveConfig: noop,
    connLogSetEnabled: noop,
    vaultStatus: async () => ({ exists: false, unlocked: false }),
    poll: vi.fn(async () => ({ out: "", ms: 8 })),
    exec: vi.fn(noop),
    disconnect: noop,
    termOpen: vi.fn(async () => true),
    termAttach: vi.fn(async () => null),
    termClose: vi.fn(noop),
    termWrite: vi.fn(noop),
    termResize: vi.fn(noop),
    panelList: vi.fn(async () => []),
    panelDetach: vi.fn(async () => "panel-1"),
    panelReturn: vi.fn(noop),
    panelFocus: vi.fn(noop),
    panelInfo: vi.fn(async () => null),
    panelCloseServer: vi.fn(noop),
    metricsPublish: vi.fn(noop),
    metricsSnapshot: vi.fn(async () => null),
  });
}

async function startMain(tabs, panels = []) {
  mockIpc();
  store.tabs = tabs;
  ipc.panelList = vi.fn(async () => panels);
  const { default: App } = await import("./App");
  await step(() => { ui = create(<App />); });
  await step(() => {});
}

async function startPanel(info) {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => info);
  ipc.termAttach = vi.fn(async () => ({ seq: 1, data: b64("h"), alive: true, error: null }));
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />); });
  await step(() => {});
}

afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
  store.tabs = null;
});

const termTabs = { tabs: [{ id: "tx", serverId: "a", mode: "terminal" }], activeTabId: "tx" };
const both = {
  tabs: [{ id: "tx", serverId: "a", mode: "terminal" }, { id: "to", serverId: "a", mode: "overview" }],
  activeTabId: "to",
};

it("a finished record is attached first: tail and error shown, no reopen until Reconnect", async () => {
  await startMain(termTabs);
  expect(ipc.termAttach).toHaveBeenCalledWith("tx");
  ipc.termAttach.mockReset();
  ipc.termOpen.mockClear();
  ipc.termAttach.mockResolvedValue({ seq: 4, data: b64("tail"), alive: false, error: "lost" });
  await step(() => ui.unmount());
  const { default: App } = await import("./App");
  await step(() => { ui = create(<App />); });
  await step(() => {});
  expect(ipc.termOpen).not.toHaveBeenCalled();
  const t = xt.list[xt.list.length - 1];
  expect(t.written[0]).toBe("tail");
  expect(by("term-reconnect")).toHaveLength(1);
  await step(() => by("term-reconnect")[0].findAllByProps({ className: "btn-ghost" })[0].props.onClick());
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
});

it("no record: attach returns nothing and the terminal is opened; a lost open race attaches again", async () => {
  await startMain(termTabs);
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
  await step(() => ui.unmount());
  ipc.termAttach.mockReset();
  ipc.termAttach.mockResolvedValueOnce(null).mockResolvedValueOnce({ seq: 1, data: b64("x"), alive: true, error: null });
  ipc.termOpen.mockReset();
  ipc.termOpen.mockResolvedValue(false);
  const { default: App } = await import("./App");
  await step(() => { ui = create(<App />); });
  await step(() => {});
  expect(ipc.termAttach).toHaveBeenCalledTimes(2);
  expect(xt.list[xt.list.length - 1].written).toEqual(["x"]);
});

it("terminal panel window attaches by the tab id and never opens a session", async () => {
  await startPanel({ label: "panel-1", kind: "terminal", tabId: "tx", serverId: "a" });
  expect(ipc.termAttach).toHaveBeenCalledWith("tx");
  expect(ipc.termOpen).not.toHaveBeenCalled();
  expect(ipc.termClose).not.toHaveBeenCalled();
  expect(winKeys.size).toBe(0);
  await step(() => {});
  const ret = by("btn-ghost").find((n) => n.children.join("") === "Вернуть в главное окно");
  await step(() => ret.props.onClick());
  expect(ipc.panelReturn).toHaveBeenCalledWith("panel-1");
});

it("terminal panel window shows the buffer of a live session and syncs the size", async () => {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => ({ label: "panel-1", kind: "terminal", tabId: "tx", serverId: "a" }));
  ipc.termAttach = vi.fn(async () => ({ seq: 3, data: b64("hist"), alive: true, error: null }));
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />); });
  await step(() => {});
  expect(xt.list[0].written).toEqual(["hist"]);
  expect(ipc.termResize).toHaveBeenCalledWith("tx", 80, 24);
  expect(ipc.termOpen).not.toHaveBeenCalled();
});

it("monitor panel window takes the snapshot, follows events and never polls", async () => {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => ({ label: "panel-2", kind: "monitor", tabId: "to", serverId: "a" }));
  ipc.metricsSnapshot = vi.fn(async () => runtime("Ubuntu"));
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />); });
  await step(() => {});
  expect(text()).toContain("Ubuntu");
  expect(typeof bus.handlers["metrics-a"]).toBe("function");
  await step(() => bus.handlers["metrics-a"]({ payload: runtime("Debian") }));
  expect(text()).toContain("Debian");
  expect(text()).not.toContain("Ubuntu");
  expect(ipc.poll).not.toHaveBeenCalled();
  expect(ipc.termAttach).not.toHaveBeenCalled();
  expect(winKeys.size).toBe(0);
});

it("monitor panel window waits for data when there is no snapshot yet", async () => {
  await startPanel({ label: "panel-2", kind: "monitor", tabId: "to", serverId: "a" });
  expect(text()).toContain("Ожидание данных из главного окна");
  await step(() => bus.handlers["metrics-a"]({ payload: runtime("Alpine") }));
  expect(text()).toContain("Alpine");
});

it("a panel window for an unknown panel or server only says so", async () => {
  await startPanel(null);
  expect(text()).toContain("Панель не найдена");
  await step(() => ui.unmount());
  await startPanel({ label: "panel-3", kind: "terminal", tabId: "tx", serverId: "zzz" });
  expect(text()).toContain("Сервер не найден");
  expect(ipc.termAttach).not.toHaveBeenCalled();
});

it("detaching swaps the terminal for a stub, Return here mounts it again with attach", async () => {
  await startMain(termTabs);
  expect(xt.list).toHaveLength(1);
  await step(() => detachBtn().props.onClick());
  expect(ipc.panelDetach).toHaveBeenCalledWith("terminal", "tx", "a", "Nimbus — A");
  expect(text()).toContain("Панель открыта в отдельном окне");
  expect(xt.list[0].gone).toBe(true);
  expect(ipc.termClose).not.toHaveBeenCalled();
  await step(() => stubBtn("Показать окно").props.onClick());
  expect(ipc.panelFocus).toHaveBeenCalledWith("panel-1");
  await step(() => stubBtn("Вернуть сюда").props.onClick());
  expect(ipc.panelReturn).toHaveBeenCalledWith("panel-1");
  expect(text()).not.toContain("Панель открыта в отдельном окне");
  expect(xt.list).toHaveLength(2);
  expect(ipc.termAttach).toHaveBeenCalledTimes(2);
  expect(ipc.termClose).not.toHaveBeenCalled();
});

it("the panel-returned event brings the terminal back", async () => {
  await startMain(termTabs);
  await step(() => detachBtn().props.onClick());
  expect(text()).toContain("Панель открыта в отдельном окне");
  await step(() => bus.handlers["panel-returned"]({ payload: { tabId: "tx", kind: "terminal" } }));
  expect(text()).not.toContain("Панель открыта в отдельном окне");
  expect(xt.list).toHaveLength(2);
});

it("a failed detach keeps the terminal and shows an error", async () => {
  await startMain(termTabs);
  ipc.panelDetach.mockRejectedValue("no window");
  await step(() => detachBtn().props.onClick());
  expect(text()).not.toContain("Панель открыта в отдельном окне");
  expect(text()).toContain("Не удалось открыть отдельное окно");
  expect(xt.list[0].gone).toBe(false);
});

it("after a webview reload the detached state comes from panel_list", async () => {
  await startMain(termTabs, [{ label: "panel-4", kind: "terminal", tabId: "tx", serverId: "a" }]);
  expect(text()).toContain("Панель открыта в отдельном окне");
  expect(xt.list.filter((t) => !t.gone)).toHaveLength(0);
});

it("closing a detached tab returns the panel and closes its session", async () => {
  await startMain(termTabs, [{ label: "panel-4", kind: "terminal", tabId: "tx", serverId: "a" }]);
  await step(() => by("tab-close")[0].props.onClick({ stopPropagation() {} }));
  expect(ipc.panelReturn).toHaveBeenCalledWith("panel-4");
  expect(ipc.termClose).toHaveBeenCalledWith("tx");
});

it("metrics are published only for servers with a detached monitor", async () => {
  await startMain(both, [{ label: "panel-5", kind: "monitor", tabId: "to", serverId: "a" }]);
  expect(text()).toContain("Панель открыта в отдельном окне");
  const ids = ipc.metricsPublish.mock.calls.map((c) => c[0]);
  expect(ids.length).toBeGreaterThan(0);
  expect(new Set(ids)).toEqual(new Set(["a"]));
  const n = ipc.metricsPublish.mock.calls.length;
  await step(() => bus.handlers["panel-returned"]({ payload: { tabId: "to", kind: "monitor" } }));
  expect(text()).not.toContain("Панель открыта в отдельном окне");
  expect(ipc.metricsPublish.mock.calls.length).toBe(n);
});

it("a detached terminal alone does not publish metrics", async () => {
  await startMain(termTabs, [{ label: "panel-4", kind: "terminal", tabId: "tx", serverId: "a" }]);
  expect(ipc.metricsPublish).not.toHaveBeenCalled();
});

it("deleting a server closes its panel windows", async () => {
  await startMain(termTabs, [{ label: "panel-4", kind: "terminal", tabId: "tx", serverId: "a" }]);
  await step(() => by("srv-edit")[0].props.onClick({ stopPropagation() {} }));
  for (const label of ["Удалить", "Точно удалить?"])
    await step(() => ui.root.findAll((n) => n.children.includes(label))[0].props.onClick());
  expect(ipc.panelCloseServer).toHaveBeenCalledWith("a");
  expect(ipc.termClose).toHaveBeenCalledWith("tx");
});

it("deleting a server without panels does not call the panel command", async () => {
  await startMain(termTabs);
  await step(() => by("srv-edit")[0].props.onClick({ stopPropagation() {} }));
  for (const label of ["Удалить", "Точно удалить?"])
    await step(() => ui.root.findAll((n) => n.children.includes(label))[0].props.onClick());
  expect(ipc.panelCloseServer).not.toHaveBeenCalled();
});
