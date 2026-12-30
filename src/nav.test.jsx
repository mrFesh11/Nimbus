import { it, expect, vi, afterEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
const { ipc, drag } = vi.hoisted(() => ({ ipc: {}, drag: { on: {} } }));
vi.mock("./ipc", () => ({ ipc, b64decode: (x) => x, b64encode: (x) => x }));
vi.mock("./components/UpdateBanner", () => ({ UpdateBanner: () => null }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    listen: async (ev, fn) => {
      drag.on[ev] = fn;
      return () => {};
    },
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
let wev;
const by = (className) => ui.root.findAllByProps({ className });
const step = async (fn) =>
  act(async () => {
    await fn();
  });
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
    termWrite: vi.fn(noop),
    homeDir: async () => "/home",
    localList: async () => [entry("l.txt")],
    sftpList: async () => [entry("r.txt")],
    closeAck: vi.fn(noop),
    closeDone: vi.fn(noop),
    hideWindow: vi.fn(noop),
    quitApp: vi.fn(noop),
    localReadText: async () => ({ text: "hello", lossy: false, mtime: 100, mtimeNs: 0, size: 10 }),
    localStat: async (p) => ({ name: "l.txt", path: p, ftype: "file", size: 10, mtime: 100, mtimeNs: 0, mode: 0, perms: "", owner: "", children: null, target: null, error: null }),
    localWriteText: vi.fn(async () => ({ direct: false, warning: null })),
  });
  const { default: App } = await import("./App");
  const { WindowEvents } = await import("./windowEvents");
  await step(() => {
    ui = create(<App />);
    wev = create(<WindowEvents />);
  });
}
afterEach(async () => {
  if (wev) await step(() => wev.unmount());
  wev = null;
  if (ui) await step(() => ui.unmount());
  ui = null;
});
const open = async (id, mode) => {
  const { Sidebar } = await import("./components/Sidebar");
  await step(() => ui.root.findByType(Sidebar).props.onOpenTab(id, mode));
};
const tabsNow = async () => {
  const { TabBar } = await import("./components/TabBar");
  const { tabs, activeTabId } = ui.root.findByType(TabBar).props;
  return { tabs, active: tabs.find((t) => t.id === activeTabId) };
};
const barButtons = () => ui.root.findAll((n) => n.type === "button" && "aria-pressed" in n.props);
const pressed = () =>
  barButtons()
    .filter((n) => n.props["aria-pressed"])
    .map((n) => n.props.title);

it("terminal to overview to SFTP and back keeps one terminal session", async () => {
  await start();
  await step(() => by("srv-row")[0].props.onClick());
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
  const { ModeBar } = await import("./components/ModeBar");
  const go = (mode) => step(() => ui.root.findByType(ModeBar).props.onOpen(a.id, mode));
  await go("overview");
  expect(pressed()).toEqual(["Обзор"]);
  await go("files");
  expect(pressed()).toEqual(["SFTP"]);
  await go("terminal");
  expect(pressed()).toEqual(["Терминал"]);
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
  expect(ipc.termClose).not.toHaveBeenCalled();
  expect((await tabsNow()).tabs).toHaveLength(3);
});

it("the four buttons are in the bar with name and address", async () => {
  await start();
  await open(a.id, "overview");
  expect(barButtons().map((n) => n.props.title)).toEqual(["Терминал", "Обзор", "Проводник", "SFTP"]);
  const texts = ui.root.findByProps({ className: "modebar" }).findAllByType("span").map((n) => n.children.join(""));
  expect(texts).toContain("A");
  expect(texts).toContain("ops@a.example");
});

it("overview of another server does not start its terminal", async () => {
  await start();
  await step(() => by("srv-row")[0].props.onClick());
  await open(b.id, "overview");
  await open(b.id, "files");
  expect(ipc.termOpen.mock.calls.map((c) => c[0].id)).toEqual(["a"]);
  expect((await tabsNow()).active.serverId).toBe("b");
});

it("choosing the same pair again does not add tabs", async () => {
  await start();
  await open(a.id, "files");
  await open(a.id, "overview");
  await open(a.id, "files");
  await open(a.id, "files");
  expect((await tabsNow()).tabs).toHaveLength(2);
  expect((await tabsNow()).active.mode).toBe("files");
});

it("sidebar icon opens only the chosen section", async () => {
  await start();
  const icon = ui.root.findAll((n) => n.props.className === "srv-mode" && n.props.title === "SFTP")[0];
  await step(() => icon.props.onClick({ stopPropagation() {} }));
  expect(ipc.termOpen).not.toHaveBeenCalled();
  expect((await tabsNow()).active).toMatchObject({ serverId: "a", mode: "files" });
});

it("bar is hidden on dashboard and snippets", async () => {
  await start();
  await open(a.id, "files");
  expect(barButtons()).toHaveLength(4);
  await open(null, "dashboard");
  expect(barButtons()).toHaveLength(0);
  await open(null, "snippets");
  expect(barButtons()).toHaveLength(0);
});

const removeServer = async (index) => {
  await step(() => by("srv-edit")[index].props.onClick({ stopPropagation() {} }));
  for (const label of ["Удалить", "Точно удалить?"])
    await step(() => ui.root.findAll((n) => n.children.includes(label))[0].props.onClick());
};

it("deleting the active server selects the nearest remaining tab", async () => {
  await start();
  await open(a.id, "overview");
  await open(b.id, "overview");
  await open(a.id, "files");
  await removeServer(0);
  const { tabs, active } = await tabsNow();
  expect(tabs.map((t) => t.serverId)).toEqual(["b"]);
  expect(active.serverId).toBe("b");
});

it("deleting a background server keeps the current tab", async () => {
  await start();
  await open(a.id, "overview");
  await open(b.id, "overview");
  const before = (await tabsNow()).active.id;
  await removeServer(0);
  const { tabs, active } = await tabsNow();
  expect(tabs).toHaveLength(1);
  expect(active.id).toBe(before);
});

it("closing the last tab shows the start screen", async () => {
  await start();
  await open(a.id, "overview");
  const { TabBar } = await import("./components/TabBar");
  const { tabs } = ui.root.findByType(TabBar).props;
  await step(() => ui.root.findByType(TabBar).props.onClose(tabs[0].id));
  expect(ui.root.findAllByType(TabBar)).toHaveLength(0);
  expect(barButtons()).toHaveLength(0);
  expect(ui.root.findAll((n) => n.children.includes("Выберите сервер слева или нажмите")).length).toBeGreaterThan(0);
});

const btnText = (label) => ui.root.findAll((n) => typeof n.props.onClick === "function" && n.children.some((c) => c === label))[0];
const dirtyEditor = async () => {
  await open(a.id, "files");
  const r = ui.root.findAll((n) => typeof n.props.className === "string" && n.props.className.startsWith("frow")).find((n) => n.findAllByType("span").some((s) => s.children.join("") === "l.txt"));
  await step(() => r.props.onDoubleClick());
  await step(() => ui.root.findByType("textarea").props.onChange({ target: { value: "changed" } }));
};

it("the app tells the backend the window events are handled and closes to the tray only after the guard", async () => {
  await start();
  expect(drag.on["app-close"]).toBeTypeOf("function");
  await step(() => drag.on["app-close"]({ payload: 1 }));
  expect(ipc.hideWindow).toHaveBeenCalledTimes(1);
  await dirtyEditor();
  await step(() => drag.on["app-close"]({ payload: 1 }));
  expect(ipc.hideWindow).toHaveBeenCalledTimes(1);
  await step(() => btnText("Отмена").props.onClick());
  expect(ipc.hideWindow).toHaveBeenCalledTimes(1);
  await step(() => drag.on["app-close"]({ payload: 1 }));
  await step(() => btnText("Не сохранять").props.onClick());
  expect(ipc.hideWindow).toHaveBeenCalledTimes(2);
});

it("quitting from the tray asks about unsaved text first", async () => {
  await start();
  await dirtyEditor();
  await step(() => drag.on["app-quit"]({ payload: 2 }));
  expect(ipc.quitApp).not.toHaveBeenCalled();
  await step(() => drag.on["app-quit"]({ payload: 2 }));
  expect(ipc.quitApp).not.toHaveBeenCalled();
  await step(() => btnText("Не сохранять").props.onClick());
  expect(ipc.quitApp).toHaveBeenCalledTimes(1);
});

it("deleting a server with unsaved text waits for the decision", async () => {
  await start();
  await dirtyEditor();
  await removeServer(0);
  expect(ipc.disconnect).not.toHaveBeenCalled();
  await step(() => btnText("Отмена").props.onClick());
  expect(ipc.disconnect).not.toHaveBeenCalled();
  expect((await tabsNow()).tabs.some((t) => t.serverId === "a")).toBe(true);
  await step(() => btnText("Точно удалить?").props.onClick());
  await step(() => btnText("Не сохранять").props.onClick());
  expect(ipc.disconnect).toHaveBeenCalledWith("a");
  const { TabBar } = await import("./components/TabBar");
  expect(ui.root.findAllByType(TabBar)).toHaveLength(0);
});

it("changing connection parameters with unsaved text asks about the text before the sessions dialog", async () => {
  await start();
  await dirtyEditor();
  const { ServerModal } = await import("./components/ServerModal");
  await step(() => by("srv-edit")[0].props.onClick({ stopPropagation() {} }));
  await step(() => ui.root.findByType(ServerModal).props.onSave({ ...a, host: "moved.example" }));
  expect(textAll()).not.toContain("Параметры подключения изменились");
  expect(textAll()).toContain("Есть несохранённые изменения");
  await step(() => btnText("Не сохранять").props.onClick());
  expect(textAll()).toContain("Параметры подключения изменились");
});

const textAll = () => ui.root.findAll((n) => n.children.some((c) => typeof c === "string")).map((n) => n.children.filter((c) => typeof c === "string").join("")).join("|");

it("Ctrl+K stays in the editor and does not open the palette over an overlay", async () => {
  const keys = [];
  const prev = doc.addEventListener;
  doc.addEventListener = (type, fn) => type === "keydown" && keys.push(fn);
  window.addEventListener = (type, fn) => type === "keydown" && keys.push(fn);
  try {
    await start();
    const { Palette } = await import("./components/Palette");
    const press = (target) => step(() => keys.at(-1)({ ctrlKey: true, key: "k", target, preventDefault() {} }));
    const inEditor = { closest: (sel) => (sel.includes(".editor-area") ? {} : null) };
    await press(inEditor);
    expect(ui.root.findAllByType(Palette)).toHaveLength(0);
    doc.querySelector = () => ({});
    await press({ closest: () => null });
    expect(ui.root.findAllByType(Palette)).toHaveLength(0);
    delete doc.querySelector;
    await press({ closest: () => null });
    expect(ui.root.findAllByType(Palette)).toHaveLength(1);
  } finally {
    doc.addEventListener = prev;
    delete window.addEventListener;
    window.addEventListener = prev;
  }
});

it("the backend is answered at once, before the unsaved-text question is settled", async () => {
  await start();
  await dirtyEditor();
  await step(() => drag.on["app-close"]({ payload: 7 }));
  expect(ipc.closeAck).toHaveBeenCalledWith(7);
  expect(ipc.hideWindow).not.toHaveBeenCalled();
  await step(() => btnText("Отмена").props.onClick());
  expect(ipc.closeDone).toHaveBeenCalledTimes(1);
});

it("a quit asked while the close question is open is not lost and wins", async () => {
  await start();
  await dirtyEditor();
  await step(() => drag.on["app-close"]({ payload: 3 }));
  await step(() => drag.on["app-quit"]({ payload: 4 }));
  expect(ipc.closeAck).toHaveBeenCalledWith(3);
  expect(ipc.closeAck).toHaveBeenCalledWith(4);
  await step(() => btnText("Не сохранять").props.onClick());
  expect(ipc.quitApp).toHaveBeenCalledTimes(1);
  expect(ipc.hideWindow).not.toHaveBeenCalled();
});

it("the update installation asks about unsaved text first", async () => {
  const { updates } = await import("./updater");
  const install = vi.spyOn(updates, "install").mockImplementation(async () => {});
  const { guarded } = await import("./navGuard");
  await start();
  await dirtyEditor();
  guarded(() => void updates.install(), { rank: 1 });
  expect(install).not.toHaveBeenCalled();
  await step(() => btnText("Не сохранять").props.onClick());
  expect(install).toHaveBeenCalledTimes(1);
});

it("quit while the editor is saving is not a cancel: the exit state stays, a notice is shown, and the editor is not closed", async () => {
  await start();
  let release;
  ipc.localWriteText = vi.fn(() => new Promise((r) => (release = () => r({ direct: false, warning: null }))));
  await dirtyEditor();
  await step(() => btnText("Сохранить (Ctrl+S)").props.onClick());
  expect(ipc.localWriteText).toHaveBeenCalledTimes(1);
  await step(() => drag.on["app-quit"]({ payload: 11 }));
  expect(ipc.closeAck).toHaveBeenCalledWith(11);
  expect(ipc.closeDone).not.toHaveBeenCalled();
  expect(ipc.quitApp).not.toHaveBeenCalled();
  const quitLabel = typeof navigator !== "undefined" && /mac/i.test(navigator.platform ?? "") ? "⌘Q" : "«Выход»";
  expect(textAll()).toContain(`Идёт сохранение — нажмите ${quitLabel} ещё раз, чтобы выйти без сохранения`);
  await step(() => drag.on["app-quit"]({ payload: 12 }));
  expect(ipc.closeDone).not.toHaveBeenCalled();
  await step(() => release());
});

it("quit while another editor question is open is busy and nothing reports a cancel", async () => {
  await start();
  await dirtyEditor();
  await step(() => ui.root.findByProps({ className: "modal-x" }).props.onClick());
  expect(textAll()).toContain("Есть несохранённые изменения");
  await step(() => drag.on["app-quit"]({ payload: 13 }));
  expect(ipc.closeDone).not.toHaveBeenCalled();
  expect(textAll()).toContain("В редакторе открыт вопрос — ответьте на него");
  await step(() => btnText("Отмена").props.onClick());
  expect(ipc.closeDone).not.toHaveBeenCalled();
});

it("closing the editor twice in the same tick opens one question and closes once", async () => {
  await start();
  await dirtyEditor();
  const x = ui.root.findByProps({ className: "modal-x" });
  await step(() => {
    x.props.onClick();
    x.props.onClick();
  });
  expect(ui.root.findAll((n) => n.props.role === "alertdialog" && n.type === "div")).toHaveLength(1);
  await step(() => btnText("Не сохранять").props.onClick());
  expect(ui.root.findAllByType("textarea")).toHaveLength(0);
});
