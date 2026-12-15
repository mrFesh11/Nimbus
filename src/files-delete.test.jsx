import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
const { ipc } = vi.hoisted(() => ({ ipc: {} }));
vi.mock("./ipc", () => ({ ipc, b64decode: (x) => x, b64encode: (x) => x }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    listen: async () => () => {},
    onDragDropEvent: async () => () => {},
  }),
}));
const doc = {
  addEventListener() {},
  removeEventListener() {},
  documentElement: { style: { setProperty() {} } },
};
Object.assign(globalThis, {
  localStorage: { getItem: () => null, setItem() {} },
  window: doc,
  document: doc,
  requestAnimationFrame: (fn) => fn(),
});
const entry = (name, ftype = "file", extra = {}) => ({ name, ftype, size: 10, mtime: 100, owner: "user", perms: "-rw-r--r--", hidden: name.startsWith("."), ...extra });
let fsys;
let ui;
let toasts;
let pending;
const step = (fn) => act(async () => void (await fn()));
const pane = (i) => ui.root.findAllByProps({ className: "pane" })[i];
const rows = (i) => pane(i).findAll((n) => typeof n.props.className === "string" && n.props.className.startsWith("frow"));
const nameOf = (r) => r.findByProps({ className: "fname" }).findAllByType("span").at(-1).children.join("");
const row = (i, name) => rows(i).find((r) => nameOf(r) === name || nameOf(r) === name + "/");
const selected = (i) => rows(i).filter((r) => r.props.className.includes("selected")).map(nameOf);
const ev = (o = {}) => ({ preventDefault() {}, stopPropagation() {}, target: { tagName: "DIV" }, ...o });
const list = (i) => pane(i).findByProps({ className: "pane-list" });
const keys = (i, o) => step(() => list(i).props.onKeyDown(ev(o)));
const click = (i, name, o = {}) => step(() => row(i, name).props.onClick(ev(o)));
const del = (i, o = {}) => keys(i, { key: "Delete", ...o });
const btn = (label) => ui.root.findAll((n) => typeof n.props.onClick === "function" && n.children.some((c) => typeof c === "string" && c === label))[0];
const dlg = () => ui.root.findAllByProps({ role: "alertdialog" }).filter((n) => n.type === "div");
const dlgText = () => dlg().length ? dlg()[0].findAll((n) => typeof n.children[0] === "string").map((n) => n.children[0]).join("|") : "";
const check = (i) => dlg()[0].findAll((n) => n.type === "input" && n.props.type === "checkbox")[i];
const tick = (i) => step(() => check(i).props.onChange({ target: { checked: true } }));
const side = { L: 0, R: 1 };
const server = { id: "a", host: "a.example", name: "A", user: "ops", auth: "key", port: 22, keyPath: "" };
const other = { ...server, id: "b", host: "b.example", name: "B" };
const report = (dir, items, status = "removed", extra = {}) => ({ items: items.map((i) => ({ name: i.name, path: dir + "/" + i.name, status, removed: 1, left: [], code: null, message: null, ...extra })), removed: items.length, unknown: false, cancelled: false });

beforeEach(() => {
  toasts = [];
  pending = null;
  fsys = {
    L: { "/home": [entry("docs", "dir"), entry("same.txt"), entry("a.txt"), entry("b.txt"), entry("lnk", "link"), entry(".hid")], "/home/docs": [entry("in.txt")] },
    R: { "/": [entry("etc", "dir", { children: 3 }), entry("same.txt"), entry("y.conf"), entry("empty", "dir"), entry("rl", "link")], "/etc": [entry("p"), entry("q"), entry("r")], "/empty": [] },
  };
  const ls = (s) => async (d) => (fsys[s][d] ? fsys[s][d].map((e) => ({ ...e })) : Promise.reject("NOT_FOUND"));
  const insp = (s) => async (d, names) =>
    names.map((n) => {
      const e = fsys[s][d].find((x) => x.name === n);
      if (!e) return { name: n, path: d + "/" + n, ftype: "other", size: 0, mtime: 0, mode: 0, perms: "", owner: "", children: null, target: null, error: "NOT_FOUND" };
      return { name: n, path: d + "/" + n, ftype: e.ftype, size: 1, mtime: 1, mode: 0, perms: "", owner: "", children: e.ftype === "dir" ? (e.children ?? 0) : null, target: null, error: null };
    });
  const rm = (s) => vi.fn(async (...a) => {
    const [d, items] = s === "R" ? [a[1], a[2]] : [a[0], a[1]];
    if (pending) return pending(d, items);
    fsys[s][d] = fsys[s][d].filter((e) => !items.some((i) => i.name === e.name));
    return report(d, items);
  });
  Object.assign(ipc, {
    homeDir: async () => "/home",
    localList: ls("L"),
    sftpList: async (_s, d) => ls("R")(d),
    localInspect: vi.fn(insp("L")),
    sftpInspect: vi.fn(async (_s, d, n) => insp("R")(d, n)),
    localTrash: rm("L"),
    localRemove: rm("L"),
    sftpRemove: rm("R"),
    opCancel: vi.fn(async () => true),
  });
});

async function mount(srv = server) {
  const { FilesView } = await import("./components/FilesView");
  await step(() => {
    ui = create(<FilesView server={srv} toast={(m, e) => toasts.push([m, !!e])} />);
  });
}
afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
});
const noCalls = () => [ipc.localTrash, ipc.localRemove, ipc.sftpRemove].forEach((f) => expect(f).not.toHaveBeenCalled());

it("same names left and right: the local delete touches only the local side", async () => {
  await mount();
  await click(0, "same.txt");
  await del(0);
  expect(ipc.localInspect).toHaveBeenCalledWith("/home", ["same.txt"]);
  expect(dlgText()).toContain("/home/same.txt");
  await step(() => btn("Переместить в корзину").props.onClick());
  expect(ipc.localTrash).toHaveBeenCalledTimes(1);
  expect(ipc.localTrash.mock.calls[0].slice(0, 2)).toEqual(["/home", [{ name: "same.txt", ftype: "file", recursive: false }]]);
  expect(typeof ipc.localTrash.mock.calls[0][2]).toBe("string");
  expect(ipc.sftpRemove).not.toHaveBeenCalled();
  expect(ipc.localRemove).not.toHaveBeenCalled();
  expect(rows(0).map(nameOf)).not.toContain("same.txt");
  expect(rows(1).map(nameOf)).toContain("same.txt");
});

it("cancelling a group sends nothing", async () => {
  await mount();
  await click(0, "a.txt");
  await click(0, "b.txt", { shiftKey: true });
  await del(0);
  expect(dlgText()).toContain("2");
  await step(() => btn("Отмена").props.onClick());
  expect(dlg()).toHaveLength(0);
  noCalls();
});

it("Enter and Escape in the dialog cancel and never delete; confirm button ignores Enter", async () => {
  await mount();
  await click(0, "a.txt");
  await del(0);
  const prevent = vi.fn();
  const confirmBtn = ui.root.findAll((n) => n.type === "button" && n.children.includes("Переместить в корзину"))[0];
  confirmBtn.props.onKeyDown({ key: "Enter", preventDefault: prevent });
  expect(prevent).toHaveBeenCalled();
  expect(ui.root.findAll((n) => n.type === "button" && n.props.autoFocus)[0].children).toEqual(["Отмена"]);
  await step(() => ui.root.findByProps({ className: "overlay dlg" }).props.onKeyDown({ key: "Enter", preventDefault() {} }));
  expect(dlg()).toHaveLength(0);
  await del(0);
  await step(() => ui.root.findByProps({ className: "overlay dlg" }).props.onKeyDown({ key: "Escape", preventDefault() {} }));
  expect(dlg()).toHaveLength(0);
  noCalls();
});

it("a non-empty server folder needs the flag; the server shows the warning, host and full path", async () => {
  await mount();
  await click(1, "etc");
  await del(1);
  expect(dlgText()).toContain("A · ops@a.example");
  expect(dlgText()).toContain("/etc");
  expect(dlgText()).toContain("На сервере нет корзины");
  const confirmBtn = () => ui.root.findAll((n) => n.type === "button" && n.children.includes("Удалить безвозвратно"))[0];
  expect(confirmBtn().props.disabled).toBe(true);
  await tick(0);
  expect(confirmBtn().props.disabled).toBe(false);
  await step(() => confirmBtn().props.onClick());
  expect(ipc.sftpRemove.mock.calls[0].slice(1, 3)).toEqual(["/", [{ name: "etc", ftype: "dir", recursive: true }]]);
  expect(ipc.localTrash).not.toHaveBeenCalled();
});

it("an empty server folder and a link go out without a flag, the link as a link", async () => {
  await mount();
  await click(1, "rl");
  await click(1, "empty", { ctrlKey: true });
  await del(1);
  expect(check(0)).toBeUndefined();
  await step(() => ui.root.findAll((n) => n.type === "button" && n.children.includes("Удалить безвозвратно"))[0].props.onClick());
  const sent = ipc.sftpRemove.mock.calls[0][2];
  expect(sent).toEqual([{ name: "empty", ftype: "dir", recursive: false }, { name: "rl", ftype: "link", recursive: false }]);
});

it("the up row and the filtered-out rows never reach the call", async () => {
  await mount();
  await step(() => row(0, "docs").props.onDoubleClick());
  await keys(0, { key: "a", code: "KeyA", ctrlKey: true });
  await del(0);
  expect(ipc.localInspect).toHaveBeenLastCalledWith("/home/docs", ["in.txt"]);
  await step(() => btn("Отмена").props.onClick());
  await step(() => row(0, "..").props.onDoubleClick());
  const filter = pane(0).findAllByType("input")[0];
  await step(() => filter.props.onChange({ target: { value: "a.t" } }));
  await keys(0, { key: "a", code: "KeyA", ctrlKey: true });
  ipc.localInspect.mockClear();
  await del(0);
  expect(ipc.localInspect).toHaveBeenLastCalledWith("/home", ["a.txt"]);
});

it("nothing selected or the root alone gives no request", async () => {
  await mount();
  expect(rows(1).map(nameOf)).not.toContain("..");
  await del(1);
  await del(1, { shiftKey: true });
  expect(ipc.sftpInspect).not.toHaveBeenCalled();
  expect(dlg()).toHaveLength(0);
});

it("Delete inside the filter or address input is just text editing", async () => {
  await mount();
  await click(0, "a.txt");
  await del(0, { target: { tagName: "INPUT" } });
  await del(0, { target: { tagName: "DIV", closest: () => ({}) } });
  expect(ipc.localInspect).not.toHaveBeenCalled();
  expect(dlg()).toHaveLength(0);
});

it("a partial result lists what is left and why", async () => {
  await mount();
  await click(1, "y.conf");
  pending = (d, items) => ({
    items: [{ name: "y.conf", path: "/y.conf", status: "partial", removed: 1, left: ["/y.conf/keep"], code: "DENIED", message: "/y.conf/keep", }],
    removed: 1,
    unknown: false,
    cancelled: false,
  });
  await del(1);
  await step(() => ui.root.findAll((n) => n.type === "button" && n.children.includes("Удалить безвозвратно"))[0].props.onClick());
  expect(dlgText()).toContain("/y.conf/keep");
  expect(dlgText()).toContain("удалено частично");
  expect(toasts.at(-1)[1]).toBe(true);
  expect(toasts.at(-1)[0].startsWith("A:")).toBe(true);
});

it("an unknown result is shown with refresh and is never retried", async () => {
  await mount();
  await click(1, "y.conf");
  pending = (d, items) => ({ items: [{ name: "y.conf", path: "/y.conf", status: "unknown", removed: 0, left: [], code: "UNKNOWN", message: "" }], removed: 0, unknown: true, cancelled: false });
  await del(1);
  await step(() => ui.root.findAll((n) => n.type === "button" && n.children.includes("Удалить безвозвратно"))[0].props.onClick());
  expect(dlgText()).toContain("Результат неизвестен, обновите папку");
  expect(btn("Обновить папку")).toBeDefined();
  expect(ipc.sftpRemove).toHaveBeenCalledTimes(1);
});

it("a stale list (item gone or changed type) opens no dialog", async () => {
  await mount();
  await click(0, "a.txt");
  fsys.L["/home"] = fsys.L["/home"].filter((e) => e.name !== "a.txt");
  await del(0);
  expect(dlg()).toHaveLength(0);
  expect(toasts.some(([m]) => m.startsWith("Список устарел"))).toBe(true);
  noCalls();
});

it("changing the server while the dialog is open sends nothing", async () => {
  await mount();
  await click(1, "y.conf");
  await del(1);
  const confirmBtn = ui.root.findAll((n) => n.type === "button" && n.children.includes("Удалить безвозвратно"))[0];
  const { FilesView } = await import("./components/FilesView");
  await step(() => ui.update(<FilesView server={other} toast={() => {}} />));
  await step(() => confirmBtn.props.onClick());
  noCalls();
});

it("leaving the tab while the dialog is open sends nothing", async () => {
  await mount();
  await click(0, "a.txt");
  await del(0);
  const onClick = ui.root.findAll((n) => n.type === "button" && n.children.includes("Переместить в корзину"))[0].props.onClick;
  await step(() => ui.unmount());
  ui = null;
  await step(() => onClick());
  noCalls();
});

it("a delete in progress survives the tab switch and reports with the server name", async () => {
  await mount();
  await click(1, "y.conf");
  let release;
  pending = (d, items) => new Promise((r) => (release = () => r(report(d, items))));
  await del(1);
  await step(() => ui.root.findAll((n) => n.type === "button" && n.children.includes("Удалить безвозвратно"))[0].props.onClick());
  await step(() => ui.unmount());
  ui = null;
  await step(() => release());
  expect(toasts.at(-1)).toEqual(["A: Удалено: 1", false]);
});

it("Stop cancels the running operation by its id", async () => {
  await mount();
  await click(1, "y.conf");
  let release;
  pending = (d, items) => new Promise((r) => (release = () => r(report(d, items, "cancelled"))));
  await del(1);
  await step(() => ui.root.findAll((n) => n.type === "button" && n.children.includes("Удалить безвозвратно"))[0].props.onClick());
  const id = ipc.sftpRemove.mock.calls[0][3];
  await step(() => btn("Остановить").props.onClick());
  expect(ipc.opCancel).toHaveBeenCalledWith(id);
  await step(() => release());
  expect(dlgText()).toContain("остановлено");
});

it("permanent local delete needs consent and uses localRemove", async () => {
  await mount();
  await click(0, "a.txt");
  await del(0, { shiftKey: true });
  const confirmBtn = () => ui.root.findAll((n) => n.type === "button" && n.children.includes("Удалить безвозвратно"))[0];
  expect(confirmBtn().props.disabled).toBe(true);
  await tick(0);
  await step(() => confirmBtn().props.onClick());
  expect(ipc.localRemove).toHaveBeenCalledTimes(1);
  expect(ipc.localTrash).not.toHaveBeenCalled();
});

it("an unavailable trash is explained and permanent delete is offered separately", async () => {
  await mount();
  await click(0, "a.txt");
  pending = (d, items) => ({
    items: [{ name: "a.txt", path: "/home/a.txt", status: "unavailable", removed: 0, left: [], code: "TRASH_UNAVAILABLE", message: "no trash on this volume" }],
    removed: 0,
    unknown: false,
    cancelled: false,
  });
  await del(0);
  await step(() => btn("Переместить в корзину").props.onClick());
  expect(dlgText()).toContain("Корзина недоступна");
  expect(dlgText()).toContain("no trash on this volume");
  pending = null;
  await step(() => btn("Удалить безвозвратно…").props.onClick());
  expect(dlgText()).toContain("Объекты не попадут в корзину");
  expect(ipc.localRemove).not.toHaveBeenCalled();
  await tick(0);
  await step(() => ui.root.findAll((n) => n.type === "button" && n.children.includes("Удалить безвозвратно"))[0].props.onClick());
  expect(ipc.localRemove).toHaveBeenCalledTimes(1);
});

it("the nearest remaining row is selected after a delete", async () => {
  await mount();
  await click(0, "a.txt");
  await del(0);
  await step(() => btn("Переместить в корзину").props.onClick());
  await step(() => new Promise((r) => setTimeout(r, 20)));
  expect(selected(0)).toEqual(["b.txt"]);
});

it("the visible delete button and the menu item open the same dialog", async () => {
  await mount();
  await click(1, "y.conf");
  await step(() => pane(1).findByProps({ className: "link pane-del" }).props.onClick());
  expect(dlg()).toHaveLength(1);
  await step(() => btn("Отмена").props.onClick());
  await step(() => row(1, "y.conf").props.onContextMenu(ev({ clientX: 1, clientY: 1 })));
  const item = ui.root.findAll((n) => n.props.role === "menuitem" && n.findAllByType("span")[1].children.join("") === "Удалить")[0];
  expect(item.props["aria-disabled"]).toBeUndefined();
  await step(() => item.props.onClick());
  expect(dlg()).toHaveLength(1);
});

it("a folder that was empty at inspect and filled before confirm sends the user back to the flag", async () => {
  await mount();
  await click(1, "empty");
  await del(1);
  expect(check(0)).toBeUndefined();
  fsys.R["/"].find((e) => e.name === "empty").children = 2;
  const confirmBtn = () => ui.root.findAll((n) => n.type === "button" && n.children.includes("Удалить безвозвратно"))[0];
  await step(() => confirmBtn().props.onClick());
  expect(ipc.sftpRemove).not.toHaveBeenCalled();
  expect(check(0)).toBeDefined();
  expect(confirmBtn().props.disabled).toBe(true);
  expect(toasts.at(-1)[0]).toContain("Содержимое папки изменилось");
  await tick(0);
  await step(() => confirmBtn().props.onClick());
  expect(ipc.sftpRemove.mock.calls[0][2]).toEqual([{ name: "empty", ftype: "dir", recursive: true }]);
});

it("only folders that were non-empty and ticked go out as recursive", async () => {
  await mount();
  await click(1, "etc");
  await click(1, "empty", { ctrlKey: true });
  await del(1);
  await tick(0);
  await step(() => ui.root.findAll((n) => n.type === "button" && n.children.includes("Удалить безвозвратно"))[0].props.onClick());
  expect(ipc.sftpRemove.mock.calls[0][2]).toEqual([
    { name: "empty", ftype: "dir", recursive: false },
    { name: "etc", ftype: "dir", recursive: true },
  ]);
});

it("a second Delete while the first inspect is running is ignored", async () => {
  await mount();
  await click(0, "a.txt");
  const real = ipc.localInspect.getMockImplementation();
  let release;
  ipc.localInspect = vi.fn((d, n) => new Promise((r) => (release = () => r(real(d, n)))));
  await del(0);
  await del(0);
  await step(() => release());
  expect(ipc.localInspect).toHaveBeenCalledTimes(1);
  expect(dlg()).toHaveLength(1);
});

it("permanent delete from the report is cancelled when the folder is no longer the one that was shown", async () => {
  await mount();
  await click(0, "a.txt");
  pending = () => ({
    items: [{ name: "a.txt", path: "/home/a.txt", status: "unavailable", removed: 0, left: [], code: "TRASH_UNAVAILABLE", message: "" }],
    removed: 0,
    unknown: false,
    cancelled: false,
  });
  await del(0);
  await step(() => btn("Переместить в корзину").props.onClick());
  await step(() => row(0, "docs").props.onDoubleClick());
  ipc.localInspect.mockClear();
  await step(() => btn("Удалить безвозвратно…").props.onClick());
  expect(ipc.localInspect).not.toHaveBeenCalled();
  expect(toasts.at(-1)[0]).toContain("Список устарел");
  expect(ipc.localRemove).not.toHaveBeenCalled();
});
