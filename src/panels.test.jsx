import { it, expect, vi, afterEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
const { ipc, xt, bus, store } = vi.hoisted(() => ({
  ipc: {},
  xt: { list: [], host: { offsetParent: {}, clientWidth: 800, clientHeight: 600 }, defer: false, pending: [], osc: null, ro: null },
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
    options = {};
    written = [];
    gone = false;
    constructor() {
      xt.list.push(this);
    }
    open() {}
    loadAddon() {}
    focus() {}
    attachCustomKeyEventHandler(fn) {
      this.keyFn = fn;
    }
    onData(fn) {
      this.dataFn = fn;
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
    parser = { registerOscHandler: (n, fn) => { xt.osc = fn; return { dispose() {} }; } };
    write(b, cb) {
      this.written.push(Buffer.from(b).toString());
      if (xt.defer && cb) xt.pending.push(cb);
      else cb?.();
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
const domListeners = {};
const doc = {
  innerWidth: 1000,
  innerHeight: 700,
  addEventListener: (type, fn) => {
    if (type === "keydown") winKeys.add(fn);
    else (domListeners[type] ??= new Set()).add(fn);
  },
  removeEventListener: (type, fn) => {
    if (type === "keydown") winKeys.delete(fn);
    else domListeners[type]?.delete(fn);
  },
  documentElement: { style: { setProperty() {} } },
};
Object.assign(globalThis, {
  localStorage: {
    getItem: (k) => (k === "sd-tabs" && store.tabs ? JSON.stringify(store.tabs) : k === "sd-lang" ? store.lang ?? null : k === "sd-term-font" ? store.font ?? null : null),
    setItem() {},
  },
  window: doc,
  document: doc,
  ResizeObserver: class {
    constructor(fn) {
      xt.ro = fn;
    }
    observe() {}
    disconnect() {}
  },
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
const nodeMock = { createNodeMock: (el) => (el.props.className === "term-wrap" ? xt.host : null) };
const emit = (type, ev) => (domListeners[type] ? [...domListeners[type]].forEach((fn) => fn(ev)) : undefined);
const detachBtn = () => ui.root.findAllByProps({ title: "Открыть в отдельном окне" })[0];
const stubBtn = (label) => by("btn-ghost").find((n) => n.children.join("") === label);

function mockIpc() {
  xt.list.length = 0;
  xt.defer = false;
  xt.pending = [];
  xt.host = { offsetParent: {}, clientWidth: 800, clientHeight: 600 };
  store.lang = null;
  store.font = null;
  for (const k of Object.keys(domListeners)) delete domListeners[k];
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
    termPrune: vi.fn(async () => 0),
    provideSecret: vi.fn(noop),
    trustHostKey: vi.fn(noop),
    vaultStore: vi.fn(noop),
  });
}

async function startMain(tabs, panels = []) {
  mockIpc();
  store.tabs = tabs;
  ipc.panelList = vi.fn(async () => panels);
  const { default: App } = await import("./App");
  await step(() => { ui = create(<App />, nodeMock); });
  await step(() => {});
}

async function startPanel(info) {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => info);
  ipc.termAttach = vi.fn(async () => ({ seq: 1, started: 1, data: b64("h"), alive: true, error: null }));
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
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
  await step(() => { ui = create(<App />, nodeMock); });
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
  await step(() => { ui = create(<App />, nodeMock); });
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
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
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
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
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

const liveSnap = (over = {}) => ({ seq: 2, started: 1, data: b64("hist"), alive: true, error: null, ...over });
const panelTerm = { label: "panel-1", kind: "terminal", tabId: "tx", serverId: "a" };

it("OSC 52 and the keyboard stay quiet while the buffer is replayed, and work after it", async () => {
  mockIpc();
  ipc.loadConfig = async () => ({ servers: [a, b], settings: { osc52: true } });
  ipc.panelInfo = vi.fn(async () => panelTerm);
  ipc.termAttach = vi.fn(async () => liveSnap());
  xt.defer = true;
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
  await step(() => {});
  const payload = `c;${b64("secret")}`;
  xt.osc(payload);
  expect(text()).not.toContain("Буфер обмена недоступен");
  expect(text()).not.toContain("Скопировано");
  await step(() => xt.pending.forEach((cb) => cb()));
  xt.defer = false;
  await step(async () => { xt.osc(payload); });
  expect(text()).toMatch(/Буфер обмена недоступен|Скопировано/);
});

it("a hidden or zero-sized pane does not resize the session; the first real size does, once", async () => {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => panelTerm);
  ipc.termAttach = vi.fn(async () => liveSnap());
  const { default: PanelWindow } = await import("./components/PanelWindow");
  xt.host = { offsetParent: {}, clientWidth: 0, clientHeight: 0 };
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
  await step(() => {});
  expect(ipc.termResize).not.toHaveBeenCalled();
  xt.host.clientWidth = 800;
  xt.host.clientHeight = 600;
  await step(() => xt.ro());
  expect(ipc.termResize).toHaveBeenCalledTimes(1);
  expect(ipc.termResize).toHaveBeenCalledWith("tx", 80, 24);
  await step(() => xt.ro());
  expect(ipc.termResize).toHaveBeenCalledTimes(1);
});

it("returning to an inactive tab does not send a resize, showing it does", async () => {
  const two = {
    tabs: [{ id: "tx", serverId: "a", mode: "terminal" }, { id: "ty", serverId: "b", mode: "terminal" }],
    activeTabId: "ty",
  };
  mockIpc();
  store.tabs = two;
  ipc.termAttach = vi.fn(async (id) => liveSnap({ data: id }));
  const { default: App } = await import("./App");
  await step(() => { ui = create(<App />, nodeMock); });
  await step(() => {});
  const calls = ipc.termResize.mock.calls.map((c) => c[0]);
  expect(calls).not.toContain("tx");
  expect(calls).toContain("ty");
  await step(() => by("tab")[0].props.onClick());
  await step(() => {});
  expect(ipc.termResize.mock.calls.map((c) => c[0])).toContain("tx");
});

it("the main window mounts no terminal before panel_list has answered", async () => {
  mockIpc();
  store.tabs = termTabs;
  let release;
  ipc.panelList = vi.fn(() => new Promise((r) => { release = r; }));
  const { default: App } = await import("./App");
  await step(() => { ui = create(<App />, nodeMock); });
  await step(() => {});
  expect(xt.list).toHaveLength(0);
  expect(ipc.termAttach).not.toHaveBeenCalled();
  expect(ipc.termPrune).not.toHaveBeenCalled();
  await step(async () => release([{ label: "panel-4", kind: "terminal", tabId: "tx", serverId: "a" }]));
  await step(() => {});
  expect(xt.list).toHaveLength(0);
  expect(ipc.termAttach).not.toHaveBeenCalled();
  expect(text()).toContain("Панель открыта в отдельном окне");
});

it("the main window mounts terminals after a failed panel_list too", async () => {
  mockIpc();
  store.tabs = termTabs;
  ipc.panelList = vi.fn(async () => { throw new Error("x"); });
  const { default: App } = await import("./App");
  await step(() => { ui = create(<App />, nodeMock); });
  await step(() => {});
  expect(xt.list).toHaveLength(1);
});

it("records without a tab are pruned once, after panel_list, keeping every terminal tab id", async () => {
  await startMain({
    tabs: [{ id: "tx", serverId: "a", mode: "terminal" }, { id: "to", serverId: "a", mode: "overview" }, { id: "ty", serverId: "b", mode: "terminal" }],
    activeTabId: "tx",
  });
  expect(ipc.termPrune).toHaveBeenCalledTimes(1);
  expect(ipc.termPrune).toHaveBeenCalledWith(["tx", "ty"]);
  await step(() => by("tab-close")[0].props.onClick({ stopPropagation() {} }));
  expect(ipc.termPrune).toHaveBeenCalledTimes(1);
});

it("a double click on the detach button opens one window", async () => {
  await startMain(termTabs);
  let release;
  ipc.panelDetach.mockImplementation(() => new Promise((r) => { release = r; }));
  await step(() => { detachBtn().props.onClick(); detachBtn().props.onClick(); });
  expect(ipc.panelDetach).toHaveBeenCalledTimes(1);
  expect(detachBtn().props.style).toMatchObject({ pointerEvents: "none" });
  await step(() => detachBtn().props.onClick());
  expect(ipc.panelDetach).toHaveBeenCalledTimes(1);
  await step(async () => release("panel-1"));
  expect(text()).toContain("Панель открыта в отдельном окне");
});

it("the detach button works again after a failed attempt", async () => {
  await startMain(termTabs);
  ipc.panelDetach.mockRejectedValueOnce("BAD_PANEL_KIND");
  await step(() => detachBtn().props.onClick());
  expect(text()).toContain("Такой тип панели нельзя вынести в отдельное окно");
  expect(text()).not.toContain("BAD_PANEL_KIND");
  await step(() => detachBtn().props.onClick());
  expect(ipc.panelDetach).toHaveBeenCalledTimes(2);
});

it("a password request in a panel window shows the prompt, sends the secret from there and reconnects", async () => {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => panelTerm);
  ipc.termAttach = vi.fn(async () => liveSnap({ data: "", alive: false, error: "AUTH_PASSWORD_REQUIRED\tsrv-a" }));
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
  await step(() => {});
  expect(text()).toContain("Требуется пароль");
  expect(ipc.termOpen).not.toHaveBeenCalled();
  await step(() => ui.root.findByType("input").props.onChange({ target: { value: "pw" } }));
  await step(() => by("btn-accent")[0].props.onClick());
  expect(ipc.provideSecret).toHaveBeenCalledWith("srv-a", "pw");
  expect(text()).not.toContain("Требуется пароль");
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
  expect(ipc.termOpen.mock.calls[0][1]).toBe("tx");
});

it("a wrong passphrase is shown as wrong in a panel window", async () => {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => panelTerm);
  ipc.termAttach = vi.fn(async () => liveSnap({ data: "", alive: false, error: "AUTH_PASSPHRASE_WRONG\tk1" }));
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
  await step(() => {});
  expect(text()).toContain("Требуется passphrase");
  expect(text()).toContain("Неверно, попробуйте снова");
});

it("a host key mismatch in a panel window can be accepted from there, then the terminal reconnects", async () => {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => panelTerm);
  ipc.termAttach = vi.fn(async () => liveSnap({ data: "", alive: false, error: "HOSTKEY_MISMATCH\ta.example:22\tSHA256:old\tSHA256:new" }));
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
  await step(() => {});
  expect(text()).toContain("Ключ сервера изменился");
  await step(() => by("btn-danger")[0].props.onClick());
  expect(ipc.trustHostKey).toHaveBeenCalledWith("a.example:22", "SHA256:new");
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
  expect(text()).not.toContain("Ключ сервера изменился");
});

it("rejecting the host key keeps the terminal closed", async () => {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => panelTerm);
  ipc.termAttach = vi.fn(async () => liveSnap({ data: "", alive: false, error: "HOSTKEY_MISMATCH\tl\tk\tg" }));
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
  await step(() => {});
  await step(() => ui.root.findAllByProps({ className: "btn-text" })[0].props.onClick());
  expect(ipc.trustHostKey).not.toHaveBeenCalled();
  expect(ipc.termOpen).not.toHaveBeenCalled();
  expect(by("term-reconnect")).toHaveLength(1);
});

it("the session timer starts from the Rust start time, not from the mount", async () => {
  vi.useFakeTimers();
  try {
    mockIpc();
    ipc.panelInfo = vi.fn(async () => panelTerm);
    ipc.termAttach = vi.fn(async () => liveSnap({ started: Date.now() - (2 * 3600 + 5 * 60 + 7) * 1000 }));
    const { default: PanelWindow } = await import("./components/PanelWindow");
    await step(() => { ui = create(<PanelWindow />, nodeMock); });
    await step(() => {});
    expect(text()).toContain("02:05:0");
    await step(async () => { vi.advanceTimersByTime(3000); });
    expect(text()).toContain("02:05:1");
  } finally {
    vi.useRealTimers();
  }
});

it("a panel window rereads the config on config-changed: name, accent and osc52", async () => {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => panelTerm);
  ipc.termAttach = vi.fn(async () => liveSnap());
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
  await step(() => {});
  expect(typeof bus.handlers["config-changed"]).toBe("function");
  expect(text()).toContain('"A"');
  ipc.loadConfig = vi.fn(async () => ({ servers: [{ ...a, name: "Renamed" }, b], settings: { osc52: true } }));
  await step(() => bus.handlers["config-changed"]({ payload: null }));
  expect(ipc.loadConfig).toHaveBeenCalledTimes(1);
  expect(text()).toContain("Renamed");
  expect(ipc.panelInfo).toHaveBeenCalledTimes(1);
  expect(ipc.termOpen).not.toHaveBeenCalled();
});

it("a panel window follows the language through the storage event and on focus", async () => {
  await startPanel(panelTerm);
  expect(text()).toContain("Вернуть в главное окно");
  store.lang = "en";
  await step(() => emit("storage", { key: "sd-lang" }));
  expect(text()).toContain("Return to the main window");
  store.lang = "ru";
  await step(() => emit("focus", {}));
  expect(text()).toContain("Вернуть в главное окно");
  store.lang = "en";
  await step(() => emit("storage", { key: "other" }));
  expect(text()).toContain("Вернуть в главное окно");
});

it("a panel window follows the terminal font size from the storage event", async () => {
  await startPanel(panelTerm);
  expect(text()).toContain('"13"');
  store.font = "18";
  await step(() => emit("storage", { key: "sd-term-font" }));
  expect(text()).toContain('"18"');
});

it("usePanels.detach shares one in-flight call per tab and reports ready after panel_list", async () => {
  mockIpc();
  let release;
  ipc.panelDetach = vi.fn(() => new Promise((r) => { release = r; }));
  const { usePanels } = await import("./usePanels");
  let api;
  function Harness() {
    api = usePanels({});
    return null;
  }
  await step(() => { ui = create(<Harness />); });
  await step(() => {});
  expect(api.ready).toBe(true);
  let p1, p2;
  await step(() => {
    p1 = api.detach("terminal", "tx", "a", "T");
    p2 = api.detach("terminal", "tx", "a", "T");
  });
  expect(ipc.panelDetach).toHaveBeenCalledTimes(1);
  await step(async () => { release("panel-9"); await Promise.all([p1, p2]); });
  expect(api.detached.tx.label).toBe("panel-9");
  await step(() => { api.detach("terminal", "tx", "a", "T"); });
  expect(ipc.panelDetach).toHaveBeenCalledTimes(2);
});
it("QA returns an in-flight panel when its tab closes",async()=>{
 await startMain(termTabs);
 let resolve;
 ipc.panelDetach.mockImplementation(()=>new Promise(r=>resolve=r));
 await step(()=>{detachBtn().props.onClick()});
 await step(()=>by("tab-close")[0].props.onClick({stopPropagation(){}}));
 expect(ipc.termClose).toHaveBeenCalledWith("tx");
 await step(()=>resolve("panel-late"));
 expect(ipc.panelReturn).toHaveBeenCalledWith("panel-late");
});
it("QA ignores late panel response after OS close",async()=>{
 await startMain(termTabs);
 let resolve;
 ipc.panelDetach.mockImplementation(()=>new Promise(r=>resolve=r));
 await step(()=>{detachBtn().props.onClick()});
 await step(()=>bus.handlers["panel-returned"]({payload:{tabId:"tx",kind:"terminal"}}));
 await step(()=>resolve("panel-late"));
 expect(text()).not.toContain("Панель открыта в отдельном окне");
});

it("QA replay does not send an automatic cursor report as Ctrl+F3", async () => {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => panelTerm);
  const bytes = "ABCD\x1b[6n";
  ipc.termAttach = vi.fn(async () => ({ ...liveSnap(), data: b64(bytes) }));
  xt.defer = true;
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
  await step(() => {});
  const real = await vi.importActual("@xterm/xterm");
  const terminal = new (real.Terminal ?? real.default.Terminal)();
  const replies = [];
  terminal.onData(d => replies.push(d));
  await new Promise(done => terminal.write(bytes, done));
  terminal.dispose();
  expect(replies).toEqual(["\x1b[1;5R"]);
  expect(xt.pending.length).toBeGreaterThan(0);
  await step(() => {
    replies.forEach(d => xt.list[0].dataFn(d));
    xt.pending.forEach(cb => cb());
  });
  expect(ipc.termWrite).not.toHaveBeenCalled();
});

it("replay keeps a real Ctrl+F3 typed during replay and drops the emulator reply", async () => {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => panelTerm);
  ipc.termAttach = vi.fn(async () => ({ ...liveSnap(), data: b64("ABCD\x1b[6n") }));
  xt.defer = true;
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
  await step(() => {});
  expect(xt.pending.length).toBeGreaterThan(0);
  const x = xt.list[0];
  await step(() => {
    x.dataFn("\x1b[1;5R");
    x.keyFn({ type: "keydown", key: "F3", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, preventDefault() {} });
    x.dataFn("\x1b[1;5R");
  });
  await step(() => { xt.pending.forEach((cb) => cb()); });
  expect(ipc.termWrite).toHaveBeenCalledTimes(1);
  expect(ipc.termWrite.mock.calls[0][1]).toBe("\x1b[1;5R");
});

it("replay queries get no answer from the real xterm while quieted", async () => {
  const { REPLAY_QUERIES } = await import("./termKeys");
  const real = await vi.importActual("@xterm/xterm");
  const T = real.Terminal ?? real.default.Terminal;
  const run = async (quiet) => {
    const terminal = new T();
    if (quiet) {
      REPLAY_QUERIES.forEach((id) => terminal.parser.registerCsiHandler(id, () => true));
      terminal.parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => true);
    }
    const out = [];
    terminal.onData((d) => out.push(d));
    await new Promise((done) => terminal.write("ABCD\x1b[6n\x1b[c\x1b[>c\x1b[5n\x1b[?6n\x1b[18t\x1b[?2004$p\x1b[4$p\x1bP$qm\x1b\\", done));
    terminal.dispose();
    return out;
  };
  expect((await run(false)).length).toBeGreaterThan(0);
  expect(await run(true)).toEqual([]);
});

it("deleting a server during detach closes the late window", async () => {
  await startMain(termTabs);
  let resolve;
  ipc.panelDetach.mockImplementation(() => new Promise((r) => (resolve = r)));
  await step(() => { detachBtn().props.onClick(); });
  await step(() => by("srv-edit")[0].props.onClick({ stopPropagation() {} }));
  for (const label of ["Удалить", "Точно удалить?"])
    await step(() => ui.root.findAll((n) => n.children.includes(label))[0].props.onClick());
  expect(ipc.panelCloseServer).toHaveBeenCalledWith("a");
  expect(ipc.termClose).toHaveBeenCalledWith("tx");
  await step(() => resolve("panel-late"));
  expect(ipc.panelReturn).toHaveBeenCalledWith("panel-late");
  expect(text()).not.toContain("Панель открыта в отдельном окне");
});

it("a cancelled detach rejected by Rust shows no error and no stub", async () => {
  await startMain(termTabs);
  let reject;
  ipc.panelDetach.mockImplementation(() => new Promise((_, r) => (reject = r)));
  await step(() => { detachBtn().props.onClick(); });
  await step(() => bus.handlers["panel-returned"]({ payload: { tabId: "tx", kind: "terminal" } }));
  await step(() => reject("PANEL_CANCELLED"));
  expect(text()).not.toContain("Панель открыта в отдельном окне");
  expect(text()).not.toContain("PANEL_CANCELLED");
});

it("panel-returned of the previous window does not cancel a new detach of the same tab", async () => {
  await startMain(termTabs, [{ label: "panel-1", kind: "terminal", tabId: "tx", serverId: "a" }]);
  await step(() => ui.root.findAll((n) => n.children.includes("Вернуть сюда"))[0].props.onClick());
  expect(ipc.panelReturn).toHaveBeenCalledWith("panel-1");
  let resolve;
  ipc.panelDetach.mockImplementation(() => new Promise((r) => (resolve = r)));
  await step(() => { detachBtn().props.onClick(); });
  await step(() => bus.handlers["panel-returned"]({ payload: { tabId: "tx", kind: "terminal", label: "panel-1" } }));
  await step(() => resolve("panel-2"));
  expect(ipc.panelReturn).not.toHaveBeenCalledWith("panel-2");
  expect(text()).toContain("Панель открыта в отдельном окне");
  await step(() => bus.handlers["panel-returned"]({ payload: { tabId: "tx", kind: "terminal", label: "panel-1" } }));
  expect(text()).toContain("Панель открыта в отдельном окне");
  await step(() => bus.handlers["panel-returned"]({ payload: { tabId: "tx", kind: "terminal", label: "panel-2" } }));
  expect(text()).not.toContain("Панель открыта в отдельном окне");
});

it("an unknown label closing during a new detach cancels it", async () => {
  await startMain(termTabs);
  let resolve;
  ipc.panelDetach.mockImplementation(() => new Promise((r) => (resolve = r)));
  await step(() => { detachBtn().props.onClick(); });
  await step(() => bus.handlers["panel-returned"]({ payload: { tabId: "tx", kind: "terminal", label: "panel-7" } }));
  await step(() => resolve("panel-7"));
  expect(text()).not.toContain("Панель открыта в отдельном окне");
});

it("a panel terminal without a live record never opens a new SSH session", async () => {
  mockIpc();
  ipc.panelInfo = vi.fn(async () => panelTerm);
  ipc.termAttach = vi.fn(async () => null);
  const { default: PanelWindow } = await import("./components/PanelWindow");
  await step(() => { ui = create(<PanelWindow />, nodeMock); });
  await step(() => {});
  await step(() => {});
  expect(ipc.termOpen).not.toHaveBeenCalled();
  expect(xt.list[0].written.join("")).toContain("Сессия завершена");
});
