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
it("remembers both SFTP folders after switch to terminal and back", async () => {
  await start();
  const { Sidebar } = await import("./components/Sidebar");
  const open = (mode) =>
    step(() => ui.root.findByType(Sidebar).props.onOpenTab(a.id, mode));
  ipc.localList = async (p) => (p === "/home" ? [entry("docs", "dir")] : []);
  ipc.sftpList = async (s, p) =>
    p === "/"
      ? [entry("var", "dir")]
      : p === "/var"
        ? [entry("log", "dir")]
        : [];
  const paths = () => by("pane-path").map((n) => n.children.join(""));
  const enter = (side, name) =>
    step(() => {
      const row = by("pane")
        [side].findAllByProps({ className: "frow" })
        .find(
          (r) =>
            r
              .findByProps({ className: "fname" })
              .findAllByType("span")
              .at(-1)
              .children.join("") === name,
        );
      expect(row).toBeDefined();
      row.props.onDoubleClick();
    });
  await open("files");
  await enter(0, "docs/");
  await enter(1, "var/");
  await enter(1, "log/");
  expect(paths()).toEqual(["/home/docs", "/var/log"]);
  await enter(1, "..");
  expect(paths()).toEqual(["/home/docs", "/var"]);
  await enter(1, "log/");
  const before = paths();
  await open("terminal");
  await open("files");
  console.log("before", before, "after", paths());
  expect(paths()).toEqual(before);
});
