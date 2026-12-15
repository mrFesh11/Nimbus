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

Object.assign(globalThis, {
  window: { addEventListener() {}, removeEventListener() {} },
});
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
    sftpList: vi.fn(async () => [file("a.txt"), file("b.txt")]),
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
it.each([0, 1, 2])(
  "correct count after skipping %i of two downloads",
  async (skipped) => {
    await mount(Explorer);
    dialog.open.mockResolvedValue("/home");
    ipc.localList.mockResolvedValue(
      ["a.txt", "b.txt"].slice(0, skipped).map(file),
    );
    for (let i = 0; i < 2; i++)
      await step(() =>
        rows("check")[0].parent.props.onClick({ stopPropagation() {} }),
      );
    await click("↓ Скачать");
    for (let i = 0; i < skipped; i++) await click("Отмена");
    const count = ipc.sftpDownload.mock.calls.length;
    const notice = toast.mock.calls.at(-1)?.[0] ?? "";
    console.log({ skipped, count, notice });
    expect(count).toBe(2 - skipped);
    if (count === 0) {
      expect(notice).not.toMatch(/Скачано файлов:\s*[1-9]/);
    } else {
      expect(notice).toContain("Скачано файлов: " + count);
    }
  },
);
const pickTwo = async () => {
  dialog.open.mockResolvedValue("/home");
  ipc.localList.mockResolvedValue([]);
  for (let i = 0; i < 2; i++) await step(() => rows("check")[0].parent.props.onClick({ stopPropagation() {} }));
};
it("batch download: an error in the middle reports N of M", async () => {
  await mount(Explorer);
  await pickTwo();
  ipc.sftpDownload.mockResolvedValueOnce({ direct: false }).mockRejectedValueOnce("boom");
  await click("↓ Скачать");
  const notice = toast.mock.calls.at(-1)?.[0] ?? "";
  expect(notice).toContain("Скачано 1 из 2");
  expect(notice).toContain("b.txt");
});
it("batch download: closing the tab in the middle still reports the total", async () => {
  await mount(Explorer);
  await pickTwo();
  let release;
  const gate = new Promise((r) => (release = r));
  ipc.sftpDownload.mockImplementationOnce(async () => {
    await gate;
    return { direct: false };
  });
  const run = step(() => tree.root.findAll((n) => n.props.onClick && n.children.includes("↓ Скачать"))[0].props.onClick());
  await step(() => tree.unmount());
  tree = null;
  release();
  await run;
  const notice = toast.mock.calls.at(-1)?.[0] ?? "";
  expect(notice).toContain("test: Скачано 0 из 2");
});
it("single download: notification contains the chosen name", async () => {
  await mount(Explorer);
  dialog.save.mockResolvedValue("/home/renamed.txt");
  await step(() => rows("ex-trow")[0].props.onClick());
  await click("↓ Скачать");
  expect(ipc.sftpDownload.mock.calls[0][2]).toBe("/home/renamed.txt");
  console.log(
    "destination",
    ipc.sftpDownload.mock.calls[0][2],
    "notice",
    toast.mock.calls.at(-1),
  );
  expect(toast.mock.calls.at(-1)?.[0]).toContain("renamed.txt");
});
it.each([true, false])(
  "Explorer only claims path copied if clipboard accepts it (ok=%s)",
  async (ok) => {
    const writeText = vi.fn(async () => {
      if (!ok) throw Error("Clipboard unavailable");
    });
    vi.stubGlobal("navigator", {
      platform: "MacIntel",
      clipboard: { writeText },
    });
    try {
      await mount(Explorer);
      await step(() =>
        rows("ex-trow")[0].props.onContextMenu({
          preventDefault() {},
          clientX: 1,
          clientY: 1,
        }),
      );
      const item = rows("ctx-item").find((n) =>
        n
          .findAllByType("span")
          .some((s) => s.children.join("") === "Копировать путь"),
      );
      await step(() => item.props.onClick());
      expect(writeText).toHaveBeenCalledWith("/a.txt");
      expect(toast.mock.calls.some(([m]) => m === "Путь скопирован")).toBe(ok);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
