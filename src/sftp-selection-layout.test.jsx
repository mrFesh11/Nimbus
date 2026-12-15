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
const server = {
  id: "a",
  host: "a.example",
  name: "A",
  user: "ops",
  auth: "key",
  port: 22,
  keyPath: "",
};
const entry = (name, ftype = "file", hidden = false) => ({
  name,
  ftype,
  size: 10,
  mtime: 100,
  owner: "user",
  perms: "-rw-r--r--",
  hidden,
});
let ui;
let toasts;
const step = (fn) => act(async () => void (await fn()));
const pane = (i) => ui.root.findAllByProps({ className: "pane" })[i];
const rows = (i) =>
  pane(i).findAll(
    (n) =>
      typeof n.props.className === "string" &&
      n.props.className.startsWith("frow"),
  );
const nameOf = (r) =>
  r
    .findByProps({ className: "fname" })
    .findAllByType("span")
    .at(-1)
    .children.join("");
const row = (i, name) =>
  rows(i).find((r) => nameOf(r) === name || nameOf(r) === name + "/");
const selected = (i) =>
  rows(i)
    .filter((r) => r.props.className.includes("selected"))
    .map(nameOf);
const ev = (o = {}) => ({
  preventDefault() {},
  stopPropagation() {},
  target: { tagName: "DIV" },
  ...o,
});
const list = (i) => pane(i).findByProps({ className: "pane-list" });
const click = (i, name, o = {}) =>
  step(() => row(i, name).props.onClick(ev(o)));
async function mount(extra = {}) {
  const { FilesView } = await import("./components/FilesView");
  await step(() => {
    ui = create(
      <FilesView
        server={server}
        toast={(m, e) => toasts.push([m, !!e])}
        {...extra}
      />,
    );
  });
}
afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
});
beforeEach(() => {
  toasts = [];
  const files = async () => [entry("docs", "dir"), entry("tools", "dir")];
  Object.assign(ipc, {
    homeDir: async () => "/home",
    localList: vi.fn(files),
    sftpList: vi.fn(files),
  });
});
it.each([0, 1])(
  "pane %i keeps actions below the list and opens the clicked folder",
  async (i) => {
    await mount();
    const header = () => pane(i).findByProps({ className: "pane-head" });
    const before = header().children.map((x) => x.props.className);
    const target = row(i, "docs");
    await click(i, "docs");
    expect(header().children.map((x) => x.props.className)).toEqual(before);
    const bar = () => pane(i).findByProps({ className: "pane-sel" });
    const slot = bar();
    expect(pane(i).children.indexOf(slot)).toBeGreaterThan(
      pane(i).children.indexOf(list(i)),
    );
    expect(row(i, "docs")).toBe(target);
    await click(i, "tools", { ctrlKey: true });
    expect(bar()).toBe(slot);
    expect(bar().findByType("b").children).toEqual(["2"]);
    await step(() =>
      bar()
        .find((n) => n.children.includes("Снять"))
        .props.onClick(),
    );
    expect(bar()).toBe(slot);
    expect(selected(i)).toEqual([]);
    await click(i, "docs");
    await click(i, "docs");
    await step(() => row(i, "docs").props.onDoubleClick());
    if (i === 0) expect(ipc.localList).toHaveBeenLastCalledWith("/home/docs");
    else expect(ipc.sftpList).toHaveBeenLastCalledWith(server, "/docs");
  },
);
