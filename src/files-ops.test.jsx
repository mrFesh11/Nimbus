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
const server = { id: "a", host: "a.example", name: "A", user: "ops", auth: "key", port: 22, keyPath: "" };
const entry = (name, ftype = "file", hidden = false) => ({ name, ftype, size: 10, mtime: 100, owner: "user", perms: "-rw-r--r--", hidden });
let fsys;
let ui;
let toasts;
const step = (fn) => act(async () => void (await fn()));
const textOf = (n) => n.findAll((x) => typeof x.children[0] === "string").map((x) => x.children[0]).join("|");
const pane = (i) => ui.root.findAllByProps({ className: "pane" })[i];
const rows = (i) => pane(i).findAll((n) => typeof n.props.className === "string" && n.props.className.startsWith("frow"));
const nameOf = (r) => r.findByProps({ className: "fname" }).findAllByType("span").at(-1).children.join("");
const row = (i, name) => rows(i).find((r) => nameOf(r) === name || nameOf(r) === name + "/");
const selected = (i) => rows(i).filter((r) => r.props.className.includes("selected")).map(nameOf);
const ev = (o = {}) => ({ preventDefault() {}, stopPropagation() {}, target: { tagName: "DIV" }, ...o });
const list = (i) => pane(i).findByProps({ className: "pane-list" });
const keys = (i, o) => step(() => list(i).props.onKeyDown(ev(o)));
const click = (i, name, o = {}) => step(() => row(i, name).props.onClick(ev(o)));
const titled = (i, title) => pane(i).find((n) => n.props.title === title && typeof n.props.onClick === "function");
const dialogInput = () => ui.root.findAll((n) => n.type === "input" && n.props.className === "mono")[0];
const hasDialogInput = () => ui.root.findAll((n) => n.type === "input" && n.props.className === "mono").length > 0;
const type = (value) => step(() => dialogInput().props.onChange({ target: { value } }));
const enter = () => step(() => dialogInput().props.onKeyDown({ key: "Enter" }));
const btn = (label) =>
  ui.root.findAll((n) => typeof n.props.onClick === "function" && n.children.some((c) => typeof c === "string" && c.startsWith(label)))[0];
const menuItems = () => ui.root.findAll((n) => n.props.role === "menuitem");
const itemLabel = (n) => n.findAllByType("span")[1].children.join("");
const side = { L: 0, R: 1 };

beforeEach(() => {
  toasts = [];
  fsys = {
    L: { "/home": [entry("docs", "dir"), entry("a.txt"), entry("b.txt"), entry("c.txt"), entry(".hid", "file", true)], "/home/docs": [] },
    R: { "/": [entry("etc", "dir"), entry("x.conf"), entry("y.conf"), entry("z.conf")], "/etc": [] },
    text: { "/home/a.txt": "local text", "/x.conf": "server text" },
  };
  const store = (s) => (d) => (fsys[s][d] ? fsys[s][d].map((e) => ({ ...e })) : Promise.reject("NOT_FOUND"));
  const add = (s, d, e) => {
    if (fsys[s][d].some((x) => x.name === e.name)) return Promise.reject("CONFLICT");
    fsys[s][d].push(e);
    return Promise.resolve();
  };
  const move = (s, fd, fn, td, tn) => {
    if (fsys[s][td].some((x) => x.name === tn)) return Promise.reject("CONFLICT");
    const i = fsys[s][fd].findIndex((x) => x.name === fn);
    const [e] = fsys[s][fd].splice(i, 1);
    fsys[s][td].push({ ...e, name: tn });
    return Promise.resolve();
  };
  Object.assign(ipc, {
    homeDir: async () => "/home",
    localList: async (d) => store("L")(d),
    sftpList: async (_s, d) => store("R")(d),
    localMakeDir: vi.fn((d, n) => add("L", d, entry(n, "dir"))),
    sftpMakeDir: vi.fn((_s, d, n) => add("R", d, entry(n, "dir"))),
    localCreateFile: vi.fn(async (d, n) => (await add("L", d, entry(n)), { direct: false, warning: null })),
    sftpCreateFile: vi.fn(async (_s, d, n) => (await add("R", d, entry(n)), { direct: false, warning: null })),
    localMove: vi.fn((fd, fn, td, tn) => move("L", fd, fn, td, tn)),
    sftpMove: vi.fn((_s, fd, fn, td, tn) => move("R", fd, fn, td, tn)),
    localReadText: vi.fn(async (p) => ({ text: fsys.text[p], lossy: false, mtime: 100, mtimeNs: 0, size: 10 })),
    sftpReadText: vi.fn(async (_s, p) => ({ text: fsys.text[p], lossy: false, mtime: 100, mtimeNs: 0, size: 10 })),
    localWriteText: vi.fn(async (p, c) => ((fsys.text[p] = c), { direct: false, warning: null })),
    sftpWriteText: vi.fn(async (_s, p, c) => ((fsys.text[p] = c), { direct: false, warning: null })),
    localStat: vi.fn(async (p) => ({ name: p.split("/").pop(), path: p, ftype: "file", size: 10, mtime: 100, mode: 0o100644, perms: "", owner: "", children: null, target: null, error: null })),
    sftpStat: vi.fn(async (_s, p) => ({ name: p.split("/").pop(), path: p, ftype: "file", size: 10, mtime: 100, mode: 0o100644, perms: "-rw-r--r--", owner: "root", children: null, target: null, error: null })),
    sftpChmod: vi.fn(async () => {}),
  });
});

async function mount(extra = {}) {
  const { FilesView } = await import("./components/FilesView");
  await step(() => {
    ui = create(<FilesView server={server} toast={(m, e) => toasts.push([m, !!e])} {...extra} />);
  });
}
afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
});

for (const s of ["L", "R"]) {
  const i = side[s];
  const dir = s === "L" ? "/home" : "/";
  const make = s === "L" ? () => ipc.localMakeDir : () => ipc.sftpMakeDir;
  const mkfile = s === "L" ? () => ipc.localCreateFile : () => ipc.sftpCreateFile;
  const mv = s === "L" ? () => ipc.localMove : () => ipc.sftpMove;
  const first = s === "L" ? "a.txt" : "x.conf";
  const tail = (fn) => fn.mock.calls.at(-1).slice(s === "R" ? 1 : 0);

  it(`${s}: create folder and select it`, async () => {
    await mount();
    await step(() => titled(i, "Новая папка").props.onClick());
    await type("новая папка");
    await enter();
    expect(tail(make())).toEqual([dir, "новая папка"]);
    expect(hasDialogInput()).toBe(false);
    expect(selected(i)).toEqual(["новая папка/"]);
  });

  it(`${s}: create empty file, then rename it with F2`, async () => {
    await mount();
    await step(() => pane(i).findByProps({ className: "pane-list" }).props.onContextMenu(ev({ clientX: 1, clientY: 1 })));
    await step(() => menuItems().find((m) => itemLabel(m) === "Новый пустой файл").props.onClick());
    await type("n.txt");
    await enter();
    expect(tail(mkfile())).toEqual([dir, "n.txt"]);
    expect(selected(i)).toEqual(["n.txt"]);
    await keys(i, { key: "F2" });
    await type("m.txt");
    await enter();
    expect(tail(mv())).toEqual([dir, "n.txt", dir, "m.txt"]);
    expect(selected(i)).toEqual(["m.txt"]);
  });

  it(`${s}: existing name asks for another name and never offers replace`, async () => {
    await mount();
    await step(() => titled(i, "Новая папка").props.onClick());
    await type(first);
    await enter();
    expect(make()).not.toHaveBeenCalled();
    expect(btn("Заменить")).toBeUndefined();
    await step(() => btn("Сохранить под другим именем").props.onClick());
    expect(tail(make())).toEqual([dir, first.replace(/(\.\w+)$/, " (1)$1")]);
  });

  it(`${s}: conflict raised by the operation itself asks again`, async () => {
    await mount();
    const orig = make().getMockImplementation();
    let once = true;
    make().mockImplementation((...a) => {
      if (once) {
        once = false;
        fsys[s][dir].push(entry("race", "dir"));
        return Promise.reject("CONFLICT");
      }
      return orig(...a);
    });
    await step(() => titled(i, "Новая папка").props.onClick());
    await type("race");
    await enter();
    expect(btn("Сохранить под другим именем")).toBeDefined();
    await step(() => btn("Отмена").props.onClick());
    expect(make()).toHaveBeenCalledTimes(1);
  });

  it(`${s}: rename onto an existing name is refused without replacing`, async () => {
    await mount();
    await click(i, first);
    await keys(i, { key: "F2" });
    await type(s === "L" ? "b.txt" : "y.conf");
    await enter();
    expect(mv()).not.toHaveBeenCalled();
    expect(btn("Заменить")).toBeUndefined();
    await step(() => btn("Отмена").props.onClick());
    expect(mv()).not.toHaveBeenCalled();
  });

  it(`${s}: edit a file with Ctrl+S and warn about unsaved changes`, async () => {
    await mount();
    await step(() => row(i, first).props.onDoubleClick());
    const area = () => ui.root.findByType("textarea");
    expect(area().props.value).toBe(s === "L" ? "local text" : "server text");
    await step(() => area().props.onChange({ target: { value: "changed" } }));
    await step(() => area().props.onChange({ target: { value: "changed!" } }));
    const modal = ui.root.findByProps({ className: "modal" });
    await step(() => modal.props.onKeyDown({ ctrlKey: true, code: "KeyS", key: "s", preventDefault() {} }));
    const write = s === "L" ? ipc.localWriteText : ipc.sftpWriteText;
    expect(tail(write).slice(0, 2)).toEqual([s === "L" ? "/home/a.txt" : "/x.conf", "changed!"]);
    await step(() => area().props.onChange({ target: { value: "more" } }));
    await step(() => ui.root.findAllByProps({ className: "modal-x" })[0].props.onClick());
    expect(ui.root.findAllByProps({ role: "alertdialog" })).toHaveLength(1);
    expect(write).toHaveBeenCalledTimes(1);
    await step(() => btn("Отмена").props.onClick());
    expect(area().props.value).toBe("more");
    await step(() => ui.root.findAllByProps({ className: "modal-x" })[0].props.onClick());
    await step(() => btn("Не сохранять").props.onClick());
    expect(ui.root.findAllByType("textarea")).toHaveLength(0);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it(`${s}: shift range, ctrl toggle, up row and Ctrl+A`, async () => {
    await mount();
    await click(i, first);
    const last = s === "L" ? "c.txt" : "z.conf";
    await click(i, last, { shiftKey: true });
    expect(selected(i)).toHaveLength(3);
    expect(selected(i)).toContain(last);
    await click(i, first, { ctrlKey: true });
    expect(selected(i)).not.toContain(first);
    await keys(i, { key: "a", code: "KeyA", ctrlKey: true });
    expect(selected(i)).not.toContain("..");
    expect(selected(i).length).toBe(rows(i).filter((r) => nameOf(r) !== "..").length);
  });

  it(`${s}: right click keeps a group and replaces it for an outside row`, async () => {
    await mount();
    await click(i, first);
    const last = s === "L" ? "c.txt" : "z.conf";
    await click(i, last, { shiftKey: true });
    const group = selected(i);
    await step(() => row(i, last).props.onContextMenu(ev({ clientX: 1, clientY: 1 })));
    expect(selected(i)).toEqual(group);
    expect(menuItems().find((m) => itemLabel(m) === "Переименовать").props["aria-disabled"]).toBe(true);
    await step(() => ui.root.findByProps({ className: "menu-backdrop" }).props.onClick());
    await step(() => row(i, s === "L" ? "docs" : "etc").props.onContextMenu(ev({ clientX: 1, clientY: 1 })));
    expect(selected(i)).toEqual([s === "L" ? "docs/" : "etc/"]);
  });

  it(`${s}: hotkeys are ignored in inputs and work in the list`, async () => {
    await mount();
    await click(i, first);
    await keys(i, { key: "F2", target: { tagName: "INPUT" } });
    await keys(i, { key: "N", code: "KeyN", ctrlKey: true, shiftKey: true, target: { tagName: "TEXTAREA" } });
    expect(hasDialogInput()).toBe(false);
    await keys(i, { key: "a", code: "KeyA", ctrlKey: true, target: { tagName: "INPUT" } });
    expect(selected(i)).toEqual([first]);
    await keys(i, { key: "N", code: "KeyN", ctrlKey: true, shiftKey: true });
    expect(hasDialogInput()).toBe(true);
    expect(dialogInput().props.value).toBe("");
  });

  it(`${s}: properties show path and type`, async () => {
    await mount();
    await click(i, first);
    await step(() => pane(i).findAllByProps({ className: "link" }).find((n) => n.children.includes("Свойства")).props.onClick());
    expect(textOf(ui.root)).toContain(s === "L" ? "/home/a.txt" : "/x.conf");
  });
}

it("the up row is not selectable and filtered rows are excluded from the group", async () => {
  await mount();
  await step(() => row(0, "docs").props.onDoubleClick());
  expect(rows(0).map(nameOf)).toContain("..");
  await click(0, "..");
  expect(selected(0)).toEqual([]);
  await step(() => row(0, "..").props.onDoubleClick());
  const filter = pane(0).findAllByType("input")[0];
  await step(() => filter.props.onChange({ target: { value: "a.t" } }));
  await keys(0, { key: "a", code: "KeyA", ctrlKey: true });
  expect(selected(0)).toEqual(["a.txt"]);
  expect(pane(0).findByProps({ className: "pane-sel" }).findAllByType("b")[0].children).toEqual(["1"]);
});

it("changing folder clears the selection and sort toggles order", async () => {
  await mount();
  await click(0, "a.txt");
  await step(() => row(0, "docs").props.onDoubleClick());
  expect(selected(0)).toEqual([]);
  await step(() => row(0, "..").props.onDoubleClick());
  const th = pane(0).findAllByProps({ className: "pane-th" });
  await step(() => th[0].props.onClick());
  expect(rows(0).map(nameOf).slice(0, 3)).toEqual(["..", "docs/", "c.txt"]);
});

it("remote chmod needs a confirmation step", async () => {
  await mount();
  await click(1, "x.conf");
  await step(() => pane(1).findAllByProps({ className: "link" }).find((n) => n.children.includes("Свойства")).props.onClick());
  await step(() => btn("Изменить права…").props.onClick());
  await step(() => ui.root.findAll((n) => n.type === "input" && n.props.className === "mono")[0].props.onChange({ target: { value: "600" } }));
  await step(() => btn("Далее").props.onClick());
  expect(ipc.sftpChmod).not.toHaveBeenCalled();
  await step(() => btn("Подтвердить").props.onClick());
  expect(ipc.sftpChmod).toHaveBeenCalledWith(server, "/x.conf", 0o600);
});

it("a created name hidden by the filter is reported", async () => {
  await mount();
  const filter = pane(0).findAllByType("input")[0];
  await step(() => filter.props.onChange({ target: { value: "a.t" } }));
  await step(() => titled(0, "Новая папка").props.onClick());
  await type("zzz");
  await enter();
  expect(toasts.some(([m]) => m.startsWith("Фильтр скрывает"))).toBe(true);
});

it("a case-only rename on a case-insensitive side is not a conflict", async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { platform: "MacIntel", userAgent: "" }, configurable: true });
  try {
    await mount();
    await click(0, "a.txt");
    await keys(0, { key: "F2" });
    await type("A.txt");
    await enter();
    expect(btn("Сохранить под другим именем")).toBeUndefined();
    expect(ipc.localMove).toHaveBeenCalledWith("/home", "a.txt", "/home", "A.txt");
  } finally {
    if (saved) Object.defineProperty(globalThis, "navigator", saved);
    else delete globalThis.navigator;
  }
});

const openEditor = async (name = "a.txt") => {
  await mount();
  await step(() => row(0, name).props.onDoubleClick());
};
const area = () => ui.root.findByType("textarea");
const ctrlS = () => step(() => ui.root.findByProps({ className: "modal" }).props.onKeyDown({ ctrlKey: true, code: "KeyS", key: "s", preventDefault() {} }));

it("a non-UTF-8 file opens read-only with an explanation", async () => {
  ipc.localReadText.mockImplementation(async () => ({ text: "x�", lossy: true }));
  await openEditor();
  expect(area().props.readOnly).toBe(true);
  expect(textOf(ui.root)).toContain("не в UTF-8");
  await step(() => ui.root.findByProps({ className: "modal" }).props.onKeyDown({ ctrlKey: true, code: "KeyS", key: "s", preventDefault() {} }));
  expect(ipc.localWriteText).not.toHaveBeenCalled();
});

it("CRLF files are saved with CRLF", async () => {
  ipc.localReadText.mockImplementation(async () => ({ text: "a\r\nb\r\n", lossy: false, mtime: 100, mtimeNs: 0, size: 10 }));
  await openEditor();
  expect(area().props.value).toBe("a\nb\n");
  await step(() => area().props.onChange({ target: { value: "a\nb\nc\n" } }));
  await ctrlS();
  expect(ipc.localWriteText.mock.calls[0][1]).toBe("a\r\nb\r\nc\r\n");
});

it("a file changed on disk asks before overwriting", async () => {
  await openEditor();
  await step(() => area().props.onChange({ target: { value: "mine" } }));
  ipc.localStat.mockImplementation(async (p) => ({ name: "a.txt", path: p, ftype: "file", size: 99, mtime: 500, mode: 0, perms: "", owner: "", children: null, target: null, error: null }));
  await ctrlS();
  expect(ipc.localWriteText).not.toHaveBeenCalled();
  expect(textOf(ui.root)).toContain("Файл изменён на диске");
  await step(() => btn("Перезаписать").props.onClick());
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
});

it("a file deleted from disk asks before being created again", async () => {
  await openEditor();
  await step(() => area().props.onChange({ target: { value: "mine" } }));
  ipc.localStat.mockImplementation(async () => Promise.reject("NOT_FOUND"));
  await ctrlS();
  expect(ipc.localWriteText).not.toHaveBeenCalled();
  expect(textOf(ui.root)).toContain("Файл удалён");
  await step(() => btn("Создать заново").props.onClick());
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
});

it("a dirty editor blocks navigation until the user decides", async () => {
  const { guarded } = await import("./navGuard");
  await openEditor();
  await step(() => area().props.onChange({ target: { value: "mine" } }));
  const go = vi.fn();
  await step(() => guarded(go));
  expect(go).not.toHaveBeenCalled();
  await step(() => btn("Отмена").props.onClick());
  expect(go).not.toHaveBeenCalled();
  await step(() => guarded(go));
  await step(() => btn("Сохранить").props.onClick());
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
  expect(go).toHaveBeenCalledTimes(1);
  await step(() => area().props.onChange({ target: { value: "again" } }));
  await step(() => guarded(go));
  await step(() => btn("Не сохранять").props.onClick());
  expect(go).toHaveBeenCalledTimes(2);
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
});

it("a clean editor does not block navigation", async () => {
  const { guarded } = await import("./navGuard");
  await openEditor();
  const go = vi.fn();
  guarded(go);
  expect(go).toHaveBeenCalledTimes(1);
});

it("rename holds both the source and the target while it runs", async () => {
  const { BusyPaths } = await import("./busyPaths");
  const busy = new BusyPaths(false);
  let release;
  ipc.localMove.mockImplementation(() => new Promise((r) => (release = r)));
  await mount({ busy });
  await click(0, "a.txt");
  await keys(0, { key: "F2" });
  await type("z.txt");
  const pendingEnter = enter();
  await step(() => new Promise((r) => setTimeout(r, 10)));
  expect(busy.has("local", "a", "/home/a.txt")).toBe(true);
  expect(busy.has("local", "a", "/home/z.txt")).toBe(true);
  release();
  await pendingEnter;
  expect(busy.size).toBe(0);
});

it("special files are not opened on double click", async () => {
  fsys.L["/home"].push(entry("fifo", "other"));
  await mount();
  await step(() => row(0, "fifo").props.onDoubleClick());
  expect(ipc.localReadText).not.toHaveBeenCalled();
  expect(ui.root.findAllByType("textarea")).toHaveLength(0);
});

it("properties show an error reported by stat", async () => {
  ipc.localStat.mockImplementation(async (p) => ({ name: "a.txt", path: p, ftype: "other", size: 0, mtime: 0, mode: 0, perms: "", owner: "", children: null, target: null, error: "DENIED\tno access" }));
  await mount();
  await click(0, "a.txt");
  await step(() => pane(0).findAllByProps({ className: "link" }).find((n) => n.children.includes("Свойства")).props.onClick());
  expect(textOf(ui.root)).toContain("no access");
});

it("cancelling the conflict returns to the name dialog with the typed text", async () => {
  await mount();
  await step(() => titled(0, "Новая папка").props.onClick());
  await type("a.txt");
  await enter();
  await step(() => btn("Отмена").props.onClick());
  expect(hasDialogInput()).toBe(true);
  expect(dialogInput().props.value).toBe("a.txt");
});

it("Enter during IME composition does not submit", async () => {
  await mount();
  await step(() => titled(0, "Новая папка").props.onClick());
  await type("новая");
  await step(() => dialogInput().props.onKeyDown({ key: "Enter", nativeEvent: { isComposing: true } }));
  expect(ipc.localMakeDir).not.toHaveBeenCalled();
});

it("scroll position is kept in the tab memory", async () => {
  const { PaneMemory } = await import("./paneMemory");
  const { connKey } = await import("./pollState");
  const memory = new PaneMemory();
  await mount({ memory, tabId: "t1" });
  await step(() => list(0).props.onScroll({ currentTarget: { scrollTop: 120 } }));
  await step(() => ui.unmount());
  ui = null;
  expect(memory.read("t1", connKey(server)).view.local.scroll).toBe(120);
});

const statOf = (p, extra = {}) => ({ name: "a.txt", path: p, ftype: "file", size: 10, mtime: 100, mtimeNs: 0, mode: 0, perms: "", owner: "", children: null, target: null, error: null, ...extra });
const edit = (v) => step(() => area().props.onChange({ target: { value: v } }));

it("the check before saving follows links and the file is read with its own stamp in one call", async () => {
  await openEditor();
  expect(ipc.localStat).not.toHaveBeenCalled();
  await edit("mine");
  await ctrlS();
  expect(ipc.localStat).toHaveBeenCalledWith("/home/a.txt", true);
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
});

it("a stamp that was not obtained on open asks instead of silently saving", async () => {
  ipc.localReadText.mockImplementation(async () => ({ text: "x", lossy: false, mtime: null, mtimeNs: 0, size: null }));
  await openEditor();
  await edit("mine");
  await ctrlS();
  expect(ipc.localWriteText).not.toHaveBeenCalled();
  expect(textOf(ui.root)).toContain("Не удалось проверить, не изменён ли файл");
  await step(() => btn("Отмена").props.onClick());
  expect(ipc.localWriteText).not.toHaveBeenCalled();
  await ctrlS();
  await step(() => btn("Перезаписать").props.onClick());
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
});

it("a change inside the same second is seen through the nanoseconds", async () => {
  ipc.localReadText.mockImplementation(async () => ({ text: "x", lossy: false, mtime: 100, mtimeNs: 5, size: 10 }));
  await openEditor();
  await edit("mine");
  ipc.localStat.mockImplementation(async (p) => statOf(p, { mtimeNs: 6 }));
  await ctrlS();
  expect(textOf(ui.root)).toContain("Файл изменён на диске");
  expect(ipc.localWriteText).not.toHaveBeenCalled();
});

it("after a save the new reference is the stat taken right after the write", async () => {
  await openEditor();
  await edit("mine");
  ipc.localStat.mockImplementation(async (p) => statOf(p, { size: 4, mtime: 200 }));
  ipc.localStat.mockImplementationOnce(async (p) => statOf(p));
  await ctrlS();
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
  await edit("mine2");
  await ctrlS();
  expect(ipc.localWriteText).toHaveBeenCalledTimes(2);
  expect(textOf(ui.root)).not.toContain("изменён на диске");
});

it("a size after the write that does not match what was written makes the next save ask", async () => {
  await openEditor();
  await edit("mine");
  ipc.localStat.mockImplementation(async (p) => statOf(p, { size: 999, mtime: 200 }));
  ipc.localStat.mockImplementationOnce(async (p) => statOf(p));
  await ctrlS();
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
  await edit("again");
  await ctrlS();
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
  expect(textOf(ui.root)).toContain("Не удалось проверить, не изменён ли файл");
  await step(() => btn("Перезаписать").props.onClick());
  expect(ipc.localWriteText).toHaveBeenCalledTimes(2);
});

it("a failed stat after the write also makes the next save ask", async () => {
  await openEditor();
  await edit("mine");
  ipc.localStat.mockImplementation(async () => Promise.reject("boom"));
  ipc.localStat.mockImplementationOnce(async (p) => statOf(p));
  await ctrlS();
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
  ipc.localStat.mockImplementation(async (p) => statOf(p, { size: 4, mtime: 200 }));
  await edit("again");
  await ctrlS();
  expect(textOf(ui.root)).toContain("Не удалось проверить, не изменён ли файл");
});

it("mixed line endings are announced and the first save needs a confirmation", async () => {
  ipc.localReadText.mockImplementation(async () => ({ text: "a\r\nb\nc\r\n", lossy: false, mtime: 100, mtimeNs: 0, size: 10 }));
  await openEditor();
  expect(textOf(ui.root)).toContain("Смешанные переводы строк — при сохранении будут приведены к CRLF");
  await edit("a\nb\nc\nd");
  await ctrlS();
  expect(ipc.localWriteText).not.toHaveBeenCalled();
  expect(textOf(ui.root)).toContain("Привести все к CRLF");
  await step(() => btn("Отмена").props.onClick());
  expect(ipc.localWriteText).not.toHaveBeenCalled();
  await ctrlS();
  await step(() => btn("Привести и сохранить").props.onClick());
  expect(ipc.localWriteText.mock.calls[0][1]).toBe("a\r\nb\r\nc\r\nd");
  await edit("again\nx");
  await ctrlS();
  expect(ipc.localWriteText).toHaveBeenCalledTimes(2);
});

it("uniform files show no line-ending warning and need no confirmation", async () => {
  await openEditor();
  expect(textOf(ui.root)).not.toContain("Смешанные");
  await edit("mine");
  await ctrlS();
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
});

it("a second navigation request while the question is open is refused, not left hanging", async () => {
  const { guarded } = await import("./navGuard");
  await openEditor();
  await edit("mine");
  const first = vi.fn();
  const second = vi.fn();
  await step(() => guarded(first));
  await step(() => guarded(second));
  await step(() => btn("Не сохранять").props.onClick());
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).not.toHaveBeenCalled();
  const third = vi.fn();
  await step(() => guarded(third));
  expect(textOf(ui.root)).toContain("Есть несохранённые изменения");
  await step(() => btn("Не сохранять").props.onClick());
  expect(third).toHaveBeenCalledTimes(1);
});

it("unmounting the editor with the question open releases the guard", async () => {
  const { guarded } = await import("./navGuard");
  await openEditor();
  await edit("mine");
  const first = vi.fn();
  await step(() => guarded(first));
  await step(() => ui.unmount());
  ui = null;
  const next = vi.fn();
  guarded(next);
  await step(() => Promise.resolve());
  expect(first).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
});

it("unmounting the editor while the save is in flight releases the guard with false", async () => {
  const { guarded } = await import("./navGuard");
  await openEditor();
  await edit("mine");
  let release;
  ipc.localWriteText.mockImplementation(() => new Promise((r) => (release = () => r({ direct: false, warning: null }))));
  const first = vi.fn();
  const cancelled = vi.fn();
  await step(() => guarded(first, { cancelled }));
  await step(() => btn("Сохранить").props.onClick());
  await step(() => ui.unmount());
  ui = null;
  expect(cancelled).toHaveBeenCalledTimes(1);
  await step(() => release());
  expect(first).not.toHaveBeenCalled();
});

it("a save that fails during the leave question returns the user to the editor", async () => {
  const { guarded } = await import("./navGuard");
  await openEditor();
  await edit("mine");
  ipc.localWriteText.mockImplementation(async () => Promise.reject("DENIED\tno"));
  const first = vi.fn();
  const cancelled = vi.fn();
  await step(() => guarded(first, { cancelled }));
  await step(() => btn("Сохранить").props.onClick());
  expect(first).not.toHaveBeenCalled();
  expect(cancelled).toHaveBeenCalledTimes(1);
  expect(area().props.value).toBe("mine");
  const next = vi.fn();
  await step(() => guarded(next));
  await step(() => btn("Не сохранять").props.onClick());
  expect(next).toHaveBeenCalledTimes(1);
});

it("a save that hangs for 30 seconds gives the user back the editor with an error", async () => {
  vi.useFakeTimers();
  try {
    const { guarded } = await import("./navGuard");
    await openEditor();
    await edit("mine");
    ipc.localWriteText.mockImplementation(() => new Promise(() => {}));
    const first = vi.fn();
    const cancelled = vi.fn();
    await step(() => guarded(first, { cancelled }));
    await step(() => btn("Сохранить").props.onClick());
    expect(cancelled).not.toHaveBeenCalled();
    await step(() => vi.advanceTimersByTimeAsync(30001));
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(toasts.some(([m, e]) => e && m.includes("30 с"))).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
