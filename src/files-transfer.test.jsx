import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
const { ipc, hooks } = vi.hoisted(() => ({ ipc: {}, hooks: { drop: null, events: {} } }));
vi.mock("./ipc", () => ({ ipc, b64decode: (x) => x, b64encode: (x) => x }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    listen: async (name, fn) => {
      hooks.events[name] = fn;
      return () => {};
    },
    onDragDropEvent: async (fn) => {
      hooks.drop = fn;
      return () => {};
    },
  }),
}));
const listeners = {};
const win = {
  addEventListener(t, f) {
    (listeners[t] ||= new Set()).add(f);
  },
  removeEventListener(t, f) {
    listeners[t]?.delete(f);
  },
  devicePixelRatio: 1,
  documentElement: { style: { setProperty() {} } },
};
Object.assign(globalThis, {
  localStorage: { getItem: () => null, setItem() {} },
  window: win,
  document: win,
  requestAnimationFrame: (fn) => fn(),
});
const fire = (t, e = {}) => [...(listeners[t] || [])].forEach((f) => f(e));
const box = (left, top, right, bottom) => ({ getBoundingClientRect: () => ({ left, top, right, bottom }) });
const nodeMock = (el) => {
  const p = el.props;
  if (p["data-side"] === "L") return box(0, 0, 400, 600);
  if (p["data-side"] === "R") return box(400, 0, 800, 600);
  if (typeof p.className === "string" && p.className.startsWith("dropzone")) return box(400, 600, 800, 640);
  return null;
};
const entry = (name, ftype = "file", extra = {}) => ({ name, ftype, size: 10, mtime: 100, owner: "user", perms: "-rw-r--r--", hidden: name.startsWith("."), ...extra });
const server = { id: "a", host: "a.example", name: "Alpha", user: "ops", auth: "key", port: 22, keyPath: "" };
const other = { ...server, id: "b", host: "b.example", name: "Beta" };
const RU = "отчёт за май (копия).txt";
let fsys;
let ui;
let toasts;
const step = (fn) => act(async () => void (await fn()));
const pane = (i) => ui.root.findAllByProps({ className: "pane" })[i];
const rows = (i) => pane(i).findAll((n) => typeof n.props.className === "string" && n.props.className.startsWith("frow"));
const nameOf = (r) => r.findByProps({ className: "fname" }).findAllByType("span").at(-1).children.join("");
const row = (i, name) => rows(i).find((r) => nameOf(r) === name || nameOf(r) === name + "/");
const ev = (o = {}) => ({ preventDefault() {}, stopPropagation() {}, target: { tagName: "DIV" }, ...o });
const list = (i) => pane(i).findByProps({ className: "pane-list" });
const keys = (i, o) => step(() => list(i).props.onKeyDown(ev(o)));
const click = (i, name, o = {}) => step(() => row(i, name).props.onClick(ev(o)));
const copyKey = (i) => keys(i, { key: "c", code: "KeyC", ctrlKey: true });
const cutKey = (i) => keys(i, { key: "x", code: "KeyX", ctrlKey: true });
const pasteKey = (i, o = {}) => keys(i, { key: "v", code: "KeyV", ctrlKey: true, ...o });
const ghost = (i) => ui.root.findAllByProps({ className: "btn-ghost" })[i];
const btn = (label) => ui.root.findAll((n) => typeof n.props.onClick === "function" && n.children.some((c) => typeof c === "string" && c.startsWith(label)))[0];
const dlgText = () => ui.root.findAll((n) => n.props.role === "alertdialog" && n.type === "div").flatMap((d) => d.findAll((n) => typeof n.children[0] === "string").map((n) => n.children[0])).join("|");
const status = () => ui.root.findAllByProps({ className: "xfer-status" })[0].children.join("");
const side = { L: 0, R: 1 };
const down = (i, name, x = 50, y = 50, o = {}) => step(() => row(i, name).props.onPointerDown({ button: 0, clientX: x, clientY: y, ...o }));
const move = (x, y) => step(() => fire("pointermove", { clientX: x, clientY: y }));
const up = (x, y) => step(() => fire("pointerup", { clientX: x, clientY: y }));
const dragTo = async (i, name, x, y) => {
  await down(i, name);
  await move(60, 50);
  await move(x, y);
  await up(x, y);
};
const labels = () => ui.root.findAll((n) => n.props.className === "drag-label mono").map((n) => n.children.join(""));
const lastToast = () => toasts.at(-1);
const wr = { direct: false, warning: null };
const dirRes = (n = 1, extra = {}) => ({ count: n, direct: 0, warnings: [], skipped: [], ...extra });
let clear;

beforeEach(async () => {
  ({ clearClip: clear } = await import("./fileClipboard"));
  clear();
  toasts = [];
  for (const k of Object.keys(listeners)) delete listeners[k];
  fsys = {
    L: { "/home": [entry("docs", "dir"), entry(RU), entry("a.txt"), entry("b.txt"), entry("proj", "dir")], "/home/docs": [], "/home/proj": [entry("in.txt")], "/tmp/dl": [] },
    R: { "/": [entry("etc", "dir"), entry("x.conf"), entry("y.conf"), entry("srv", "dir")], "/etc": [], "/srv": [entry("s.txt")] },
  };
  const ls = (s) => async (d) => (fsys[s][d] ? fsys[s][d].map((e) => ({ ...e })) : Promise.reject("NOT_FOUND"));
  const add = (s, d, n, ftype = "file") => {
    if (fsys[s][d].some((x) => x.name === n)) return Promise.reject("CONFLICT");
    fsys[s][d].push(entry(n, ftype));
    return Promise.resolve();
  };
  const insp = (s) => async (d, names) =>
    names.map((n) => {
      const e = fsys[s][d].find((x) => x.name === n);
      return { name: n, path: d + "/" + n, ftype: e ? e.ftype : "other", size: 1, mtime: 1, mode: 0, perms: "", owner: "", children: e?.ftype === "dir" ? 1 : null, target: null, error: e ? null : "NOT_FOUND" };
    });
  const report = (d, items) => ({ items: items.map((i) => ({ name: i.name, path: d + "/" + i.name, status: "removed", removed: 1, left: [], code: null, message: null })), removed: items.length, unknown: false, cancelled: false });
  Object.assign(ipc, {
    homeDir: async () => "/home",
    localList: ls("L"),
    sftpList: async (_s, d) => ls("R")(d),
    sftpUpload: vi.fn(async (_s, src, dst) => (await add("R", dst.slice(0, dst.lastIndexOf("/")) || "/", dst.split("/").pop()), wr)),
    sftpDownload: vi.fn(async (_s, src, dst) => (await add("L", dst.slice(0, dst.lastIndexOf("/")), dst.split("/").pop()), wr)),
    sftpUploadDir: vi.fn(async () => dirRes(3)),
    sftpDownloadDir: vi.fn(async () => dirRes(3)),
    localCopy: vi.fn(async (fd, fn, td, tn) => (await add("L", td, tn), dirRes())),
    sftpCopy: vi.fn(async (_s, fd, fn, td, tn) => (await add("R", td, tn), dirRes())),
    localMove: vi.fn(async (fd, fn, td, tn) => {
      await add("L", td, tn);
      fsys.L[fd] = fsys.L[fd].filter((e) => e.name !== fn);
    }),
    sftpMove: vi.fn(async (_s, fd, fn, td, tn) => {
      await add("R", td, tn);
      fsys.R[fd] = fsys.R[fd].filter((e) => e.name !== fn);
    }),
    localInspect: vi.fn(insp("L")),
    sftpInspect: vi.fn(async (_s, d, n) => insp("R")(d, n)),
    localTrash: vi.fn(async (d, items) => ((fsys.L[d] = fsys.L[d].filter((e) => !items.some((i) => i.name === e.name))), report(d, items))),
    localRemove: vi.fn(async (d, items) => report(d, items)),
    sftpRemove: vi.fn(async (_s, d, items) => ((fsys.R[d] = fsys.R[d].filter((e) => !items.some((i) => i.name === e.name))), report(d, items))),
    opCancel: vi.fn(async () => true),
  });
});

async function mount(srv = server) {
  const { FilesView } = await import("./components/FilesView");
  await step(() => {
    ui = create(<FilesView server={srv} toast={(m, e) => toasts.push([m, !!e])} />, { createNodeMock: nodeMock });
  });
}
afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
});

it("drag left to right uploads with the exact paths and keeps the source", async () => {
  await mount();
  await down(0, RU);
  await move(60, 50);
  await move(600, 100);
  expect(pane(1).props["data-drop"]).toBe("true");
  expect(labels()[0]).toContain(RU);
  expect(labels()[0]).toContain("→ /");
  await up(600, 100);
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
  expect(ipc.sftpUpload).toHaveBeenCalledWith(server, "/home/" + RU, "/" + RU, "create", false);
  expect(rows(0).map(nameOf)).toContain(RU);
  expect(rows(1).map(nameOf)).toContain(RU);
  expect(pane(1).props["data-drop"]).toBeUndefined();
});

it("drag right to left downloads", async () => {
  fsys.R["/"].push(entry(RU));
  fsys.L["/home"] = fsys.L["/home"].filter((e) => e.name !== RU);
  await mount();
  await dragTo(1, RU, 100, 100);
  expect(ipc.sftpDownload).toHaveBeenCalledWith(server, "/" + RU, "/home/" + RU, "create", false);
  expect(rows(1).map(nameOf)).toContain(RU);
});

it("releasing in the source pane, outside, or after Escape does nothing", async () => {
  await mount();
  await dragTo(0, "a.txt", 200, 100);
  await dragTo(0, "a.txt", 900, 100);
  await down(0, "a.txt");
  await move(60, 50);
  await move(600, 100);
  await step(() => fire("keydown", { key: "Escape" }));
  await up(600, 100);
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  expect(labels()).toHaveLength(0);
});

it("a move below the threshold is a click, not a drag", async () => {
  await mount();
  await down(0, "a.txt");
  await move(53, 52);
  await up(600, 100);
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
});

it("the .. row cannot be dragged", async () => {
  await mount();
  await dragTo(0, "..", 600, 100);
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  expect(ipc.sftpUploadDir).not.toHaveBeenCalled();
});

it("dragging a selected group sends every item one by one", async () => {
  await mount();
  await click(0, "a.txt");
  await click(0, "b.txt", { ctrlKey: true });
  await dragTo(0, "a.txt", 600, 100);
  expect(ipc.sftpUpload.mock.calls.map((c) => c[2])).toEqual(["/a.txt", "/b.txt"]);
  expect(status()).toContain("2");
});

it("dragging a folder uses the directory command with an op id", async () => {
  await mount();
  await dragTo(0, "proj", 600, 100);
  expect(ipc.sftpUploadDir).toHaveBeenCalledTimes(1);
  const c = ipc.sftpUploadDir.mock.calls[0];
  expect(c.slice(0, 5)).toEqual([server, "/home/proj", "/proj", "create", false]);
  expect(typeof c[5]).toBe("string");
});

it("progress by op id shows in the status line", async () => {
  let release;
  ipc.sftpUploadDir = vi.fn(() => new Promise((r) => (release = () => r(dirRes(3)))));
  await mount();
  await dragTo(0, "proj", 600, 100);
  const id = ipc.sftpUploadDir.mock.calls[0][5];
  await step(() => hooks.events["fs-progress"]({ payload: { opId: "someone-else", op: "transfer", done: 9, total: 9, name: "x" } }));
  expect(status()).not.toContain("9/9");
  await step(() => hooks.events["fs-progress"]({ payload: { opId: id, op: "transfer", done: 1, total: 3, name: "in.txt" } }));
  expect(status()).toContain("1/3");
  expect(status()).toContain("proj");
  await step(() => release());
  expect(status()).toContain("готово");
});

it("buttons send the selected group in both directions", async () => {
  await mount();
  expect(ghost(0).props["aria-disabled"]).toBe(true);
  await click(0, "a.txt");
  await click(0, "b.txt", { ctrlKey: true });
  expect(ghost(0).props["aria-disabled"]).toBe(false);
  await step(() => ghost(0).props.onClick());
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(2);
  await click(1, "y.conf");
  await step(() => ghost(1).props.onClick());
  expect(ipc.sftpDownload).toHaveBeenCalledWith(server, "/y.conf", "/home/y.conf", "create", false);
});

it("OS drop on the local pane is refused, on the remote pane uploads once, without coordinates goes remote", async () => {
  await mount();
  await step(() => hooks.drop({ payload: { type: "drop", paths: ["/tmp/os.txt"], position: { x: 100, y: 100 } } }));
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  expect(toasts.at(-1)[1]).toBe(true);
  await step(() => hooks.drop({ payload: { type: "drop", paths: ["/tmp/os.txt"], position: { x: 600, y: 100 } } }));
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
  expect(ipc.sftpUpload).toHaveBeenCalledWith(server, "/tmp/os.txt", "/os.txt", "create", false);
  await step(() => hooks.drop({ payload: { type: "drop", paths: ["/tmp/os2.txt"] } }));
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(2);
  await step(() => hooks.drop({ payload: { type: "drop", paths: ["/tmp/os3.txt"], position: { x: 500, y: 620 } } }));
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(3);
  await step(() => hooks.drop({ payload: { type: "drop", paths: ["/tmp/os4.txt"], position: { x: 900, y: 900 } } }));
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(3);
});

it("the same OS drop while still running is handled once", async () => {
  let release;
  ipc.sftpUpload = vi.fn(() => new Promise((r) => (release = () => r(wr))));
  await mount();
  const d = { payload: { type: "drop", paths: ["/tmp/os.txt"] } };
  await step(() => hooks.drop(d));
  await step(() => hooks.drop(d));
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
  await step(() => release());
});

it("an internal drag is not handled again by the OS handler", async () => {
  await mount();
  await down(0, "a.txt");
  await move(60, 50);
  await step(() => hooks.drop({ payload: { type: "drop", paths: ["/tmp/os.txt"] } }));
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  await up(200, 50);
});

it("an existing name asks first; cancelling sends nothing, another name is used as chosen", async () => {
  fsys.R["/"].push(entry("a.txt"));
  await mount();
  await dragTo(0, "a.txt", 600, 100);
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  await step(() => btn("Отмена").props.onClick());
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  await dragTo(0, "a.txt", 600, 100);
  await step(() => btn("Сохранить как").props.onClick());
  expect(ipc.sftpUpload.mock.calls[0][2]).toBe("/a (1).txt");
  expect(ipc.sftpUpload.mock.calls[0][3]).toBe("create");
});

it("replacing needs an explicit choice", async () => {
  fsys.R["/"].push(entry("a.txt"));
  await mount();
  await click(0, "a.txt");
  await step(() => ghost(0).props.onClick());
  await step(() => btn("Заменить").props.onClick());
  expect(ipc.sftpUpload.mock.calls[0].slice(2, 4)).toEqual(["/a.txt", "replace"]);
});

it("a write error is reported, the source stays and the rest of the group is not started", async () => {
  ipc.sftpUpload = vi.fn(async () => {
    throw "Permission denied";
  });
  await mount();
  await click(0, "a.txt");
  await click(0, "b.txt", { ctrlKey: true });
  await step(() => ghost(0).props.onClick());
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
  expect(toasts.some(([m, e]) => e && m.includes("Permission denied"))).toBe(true);
  expect(status()).toContain("ошибка");
  expect(rows(0).map(nameOf)).toContain("a.txt");
});

it("a lost connection is not retried", async () => {
  ipc.sftpDownload = vi.fn(async () => {
    throw "connection reset";
  });
  await mount();
  await click(1, "x.conf");
  await step(() => ghost(1).props.onClick());
  expect(ipc.sftpDownload).toHaveBeenCalledTimes(1);
  expect(status()).toContain("ошибка");
});

it("switching the tab during a transfer keeps the destination and reports with the server name", async () => {
  let release;
  ipc.sftpUpload = vi.fn(() => new Promise((r) => (release = () => r(wr))));
  const lists = vi.fn(ipc.sftpList);
  ipc.sftpList = lists;
  await mount();
  await click(0, "a.txt");
  await step(() => ghost(0).props.onClick());
  const before = lists.mock.calls.length;
  const call = ipc.sftpUpload.mock.calls[0];
  await step(() => ui.unmount());
  ui = null;
  await step(() => release());
  expect(call.slice(1, 3)).toEqual(["/home/a.txt", "/a.txt"]);
  expect(toasts.at(-1)).toEqual(["Alpha: Загружено: a.txt", false]);
  expect(lists.mock.calls.length).toBe(before);
});

it("the destination list is refreshed only while that folder is open", async () => {
  let release;
  ipc.sftpUpload = vi.fn(() => new Promise((r) => (release = () => r(wr))));
  await mount();
  await click(0, "a.txt");
  await step(() => ghost(0).props.onClick());
  await step(() => row(1, "etc").props.onDoubleClick());
  const lists = vi.fn(ipc.sftpList);
  ipc.sftpList = lists;
  await step(() => release());
  expect(lists).not.toHaveBeenCalledWith(server, "/");
});


it("simultaneous folder transfers keep their own progress and the status line counts them", async () => {
  const done = {};
  ipc.sftpUploadDir = vi.fn((_s, _src, dst) => new Promise((r) => (done[dst] = r)));
  await mount();
  await dragTo(0, "proj", 600, 100);
  await dragTo(0, "docs", 600, 100);
  expect(ipc.sftpUploadDir).toHaveBeenCalledTimes(2);
  const [idA, idB] = ipc.sftpUploadDir.mock.calls.map((c) => c[5]);
  expect(idA).not.toBe(idB);
  expect(status()).toBe("2 передач выполняется");
  await step(() => hooks.events["fs-progress"]({ payload: { opId: idB, op: "transfer", done: 2, total: 5, name: "q" } }));
  await step(() => done["/proj"](dirRes(3)));
  expect(status()).toContain("docs");
  expect(status()).toContain("2/5");
  expect(status()).not.toContain("3/3");
  await step(() => done["/docs"](dirRes(5)));
  expect(status()).toContain("готово");
});
