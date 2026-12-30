import { it, expect, vi, afterEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
vi.mock("./history", async (original) => ({ ...await original(), record: async () => {} }));
const { ipc, term } = vi.hoisted(() => ({
  ipc: {},
  term: { inst: null, selection: "", tracking: "none", key: null, osc: null },
}));
vi.mock("./ipc", () => ({
  ipc,
  b64decode: (s) => Uint8Array.from(Buffer.from(s, "base64")),
  b64encode: (x) => x,
}));
vi.mock("./components/UpdateBanner", () => ({ UpdateBanner: () => null }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ listen: async () => () => {}, onDragDropEvent: async () => () => {} }),
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    constructor(opts) {
      term.inst = this;
      term.opts = opts;
    }
    open() {}
    loadAddon() {}
    focus() {
      term.focused = (term.focused ?? 0) + 1;
    }
    attachCustomKeyEventHandler(fn) {
      term.key = fn;
    }
    onData() {
      return this;
    }
    onResize() {
      return this;
    }
    onSelectionChange(fn) {
      term.changed = fn;
      return { dispose() {} };
    }
    get modes() {
      return { mouseTrackingMode: term.tracking };
    }
    parser = {
      registerOscHandler: (id, fn) => {
        term.osc = fn;
        return { dispose() {} };
      },
    };
    getSelection() {
      return term.selection;
    }
    hasSelection() {
      return term.selection.length > 0;
    }
    selectAll = vi.fn();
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
const writeText = vi.fn(async () => {});
const setPlatform = (platform) =>
  Object.defineProperty(globalThis, "navigator", {
    value: { platform, userAgent: platform, clipboard: { writeText } },
    configurable: true,
  });
Object.assign(globalThis, {
  localStorage: { getItem: () => null, setItem() {} },
  window: doc,
  document: doc,
  ResizeObserver: class { observe() {} disconnect() {} },
  requestAnimationFrame: (fn) => fn(),
});
const a = { id: "a", host: "a.example", name: "A", user: "ops", auth: "key", port: 22, keyPath: "" };
const noop = async () => {};
const sample =
  "@MEM@\nMem: 1000 100 0\n@DISK@\n/dev/x 1000 100 900 10% /\n@LOAD@\n9 0.5 0.5\n@UP@\n100 1\n@OS@\nX\n2\n@NET@\n1000";
let ui;
const by = (className) => ui.root.findAllByProps({ className });
const step = async (fn) => act(async () => { await fn(); });
async function start(settings) {
  term.selection = "";
  term.tracking = "none";
  Object.assign(ipc, {
    loadConfig: async () => ({ servers: [a], ...(settings ? { settings } : {}) }),
    saveConfig: noop,
    connLogSetEnabled: noop,
    vaultStatus: async () => ({ exists: false, unlocked: false }),
    poll: async () => ({ out: sample, ms: 8 }),
    disconnect: noop,
    termOpen: vi.fn(noop),
    termAttach: vi.fn(async () => null),
    termClose: vi.fn(noop),
    termWrite: vi.fn(noop),
    termResize: noop,
  });
  writeText.mockClear();
  const { default: App } = await import("./App");
  await step(() => { ui = create(<App />); });
  await step(() => by("srv-row")[0].props.onClick());
}
afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
});
const select = (text) =>
  step(() => {
    term.selection = text;
    term.changed();
  });
const copyButton = () => by("term-copy")[0] ?? by("term-copy disabled")[0];
const toasts = () => ui.root.findAll((n) => typeof n.props.className === "string" && n.props.className.startsWith("toast-item")).map((n) => n.children.join(""));
const keyEvent = (over) => ({
  type: "keydown", code: "KeyC", key: "c", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
  preventDefault: vi.fn(), ...over,
});
const text = "Привет, мир\n    отступ\n\nстрока 4";

it("xterm gets the mac and right click options", async () => {
  setPlatform("Linux x86_64");
  await start();
  expect(term.opts.macOptionClickForcesSelection).toBe(true);
  expect(term.opts.rightClickSelectsWord).toBe(false);
});

it("button is disabled without a selection and copies the exact text with one", async () => {
  setPlatform("Linux x86_64");
  await start();
  expect(by("term-copy disabled")).toHaveLength(1);
  await step(() => copyButton().props.onClick());
  expect(writeText).not.toHaveBeenCalled();
  await select(text);
  expect(by("term-copy")).toHaveLength(1);
  await step(() => copyButton().props.onClick());
  expect(writeText).toHaveBeenCalledWith(text);
  expect(ipc.termWrite).not.toHaveBeenCalled();
  expect(toasts()).toContain("Скопировано");
});

it("Ctrl+Shift+C copies and is not sent to the session, Ctrl+C is", async () => {
  setPlatform("Linux x86_64");
  await start();
  await select(text);
  const copy = keyEvent({ ctrlKey: true, shiftKey: true });
  let pass;
  await step(() => { pass = term.key(copy); });
  expect(pass).toBe(false);
  expect(writeText).toHaveBeenCalledWith(text);
  expect(ipc.termWrite).not.toHaveBeenCalled();
  const plain = keyEvent({ ctrlKey: true });
  expect(term.key(plain)).toBe(true);
  expect(plain.preventDefault).not.toHaveBeenCalled();
  expect(term.key(keyEvent({ code: "KeyB", key: "b", ctrlKey: true }))).toBe(true);
  expect(writeText).toHaveBeenCalledTimes(1);
});

it("Cmd+C copies on macOS and works with a Russian layout", async () => {
  setPlatform("MacIntel");
  await start();
  await select(text);
  let pass;
  await step(() => { pass = term.key(keyEvent({ metaKey: true, key: "с" })); });
  expect(pass).toBe(false);
  expect(writeText).toHaveBeenCalledWith(text);
});

it("Windows gets CRLF line breaks", async () => {
  setPlatform("Win32");
  await start();
  await select("a\n  b");
  await step(() => copyButton().props.onClick());
  expect(writeText).toHaveBeenCalledWith("a\r\n  b");
});

it("context menu copies, selects all and is left to tmux when it tracks the mouse", async () => {
  setPlatform("Linux x86_64");
  await start();
  await select(text);
  const wrap = by("term-wrap")[0];
  const ev = (over = {}) => ({ preventDefault: vi.fn(), shiftKey: false, altKey: false, clientX: 5, clientY: 6, ...over });
  term.tracking = "any";
  const toTmux = ev();
  await step(() => wrap.props.onContextMenu(toTmux));
  expect(toTmux.preventDefault).not.toHaveBeenCalled();
  expect(by("ctx-menu")).toHaveLength(0);
  const forced = ev({ shiftKey: true });
  await step(() => wrap.props.onContextMenu(forced));
  expect(forced.preventDefault).toHaveBeenCalled();
  expect(by("ctx-menu")).toHaveLength(1);
  await step(() => by("ctx-menu")[0].findAllByProps({ className: "ctx-item" })[1].props.onClick());
  expect(term.inst.selectAll).toHaveBeenCalled();
  term.tracking = "none";
  await step(() => wrap.props.onContextMenu(ev()));
  await step(() => by("ctx-menu")[0].findAllByProps({ className: "ctx-item" })[0].props.onClick());
  expect(writeText).toHaveBeenCalledWith(text);
  expect(ipc.termWrite).not.toHaveBeenCalled();
});

it("OSC 52 is ignored by default and copies when enabled", async () => {
  setPlatform("Linux x86_64");
  const payload = "c;" + Buffer.from("из tmux").toString("base64");
  await start();
  expect(term.osc(payload)).toBe(true);
  expect(writeText).not.toHaveBeenCalled();
  await step(() => ui.unmount());
  ui = null;
  await start({ osc52: true });
  await step(() => { term.osc(payload); });
  expect(writeText).toHaveBeenCalledWith("из tmux");
  await step(() => { term.osc("c;?"); });
  expect(writeText).toHaveBeenCalledTimes(1);
});

it("OSC 52 writes at most once a second and toasts at most once in three seconds", async () => {
  setPlatform("Linux x86_64");
  let now = 10000;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
  await start({ osc52: true });
  const send = (txt) => step(() => { term.osc("c;" + Buffer.from(txt).toString("base64")); });
  await send("1");
  await send("2");
  expect(writeText).toHaveBeenCalledTimes(1);
  now += 1000;
  await send("3");
  expect(writeText).toHaveBeenCalledTimes(2);
  expect(toasts()).toEqual(["Скопировано"]);
  spy.mockRestore();
});

it("OSC 52 without a user gesture gives one clipboard toast, not a stream", async () => {
  setPlatform("Linux x86_64");
  let now = 50000;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
  await start({ osc52: true });
  writeText.mockRejectedValue(new Error("NotAllowed"));
  doc.createElement = () => ({ style: {}, select() {}, remove() {} });
  doc.body = { appendChild() {} };
  doc.execCommand = () => false;
  const send = (txt) =>
    step(async () => {
      term.osc("c;" + Buffer.from(txt).toString("base64"));
      await new Promise((r) => setTimeout(r, 0));
    });
  for (let i = 0; i < 3; i++) {
    await send("x" + i);
    now += 1000;
  }
  expect(toasts()).toEqual(["Буфер обмена недоступен без действия пользователя"]);
  now += 3000;
  await send("y");
  expect(toasts()).toHaveLength(2);
  writeText.mockImplementation(async () => {});
  spy.mockRestore();
});

it("context menu closes on Esc and stays inside the window", async () => {
  setPlatform("Linux x86_64");
  await start();
  const wrap = by("term-wrap")[0];
  term.focused = 0;
  await step(() => wrap.props.onContextMenu({ preventDefault() {}, shiftKey: false, altKey: false, clientX: 990, clientY: 690 }));
  const style = by("ctx-menu")[0].props.style;
  expect(style.left).toBeLessThanOrEqual(1000 - 150);
  expect(style.top).toBeLessThanOrEqual(700 - 100);
  const e = { key: "Escape", preventDefault: vi.fn() };
  await step(() => winKeys.forEach((fn) => fn(e)));
  expect(by("ctx-menu")).toHaveLength(0);
  expect(term.focused).toBeGreaterThan(0);
});
