import { it, expect, vi, afterEach } from "vitest";
import { act, create } from "react-test-renderer";
import { PollEngine } from "./pollState";
import { DEFAULT_SETTINGS } from "./types";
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
    localList: async () => [entry("local.txt")],
    sftpList: async (s, p) => {
      if (p !== "/") throw Error("denied");
      return [entry("locked", "dir"), entry("report.txt")];
    },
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
it("host edited with open terminal", async () => {
  await start();
  await step(() => by("srv-row")[0].props.onClick());
  await step(() => by("srv-edit")[0].props.onClick({ stopPropagation() {} }));
  await step(() =>
    ui.root
      .findByProps({ placeholder: "10.0.1.14" })
      .props.onChange({ target: { value: "new.example" } }),
  );
  await step(() =>
    ui.root.findAll((n) => n.children.includes("Сохранить"))[0].props.onClick(),
  );
  await step(() =>
    ui.root.findAll((n) => n.children.includes("Закрыть и сохранить"))[0].props.onClick(),
  );
  console.log(
    "termOpen",
    ipc.termOpen.mock.calls.map((x) => x[0].host),
    "termClose",
    ipc.termClose.mock.calls,
    "label",
    by("statusbar")[0]?.findAllByType("span")[3]?.children.join(""),
  );
  expect(ipc.termClose).toHaveBeenCalledWith(ipc.termOpen.mock.calls[0][1]);
});
it("delete active server with other tab", async () => {
  await start();
  await step(() => by("srv-row")[0].props.onClick());
  await step(() => by("srv-row")[0].props.onClick());
  await step(() => by("srv-edit")[1].props.onClick({ stopPropagation() {} }));
  for (const label of ["Удалить", "Точно удалить?"])
    await step(() =>
      ui.root.findAll((n) => n.children.includes(label))[0].props.onClick(),
    );
  console.log("remaining", by("tab").length, "active", by("tab active").length);
  expect(by("tab active")).toHaveLength(1);
});
it("delayed success after sleep", async () => {
  let resolve;
  const engine = new PollEngine({
    fetch: () => new Promise((r) => (resolve = r)),
    settings: () => DEFAULT_SETTINGS,
    publish() {},
    notify() {},
    friendly: () => null,
  });
  engine.init([a]);
  engine.beginCycle(1000, 5);
  const before = engine.poll(a, false);
  engine.beginCycle(51000, 5);
  resolve({ out: sample, ms: 10 });
  await before;
  console.log(
    "after wake",
    engine.runtimes.a.stale,
    engine.runtimes.a.hist.load,
  );
  expect(engine.runtimes.a.stale).toBe(true);
});
const files = async () => {
  await start();
  const { FilesView } = await import("./components/FilesView");
  await step(() => ui.update(<FilesView server={a} toast={() => {}} />));
};
const row = (name) =>
  ui.root.findAll(
    (n) =>
      n.props.className === "frow" &&
      JSON.stringify(
        n.findByProps({ className: "fname" }).findAllByType("span").at(-1)
          .children,
      ).includes(name),
  )[0];
it("failed remote path should keep original folder", async () => {
  await files();
  await step(() => row("locked").props.onDoubleClick());
  console.log(
    "after denied",
    by("pane-path")[1].children,
    "prior row visible",
    !!row("report.txt"),
  );
  expect(by("pane-path")[1].children).toEqual(["/"]);
});
it("upload and download paths", async () => {
  await files();
  await step(() => row("local.txt").props.onClick());
  await step(() => by("btn-ghost")[0].props.onClick());
  await step(() => row("report.txt").props.onClick());
  await step(() => by("btn-ghost")[1].props.onClick());
  expect(ipc.sftpUpload).toHaveBeenCalledWith(
    a,
    "/home/local.txt",
    "/local.txt",
    "create",
    false,
  );
  expect(ipc.sftpDownload).toHaveBeenCalledWith(
    a,
    "/report.txt",
    "/home/report.txt",
    "create",
    false,
  );
});
it("SFTP file drop after changing host", async () => {
  await start();
  const { Sidebar } = await import("./components/Sidebar");
  await step(() => ui.root.findByType(Sidebar).props.onOpenTab(a.id, "files"));
  await step(() => by("srv-edit")[0].props.onClick({ stopPropagation() {} }));
  await step(() =>
    ui.root
      .findByProps({ placeholder: "10.0.1.14" })
      .props.onChange({ target: { value: "new.example" } }),
  );
  await step(() =>
    ui.root.findAll((n) => n.children.includes("Сохранить"))[0].props.onClick(),
  );
  await step(() =>
    ui.root.findAll((n) => n.children.includes("Закрыть и сохранить"))[0].props.onClick(),
  );
  await step(() =>
    drag.fn({ payload: { type: "drop", paths: ["/home/item.txt"] } }),
  );
  console.log(
    "SFTP drop after host change",
    ipc.sftpUpload.mock.calls.map((x) => x[0].host),
  );
  expect(ipc.sftpUpload.mock.calls.at(-1)?.[0].host).not.toBe(a.host);
});
it("SFTP late first response after faster second response", async () => {
  await files();
  let resolveA;
  ipc.sftpList = async (s, p) =>
    p === "/locked" ? new Promise((r) => (resolveA = r)) : [entry("right.txt")];
  await step(() => row("locked").props.onDoubleClick());
  await step(() => by("pane")[1].findByProps({ className: "pane-path" }).props.onClick());
  const field = ui.root.findAll((n) => n.type === "input" && n.props["aria-label"] === "Адрес")[0];
  await step(() => field.props.onChange({ target: { value: "/other" } }));
  await step(() => field.props.onKeyDown({ key: "Enter" }));
  await step(() => resolveA([entry("wrong.txt")]));
  console.log("late result", by("pane-path")[1].children, !!row("wrong.txt"));
  expect(!!row("wrong.txt")).toBe(false);
  expect(by("pane-path")[1].children).toEqual(["/other"]);
});
it("SFTP overwrite should prompt before invoking transport", async () => {
  await files();
  ipc.localList = async () => [entry("report.txt")];
  await step(() =>
    by("pane")[0]
      .findAllByProps({ className: "frow" })[0]
      .props.onDoubleClick(),
  );
  expect(
    ui.root.findAll(
      (n) =>
        n.props.className === "frow" &&
        n
          .findByProps({ className: "fname" })
          .findAllByType("span")
          .at(-1)
          .children.includes("report.txt"),
    ),
  ).toHaveLength(2);
  await step(() => row("report.txt").props.onClick());
  await step(() => by("btn-ghost")[0].props.onClick());
  console.log(
    "same-name upload dispatched",
    ipc.sftpUpload.mock.calls.map((x) => x.slice(1)),
  );
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
});

const openEditor = async () => {
  await step(() => by("srv-edit")[0].props.onClick({ stopPropagation() {} }));
};
const save = async () =>
  step(() => ui.root.findAll((n) => n.children.includes("Сохранить"))[0].props.onClick());

it("renaming a server keeps open terminals without a dialog", async () => {
  await start();
  await step(() => by("srv-row")[0].props.onClick());
  await openEditor();
  await step(() =>
    ui.root.findByProps({ placeholder: "10.0.1.14" }).props.onChange({ target: { value: a.host } }),
  );
  await save();
  expect(ipc.termClose).not.toHaveBeenCalled();
  expect(ipc.disconnect).not.toHaveBeenCalled();
  expect(ui.root.findAll((n) => n.children.includes("Закрыть и сохранить"))).toHaveLength(0);
});

it("cancelling the dialog keeps the old host and sessions", async () => {
  await start();
  await step(() => by("srv-row")[0].props.onClick());
  await openEditor();
  await step(() =>
    ui.root.findByProps({ placeholder: "10.0.1.14" }).props.onChange({ target: { value: "new.example" } }),
  );
  await save();
  await step(() => ui.root.findAll((n) => n.children.includes("Отмена"))[0].props.onClick());
  expect(ipc.termClose).not.toHaveBeenCalled();
  expect(ipc.disconnect).not.toHaveBeenCalled();
});

it("confirming reopens the terminal under a new id on the new host", async () => {
  await start();
  await step(() => by("srv-row")[0].props.onClick());
  await openEditor();
  await step(() =>
    ui.root.findByProps({ placeholder: "10.0.1.14" }).props.onChange({ target: { value: "new.example" } }),
  );
  await save();
  await step(() =>
    ui.root.findAll((n) => n.children.includes("Закрыть и сохранить"))[0].props.onClick(),
  );
  const calls = ipc.termOpen.mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[1][0].host).toBe("new.example");
  expect(calls[1][1]).not.toBe(calls[0][1]);
  expect(ipc.termClose).toHaveBeenCalledWith(calls[0][1]);
});

const conflictSetup = async () => {
  await files();
  ipc.localList = async () => [entry("report.txt")];
  await step(() =>
    by("pane")[0].findAllByProps({ className: "frow" })[0].props.onDoubleClick(),
  );
  await step(() => row("report.txt").props.onClick());
  await step(() => by("btn-ghost")[0].props.onClick());
};
const press = async (prefix) =>
  step(() =>
    ui.root
      .findAll((n) => typeof n.props.onClick === "function" && n.children.join("").startsWith(prefix))[0]
      .props.onClick(),
  );

it("replace sends the original name", async () => {
  await conflictSetup();
  await press("Заменить");
  expect(ipc.sftpUpload).toHaveBeenCalledWith(a, "/report.txt", "/report.txt", "replace", false);
});

it("save as sends a free copy name", async () => {
  await conflictSetup();
  await press("Сохранить как");
  expect(ipc.sftpUpload).toHaveBeenCalledWith(a, "/report.txt", "/report (1).txt", "create", false);
});

it("cancel sends nothing", async () => {
  await conflictSetup();
  await press("Отмена");
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
});

it("transfers are blocked while a folder is loading", async () => {
  await files();
  let release;
  ipc.sftpList = () => new Promise((r) => (release = r));
  await step(() => row("locked").props.onDoubleClick());
  await step(() => row("local.txt").props.onClick());
  await step(() => by("btn-ghost")[0].props.onClick());
  await step(() => drag.fn({ payload: { type: "drop", paths: ["/home/item.txt"] } }));
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
  await step(() => release([]));
});
it("rename the actual name field keeps current session", async () => {
  await start();
  await step(() => by("srv-row")[0].props.onClick());
  await openEditor();
  await step(() =>
    ui.root
      .findByProps({ placeholder: "prod-web-01" })
      .props.onChange({ target: { value: "RENAMED" } }),
  );
  await save();
  expect(by("statusbar")[0].findAllByType("span")[1].children).toContain(
    "RENAMED",
  );
  expect(ipc.termClose).not.toHaveBeenCalled();
  expect(ipc.termOpen).toHaveBeenCalledTimes(1);
});
it("ask before uploading a file created on the host after the listing", async () => {
  await files();
  ipc.sftpList = vi.fn(async () => [entry("local.txt"), entry("report.txt")]);
  await step(() => row("local.txt").props.onClick());
  await step(() => by("btn-ghost")[0].props.onClick());
  console.log(
    "new remote list calls before upload",
    ipc.sftpList.mock.invocationCallOrder,
    "write",
    ipc.sftpUpload.mock.invocationCallOrder,
  );
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
});
it("ask before dropping a file created on the host after the listing", async () => {
  await files();
  ipc.sftpList = vi.fn(async () => [entry("local.txt"), entry("report.txt")]);
  await step(() =>
    drag.fn({ payload: { type: "drop", paths: ["/home/local.txt"] } }),
  );
  console.log(
    "new remote list calls before drop",
    ipc.sftpList.mock.invocationCallOrder,
    "write",
    ipc.sftpUpload.mock.invocationCallOrder,
  );
  expect(ipc.sftpUpload).not.toHaveBeenCalled();
});
it("do not proceed with download after failed fresh local list", async () => {
  await files();
  ipc.localList = vi.fn(async () => {
    throw new Error("unavailable");
  });
  await step(() => row("report.txt").props.onClick());
  await step(() => by("btn-ghost")[1].props.onClick());
  expect(ipc.sftpDownload).not.toHaveBeenCalled();
});
it("ask before downloading when fresh local list reveals conflict", async () => {
  await files();
  ipc.localList = vi.fn(async () => [entry("report.txt")]);
  await step(() => row("report.txt").props.onClick());
  await step(() => by("btn-ghost")[1].props.onClick());
  expect(ipc.sftpDownload).not.toHaveBeenCalled();
  await press("Отмена");
});

it("conflict from the backend returns to the dialog and sends nothing else", async () => {
  await files();
  let lists = 0;
  ipc.sftpList = vi.fn(async () => (++lists > 1 ? [entry("local.txt"), entry("report.txt")] : [entry("report.txt")]));
  let n = 0;
  ipc.sftpUpload = vi.fn(async () => {
    n++;
    if (n === 1) throw "CONFLICT";
    return { direct: false, warning: null };
  });
  await step(() => row("local.txt").props.onClick());
  await step(() => by("btn-ghost")[0].props.onClick());
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
  expect(ipc.sftpUpload.mock.calls[0][3]).toBe("create");
  await press("Отмена");
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
});

it("need-direct asks before writing without a temp file", async () => {
  await files();
  ipc.sftpUpload = vi.fn(async (_c, _l, _r, _m, allow) => {
    if (!allow) throw "NEED_DIRECT";
    return { direct: true, warning: null };
  });
  await step(() => row("local.txt").props.onClick());
  await step(() => by("btn-ghost")[0].props.onClick());
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
  await press("Продолжить");
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(2);
  expect(ipc.sftpUpload.mock.calls[1][4]).toBe(true);
});

it("need-direct cancelled writes nothing more", async () => {
  await files();
  ipc.sftpUpload = vi.fn(async () => {
    throw "NEED_DIRECT";
  });
  await step(() => row("local.txt").props.onClick());
  await step(() => by("btn-ghost")[0].props.onClick());
  await press("Отмена");
  expect(ipc.sftpUpload).toHaveBeenCalledTimes(1);
});
