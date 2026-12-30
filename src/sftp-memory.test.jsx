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
    localList: async (p) => (p === "/home" ? [entry("docs", "dir"), entry("local.txt")] : p === "/home/docs" ? [entry("a.txt")] : []),
    sftpList: remoteList,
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
const enter = (side, name) => step(() => rowOf(side, name).props.onDoubleClick());
const upButtons = () =>
  ui.root.findAll((n) => n.props.title === "На уровень вверх" && typeof n.props.onClick === "function");
const up = (side) => step(() => upButtons()[side].props.onClick());
const press = (index) => step(() => by("btn-ghost")[index].props.onClick());
const text = (label) =>
  ui.root.findAll((n) => typeof n.props.onClick === "function" && n.children.includes(label))[0];

it("up button changes one pane and survives a tab switch", async () => {
  await start();
  await open(a.id, "files");
  await enter(0, "docs/");
  await enter(1, "var/");
  await enter(1, "log/");
  await up(1);
  expect(paths()).toEqual(["/home/docs", "/var"]);
  await open(a.id, "terminal");
  await open(a.id, "files");
  expect(paths()).toEqual(["/home/docs", "/var"]);
  await up(0);
  expect(paths()).toEqual(["/home", "/var"]);
});

it("double click on .. and the up button use the same parent", async () => {
  await start();
  await open(a.id, "files");
  await enter(1, "var/");
  await enter(1, "log/");
  await enter(1, "..");
  expect(paths()[1]).toBe("/var");
  await up(1);
  expect(paths()[1]).toBe("/");
});

it("root has no .. row, disabled up button and nothing to select", async () => {
  await start();
  await open(a.id, "files");
  expect(rowOf(1, "..")).toBeUndefined();
  expect(upButtons()[1].props.className).toContain("disabled");
  await up(1);
  expect(paths()[1]).toBe("/");
  await enter(1, "var/");
  expect(rowOf(1, "..")).toBeDefined();
  await step(() => rowOf(1, "..").props.onClick());
  expect(by("frow").filter((r) => r.props.className.includes("selected"))).toHaveLength(0);
});

it("keeps folders per server", async () => {
  await start();
  await open(a.id, "files");
  await enter(1, "var/");
  await open(b.id, "files");
  expect(paths()).toEqual(["/home", "/"]);
  await enter(1, "etc/");
  await open(a.id, "files");
  expect(paths()[1]).toBe("/var");
  await open(b.id, "files");
  expect(paths()[1]).toBe("/etc");
});

it("unavailable remembered folder keeps the other pane and blocks transfers", async () => {
  await start();
  await open(a.id, "files");
  await enter(0, "docs/");
  await enter(1, "var/");
  await enter(1, "log/");
  await open(a.id, "terminal");
  const before = ipc.sftpUpload.mock.calls.length;
  ipc.sftpList = async (s, p) => {
    if (p === "/var/log") throw Error("permission denied");
    return remoteList(s, p);
  };
  await open(a.id, "files");
  expect(paths()).toEqual(["/home/docs", "/var/log"]);
  expect(text("Повторить")).toBeDefined();
  expect(text("На уровень вверх")).toBeDefined();
  await step(() => rowOf(0, "a.txt").props.onClick());
  await press(0);
  expect(ipc.sftpUpload.mock.calls.length).toBe(before);
  ipc.sftpList = remoteList;
  await step(() => text("Повторить").props.onClick());
  expect(text("Повторить")).toBeUndefined();
  expect(paths()).toEqual(["/home/docs", "/var/log"]);
  expect(rowOf(1, "nginx/")).toBeDefined();
});

it("up from an unavailable folder opens the parent", async () => {
  await start();
  await open(a.id, "files");
  await enter(1, "var/");
  await enter(1, "log/");
  await open(a.id, "terminal");
  ipc.sftpList = async (s, p) => {
    if (p === "/var/log") throw Error("permission denied");
    return remoteList(s, p);
  };
  await open(a.id, "files");
  await step(() => text("На уровень вверх").props.onClick());
  expect(paths()[1]).toBe("/var");
  expect(rowOf(1, "log/")).toBeDefined();
  expect(text("Повторить")).toBeUndefined();
});

const edit = async (field, value) => {
  await step(() => by("srv-edit")[0].props.onClick({ stopPropagation() {} }));
  await step(() => ui.root.findByProps({ placeholder: field }).props.onChange({ target: { value } }));
  await step(() => ui.root.findAll((n) => n.children.includes("Сохранить"))[0].props.onClick());
};

it("rename keeps folders, host change resets them", async () => {
  await start();
  await open(a.id, "files");
  await enter(1, "var/");
  await edit("prod-web-01", "A renamed");
  expect(paths()[1]).toBe("/var");
  await edit("10.0.1.14", "new.example");
  await step(() => ui.root.findAll((n) => n.children.includes("Закрыть и сохранить"))[0].props.onClick());
  expect(paths()).toEqual(["/home", "/"]);
});

it("closing the tab forgets the folders", async () => {
  await start();
  await open(a.id, "files");
  await enter(1, "var/");
  const { TabBar } = await import("./components/TabBar");
  const { tabs } = ui.root.findByType(TabBar).props;
  await step(() => ui.root.findByType(TabBar).props.onClose(tabs[0].id));
  await open(a.id, "files");
  expect(paths()).toEqual(["/home", "/"]);
});

it("walks up Windows paths", async () => {
  await start();
  ipc.homeDir = async () => "C:\\Users\\Roman\\Downloads";
  ipc.localList = async () => [entry("x.txt")];
  await open(a.id, "files");
  expect(paths()[0]).toBe("C:\\Users\\Roman\\Downloads");
  await up(0);
  expect(paths()[0]).toBe("C:\\Users\\Roman");
  await up(0);
  await up(0);
  expect(paths()[0]).toBe("C:\\");
  expect(upButtons()[0].props.className).toContain("disabled");
  expect(rowOf(0, "..")).toBeUndefined();
});

it("explorer remembers its folder separately from SFTP panes", async () => {
  await start();
  await open(a.id, "files");
  await enter(1, "etc/");
  await open(a.id, "explorer");
  const pin = ui.root.findAll((n) => n.props.className === "pin" && n.findAllByType("span").some((s) => s.children.join("") === "/var/log"))[0];
  await step(() => pin.props.onClick());
  const last = () => ui.root.findAll((n) => n.props.className === "crumb last").map((n) => n.children.join(""));
  expect(last()).toEqual(["log"]);
  await open(a.id, "files");
  expect(paths()[1]).toBe("/etc");
  await open(a.id, "explorer");
  expect(last()).toEqual(["log"]);
  await open(a.id, "files");
  expect(paths()[1]).toBe("/etc");
});
