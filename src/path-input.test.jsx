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
const dirs = {
  "/": ["var", "etc"],
  "/var": ["log", "lib"],
  "/var/log": ["nginx"],
  "/var/lib": [],
  "/etc": [],
};
const remoteList = vi.fn(async (s, p) => {
  if (!(p in dirs)) throw Error("No such file");
  return dirs[p].map((n) => entry(n, "dir")).concat(entry("r.txt"));
});
const localDirs = {
  "/home": ["my docs", "docs"],
  "/home/my docs": ["Отчёты"],
  "/home/my docs/Отчёты": [],
  "/home/docs": [],
};
async function start() {
  Object.assign(ipc, {
    loadConfig: async () => ({ servers: [a, b] }),
    saveConfig: noop,
    connLogSetEnabled: noop,
    vaultStatus: async () => ({ exists: false, unlocked: false }),
    poll: async () => ({ out: sample, ms: 8 }),
    disconnect: vi.fn(noop),
    termOpen: vi.fn(noop),
    termAttach: vi.fn(async () => null),
    termClose: vi.fn(noop),
    homeDir: async () => "/home",
    localList: vi.fn(async (p) => {
      if (!(p in localDirs)) throw Error("denied");
      return localDirs[p].map((n) => entry(n, "dir")).concat(entry("l.txt"));
    }),
    sftpList: remoteList,
    sftpUpload: vi.fn(noop),
    sftpDownload: vi.fn(noop),
  });
  remoteList.mockClear();
  const { default: App } = await import("./App");
  await step(() => {
    ui = create(<App />);
  });
}
afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
});
const paths = () => by("pane-path").map((n) => n.children.join(""));
const open = async (id, mode) => {
  const { Sidebar } = await import("./components/Sidebar");
  await step(() => ui.root.findByType(Sidebar).props.onOpenTab(id, mode));
};
const rowOf = (side, name) =>
  by("pane")
    [side].findAllByProps({ className: "frow" })
    .find(
      (r) =>
        r.findByProps({ className: "fname" }).findAllByType("span").at(-1).children.join("") === name,
    );
const fields = () => ui.root.findAll((n) => n.type === "input" && n.props["aria-label"] === "Адрес");
const errors = () => ui.root.findAll((n) => n.props.role === "alert").map((n) => n.children.join(""));
const startEdit = (side) =>
  step(() => by("pane")[side].findByProps({ className: "pane-path" }).props.onClick());
const type = (value) => step(() => fields()[0].props.onChange({ target: { value } }));
const submit = () => step(() => fields()[0].props.onKeyDown({ key: "Enter" }));
const escape = () => step(() => fields()[0].props.onKeyDown({ key: "Escape" }));
const goTo = async (side, value) => {
  await startEdit(side);
  await type(value);
  await submit();
};
const upload = () =>
  step(() => ui.root.findAll((n) => typeof n.props.className === "string" && n.props.className.startsWith("btn-ghost"))[0].props.onClick());
const settle = () => step(() => new Promise((r) => setTimeout(r, 0)));

it("remote: absolute path, then relative ../lib", async () => {
  await start();
  await open(a.id, "files");
  await goTo(1, "/var/log");
  expect(paths()).toEqual(["/home", "/var/log"]);
  expect(fields()).toHaveLength(0);
  await goTo(1, "../lib");
  expect(paths()[1]).toBe("/var/lib");
  await goTo(1, "/var/");
  expect(paths()[1]).toBe("/var");
});

it("local: spaces, cyrillic and the other pane stays put", async () => {
  await start();
  await open(a.id, "files");
  await goTo(1, "/var");
  await step(() => rowOf(1, "r.txt").props.onClick());
  await goTo(0, "/home/my docs/Отчёты/");
  expect(paths()).toEqual(["/home/my docs/Отчёты", "/var"]);
  expect(ui.root.findAll((n) => n.props.className === "frow selected")).toHaveLength(1);
  await goTo(0, "..");
  expect(paths()[0]).toBe("/home/my docs");
});

it("typed .. at root keeps the root and closes the field", async () => {
  await start();
  await open(a.id, "files");
  await goTo(1, "..");
  expect(paths()[1]).toBe("/");
  expect(fields()).toHaveLength(0);
});

it("escape cancels and shows the current address", async () => {
  await start();
  await open(a.id, "files");
  await goTo(1, "/var");
  const calls = remoteList.mock.calls.length;
  await startEdit(1);
  expect(fields()[0].props.value).toBe("/var");
  await type("/etc");
  await escape();
  expect(fields()).toHaveLength(0);
  expect(paths()[1]).toBe("/var");
  expect(remoteList.mock.calls.length).toBe(calls);
});

it("error stays at the field, list and transfer folder are kept", async () => {
  await start();
  await open(a.id, "files");
  await goTo(1, "/var");
  await step(() => rowOf(0, "l.txt").props.onClick());
  await goTo(1, "/missing dir");
  expect(errors()).toHaveLength(1);
  expect(errors()[0]).toContain("No such file");
  expect(fields()[0].props.value).toBe("/missing dir");
  expect(rowOf(1, "r.txt")).toBeDefined();
  await upload();
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  await escape();
  expect(paths()[1]).toBe("/var");
  await upload();
  await settle();
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
  expect(ipc.sftpUpload.mock.calls[0][2]).toBe("/var/l.txt");
});

it("a file instead of a folder is an error", async () => {
  await start();
  await open(a.id, "files");
  ipc.localList.mockImplementation(async (p) => {
    if (p === "/home/l.txt") throw Error("Not a directory");
    return localDirs[p].map((n) => entry(n, "dir"));
  });
  await goTo(0, "/home/l.txt");
  expect(errors()[0]).toContain("Not a directory");
  await escape();
  expect(paths()[0]).toBe("/home");
});

it("only the latest of two quick navigations wins", async () => {
  await start();
  await open(a.id, "files");
  let slow;
  ipc.sftpList = async (s, p) => (p === "/var" ? new Promise((r) => (slow = r)) : remoteList(s, p));
  await startEdit(1);
  await type("/var");
  await submit();
  await type("/etc");
  await submit();
  expect(paths()[1]).toBe("/etc");
  await step(() => slow([entry("late.txt")]));
  expect(paths()[1]).toBe("/etc");
  expect(rowOf(1, "late.txt")).toBeUndefined();
  expect(fields()).toHaveLength(0);
});

it("address survives a tab switch", async () => {
  await start();
  await open(a.id, "files");
  await goTo(1, "/var/log");
  await goTo(0, "/home/docs");
  await open(a.id, "terminal");
  await open(a.id, "files");
  expect(paths()).toEqual(["/home/docs", "/var/log"]);
});

it("transfers are blocked while the field is open", async () => {
  await start();
  await open(a.id, "files");
  await step(() => rowOf(0, "l.txt").props.onClick());
  await startEdit(1);
  await upload();
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  await escape();
  await upload();
  await settle();
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
});

it("Ctrl+L opens the last active pane, Cmd+L too, plain L does not", async () => {
  await start();
  await open(a.id, "files");
  const plain = await pressKey({ key: "l", code: "KeyL" });
  expect(plain.preventDefault).not.toHaveBeenCalled();
  expect(fields()).toHaveLength(0);
  const e = await pressKey({ ctrlKey: true, key: "l", code: "KeyL" });
  expect(fields()).toHaveLength(1);
  expect(fields()[0].props.value).toBe("/home");
  await escape();
  await step(() => by("pane")[1].props.onMouseDown());
  await pressKey({ metaKey: true, key: "l", code: "KeyL" });
  expect(fields()[0].props.value).toBe("/");
  await escape();
  await pressKey({ ctrlKey: true, code: "KeyL", key: "д" });
  expect(fields()).toHaveLength(1);
  expect(e.preventDefault).toHaveBeenCalled();
});

it("Ctrl+L is not intercepted in the terminal", async () => {
  await start();
  await open(a.id, "terminal");
  expect(keys.size).toBe(1);
  await pressKey({ ctrlKey: true, key: "l", code: "KeyL" });
  expect(fields()).toHaveLength(0);
});

const crumbs = () => ui.root.findAll((n) => typeof n.props.className === "string" && n.props.className.startsWith("crumb ") || n.props.className === "crumb").map((n) => n.children.join(""));
const pencil = () => ui.root.findAll((n) => n.props.title === "Ввести адрес" && typeof n.props.onClick === "function")[0];
const nav = (label) => ui.root.findAll((n) => typeof n.props.className === "string" && n.props.className.startsWith("nav-btn") && n.children.join("") === label)[0];

it("explorer: pencil, history and access error", async () => {
  await start();
  await open(a.id, "explorer");
  expect(crumbs().length).toBeGreaterThan(0);
  await step(() => pencil().props.onClick());
  await type("/var/log");
  await submit();
  expect(fields()).toHaveLength(0);
  expect(crumbs().at(-1)).toBe("log");
  await step(() => pencil().props.onClick());
  await type("../lib");
  await submit();
  expect(crumbs().at(-1)).toBe("lib");
  await step(() => nav("‹").props.onClick());
  expect(crumbs().at(-1)).toBe("log");
  await step(() => pencil().props.onClick());
  await type("/nowhere");
  await submit();
  expect(errors()[0]).toContain("No such file");
  expect(fields()[0].props.value).toBe("/nowhere");
  await escape();
  expect(crumbs().at(-1)).toBe("log");
  await open(a.id, "files");
  await open(a.id, "explorer");
  expect(crumbs().at(-1)).toBe("log");
  await step(() => nav("‹").props.onClick());
  expect(crumbs().at(-1)).toBe("/");
});

it("explorer: two quick navigations answered in reverse order", async () => {
  await start();
  await open(a.id, "explorer");
  let slow;
  ipc.sftpList = async (s, p) => (p === "/var" ? new Promise((r) => (slow = r)) : remoteList(s, p));
  await step(() => pencil().props.onClick());
  await type("/var");
  await submit();
  await type("/etc");
  await submit();
  expect(crumbs().at(-1)).toBe("etc");
  await step(() => slow([]));
  expect(crumbs().at(-1)).toBe("etc");
});
