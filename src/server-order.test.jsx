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
const c = { ...a, id: "c", name: "C", host: "c.example" };
const listeners = new Map();
doc.addEventListener = (type, fn) => {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(fn);
};
doc.removeEventListener = (type, fn) => listeners.get(type)?.delete(fn);
const fire = (type, init) =>
  step(() => {
    (listeners.get(type) ?? new Set()).forEach((fn) => fn({ ...init }));
  });
const hosts = (kind) =>
  ui.root.findAll((n) => typeof n.type === "string" && n.props["data-reorder"] === kind && n.props["data-rid"]);
const ridsOf = (kind) => hosts(kind).map((n) => n.props["data-rid"]);
const rect = (kind, id) => {
  const i = ridsOf(kind).indexOf(id);
  return kind === "list"
    ? { left: 0, top: i * 40, width: 200, height: 36 }
    : { left: i * 100, top: 0, width: 90, height: 80 };
};
const createNodeMock = (el) => {
  const rid = el.props?.["data-rid"];
  if (rid) return { getBoundingClientRect: () => rect(el.props["data-reorder"], rid) };
  if (el.props?.style?.display === "grid")
    return { getBoundingClientRect: () => ({ left: 0, top: 0, right: 1000, bottom: 500 }) };
  if (el.props?.style?.overflowY === "auto" && el.props?.style?.padding === "0 8px 8px")
    return { getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 1000 }), scrollTop: 0 };
  return null;
};
let saved = null;
async function start(servers = [a, b, c], serverOrder) {
  Object.assign(ipc, {
    loadConfig: async () => ({ servers, ...(serverOrder ? { serverOrder } : {}) }),
    saveConfig: vi.fn(async (cfg) => {
      saved = cfg;
    }),
    connLogSetEnabled: noop,
    vaultStatus: async () => ({ exists: false, unlocked: false }),
    poll: async () => ({ out: sample, ms: 8 }),
    disconnect: vi.fn(noop),
    termOpen: vi.fn(noop),
    termClose: vi.fn(noop),
  });
  const { default: App } = await import("./App");
  await step(() => {
    ui = create(<App />, { createNodeMock });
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
const dragItem = async (kind, id, from, to, { release = true } = {}) => {
  const host = hosts(kind).find((n) => n.props["data-rid"] === id);
  await step(() => host.props.onPointerDown({ button: 0, clientX: from[0], clientY: from[1] }));
  await fire("pointermove", { clientX: to[0], clientY: to[1] });
  const click = { stopPropagation: vi.fn(), preventDefault: vi.fn() };
  if (release)
    await step(() => {
      (listeners.get("pointerup") ?? new Set()).forEach((fn) => fn({ clientX: to[0], clientY: to[1] }));
      host.props.onClickCapture(click);
    });
  return click;
};
const names = () => by("srv-name").map((n) => n.children.join(""));
const tabCount = async () => {
  const { TabBar } = await import("./components/TabBar");
  return ui.root.findByType(TabBar).props.tabs.length;
};

it("A,B,C -> C,A,B on the dashboard -> C,B,A in the list, kept after restart", async () => {
  await start();
  await open(null, "dashboard");
  expect(ridsOf("grid")).toEqual(["a", "b", "c"]);
  const tabs = await tabCount();
  const click = await dragItem("grid", "c", [245, 40], [5, 40]);
  expect(ridsOf("grid")).toEqual(["c", "a", "b"]);
  expect(ridsOf("list")).toEqual(["c", "a", "b"]);
  expect(names()).toEqual(["C", "A", "B"]);
  expect(click.stopPropagation).toHaveBeenCalled();
  await dragItem("list", "b", [10, 98], [10, 45]);
  expect(ridsOf("list")).toEqual(["c", "b", "a"]);
  expect(ridsOf("grid")).toEqual(["c", "b", "a"]);
  expect(saved.serverOrder).toEqual(["c", "b", "a"]);
  expect(saved.servers.map((s) => s.id)).toEqual(["a", "b", "c"]);
  expect(ipc.termOpen).not.toHaveBeenCalled();
  expect(ipc.disconnect).not.toHaveBeenCalled();
  expect(await tabCount()).toBe(tabs);
  await step(() => ui.unmount());
  ui = null;
  await start(saved.servers, saved.serverOrder);
  expect(names()).toEqual(["C", "B", "A"]);
  await open(null, "dashboard");
  expect(ridsOf("grid")).toEqual(["c", "b", "a"]);
});

it("a small move is a click, nothing is reordered", async () => {
  await start();
  const click = await dragItem("list", "a", [10, 10], [12, 12]);
  expect(ridsOf("list")).toEqual(["a", "b", "c"]);
  expect(click.stopPropagation).not.toHaveBeenCalled();
});

it("Esc cancels the move", async () => {
  await start();
  await dragItem("list", "c", [10, 98], [10, 5], { release: false });
  await fire("keydown", { key: "Escape" });
  await fire("pointerup", { clientX: 10, clientY: 5 });
  expect(ridsOf("list")).toEqual(["a", "b", "c"]);
  expect(saved.serverOrder).toEqual([]);
});

it("release outside the list cancels the move", async () => {
  await start();
  await dragItem("list", "c", [10, 98], [600, 5]);
  expect(ridsOf("list")).toEqual(["a", "b", "c"]);
});

it("new servers go to the end, removed drop out, rename keeps the place", async () => {
  await start([a, b, { ...c, name: "C renamed" }], ["c", "a"]);
  expect(names()).toEqual(["C renamed", "A", "B"]);
});

it("Alt+Arrow moves a row from the keyboard", async () => {
  await start();
  const row = hosts("list")[1];
  await step(() => row.props.onKeyDown({ altKey: true, key: "ArrowUp", target: 1, currentTarget: 1, preventDefault() {} }));
  expect(ridsOf("list")).toEqual(["b", "a", "c"]);
  expect(saved.serverOrder).toEqual(["b", "a", "c"]);
});
