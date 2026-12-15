import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, create } from "react-test-renderer";
import { FilesView } from "./components/FilesView";
import { Explorer } from "./components/Explorer";

const { ipc, dialog, drop } = vi.hoisted(() => ({
  ipc: {},
  dialog: { save: vi.fn(), open: vi.fn() },
  drop: {},
}));
vi.mock("./ipc", () => ({ ipc }));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    listen: async () => () => {},
    onDragDropEvent: async (fn) => {
      drop.fn = fn;
      return () => {};
    },
  }),
}));

Object.assign(globalThis, { window: { addEventListener() {}, removeEventListener() {} } });

const server = {
  id: "test",
  name: "test",
  host: "test.invalid",
  port: 22,
  user: "ops",
  auth: "key",
  keyPath: "",
};
const file = (name) => ({
  name,
  ftype: "file",
  size: 15,
  owner: "ops",
  mtime: 10,
  perms: "rw",
});
const step = (fn) =>
  act(async () => {
    await fn();
  });
const toast = vi.fn();
let tree;
const rows = (className) => tree.root.findAllByProps({ className });
const rowNamed = (name) =>
  rows("frow").find((r) =>
    r.findByProps({ className: "fname" }).findAllByType("span").at(-1).children.includes(name),
  );
const press = (index) => step(() => rows("btn-ghost")[index].props.onClick());
const click = (label) =>
  step(() =>
    tree.root
      .findAll((n) => n.props.onClick && n.children.includes(label))[0]
      .props.onClick(),
  );
async function mount(Component = FilesView) {
  Object.assign(ipc, {
    homeDir: async () => "/home",
    localList: vi.fn(async () => [file("local.txt")]),
    sftpList: vi.fn(async () => [file("server.txt")]),
    sftpPreview: async () => ({ text: "demo" }),
    sftpDownload: vi.fn(async () => ({ direct: false })),
    sftpUpload: vi.fn(async () => ({ direct: false })),
  });
  await step(() => {
    tree = create(<Component server={server} toast={toast} />);
  });
}
afterEach(async () => {
  if (tree) await step(() => tree.unmount());
  tree = null;
  vi.clearAllMocks();
});
it.each(["button", "drop"])(
  "asks before late conflict via %s",
  async (method) => {
    await mount();
    ipc.sftpList.mockResolvedValue([file("local.txt")]);
    if (method === "button") {
      await step(() => rows("frow")[1].props.onClick());
      await press(0);
    } else {
      await step(() =>
        drop.fn({ payload: { type: "drop", paths: ["/home/local.txt"] } }),
      );
    }
    expect(ipc.sftpUpload).not.toHaveBeenCalled();
    await click("Отмена");
    expect(ipc.sftpUpload).not.toHaveBeenCalled();
  },
);
it("blocks download if local listing fails", async () => {
  await mount();
  ipc.localList.mockRejectedValue(new Error("unavailable"));
  await step(() => rowNamed("server.txt").props.onClick());
  await press(1);
  expect(ipc.sftpDownload).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalled();
});
it("uses create for a new file in FilesView", async () => {
  await mount();
  await step(() => rowNamed("server.txt").props.onClick());
  await press(1);
  expect(ipc.sftpDownload).toHaveBeenCalledWith(
    server,
    "/server.txt",
    "/home/server.txt",
    "create",
    false,
  );
});
it("does not grant overwrite for a new destination selected in Explorer", async () => {
  await mount(Explorer);
  dialog.save.mockResolvedValue("/home/new.txt");
  await step(() => rows("ex-trow")[0].props.onClick());
  await click("↓ Скачать");
  expect(dialog.save).toHaveBeenCalledTimes(1);
  expect(ipc.sftpDownload).toHaveBeenCalledTimes(1);
  const [, , destination, mode = "create"] = ipc.sftpDownload.mock.calls[0];
  expect(destination).toBe("/home/new.txt");
  expect(mode).toBe("create");
});
it("cancelling Save As in Explorer does not start a transfer", async () => {
  await mount(Explorer);
  dialog.save.mockResolvedValue(null);
  await step(() => rows("ex-trow")[0].props.onClick());
  await click("↓ Скачать");
  expect(dialog.save).toHaveBeenCalledTimes(1);
  expect(ipc.sftpDownload).not.toHaveBeenCalled();
});
it("asks before replacing a file that appeared after Save As in Explorer", async () => {
  await mount(Explorer);
  dialog.save.mockResolvedValue("/home/new.txt");
  ipc.sftpDownload.mockRejectedValueOnce("CONFLICT");
  await step(() => rows("ex-trow")[0].props.onClick());
  ipc.localList.mockResolvedValueOnce([file("local.txt")]).mockResolvedValue([file("new.txt")]);
  await click("↓ Скачать");
  expect(ipc.sftpDownload).toHaveBeenCalledTimes(1);
  expect(ipc.sftpDownload.mock.calls[0][3]).toBe("create");
  await click("Отмена");
  expect(ipc.sftpDownload).toHaveBeenCalledTimes(1);
});
it("replaces after explicit confirmation of a late conflict in Explorer", async () => {
  await mount(Explorer);
  dialog.save.mockResolvedValue("/home/new.txt");
  ipc.sftpDownload.mockRejectedValueOnce("CONFLICT");
  await step(() => rows("ex-trow")[0].props.onClick());
  ipc.localList.mockResolvedValueOnce([file("local.txt")]).mockResolvedValue([file("new.txt")]);
  await click("↓ Скачать");
  await click("Заменить");
  expect(ipc.sftpDownload).toHaveBeenCalledTimes(2);
  expect(ipc.sftpDownload.mock.calls[1].slice(2, 4)).toEqual(["/home/new.txt", "replace"]);
});
it("asks before replacing a file that already exists after Save As in Explorer", async () => {
  await mount(Explorer);
  dialog.save.mockResolvedValue("/home/local.txt");
  await step(() => rows("ex-trow")[0].props.onClick());
  await click("↓ Скачать");
  expect(ipc.sftpDownload).not.toHaveBeenCalled();
  await click("Заменить");
  expect(ipc.sftpDownload.mock.calls[0].slice(2, 4)).toEqual(["/home/local.txt", "replace"]);
});
it("Explorer download claims the local target in the shared registry", async () => {
  const { BusyPaths } = await import("./busyPaths");
  const busy = new BusyPaths(false);
  await step(() => {
    tree = create(<Explorer server={server} toast={toast} busy={busy} />);
  });
  Object.assign(ipc, {
    homeDir: async () => "/home",
    localList: vi.fn(async () => []),
    sftpList: vi.fn(async () => [file("server.txt")]),
    sftpPreview: async () => ({ text: "demo" }),
    sftpDownload: vi.fn(async () => ({ direct: false })),
  });
  busy.claim("local", server.id, "/home/new.txt");
  dialog.save.mockResolvedValue("/home/new.txt");
  await step(() => rows("ex-trow")[0].props.onClick());
  await click("↓ Скачать");
  expect(ipc.sftpDownload).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledWith("Эта передача уже выполняется", true);
  busy.release("local", server.id, "/home/new.txt");
  let seen = -1;
  ipc.sftpDownload.mockImplementation(async () => {
    seen = busy.size;
    return { direct: false };
  });
  await click("↓ Скачать");
  expect(ipc.sftpDownload).toHaveBeenCalledTimes(1);
  expect(seen).toBe(1);
  expect(busy.size).toBe(0);
});
