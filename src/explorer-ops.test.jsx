import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
const { ipc } = vi.hoisted(() => ({ ipc: {} }));
vi.mock("./ipc", () => ({ ipc, b64decode: (x) => x, b64encode: (x) => x }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ listen: async () => () => {}, onDragDropEvent: async () => () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
const doc = { addEventListener() {}, removeEventListener() {}, documentElement: { style: { setProperty() {} } } };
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
const server = { id: "a", host: "a.example", name: "A", user: "ops", auth: "key", port: 22, keyPath: "" };
const entry = (name, ftype = "file") => ({ name, ftype, size: 10, mtime: 100, owner: "root", perms: "-rw-r--r--", hidden: name.startsWith(".") });
let ui;
let fsys;
const step = (fn) => act(async () => void (await fn()));
const trow = (name) => ui.root.findAll((n) => typeof n.props.className === "string" && n.props.className.startsWith("ex-trow")).find((r) => r.findAllByType("span").some((s) => s.children.join("") === name));
const item = (label) => ui.root.findAll((n) => n.props.className === "ctx-item" && n.findAllByType("span").some((s) => s.children.join("") === label))[0];
const dialogInput = () => ui.root.findAll((n) => n.type === "input" && n.props.className === "mono")[0];
const btn = (label) => ui.root.findAll((n) => typeof n.props.onClick === "function" && n.children.some((c) => typeof c === "string" && c.startsWith(label)))[0];

beforeEach(() => {
  fsys = { "/": [entry("a.conf"), entry("b.conf"), entry("sub", "dir")], "/sub": [entry("a.conf")] };
  Object.assign(ipc, {
    sftpList: async (_s, p) => fsys[p].map((e) => ({ ...e })),
    sftpMove: vi.fn(async () => {}),
    sftpMakeDir: vi.fn(async () => {}),
    sftpCreateFile: vi.fn(async () => ({ direct: false, warning: null })),
    sftpRename: vi.fn(async () => {}),
    sftpMkdir: vi.fn(async () => {}),
    sftpPreview: vi.fn(async () => ({ text: null, size: 0 })),
    sftpReadText: vi.fn(async () => "x"),
  });
});
afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
});
async function mount() {
  const { Explorer } = await import("./components/Explorer");
  await step(() => {
    ui = create(<Explorer server={server} toast={() => {}} />);
  });
}
const rename = async (name, to) => {
  await step(() => trow(name).props.onContextMenu({ preventDefault() {}, clientX: 1, clientY: 1 }));
  await step(() => item("Переименовать").props.onClick());
  await step(() => dialogInput().props.onChange({ target: { value: to } }));
  await step(() => dialogInput().props.onKeyDown({ key: "Enter" }));
};

it("rename goes through the exclusive move and never uses the old rename", async () => {
  await mount();
  await rename("a.conf", "c.conf");
  expect(ipc.sftpMove).toHaveBeenCalledWith(server, "/", "a.conf", "/", "c.conf");
  expect(ipc.sftpRename).not.toHaveBeenCalled();
});

it("rename onto an existing name asks for another name", async () => {
  await mount();
  await rename("a.conf", "b.conf");
  expect(ipc.sftpMove).not.toHaveBeenCalled();
  expect(btn("Заменить")).toBeUndefined();
  await step(() => btn("Сохранить под другим именем").props.onClick());
  expect(ipc.sftpMove).toHaveBeenCalledWith(server, "/", "a.conf", "/", "b (1).conf");
});

it("new folder uses the exclusive create", async () => {
  await mount();
  await step(() => ui.root.find((n) => n.props.title === "Новая папка" && typeof n.props.onClick === "function").props.onClick());
  await step(() => dialogInput().props.onChange({ target: { value: "sub" } }));
  await step(() => dialogInput().props.onKeyDown({ key: "Enter" }));
  expect(ipc.sftpMakeDir).not.toHaveBeenCalled();
  expect(ipc.sftpMkdir).not.toHaveBeenCalled();
  await step(() => btn("Отмена").props.onClick());
});

it("bulk move checks names in the target folder", async () => {
  await mount();
  await step(() => trow("a.conf").props.onClick());
  const check = trow("b.conf").find((n) => typeof n.props.className === "string" && n.props.className.startsWith("check"));
  await step(() => check.parent.props.onClick({ stopPropagation() {} }));
  await step(() => btn("→ Переместить").props.onClick());
  await step(() => dialogInput().props.onChange({ target: { value: "/sub" } }));
  await step(() => dialogInput().props.onKeyDown({ key: "Enter" }));
  expect(ipc.sftpMove).not.toHaveBeenCalled();
  await step(() => btn("Сохранить под другим именем").props.onClick());
  expect(ipc.sftpMove.mock.calls.map((c) => c.slice(1))).toEqual([
    ["/", "a.conf", "/sub", "a (1).conf"],
    ["/", "b.conf", "/sub", "b.conf"],
  ]);
  expect(ipc.sftpRename).not.toHaveBeenCalled();
});
