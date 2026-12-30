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
const dirs = {
  "/": ["var", "etc"],
  "/var": ["log", "lib"],
  "/var/log": ["nginx"],
  "/etc": [],
};
const remoteList = async (s, p) => {
  if (!(p in dirs)) throw Error("denied");
  return dirs[p].map((n) => entry(n, "dir"));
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
    localList: ipc.localList = vi.fn(async (p) => (p === "/home" ? [entry("docs", "dir"), entry("local.txt")] : p === "/home/docs" ? [entry("a.txt")] : [])),
    sftpList: ipc.sftpList = vi.fn(remoteList),
    localInspect: async (d, names) => names.map((n) => ({ name: n, path: d + "/" + n, ftype: "file", size: 1, mtime: 1, mode: 0, perms: "", owner: "", children: null, target: null, error: null })),
    localTrash: vi.fn(async (d, items) => ({ items: items.map((i) => ({ name: i.name, path: d + "/" + i.name, status: "removed", removed: 1, left: [], code: null, message: null })), removed: items.length, unknown: false, cancelled: false })),
    sftpRemove: vi.fn(async () => {}),
    sftpUpload: vi.fn(noop),
    sftpDownload: vi.fn(noop),
  });
  const { default: App } = await import("./App");
  await step(() => {
    ui = create(<App />);
  });
}
afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
});
const open = async (id, mode) => {
  const { Sidebar } = await import("./components/Sidebar");
  await step(() => ui.root.findByType(Sidebar).props.onOpenTab(id, mode));
};
const rowOf = (side, name) =>
  by("pane")
    [side].findAllByProps({ className: "frow" })
    .find((r) => r.findByProps({ className: "fname" }).findAllByType("span").at(-1).children.join("") === name);
const btnText = (label) => ui.root.findAll((n) => n.type === "button" && n.children.includes(label))[0];

it("after a delete, terminal and back keeps both folders and re-reads both lists", async () => {
  await start();
  await open(a.id, "files");
  await step(() => rowOf(0, "docs/").props.onDoubleClick());
  await step(() => rowOf(1, "var/").props.onDoubleClick());
  await step(() => rowOf(0, "a.txt").props.onClick({ preventDefault() {} }));
  const list = by("pane")[0].findByProps({ className: "pane-list" });
  await step(() => list.props.onKeyDown({ key: "Delete", target: { tagName: "DIV" }, preventDefault() {} }));
  await step(() => btnText("Переместить в корзину").props.onClick());
  expect(ipc.localTrash).toHaveBeenCalledTimes(1);
  expect(ipc.localTrash.mock.calls[0][0]).toBe("/home/docs");
  expect(ipc.sftpRemove).not.toHaveBeenCalled();
  await open(a.id, "terminal");
  const localCalls = ipc.localList.mock.calls.length;
  const remoteCalls = ipc.sftpList.mock.calls.length;
  await open(a.id, "files");
  expect(by("pane-path").map((n) => n.children.join(""))).toEqual(["/home/docs", "/var"]);
  expect(ipc.localList.mock.calls.length).toBeGreaterThan(localCalls);
  expect(ipc.sftpList.mock.calls.length).toBeGreaterThan(remoteCalls);
});
