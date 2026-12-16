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
const manifest = () => undefined;
const sha = (e) => `sha:${e.size}:${e.mtime}`;
const copies = {};
const dirOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const fileSha = (s, p) => {
  const e = fsys[s][dirOf(p)]?.find((x) => x.name === p.split("/").pop());
  return e ? sha(e) : "";
};
const manHash = (f) => `sha:${f.path}:${f.size}:${f.mtime}`;
const fileInfo = (s, a) => (a.at(-1) === true ? { sha256: fileSha(s, a[2]) } : {});
const dirInfo = (s, a, n) => {
  if (a.at(-1) !== true) return {};
  const m = manifest(s, a[2]);
  const hashes = m
    ? m.map((f) => ({ path: f.path, sha256: manHash(f) }))
    : Array.from({ length: n }, (_, i) => ({ path: `f${i}`, sha256: `sha:f${i}` }));
  copies[s + a[2]] = hashes;
  return { hashes };
};
const hashing = (s) => async (...a) => {
  const [dir, name, paths] = a.slice(s === "L" ? 0 : 1);
  const key = (dir === "/" ? "" : dir) + "/" + name;
  const parent = fsys[s][dir] ?? [];
  return paths.map((path) => {
    if (path === "") {
      const e = parent.find((x) => x.name === name && x.ftype !== "dir");
      return e ? { path, sha256: sha(e) } : { path, error: "NOT_FOUND" };
    }
    if (!parent.some((x) => x.name === name && x.ftype === "dir")) return { path, error: "NOT_FOUND" };
    const m = manifest(s, key);
    if (m) {
      const f = m.find((e) => e.path === path);
      return f ? { path, sha256: manHash(f) } : { path, error: "NOT_FOUND" };
    }
    const h = copies[s + key]?.find((e) => e.path === path);
    return h ? { path, sha256: h.sha256 } : { path, error: "NOT_FOUND" };
  });
};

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
    sftpUpload: vi.fn(async (...a) => {
      await add("R", dirOf(a[2]), a[2].split("/").pop());
      return { ...wr, ...fileInfo("R", a) };
    }),
    sftpDownload: vi.fn(async (...a) => {
      await add("L", dirOf(a[2]), a[2].split("/").pop());
      return { ...wr, ...fileInfo("L", a) };
    }),
    sftpUploadDir: vi.fn(async (...a) => ({ ...dirRes(3), ...dirInfo("R", a, 3) })),
    sftpDownloadDir: vi.fn(async (...a) => ({ ...dirRes(3), ...dirInfo("L", a, 3) })),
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
    localTreeManifest: vi.fn(async () => []),
    sftpTreeManifest: vi.fn(async () => []),
    localInspect: vi.fn(insp("L")),
    sftpInspect: vi.fn(async (_s, d, n) => insp("R")(d, n)),
    localTrash: vi.fn(async (d, items) => ((fsys.L[d] = fsys.L[d].filter((e) => !items.some((i) => i.name === e.name))), report(d, items))),
    localRemove: vi.fn(async (d, items) => ((fsys.L[d] = fsys.L[d].filter((e) => !items.some((i) => i.name === e.name))), report(d, items))),
    localCreateFile: vi.fn(async (d, n) => (await add("L", d, n), wr)),
    sftpCreateFile: vi.fn(async (_s, d, n) => (await add("R", d, n), wr)),
    sftpRemove: vi.fn(async (_s, d, items) => ((fsys.R[d] = fsys.R[d].filter((e) => !items.some((i) => i.name === e.name))), report(d, items))),
    opCancel: vi.fn(async () => true),
    localHashFiles: vi.fn(hashing("L")),
    sftpHashFiles: vi.fn(hashing("R")),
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

for (const s of ["L", "R"]) {
  const i = side[s];
  const first = s === "L" ? "a.txt" : "x.conf";
  const dir = s === "L" ? "/home" : "/";
  const copy = () => (s === "L" ? ipc.localCopy : ipc.sftpCopy);
  const mv = () => (s === "L" ? ipc.localMove : ipc.sftpMove);
  const tail = (fn) => fn.mock.calls.at(-1).slice(s === "R" ? 1 : 0);
  const sub = s === "L" ? "docs" : "etc";
  const subPath = s === "L" ? "/home/docs" : "/etc";

  it(`${s}: copy then paste into the open folder`, async () => {
    await mount();
    await click(i, first);
    await copyKey(i);
    await step(() => row(i, sub).props.onDoubleClick());
    await pasteKey(i);
    const c = tail(copy());
    expect(c.slice(0, 4)).toEqual([dir, first, subPath, first]);
    expect(c.slice(5)).toEqual(["create", false]);
    expect(rows(i).map(nameOf)).toContain(first);
  });

  it(`${s}: cut then paste moves, the buffer is spent`, async () => {
    await mount();
    await click(i, first);
    await cutKey(i);
    await step(() => row(i, sub).props.onDoubleClick());
    await pasteKey(i);
    expect(tail(mv())).toEqual([dir, first, subPath, first]);
    const n = mv().mock.calls.length;
    await pasteKey(i);
    expect(mv().mock.calls.length).toBe(n);
    expect(toasts.at(-1)).toEqual(["Нечего вставлять", true]);
  });

  it(`${s}: cut and paste into the same folder does nothing`, async () => {
    await mount();
    await click(i, first);
    await cutKey(i);
    await pasteKey(i);
    expect(mv()).not.toHaveBeenCalled();
    expect(copy()).not.toHaveBeenCalled();
  });

  it(`${s}: a move onto an existing name asks for another name or cancel, never replace`, async () => {
    fsys[s][subPath] = [entry(first)];
    await mount();
    await click(i, first);
    await cutKey(i);
    await step(() => row(i, sub).props.onDoubleClick());
    await pasteKey(i);
    expect(mv()).not.toHaveBeenCalled();
    expect(btn("Заменить")).toBeUndefined();
    await step(() => btn("Отмена").props.onClick());
    expect(mv()).not.toHaveBeenCalled();
  });

  it(`${s}: pasting a copy into its own folder offers a new name`, async () => {
    await mount();
    await click(i, first);
    await copyKey(i);
    await pasteKey(i);
    expect(copy()).not.toHaveBeenCalled();
    expect(btn("Заменить")).toBeUndefined();
    await step(() => btn("Сохранить под другим именем").props.onClick());
    expect(tail(copy()).slice(0, 4)).toEqual([dir, first, dir, s === "L" ? "a (1).txt" : "x (1).conf"]);
  });

  it(`${s}: a folder cannot be copied or moved into itself`, async () => {
    await mount();
    await click(i, sub);
    await copyKey(i);
    await step(() => row(i, sub).props.onDoubleClick());
    await pasteKey(i);
    expect(copy()).not.toHaveBeenCalled();
    expect(toasts.at(-1)[1]).toBe(true);
    await step(() => row(i, "..").props.onDoubleClick());
    await click(i, sub);
    await cutKey(i);
    await step(() => row(i, sub).props.onDoubleClick());
    await pasteKey(i);
    expect(mv()).not.toHaveBeenCalled();
  });

  it(`${s}: Ctrl+C, X and V do nothing in an input`, async () => {
    await mount();
    await click(i, first);
    await keys(i, { key: "c", code: "KeyC", ctrlKey: true, target: { tagName: "INPUT" } });
    await keys(i, { key: "v", code: "KeyV", ctrlKey: true, target: { tagName: "INPUT" } });
    const { getClip } = await import("./fileClipboard");
    expect(getClip()).toBeNull();
    expect(toasts).toEqual([]);
  });

  it(`${s}: the menu copy, cut and paste items are live`, async () => {
    await mount();
    await step(() => row(i, first).props.onContextMenu(ev({ clientX: 5, clientY: 5 })));
    const items = () => ui.root.findAll((n) => n.props.role === "menuitem");
    const label = (n) => n.findAllByType("span")[1].children.join("");
    const item = (l) => items().find((n) => label(n) === l);
    expect(item("Копировать").props["aria-disabled"]).toBeFalsy();
    expect(item("Вставить в папку").props["aria-disabled"]).toBe(true);
    await step(() => item("Копировать").props.onClick());
    await step(() => row(i, sub).props.onContextMenu(ev({ clientX: 5, clientY: 5 })));
    expect(item("Вставить в папку").props["aria-disabled"]).toBeFalsy();
    await step(() => item("Вставить в папку").props.onClick());
    expect(tail(copy()).slice(0, 4)).toEqual([dir, first, subPath, first]);
  });
}

it("cross-side copy uses the shared transfer in both directions and leaves the sources", async () => {
  await mount();
  await click(0, "a.txt");
  await copyKey(0);
  await pasteKey(1);
  expect(ipc.sftpUpload).toHaveBeenCalledWith(server, "/home/a.txt", "/a.txt", "create", false);
  await click(1, "y.conf");
  await copyKey(1);
  await pasteKey(0);
  expect(ipc.sftpDownload).toHaveBeenCalledWith(server, "/y.conf", "/home/y.conf", "create", false);
  expect(ipc.localTrash).not.toHaveBeenCalled();
  expect(ipc.sftpRemove).not.toHaveBeenCalled();
});

it("paste into a folder on the other side goes to that folder", async () => {
  await mount();
  await click(0, "a.txt");
  await copyKey(0);
  await step(() => row(1, "etc").props.onContextMenu(ev({ clientX: 5, clientY: 5 })));
  const it = ui.root.findAll((n) => n.props.role === "menuitem").find((n) => n.findAllByType("span")[1].children.join("") === "Вставить в папку");
  await step(() => it.props.onClick());
  expect(ipc.sftpUpload.mock.calls[0].slice(1, 3)).toEqual(["/home/a.txt", "/etc/a.txt"]);
});

it("cut across sides: the sources are deleted only after a clean copy and a separate confirmation", async () => {
  await mount();
  await click(0, "a.txt");
  await cutKey(0);
  await pasteKey(1);
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
  expect(ipc.localTrash).not.toHaveBeenCalled();
  expect(dlgText()).toContain("Удалить исходники?");
  expect(dlgText()).toContain("/home/a.txt");
  await step(() => btn("Переместить в корзину").props.onClick());
  expect(ipc.localTrash).toHaveBeenCalledTimes(1);
  expect(ipc.localTrash.mock.calls[0].slice(0, 2)).toEqual(["/home", [{ name: "a.txt", ftype: "file", recursive: false, expect: { size: 1, mtime: 1, mtimeNs: 0 } }]]);
  expect(rows(0).map(nameOf)).not.toContain("a.txt");
});

it("cut from the server to the computer removes the server sources after confirmation", async () => {
  await mount();
  await click(1, "x.conf");
  await cutKey(1);
  await pasteKey(0);
  expect(ipc.sftpDownload).toHaveBeenCalledTimes(1);
  const sources = () => ipc.sftpRemove.mock.calls.filter((c) => c[2].some((i) => !i.name.startsWith(".nimbus-probe-")));
  expect(sources()).toHaveLength(0);
  expect(dlgText()).toContain("Удалить исходники?");
  await step(() => btn("Удалить безвозвратно").props.onClick());
  expect(sources()).toHaveLength(1);
  expect(sources()[0][1]).toBe("/");
});

it("declining the sources dialog keeps them", async () => {
  await mount();
  await click(0, "a.txt");
  await cutKey(0);
  await pasteKey(1);
  await step(() => btn("Отмена").props.onClick());
  expect(ipc.localTrash).not.toHaveBeenCalled();
  expect(ipc.localRemove.mock.calls.every((c) => c[1].every((i) => i.name.startsWith(".nimbus-probe-")))).toBe(true);
  expect(rows(0).map(nameOf)).toContain("a.txt");
});

it.each([
  ["a failed copy", () => (ipc.sftpUpload = vi.fn(async () => Promise.reject("Permission denied")))],
  ["a warning", () => (ipc.sftpUpload = vi.fn(async () => ({ direct: false, warning: "temp left" })))],
])("%s leaves the sources and shows no deletion dialog", async (_n, arrange) => {
  arrange();
  await mount();
  await click(0, "a.txt");
  await cutKey(0);
  await pasteKey(1);
  expect(dlgText()).toBe("");
  expect(ipc.localTrash).not.toHaveBeenCalled();
  expect(toasts.some(([m]) => m.includes("Исходники оставлены") || m.includes("Permission denied"))).toBe(true);
});

it.each([
  ["skipped links", dirRes(3, { skipped: ["lnk"] })],
  ["warnings", dirRes(3, { warnings: ["tmp"] })],
])("a folder copy with %s keeps the sources", async (_n, res) => {
  ipc.sftpUploadDir = vi.fn(async () => res);
  await mount();
  await click(0, "proj");
  await cutKey(0);
  await pasteKey(1);
  expect(dlgText()).toBe("");
  expect(ipc.localTrash).not.toHaveBeenCalled();
});

it("a folder copy with an unknown total keeps the sources and says so", async () => {
  await mount();
  await click(0, "proj");
  await cutKey(0);
  await pasteKey(1);
  expect(dlgText()).toBe("");
  expect(ipc.localTrash).not.toHaveBeenCalled();
  expect(toasts.some(([m]) => m.includes("Исходники оставлены"))).toBe(true);
});

const place = (dst) => {
  const d = dst.slice(0, dst.lastIndexOf("/")) || "/";
  fsys.R[d].push(entry(dst.split("/").pop(), "dir"));
};

it("an empty folder copy with no progress is clean", async () => {
  ipc.sftpUploadDir = vi.fn(async (_s, _src, dst) => (place(dst), dirRes(0)));
  await mount();
  await click(0, "docs");
  await cutKey(0);
  await pasteKey(1);
  expect(dlgText()).toContain("Удалить исходники?");
});

it("a folder copy whose count differs from the progress total keeps the sources", async () => {
  ipc.sftpUploadDir = vi.fn(async () => {
    const id = ipc.sftpUploadDir.mock.calls[0][5];
    hooks.events["fs-progress"]({ payload: { opId: id, op: "transfer", done: 3, total: 3, name: "x" } });
    return dirRes(2);
  });
  await mount();
  await click(0, "proj");
  await cutKey(0);
  await pasteKey(1);
  expect(dlgText()).toBe("");
});

const withProgress = (total) => async (...a) => {
  const dst = a[2];
  place(dst);
  const id = ipc.sftpUploadDir.mock.calls[0][5];
  hooks.events["fs-progress"]({ payload: { opId: id, op: "transfer", done: total, total, name: "x" } });
  return { ...dirRes(total), ...dirInfo("R", a, total) };
};

it("a clean folder copy offers the deletion", async () => {
  ipc.sftpUploadDir = vi.fn(withProgress(3));
  await mount();
  await click(0, "proj");
  await cutKey(0);
  await pasteKey(1);
  expect(dlgText()).toContain("Удалить исходники?");
});

it("cancelling a name conflict keeps the sources and the dialog never appears", async () => {
  fsys.R["/"].push(entry("a.txt"));
  await mount();
  await click(0, "a.txt");
  await cutKey(0);
  await pasteKey(1);
  await step(() => btn("Отмена").props.onClick());
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  expect(dlgText()).toBe("");
});

it("pasting a server buffer into another server's tab is refused", async () => {
  await mount();
  await click(1, "x.conf");
  await copyKey(1);
  await step(() => ui.unmount());
  ui = null;
  await mount(other);
  await pasteKey(0);
  await pasteKey(1);
  expect(ipc.sftpDownload).not.toHaveBeenCalled();
  expect(toasts.at(-1)).toEqual(["Буфер относится к другому серверу", true]);
});

it("a local buffer survives a tab switch and pastes to another server", async () => {
  await mount();
  await click(0, "a.txt");
  await copyKey(0);
  await step(() => ui.unmount());
  ui = null;
  await mount(other);
  await pasteKey(1);
  expect(ipc.sftpUpload).toHaveBeenCalledWith(other, "/home/a.txt", "/a.txt", "create", false);
});

it("cut asks about deletion only after a probe that proves the folders differ, and the probe is removed", async () => {
  await mount();
  await click(0, "a.txt");
  await cutKey(0);
  await pasteKey(1);
  expect(ipc.localCreateFile).toHaveBeenCalledTimes(1);
  expect(ipc.sftpCreateFile).toHaveBeenCalledTimes(1);
  const name = ipc.localCreateFile.mock.calls[0][1];
  const nameB = ipc.sftpCreateFile.mock.calls[0][2];
  expect(name).toMatch(/^\.nimbus-probe-[0-9a-z]+-[a-z0-9]{8}$/);
  expect(nameB).toMatch(/^\.nimbus-probe-[0-9a-z]+-[a-z0-9]{8}$/);
  expect(ipc.localRemove).toHaveBeenCalledTimes(1);
  expect(ipc.localRemove.mock.calls[0][1]).toEqual([{ name, ftype: "file", recursive: false }]);
  expect(ipc.sftpRemove).toHaveBeenCalledTimes(1);
  expect(ipc.sftpRemove.mock.calls[0][2]).toEqual([{ name: nameB, ftype: "file", recursive: false }]);
  expect(fsys.L["/home"].some((e) => e.name === name)).toBe(false);
  expect(fsys.R["/"].some((e) => e.name === nameB)).toBe(false);
  expect(dlgText()).toContain("Удалить исходники?");
});

it("a probe from the server side to the computer is created locally and checked on the server", async () => {
  await mount();
  await click(1, "x.conf");
  await cutKey(1);
  await pasteKey(0);
  expect(ipc.localCreateFile).toHaveBeenCalledTimes(1);
  expect(ipc.sftpCreateFile).toHaveBeenCalledTimes(1);
  expect(dlgText()).toContain("Удалить исходники?");
});

it("when the marker is visible in the source folder the sources are kept and the user is told", async () => {
  ipc.localCreateFile = vi.fn(async (d, n) => (fsys.L[d].push(entry(n)), fsys.R["/"].push(entry(n)), wr));
  await mount();
  await click(0, "a.txt");
  await cutKey(0);
  await pasteKey(1);
  expect(dlgText()).toBe("");
  expect(ipc.localTrash).not.toHaveBeenCalled();
  expect(toasts.some(([m, e]) => m.includes("одно и то же место") && e)).toBe(true);
  expect(ipc.sftpRemove).toHaveBeenCalledTimes(2);
  expect(ipc.localRemove).toHaveBeenCalledTimes(1);
});

it("a marker that cannot be created means no deletion offer", async () => {
  ipc.localCreateFile = vi.fn(async () => Promise.reject("Permission denied"));
  await mount();
  await click(0, "a.txt");
  await cutKey(0);
  await pasteKey(1);
  expect(dlgText()).toBe("");
  expect(ipc.localTrash).not.toHaveBeenCalled();
  expect(toasts.some(([m]) => m.includes("Не удалось проверить"))).toBe(true);
});

it("a loopback server host keeps the sources without a probe", async () => {
  await mount({ ...server, host: "127.0.0.1" });
  await click(0, "a.txt");
  await cutKey(0);
  await pasteKey(1);
  expect(ipc.sftpCreateFile).not.toHaveBeenCalled();
  expect(ipc.localCreateFile).not.toHaveBeenCalled();
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
  expect(dlgText()).toBe("");
  expect(toasts.some(([m]) => m.includes("одно и то же место"))).toBe(true);
});

it("a plain copy never probes", async () => {
  await mount();
  await click(0, "a.txt");
  await copyKey(0);
  await pasteKey(1);
  expect(ipc.sftpCreateFile).not.toHaveBeenCalled();
  expect(ipc.localCreateFile).not.toHaveBeenCalled();
});

it("the buffer is cleared only once the deletion dialog is really open", async () => {
  const { getClip } = await import("./fileClipboard");
  await mount();
  await click(0, "a.txt");
  await cutKey(0);
  await pasteKey(1);
  expect(dlgText()).toContain("Удалить исходники?");
  expect(getClip()).toBeNull();
});

it("a deletion dialog that is already open turns the sources step into a notice and keeps the buffer", async () => {
  const { getClip } = await import("./fileClipboard");
  await mount();
  await click(0, "b.txt");
  await keys(0, { key: "Delete", code: "Delete" });
  expect(dlgText()).not.toBe("");
  await click(0, "a.txt");
  await cutKey(0);
  await pasteKey(1);
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
  expect(toasts.some(([m, e]) => m.includes("закройте окно удаления") && e)).toBe(true);
  expect(getClip()).not.toBeNull();
  expect(ipc.localTrash).not.toHaveBeenCalled();
});

it("two cut folder transfers at once judge each folder by its own total", async () => {
  const done = {};
  ipc.sftpUploadDir = vi.fn((...a) => new Promise((r) => (done[a[2]] = (v) => (place(a[2]), r({ ...v, ...dirInfo("R", a, v.count) })))));
  await mount();
  await click(0, "proj");
  await cutKey(0);
  const first = pasteKey(1);
  await first;
  await click(0, "docs");
  await cutKey(0);
  await pasteKey(1);
  const [idA, idB] = ipc.sftpUploadDir.mock.calls.map((c) => c[5]);
  await step(() => hooks.events["fs-progress"]({ payload: { opId: idA, op: "transfer", done: 1, total: 1, name: "x" } }));
  await step(() => hooks.events["fs-progress"]({ payload: { opId: idB, op: "transfer", done: 4, total: 4, name: "x" } }));
  await step(() => done["/proj"](dirRes(1)));
  expect(dlgText()).toContain("Удалить исходники?");
  await step(() => btn("Отмена").props.onClick());
  await step(() => done["/docs"](dirRes(3)));
  expect(dlgText()).toBe("");
  expect(toasts.some(([m]) => m.includes("Исходники оставлены"))).toBe(true);
});
