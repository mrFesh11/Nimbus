import { it, expect, vi, afterEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
const { ipc, drag } = vi.hoisted(() => ({ ipc: {}, drag: {} }));
vi.mock("./ipc", () => ({ ipc, b64decode: (x) => x, b64encode: (x) => x }));
vi.mock("./components/UpdateBanner", () => ({ UpdateBanner: () => null }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    listen: async () => () => {},
    onDragDropEvent: async (fn) => {
      drag.fn = fn;
      return () => {};
    },
  }),
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    open() {}
    loadAddon() {}
    focus() {}
    attachCustomKeyEventHandler() {}
    onData() {
      return this;
    }
    onResize() {
      return this;
    }
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
const doc = {
  addEventListener() {},
  removeEventListener() {},
  documentElement: { style: { setProperty() {} } },
};
Object.assign(globalThis, {
  localStorage: { getItem: () => null, setItem() {} },
  window: doc,
  document: doc,
  ResizeObserver: class {
    observe() {}
    disconnect() {}
  },
  requestAnimationFrame: (fn) => fn(),
});
const a = {
  id: "a",
  host: "a.example",
  name: "A",
  user: "ops",
  auth: "key",
  port: 22,
  keyPath: "",
};
const b = { ...a, id: "b", name: "B", host: "b.example" };
const noop = async () => {};
const entry = (name, ftype = "file") => ({
  name,
  ftype,
  size: 10,
  mtime: 100,
  owner: "user",
  perms: "rw",
});
const sample =
  "@MEM@\nMem: 1000 100 0\n@DISK@\n/dev/x 1000 100 900 10% /\n@LOAD@\n9 0.5 0.5\n@UP@\n100 1\n@OS@\nX\n2\n@NET@\n1000";
let ui;
const by = (className) => ui.root.findAllByProps({ className });
const step = async (fn) =>
  act(async () => {
    await fn();
  });
const keys = new Set();
doc.addEventListener = (type, fn) => type === "keydown" && keys.add(fn);
doc.removeEventListener = (type, fn) => keys.delete(fn);
const pressKey = async (init) => {
  const e = { preventDefault: vi.fn(), ...init };
  await step(() => keys.forEach((fn) => fn(e)));
  return e;
};
const noopAsync = async () => {};
const dirs = { "/": ["var", "etc"], "/var": [], "/etc": [], "/other": [] };
const remoteList = vi.fn(async (s, p) => {
  if (!(p in dirs)) throw Error("No such file");
  return dirs[p].map((n) => entry(n, "dir")).concat(entry("r.txt"));
});
const localDirs = { "/home": ["docs"], "/home/docs": [] };
const localList = vi.fn(async (p) => {
  if (!(p in localDirs)) throw Error("denied");
  return localDirs[p].map((n) => entry(n, "dir")).concat(entry("l.txt"));
});
const defer = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
function setup(over = {}) {
  Object.assign(ipc, {
    loadConfig: async () => ({ servers: [a, b] }),
    saveConfig: noopAsync,
    connLogSetEnabled: noopAsync,
    vaultStatus: async () => ({ exists: false, unlocked: false }),
    poll: async () => ({ out: sample, ms: 8 }),
    disconnect: vi.fn(noopAsync),
    termOpen: vi.fn(noopAsync),
    termAttach: vi.fn(async () => null),
    termClose: vi.fn(noopAsync),
    homeDir: async () => "/home",
    localList,
    sftpList: remoteList,
    sftpUpload: vi.fn(noopAsync),
    sftpDownload: vi.fn(noopAsync),
    ...over,
  });
}
async function start(over) {
  setup(over);
  const { default: App } = await import("./App");
  await step(() => {
    ui = create(<App />);
  });
}
afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
  doc.activeElement = undefined;
  doc.querySelector = undefined;
  vi.clearAllMocks();
});
const open = async (id, mode) => {
  const { Sidebar } = await import("./components/Sidebar");
  await step(() => ui.root.findByType(Sidebar).props.onOpenTab(id, mode));
};
const paths = () => by("pane-path").map((n) => n.children.join(""));
const fields = () => ui.root.findAll((n) => n.type === "input" && n.props["aria-label"] === "Адрес");
const errors = () => ui.root.findAll((n) => n.props.role === "alert").map((n) => n.children.join(""));
const startEdit = (side) => step(() => by("pane")[side].findByProps({ className: "pane-path" }).props.onClick());
const type = (value) => step(() => fields()[0].props.onChange({ target: { value } }));
const submit = () => step(() => fields()[0].props.onKeyDown({ key: "Enter" }));
const escape = () => step(() => fields()[0].props.onKeyDown({ key: "Escape" }));
const textNode = (label) =>
  ui.root.findAll((n) => typeof n.props.onClick === "function" && n.children.includes(label))[0];
const rowOf = (side, name) =>
  by("pane")
    [side].findAllByProps({ className: "frow" })
    .find((r) => r.findByProps({ className: "fname" }).findAllByType("span").at(-1).children.join("") === name);
const pencil = () => ui.root.findAll((n) => n.props.title === "Ввести адрес" && typeof n.props.onClick === "function")[0];
const crumbLast = () => ui.root.findAll((n) => n.props.className === "crumb last").map((n) => n.children.join(""));
const toasts = () =>
  ui.root.findAll((n) => typeof n.props.className === "string" && n.props.className.startsWith("toast-item")).map((n) => n.children.join(""));
const drop = (paths) => step(() => drag.fn({ payload: { type: "drop", paths } }));

it("explorer: uploads are blocked while the address is edited", async () => {
  await start();
  await open(a.id, "explorer");
  await step(() => pencil().props.onClick());
  await drop(["/home/l.txt"]);
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  expect(toasts()).toContain("Завершите ввод адреса");
  await escape();
  await drop(["/home/l.txt"]);
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
});

it("explorer: a late typed answer does not override a later navigation", async () => {
  await start();
  await open(a.id, "explorer");
  const slow = defer();
  ipc.sftpList = async (s, p) => (p === "/var" ? slow.promise : remoteList(s, p));
  await step(() => pencil().props.onClick());
  await type("/var");
  await submit();
  const pin = ui.root.findAll((n) => n.props.className === "pin" && n.findAllByType("span").some((x) => x.children.join("") === "/etc"))[0];
  ipc.sftpList = remoteList;
  await step(() => pin.props.onClick());
  await step(() => slow.resolve([]));
  expect(by("pin active")).toHaveLength(1);
  expect(by("pin active")[0].findAllByType("span").some((x) => x.children.join("") === "/etc")).toBe(true);
  expect(errors()).toEqual(["Переход отменён"]);
  expect(fields()[0].props.value).toBe("/var");
});

it("explorer shares the busy registry with SFTP", async () => {
  const { Explorer } = await import("./components/Explorer");
  const { BusyPaths } = await import("./busyPaths");
  setup();
  const busy = new BusyPaths(false);
  busy.claim("remote", a.id, "/l.txt");
  const toast = vi.fn();
  let tree;
  await step(() => {
    tree = create(<Explorer server={a} toast={toast} busy={busy} />);
  });
  await step(() => drag.fn({ payload: { type: "drop", paths: ["/home/l.txt"] } }));
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledWith("Эта передача уже выполняется", true);
  await step(() => tree.unmount());
});

it("explorer does not write memory after unmount", async () => {
  const { Explorer } = await import("./components/Explorer");
  const { PaneMemory } = await import("./paneMemory");
  const { connKey } = await import("./pollState");
  const slow = defer();
  setup({ sftpList: () => slow.promise });
  const memory = new PaneMemory();
  let tree;
  await step(() => {
    tree = create(<Explorer server={a} toast={() => {}} memory={memory} tabId="t1" />);
  });
  await step(() => tree.unmount());
  await step(() => slow.resolve([]));
  expect(memory.read("t1", connKey(a)).explorer).toBeNull();
});

it("Ctrl+L needs the physical L key and a free focus", async () => {
  await start();
  await open(a.id, "files");
  await pressKey({ ctrlKey: true, key: "l" });
  expect(fields()).toHaveLength(0);
  doc.activeElement = { tagName: "INPUT" };
  await pressKey({ ctrlKey: true, code: "KeyL", key: "l" });
  expect(fields()).toHaveLength(0);
  doc.activeElement = { tagName: "DIV", isContentEditable: true };
  await pressKey({ ctrlKey: true, code: "KeyL", key: "l" });
  expect(fields()).toHaveLength(0);
  doc.activeElement = { tagName: "DIV" };
  doc.querySelector = () => ({});
  await pressKey({ ctrlKey: true, code: "KeyL", key: "l" });
  expect(fields()).toHaveLength(0);
  doc.querySelector = () => null;
  await pressKey({ ctrlKey: true, code: "KeyL", key: "l" });
  expect(fields()).toHaveLength(1);
});

it("keyboard focus selects the pane for Ctrl+L", async () => {
  await start();
  await open(a.id, "files");
  await step(() => by("pane")[1].props.onFocus());
  await pressKey({ ctrlKey: true, code: "KeyL", key: "l" });
  expect(fields()[0].props.value).toBe("/");
});

it("typed relative path without a known folder and remote ~ are errors", async () => {
  await start({ homeDir: async () => { throw Error("no home"); } });
  await open(a.id, "files");
  await startEdit(1);
  await type("~");
  await submit();
  expect(errors()).toEqual(["~ не поддерживается на сервере"]);
  await escape();
  await startEdit(0);
  await type("docs");
  await submit();
  expect(errors()).toEqual(["Нужен абсолютный путь: текущая папка не определена"]);
});

it("homeDir failure is shown in the pane with a working retry", async () => {
  let fail = true;
  await start({ homeDir: async () => { if (fail) throw Error("no home"); return "/home"; } });
  await open(a.id, "files");
  expect(ui.root.findAll((n) => n.children.includes("no home") || String(n.children[0] ?? "").includes("no home")).length).toBeGreaterThan(0);
  expect(textNode("Повторить")).toBeDefined();
  fail = false;
  await step(() => textNode("Повторить").props.onClick());
  expect(paths()[0]).toBe("/home");
  expect(textNode("Повторить")).toBeUndefined();
});

it("a relative folder from homeDir is not remembered", async () => {
  let home = "relative";
  await start({ homeDir: async () => home, localList: async () => [entry("l.txt")] });
  await open(a.id, "files");
  await open(a.id, "terminal");
  home = "/home";
  await open(a.id, "files");
  expect(paths()[0]).toBe("/home");
});

it("homeDir answering after unmount does nothing", async () => {
  const slow = defer();
  await start({ homeDir: () => slow.promise });
  await open(a.id, "files");
  await open(a.id, "terminal");
  localList.mockClear();
  await step(() => slow.resolve("/home"));
  expect(localList).not.toHaveBeenCalled();
});

it("Esc in the field does not cancel the initial load, blur without edits just closes", async () => {
  const slow = defer();
  await start({ sftpList: () => slow.promise });
  await open(a.id, "files");
  await startEdit(1);
  await escape();
  expect(fields()).toHaveLength(0);
  await step(() => slow.resolve([entry("late.txt")]));
  expect(paths()[1]).toBe("/");
  expect(rowOf(1, "late.txt")).toBeDefined();
  expect(textNode("Повторить")).toBeUndefined();
  await startEdit(1);
  await step(() => fields()[0].props.onBlur());
  expect(fields()).toHaveLength(0);
});

it("cancelling a typed move on a pane that never loaded leaves a retry", async () => {
  const slow = defer();
  await start({ sftpList: () => slow.promise });
  await open(a.id, "files");
  await startEdit(1);
  await type("/var");
  await submit();
  await escape();
  expect(textNode("Повторить")).toBeDefined();
  expect(ui.root.findAll((n) => n.children.includes("Переход отменён")).length).toBeGreaterThan(0);
  ipc.sftpList = remoteList;
  await step(() => textNode("Повторить").props.onClick());
  expect(rowOf(1, "var/")).toBeDefined();
});

it("a typed move overridden by a click keeps the field and says so", async () => {
  await start();
  await open(a.id, "files");
  const slow = defer();
  ipc.sftpList = async (s, p) => (p === "/other" ? slow.promise : remoteList(s, p));
  await startEdit(1);
  await type("/other");
  await submit();
  await step(() => rowOf(1, "etc/").props.onDoubleClick());
  await step(() => slow.resolve([]));
  expect(fields()).toHaveLength(1);
  expect(fields()[0].props.value).toBe("/other");
  expect(errors()).toEqual(["Переход отменён"]);
});

it("typed error then Esc on a pane that never loaded: a late first answer is accepted", async () => {
  const slow = defer();
  await start({ sftpList: (s, p) => (p === "/" ? slow.promise : remoteList(s, p)) });
  await open(a.id, "files");
  await startEdit(1);
  await type("/nope");
  await submit();
  expect(errors()).toEqual(["Error: No such file"]);
  await escape();
  expect(fields()).toHaveLength(0);
  expect(textNode("Повторить")).toBeDefined();
  await step(() => slow.resolve([entry("late.txt")]));
  expect(textNode("Повторить")).toBeUndefined();
  expect(paths()[1]).toBe("/");
  expect(rowOf(1, "late.txt")).toBeDefined();
});

it("typed error then Esc on a pane that never loaded: without an answer there is a retry", async () => {
  const slow = defer();
  await start({ sftpList: (s, p) => (p === "/" ? slow.promise : remoteList(s, p)) });
  await open(a.id, "files");
  await startEdit(1);
  await type("/nope");
  await submit();
  await escape();
  expect(ui.root.findAll((n) => n.children.includes("Переход отменён")).length).toBeGreaterThan(0);
  ipc.sftpList = remoteList;
  await step(() => textNode("Повторить").props.onClick());
  expect(textNode("Повторить")).toBeUndefined();
  expect(rowOf(1, "var/")).toBeDefined();
});

it("typed error then Esc after the first answer already arrived shows it", async () => {
  const slow = defer();
  await start({ sftpList: (s, p) => (p === "/" ? slow.promise : remoteList(s, p)) });
  await open(a.id, "files");
  await startEdit(1);
  await type("/nope");
  await submit();
  await step(() => slow.resolve([entry("early.txt")]));
  await escape();
  expect(textNode("Повторить")).toBeUndefined();
  expect(rowOf(1, "early.txt")).toBeDefined();
});
