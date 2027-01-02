import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
const { ipc, xt, bus } = vi.hoisted(() => ({
  ipc: {},
  xt: { list: [], defer: false, host: { offsetParent: {}, clientWidth: 800, clientHeight: 600 } },
  bus: { handlers: {} },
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
    constructor() {
      xt.list.push(this);
    }
    open() {}
    loadAddon() {}
    focus() {}
    attachCustomKeyEventHandler() {}
    onData(fn) {
      this.dataFn = fn;
      return { dispose() {} };
    }
    onResize(fn) {
      this.resizeFn = fn;
      return { dispose() {} };
    }
    onSelectionChange() {
      return { dispose() {} };
    }
    get modes() {
      return { mouseTrackingMode: "none" };
    }
    parser = { registerOscHandler: () => ({ dispose() {} }) };
    write(b, cb) {
      this.written.push(Buffer.from(b).toString());
      if (xt.defer && cb) this.writeDone = cb;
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
    dispose() {}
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
  localStorage: { getItem: () => null, setItem() {} },
  window: doc,
  document: doc,
  ResizeObserver: class { observe() {} disconnect() {} },
  requestAnimationFrame: (fn) => fn(),
});
const a = { id: "a", host: "a.example", name: "A", user: "ops", auth: "key", port: 22, keyPath: "" };
const noop = async () => {};
const b64 = (s) => Buffer.from(s).toString("base64");
let ui;
const by = (className) => ui.root.findAllByProps({ className });
const step = async (fn) => act(async () => { await fn(); });
const labels = () => by("tab-label").map((n) => n.children.join(""));
const newTerm = () => ui.root.findByProps({ title: "Новый терминал", className: "tab-plus" });
const termIds = () => ipc.termOpen.mock.calls.map((c) => c[1]);

async function start(open = async () => true) {
  xt.list.length = 0;
  bus.handlers = {};
  Object.assign(ipc, {
    loadConfig: async () => ({ servers: [a] }),
    saveConfig: noop,
    connLogSetEnabled: noop,
    vaultStatus: async () => ({ exists: false, unlocked: false }),
    poll: async () => ({ out: "", ms: 8 }),
    disconnect: noop,
    termOpen: vi.fn(open),
    termAttach: vi.fn(async () => null),
    termClose: vi.fn(noop),
    termWrite: vi.fn(noop),
    termResize: vi.fn(noop),
  });
  const { default: App } = await import("./App");
  await step(() => { ui = create(<App />, { createNodeMock: (el) => (el.props.className === "term-wrap" ? xt.host : null) }); });
  await step(() => by("srv-row")[0].props.onClick());
}
afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
});

it("new terminal gets its own id and tab title, a server click keeps the first one", async () => {
  await start();
  await step(() => newTerm().props.onClick());
  await step(() => newTerm().props.onClick());
  expect(labels()).toEqual(["A", "A · 2", "A · 3"]);
  const ids = termIds();
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(3);
  await step(() => ui.root.find((n) => typeof n.props.className === "string" && n.props.className.startsWith("srv-row") && n.props.onClick).props.onClick());
  expect(labels()).toHaveLength(3);
  expect(ipc.termOpen).toHaveBeenCalledTimes(3);
});

it("unreadable settings are reported and never overwritten with an empty list", async () => {
  Object.assign(ipc, {
    loadConfig: async () => { throw "Permission denied"; },
    saveConfig: vi.fn(noop),
    connLogSetEnabled: noop,
    vaultStatus: async () => ({ exists: false, unlocked: false }),
  });
  const { default: App } = await import("./App");
  await step(() => { ui = create(<App />); });
  expect(JSON.stringify(ui.toJSON())).toContain("Не удалось прочитать настройки");
  expect(ipc.saveConfig).not.toHaveBeenCalled();
});

it("write and resize go to the terminal they came from", async () => {
  await start();
  await step(() => newTerm().props.onClick());
  const [id1, id2] = termIds();
  await step(() => xt.list[1].dataFn("ls"));
  await step(() => xt.list[0].resizeFn({ cols: 100, rows: 30 }));
  await step(() => xt.list[1].resizeFn({ cols: 90, rows: 20 }));
  expect(ipc.termWrite).toHaveBeenCalledTimes(1);
  expect(ipc.termWrite).toHaveBeenCalledWith(id2, "ls");
  expect(ipc.termResize).not.toHaveBeenCalledWith(id1, 100, 30);
  expect(ipc.termResize).toHaveBeenCalledWith(id2, 90, 20);
});

it("closing a tab closes only its own terminal, unmount closes none", async () => {
  await start();
  await step(() => newTerm().props.onClick());
  const [id1, id2] = termIds();
  const closeBtn = () => by("tab-close");
  await step(() => closeBtn()[1].props.onClick({ stopPropagation() {} }));
  expect(ipc.termClose).toHaveBeenCalledTimes(1);
  expect(ipc.termClose).toHaveBeenCalledWith(id2);
  expect(labels()).toEqual(["A"]);
  await step(() => ui.unmount());
  ui = null;
  expect(ipc.termClose).toHaveBeenCalledTimes(1);
  expect(ipc.termClose).not.toHaveBeenCalledWith(id1);
});

it("attach shows the buffer and drops events already contained in it", async () => {
  await start();
  let release;
  ipc.termAttach.mockReset();
  ipc.termAttach.mockImplementation(() => new Promise((r) => { release = r; }));
  await step(() => newTerm().props.onClick());
  const id = ipc.termAttach.mock.calls[0][0];
  const t2 = xt.list[1];
  await step(() => {});
  const out = bus.handlers[`term-out-${id}`];
  expect(out).toBeTypeOf("function");
  out({ payload: { seq: 4, data: b64("dup") } });
  out({ payload: { seq: 6, data: b64("fresh") } });
  expect(t2.written).toEqual([]);
  await step(async () => release({ seq: 5, data: b64("snapshot"), alive: true, error: null }));
  expect(t2.written).toEqual(["snapshot", "fresh"]);
  out({ payload: { seq: 6, data: b64("fresh") } });
  out({ payload: { seq: 7, data: b64("next") } });
  expect(t2.written).toEqual(["snapshot", "fresh", "next"]);
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
});

it("attach to a finished session shows the tail and the error once, without reopening", async () => {
  await start();
  ipc.termAttach.mockReset();
  ipc.termAttach.mockResolvedValue({ seq: 2, data: b64("tail"), alive: false, error: "boom" });
  await step(() => newTerm().props.onClick());
  const id = ipc.termAttach.mock.calls[0][0];
  await step(() => {});
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
  expect(by("term-reconnect")).toHaveLength(1);
  bus.handlers[`term-closed-${id}`]({ payload: "boom" });
  const w = xt.list[1].written;
  expect(w[0]).toBe("tail");
  expect(w.filter((x) => x.includes("boom"))).toHaveLength(1);
});

it("Ctrl+K has a New terminal command per server", async () => {
  await start();
  await step(() => { [...winKeys].forEach((fn) => fn({ ctrlKey: true, key: "k", target: null, preventDefault() {} })); });
  const item = ui.root
    .findAllByProps({ className: "pal-item hl" })
    .concat(ui.root.findAllByProps({ className: "pal-item" }))
    .find((n) => JSON.stringify(n.children.map((c) => (typeof c === "string" ? c : c.children))).includes("Новый терминал"));
  expect(item).toBeTruthy();
  await step(() => item.props.onClick());
  expect(labels()).toEqual(["A", "A · 2"]);
  expect(new Set(termIds()).size).toBe(2);
});

it("replayed buffer does not send terminal answers to the shell", async () => {
  await start();
  xt.defer = true;
  ipc.termAttach.mockReset();
  ipc.termAttach.mockResolvedValue({ seq: 3, started: 1, data: b64("\x1b[6nprompt"), alive: true, error: null });
  await step(() => newTerm().props.onClick());
  await step(() => {});
  const t2 = xt.list[1];
  t2.dataFn("\x1b[1;1R");
  t2.dataFn("\x1b[?1;2c");
  expect(ipc.termWrite).not.toHaveBeenCalled();
  t2.writeDone();
  expect(ipc.termWrite).not.toHaveBeenCalled();
  t2.dataFn("ls");
  expect(ipc.termWrite).toHaveBeenCalledTimes(1);
  xt.defer = false;
});

it("keys typed while the buffer is replayed are sent after it, terminal answers are not", async () => {
  await start();
  xt.defer = true;
  ipc.termAttach.mockReset();
  ipc.termAttach.mockResolvedValue({ seq: 3, started: 1, data: b64("old"), alive: true, error: null });
  await step(() => newTerm().props.onClick());
  await step(() => {});
  const t2 = xt.list[1];
  const id = ipc.termAttach.mock.calls[0][0];
  t2.dataFn("l");
  t2.dataFn("\x1b[24;80R");
  t2.dataFn("s");
  t2.dataFn("\x1b[A");
  expect(ipc.termWrite).not.toHaveBeenCalled();
  t2.writeDone();
  expect(ipc.termWrite).toHaveBeenCalledTimes(1);
  expect(ipc.termWrite).toHaveBeenCalledWith(id, "ls\x1b[A");
  xt.defer = false;
});

it("live output that arrived during the replay is written only after the replay callback", async () => {
  await start();
  xt.defer = true;
  ipc.termAttach.mockReset();
  ipc.termAttach.mockResolvedValue({ seq: 3, started: 1, data: b64("old"), alive: true, error: null });
  await step(() => newTerm().props.onClick());
  await step(() => {});
  const t2 = xt.list[1];
  const id = ipc.termAttach.mock.calls[0][0];
  bus.handlers[`term-out-${id}`]({ payload: { seq: 4, data: b64("live") } });
  expect(t2.written).toEqual(["old"]);
  t2.writeDone();
  expect(t2.written).toEqual(["old", "live"]);
  xt.defer = false;
});

it("replay callback after unmount sends and writes nothing", async () => {
  await start();
  xt.defer = true;
  ipc.termAttach.mockReset();
  ipc.termAttach.mockResolvedValue({ seq: 3, started: 1, data: b64("old"), alive: true, error: null });
  await step(() => newTerm().props.onClick());
  await step(() => {});
  const t2 = xt.list[1];
  t2.dataFn("ls");
  const before = t2.written.length;
  await step(() => ui.unmount());
  ui = null;
  t2.writeDone();
  expect(ipc.termWrite).not.toHaveBeenCalled();
  expect(t2.written.length).toBe(before);
  xt.defer = false;
});
