import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
import { createHash } from "node:crypto";
const { ipc, hooks } = vi.hoisted(() => ({
  ipc: {},
  hooks: { drop: null, events: {} },
}));
vi.mock("./ipc", () => ({ ipc, b64decode: (x) => x, b64encode: (x) => x }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    listen: async (name, fn) => {
      const set = (hooks.events["_" + name] ||= new Set());
      set.add(fn);
      hooks.events[name] = (e) => [...set].forEach((f) => f(e));
      return () => set.delete(fn);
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
const box = (left, top, right, bottom) => ({
  getBoundingClientRect: () => ({ left, top, right, bottom }),
});
const nodeMock = (el) => {
  const p = el.props;
  if (p["data-side"] === "L") return box(0, 0, 400, 600);
  if (p["data-side"] === "R") return box(400, 0, 800, 600);
  if (typeof p.className === "string" && p.className.startsWith("dropzone"))
    return box(400, 600, 800, 640);
  return null;
};
const entry = (name, ftype = "file", extra = {}) => ({
  name,
  ftype,
  size: 10,
  mtime: 100,
  owner: "user",
  perms: "-rw-r--r--",
  hidden: name.startsWith("."),
  ...extra,
});
const server = {
  id: "a",
  host: "a.example",
  name: "Alpha",
  user: "ops",
  auth: "key",
  port: 22,
  keyPath: "",
};
const other = { ...server, id: "b", host: "b.example", name: "Beta" };
const RU = "отчёт за май (копия).txt";
let fsys;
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
const ev = (o = {}) => ({
  preventDefault() {},
  stopPropagation() {},
  target: { tagName: "DIV" },
  ...o,
});
const list = (i) => pane(i).findByProps({ className: "pane-list" });
const keys = (i, o) => step(() => list(i).props.onKeyDown(ev(o)));
const click = (i, name, o = {}) =>
  step(() => row(i, name).props.onClick(ev(o)));
const copyKey = (i) => keys(i, { key: "c", code: "KeyC", ctrlKey: true });
const cutKey = (i) => keys(i, { key: "x", code: "KeyX", ctrlKey: true });
const pasteKey = (i, o = {}) =>
  keys(i, { key: "v", code: "KeyV", ctrlKey: true, ...o });
const ghost = (i) => ui.root.findAllByProps({ className: "btn-ghost" })[i];
const btn = (label) =>
  ui.root.findAll(
    (n) =>
      typeof n.props.onClick === "function" &&
      n.children.some((c) => typeof c === "string" && c.startsWith(label)),
  )[0];
const dlgText = () =>
  ui.root
    .findAll((n) => n.props.role === "alertdialog" && n.type === "div")
    .flatMap((d) =>
      d
        .findAll((n) => typeof n.children[0] === "string")
        .map((n) => n.children[0]),
    )
    .join("|");
const status = () =>
  ui.root.findAllByProps({ className: "xfer-status" })[0].children.join("");
const side = { L: 0, R: 1 };
const down = (i, name, x = 50, y = 50, o = {}) =>
  step(() =>
    row(i, name).props.onPointerDown({
      button: 0,
      clientX: x,
      clientY: y,
      ...o,
    }),
  );
const move = (x, y) =>
  step(() => fire("pointermove", { clientX: x, clientY: y }));
const up = (x, y) => step(() => fire("pointerup", { clientX: x, clientY: y }));
const dragTo = async (i, name, x, y) => {
  await down(i, name);
  await move(60, 50);
  await move(x, y);
  await up(x, y);
};
const labels = () =>
  ui.root
    .findAll((n) => n.props.className === "drag-label mono")
    .map((n) => n.children.join(""));
const lastToast = () => toasts.at(-1);
const wr = { direct: false, warning: null };
const dirRes = (n = 1, extra = {}) => ({
  count: n,
  direct: 0,
  warnings: [],
  skipped: [],
  ...extra,
});
let clear;

beforeEach(async () => {
  ({ clearClip: clear } = await import("./fileClipboard"));
  clear();
  toasts = [];
  for (const k of Object.keys(listeners)) delete listeners[k];
  fsys = {
    L: {
      "/home": [
        entry("docs", "dir"),
        entry(RU),
        entry("a.txt"),
        entry("b.txt"),
        entry("proj", "dir"),
      ],
      "/home/docs": [],
      "/home/proj": [entry("in.txt")],
      "/tmp/dl": [],
    },
    R: {
      "/": [
        entry("etc", "dir"),
        entry("x.conf"),
        entry("y.conf"),
        entry("srv", "dir"),
      ],
      "/etc": [],
      "/srv": [entry("s.txt")],
    },
  };
  const ls = (s) => async (d) =>
    fsys[s][d]
      ? fsys[s][d].map((e) => ({ ...e }))
      : Promise.reject("NOT_FOUND");
  const add = (s, d, n, ftype = "file") => {
    if (fsys[s][d].some((x) => x.name === n)) return Promise.reject("CONFLICT");
    fsys[s][d].push(entry(n, ftype));
    return Promise.resolve();
  };
  const insp = (s) => async (d, names) =>
    names.map((n) => {
      const e = fsys[s][d].find((x) => x.name === n);
      return {
        name: n,
        path: d + "/" + n,
        ftype: e ? e.ftype : "other",
        size: e?.size,
        mtime: e?.mtime,
        mode: 0,
        perms: "",
        owner: "",
        children: e?.ftype === "dir" ? 1 : null,
        target: null,
        error: e ? null : "NOT_FOUND",
      };
    });
  const report = (d, items) => ({
    items: items.map((i) => ({
      name: i.name,
      path: d + "/" + i.name,
      status: "removed",
      removed: 1,
      left: [],
      code: null,
      message: null,
    })),
    removed: items.length,
    unknown: false,
    cancelled: false,
  });
  Object.assign(ipc, {
    homeDir: async () => "/home",
    localList: ls("L"),
    sftpList: async (_s, d) => ls("R")(d),
    sftpUpload: vi.fn(
      async (_s, src, dst) => (
        await add(
          "R",
          dst.slice(0, dst.lastIndexOf("/")) || "/",
          dst.split("/").pop(),
        ),
        wr
      ),
    ),
    sftpDownload: vi.fn(
      async (_s, src, dst) => (
        await add(
          "L",
          dst.slice(0, dst.lastIndexOf("/")),
          dst.split("/").pop(),
        ),
        wr
      ),
    ),
    sftpUploadDir: vi.fn(async () => dirRes(3)),
    sftpDownloadDir: vi.fn(async () => dirRes(3)),
    localCopy: vi.fn(
      async (fd, fn, td, tn) => (await add("L", td, tn), dirRes()),
    ),
    sftpCopy: vi.fn(
      async (_s, fd, fn, td, tn) => (await add("R", td, tn), dirRes()),
    ),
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
    localTrash: vi.fn(
      async (d, items) => (
        (fsys.L[d] = fsys.L[d].filter(
          (e) => !items.some((i) => i.name === e.name),
        )),
        report(d, items)
      ),
    ),
    localRemove: vi.fn(
      async (d, items) => (
        (fsys.L[d] = fsys.L[d].filter(
          (e) => !items.some((i) => i.name === e.name),
        )),
        report(d, items)
      ),
    ),
    localCreateFile: vi.fn(async (d, n) => (await add("L", d, n), wr)),
    sftpCreateFile: vi.fn(async (_s, d, n) => (await add("R", d, n), wr)),
    sftpRemove: vi.fn(
      async (_s, d, items) => (
        (fsys.R[d] = fsys.R[d].filter(
          (e) => !items.some((i) => i.name === e.name),
        )),
        report(d, items)
      ),
    ),
    opCancel: vi.fn(async () => true),
  });
});

async function mount(srv = server) {
  const { FilesView } = await import("./components/FilesView");
  await step(() => {
    ui = create(
      <FilesView server={srv} toast={(m, e) => toasts.push([m, !!e])} />,
      { createNodeMock: nodeMock },
    );
  });
}
afterEach(async () => {
  if (ui) await step(() => ui.unmount());
  ui = null;
});

let man;
const mkey = (d, n) => (d === "/" ? "" : d) + "/" + n;
const leaf = (path, size = 10) => ({ path, ftype: "file", size, mtime: 100 });
let dropped;

beforeEach(() => {
  dropped = false;
  man = { L: {}, R: { "/srv": [leaf("s.txt")] } };
  const real = ipc.sftpInspect;
  ipc.sftpInspect = vi.fn(async (...a) =>
    dropped ? Promise.reject("UNKNOWN\tconnection lost") : real(...a),
  );
  ipc.localTreeManifest = vi.fn(
    async (d, n) =>
      man.L[mkey(d, n)]?.map((e) => ({ ...e })) ?? Promise.reject("NOT_FOUND"),
  );
  ipc.sftpTreeManifest = vi.fn(
    async (_s, d, n) =>
      man.R[mkey(d, n)]?.map((e) => ({ ...e })) ?? Promise.reject("NOT_FOUND"),
  );
  const dirHashes = (m, on) =>
    on
      ? { hashes: m.filter((e) => e.ftype === "file").map((e) => ({ path: e.path, sha256: H(e) })) }
      : {};
  ipc.sftpDownloadDir = vi.fn(async (_s, src, dst, _m, _a, _o, hash) => {
    const d = dst.slice(0, dst.lastIndexOf("/")) || "/";
    fsys.L[d].push(entry(dst.split("/").pop(), "dir"));
    man.L[dst] = man.R[src].map((e) => ({ ...e }));
    return dirRes(1, { total: 1, ...dirHashes(man.L[dst], hash) });
  });
  ipc.sftpUploadDir = vi.fn(async (_s, src, dst, _m, _a, _o, hash) => {
    const d = dst.slice(0, dst.lastIndexOf("/")) || "/";
    fsys.R[d].push(entry(dst.split("/").pop(), "dir"));
    man.R[dst] = man.L[src].map((e) => ({ ...e }));
    return dirRes(1, { total: 1, ...dirHashes(man.R[dst], hash) });
  });
  const withHash = (s, fn) =>
    vi.fn(async (...a) => {
      const res = await fn(...a);
      if (a[5] !== true) return res;
      const dst = a[2];
      const d = dst.slice(0, dst.lastIndexOf("/")) || "/";
      return { ...res, sha256: H(fsys[s][d].find((e) => e.name === dst.split("/").pop())) };
    });
  ipc.sftpDownload = withHash("L", ipc.sftpDownload);
  ipc.sftpUpload = withHash("R", ipc.sftpUpload);
  const hashOf = (s) => async (d, n, paths) =>
    paths.map((p) => {
      const e = p === "" ? fsys[s][d]?.find((x) => x.name === n) : man[s][mkey(d, n)]?.find((x) => x.path === p);
      return e ? { path: p, sha256: H(e) } : { path: p, error: "NOT_FOUND" };
    });
  ipc.localHashFiles = vi.fn(hashOf("L"));
  ipc.sftpHashFiles = vi.fn(async (_s, ...a) => hashOf("R")(...a));
});
const H = (e) => `sha:${e.size}:${e.mtime}`;

const removals = (fn, name) =>
  fn.mock.calls.filter((c) => c.flat(2).some((t) => t?.name === name));
const toastText = () => toasts.map(([m]) => m).join(" | ");
const tick = (on) =>
  step(() =>
    ui.root
      .findAll((n) => n.type === "div" && n.props.role === "alertdialog")[0]
      .findByType("input")
      .props.onChange({ target: { checked: on } }),
  );

it.each(["unchanged", "size", "mtime"])(
  "file destination changed after copy: %s",
  async (kind) => {
    await mount();
    await click(1, "x.conf");
    await cutKey(1);
    await pasteKey(0);
    expect(dlgText()).toContain("Удалить исходники?");
    const dst = fsys.L["/home"].find((e) => e.name === "x.conf");
    expect(dst?.size).toBe(10);
    if (kind === "mtime") dst.mtime = 900;
    if (kind === "size") dst.size = 55;
    await step(() => btn("Удалить безвозвратно").props.onClick());
    expect(removals(ipc.sftpRemove, "x.conf")).toHaveLength(
      kind === "unchanged" ? 1 : 0,
    );
  },
);
it.each(["unchanged", "size", "mtime"])(
  "folder destination changed after copy: %s",
  async (kind) => {
    await mount();
    await click(1, "srv");
    await cutKey(1);
    await pasteKey(0);
    expect(dlgText()).toContain("Удалить исходники?");
    const dst = man.L["/home/srv"][0];
    expect(dst.size).toBe(10);
    if (kind === "mtime") dst.mtime = 900;
    if (kind === "size") dst.size = 55;
    await tick(true);
    await step(() => btn("Удалить безвозвратно").props.onClick());
    expect(removals(ipc.sftpRemove, "srv")).toHaveLength(
      kind === "unchanged" ? 1 : 0,
    );
  },
);
it.each(["missing", "smaller"])(
  "trash unavailable after move, destination now %s",
  async (kind) => {
    ipc.localTrash = vi.fn(async () => ({
      items: [
        {
          name: "a.txt",
          path: "/home/a.txt",
          status: "unavailable",
          removed: 0,
          left: [],
          code: "TRASH_UNAVAILABLE",
          message: "no trash",
        },
      ],
      removed: 0,
      unknown: false,
      cancelled: false,
    }));
    await mount();
    await click(0, "a.txt");
    await cutKey(0);
    await pasteKey(1);
    expect(dlgText()).toContain("Удалить исходники?");
    await step(() => btn("Переместить в корзину").props.onClick());
    expect(dlgText()).toContain("Корзина недоступна");
    expect(removals(ipc.localRemove, "a.txt")).toHaveLength(0);
    const retry = btn("Удалить безвозвратно…");
    if (!retry) return;
    await step(() => retry.props.onClick());
    const copy = fsys.R["/"].find((e) => e.name === "a.txt");
    expect(copy?.size).toBe(10);
    if (kind === "missing")
      fsys.R["/"] = fsys.R["/"].filter((e) => e.name !== "a.txt");
    else copy.size = 1;
    await tick(true);
    await step(() => btn("Удалить безвозвратно").props.onClick());
    expect(removals(ipc.localRemove, "a.txt")).toHaveLength(0);
  },
);
it("copy without deletion covers the entire mixed selection", async () => {
  ipc.sftpTreeManifest = vi.fn(async () => Promise.reject("TOO_MANY"));
  await mount();
  await click(1, "srv");
  await click(1, "x.conf", { ctrlKey: true });
  await cutKey(1);
  await pasteKey(0);
  await step(() => btn("Скопировать без удаления").props.onClick());
  expect(ipc.sftpDownloadDir).toHaveBeenCalledTimes(1);
  expect(ipc.sftpDownload).toHaveBeenCalledTimes(1);
  expect(dlgText()).not.toContain("Удалить исходники?");
  expect(removals(ipc.sftpRemove, "x.conf")).toHaveLength(0);
});
it("first downloaded file changed while a second file was being copied", async () => {
  const receive = ipc.sftpDownload;
  let first;
  ipc.sftpDownload = vi.fn(async (...args) => {
    const info = await receive(...args);
    if (first) first.mtime = 900;
    else
      first = fsys.L["/home"].find((e) => e.name === args[2].split("/").pop());
    return info;
  });
  await mount();
  await click(1, "x.conf");
  await click(1, "y.conf", { ctrlKey: true });
  await cutKey(1);
  await pasteKey(0);
  expect(ipc.sftpDownload).toHaveBeenCalledTimes(2);
  expect(first.mtime).toBe(900);
  if (dlgText().includes("Удалить исходники?"))
    await step(() => btn("Удалить безвозвратно").props.onClick());
  expect(removals(ipc.sftpRemove, first.name)).toHaveLength(0);
});
it("source check can be cancelled before anything is copied", async () => {
  let release;
  ipc.sftpTreeManifest = vi.fn(
    (_s, _d, _n, opId) =>
      new Promise((_, rej) => {
        release = () => rej("CANCELLED");
        ipc.opCancel = vi.fn(async (id) => (id === opId && release(), true));
      }),
  );
  await mount();
  await click(1, "srv");
  await cutKey(1);
  await pasteKey(0);
  expect(status()).toContain("Проверка исходника");
  await step(() => btn("Отменить").props.onClick());
  expect(ipc.opCancel).toHaveBeenCalledTimes(1);
  expect(ipc.sftpDownloadDir).not.toHaveBeenCalled();
  expect(dlgText()).not.toContain("Удалить исходники?");
  expect(toastText()).toContain("Перенос отменён");
  expect(status()).not.toContain("Проверка исходника");
});
it("cancel during inspect skips the folder walk and blocks a second move", async () => {
  const real = ipc.sftpInspect;
  let go;
  ipc.sftpInspect = vi.fn(
    (...a) => new Promise((res) => (go = () => res(real(...a)))),
  );
  await mount();
  ipc.sftpInspect.mockClear();
  await click(1, "srv");
  await cutKey(1);
  await pasteKey(0);
  await pasteKey(0);
  expect(toastText()).toContain("Дождитесь окончания проверки исходника");
  await step(() => btn("Отменить").props.onClick());
  expect(status()).toContain("Отменяю");
  expect(btn("Отменить")).toBeUndefined();
  ipc.sftpInspect = real;
  await step(() => go());
  expect(ipc.sftpTreeManifest).not.toHaveBeenCalled();
  expect(ipc.sftpDownloadDir).not.toHaveBeenCalled();
  expect(toastText()).toContain("Перенос отменён");
});
it("plain copy across sides asks for no checksum", async () => {
  await mount();
  await click(1, "x.conf");
  await copyKey(1);
  await pasteKey(0);
  expect(ipc.sftpDownload).toHaveBeenCalledTimes(1);
  expect(ipc.sftpDownload.mock.calls[0]).toHaveLength(5);
  expect(ipc.localHashFiles).not.toHaveBeenCalled();
  expect(dlgText()).not.toContain("Удалить исходники?");
});
it("the copy checksum is checked with the transfer's paths and its own op id", async () => {
  await mount();
  await click(1, "srv");
  await cutKey(1);
  await pasteKey(0);
  expect(ipc.sftpDownloadDir.mock.calls[0][6]).toBe(true);
  await tick(true);
  await step(() => btn("Удалить безвозвратно").props.onClick());
  expect(ipc.localHashFiles).toHaveBeenCalledTimes(1);
  const [d, n, paths, opId] = ipc.localHashFiles.mock.calls[0];
  expect([d, n, paths]).toEqual(["/home", "srv", ["s.txt"]]);
  expect(opId).toMatch(/^hash-/);
  expect(removals(ipc.sftpRemove, "srv")).toHaveLength(1);
});
it("a folder file changed with identical metadata keeps the folder", async () => {
  await mount();
  await click(1, "srv");
  await cutKey(1);
  await pasteKey(0);
  ipc.localHashFiles = vi.fn(async (_d, _n, paths) => paths.map((path) => ({ path, sha256: "other" })));
  await tick(true);
  await step(() => btn("Удалить безвозвратно").props.onClick());
  expect(removals(ipc.sftpRemove, "srv")).toHaveLength(0);
  expect(toastText()).toContain("копия не совпала с исходником");
});
it("connection lost while hashing the copy keeps the source", async () => {
  await mount();
  await click(0, "a.txt");
  await cutKey(0);
  await pasteKey(1);
  ipc.sftpHashFiles = vi.fn(async () => Promise.reject("UNKNOWN\tconnection lost"));
  await step(() => btn("Переместить в корзину").props.onClick());
  expect(ipc.sftpHashFiles).toHaveBeenCalledTimes(1);
  expect(ipc.localTrash).not.toHaveBeenCalled();
  expect(toastText()).toContain("не удалось проверить");
});
it("the copy check shows progress and can be stopped, keeping the source", async () => {
  let fail;
  ipc.localHashFiles = vi.fn(
    (_d, _n, _p, opId) =>
      new Promise((_, rej) => {
        fail = () => rej("CANCELLED");
        ipc.opCancel = vi.fn(async (id) => (id === opId && fail(), true));
        hooks.events["fs-progress"]({ payload: { opId, op: "hash", done: 1048576, total: 3145728, name: "" } });
      }),
  );
  await mount();
  await click(1, "x.conf");
  await cutKey(1);
  await pasteKey(0);
  await step(() => void btn("Удалить безвозвратно").props.onClick());
  expect(dlgText()).toMatch(/Проверка копии: 1(\.0)? (МБ|MB) \/ 3(\.0)? (МБ|MB)/);
  await step(() => btn("Остановить проверку").props.onClick());
  expect(ipc.opCancel).toHaveBeenCalledTimes(1);
  expect(removals(ipc.sftpRemove, "x.conf")).toHaveLength(0);
  expect(toastText()).toContain("Проверка копии остановлена, исходники оставлены");
});
it("stop pressed before hashing starts still keeps the source", async () => {
  await mount();
  await click(1, "srv");
  await cutKey(1);
  await pasteKey(0);
  const real = ipc.localTreeManifest;
  let go;
  ipc.localTreeManifest = vi.fn((...a) => new Promise((res) => (go = () => res(real(...a)))));
  await tick(true);
  await step(() => void btn("Удалить безвозвратно").props.onClick());
  await step(() => btn("Остановить проверку").props.onClick());
  await step(() => go());
  expect(removals(ipc.sftpRemove, "srv")).toHaveLength(0);
  expect(ipc.localHashFiles).not.toHaveBeenCalled();
  expect(toastText()).toContain("Проверка копии остановлена, исходники оставлены");
});
const digest = (b) => createHash("sha256").update(b).digest("hex");
it.each(["unchanged", "before-snapshot", "after-snapshot", "same-metadata"])(
  "move: destination payload %s",
  async (kind) => {
    const receive = ipc.sftpDownload;
    const source = Buffer.from("0123456789");
    let payload;
    let copy;
    const edit = (mtime) => {
      payload = Buffer.from("abcdefghij");
      copy.size = payload.length;
      copy.mtime = mtime;
    };
    ipc.sftpDownload = vi.fn(async (...args) => {
      const result = await receive(...args);
      copy = fsys.L["/home"].find((e) => e.name === "x.conf");
      payload = Buffer.from(source);
      if (kind === "before-snapshot") edit(900);
      return args[5] === true ? { ...result, sha256: digest(source) } : result;
    });
    ipc.localHashFiles = vi.fn(async (_d, _n, paths) => paths.map((path) => ({ path, sha256: digest(payload) })));
    ipc.sftpHashFiles = vi.fn(async (_s, _d, _n, paths) => paths.map((path) => ({ path, sha256: digest(source) })));
    await mount();
    await click(1, "x.conf");
    await cutKey(1);
    await pasteKey(0);
    expect(ipc.sftpDownload).toHaveBeenCalledTimes(1);
    expect(copy?.size).toBe(source.length);
    if (kind === "after-snapshot") edit(900);
    if (kind === "same-metadata") edit(copy.mtime);
    expect(payload.equals(source)).toBe(kind === "unchanged");
    if (dlgText().includes("Удалить исходники?"))
      await step(() => btn("Удалить безвозвратно").props.onClick());
    expect(removals(ipc.sftpRemove, "x.conf")).toHaveLength(
      kind === "unchanged" ? 1 : 0,
    );
  },
);

it.each([
  ["file contents differ", "x.conf", false, "исходник изменился после копирования"],
  ["folder contents differ", "srv", false, "исходник изменился после копирования"],
  ["connection dropped on source verification", "x.conf", true, "не удалось проверить"],
])("keeps the source when %s", async (_scenario, name, disconnected, message) => {
  await mount();
  await click(1, name);
  await cutKey(1);
  await pasteKey(0);
  expect(dlgText()).toContain("Удалить исходники?");
  ipc.sftpHashFiles = vi.fn(async (_s, _d, _n, paths) => {
    if (disconnected) throw Error("connection lost");
    return paths.map((path) => ({ path, sha256: digest(Buffer.from("updated contents")) }));
  });
  if (name === "srv") await tick(true);
  await step(() => btn("Удалить безвозвратно").props.onClick());
  expect(ipc.sftpHashFiles).toHaveBeenCalledTimes(1);
  expect(removals(ipc.sftpRemove, name)).toHaveLength(0);
  expect(rows(1).map(nameOf)).toContain(name === "srv" ? "srv/" : name);
  expect(toastText()).toContain(message);
});

it("keeps the source when the destination disappears during source verification", async () => {
  await mount();
  await click(1, "x.conf");
  await cutKey(1);
  await pasteKey(0);
  const readSource = ipc.sftpHashFiles;
  ipc.sftpHashFiles = vi.fn(async (...args) => {
    fsys.L["/home"] = fsys.L["/home"].filter((entry) => entry.name !== "x.conf");
    return readSource(...args);
  });
  await step(() => btn("Удалить безвозвратно").props.onClick());
  expect(removals(ipc.sftpRemove, "x.conf")).toHaveLength(0);
  expect(toastText()).toContain("объект не найден");
});

it("keeps the source if verification stops while checking it", async () => {
  let rejectRead;
  ipc.sftpHashFiles = vi.fn((_s, _d, _n, _paths, opId) =>
    new Promise((_, reject) => {
      rejectRead = reject;
      ipc.opCancel = vi.fn(async (id) => {
        if (id === opId) rejectRead("CANCELLED");
        return true;
      });
    }),
  );
  await mount();
  await click(1, "x.conf");
  await cutKey(1);
  await pasteKey(0);
  await step(() => void btn("Удалить безвозвратно").props.onClick());
  expect(ipc.sftpHashFiles).toHaveBeenCalledTimes(1);
  await step(() => btn("Остановить проверку").props.onClick());
  expect(ipc.opCancel).toHaveBeenCalledTimes(1);
  expect(removals(ipc.sftpRemove, "x.conf")).toHaveLength(0);
  expect(toastText()).toContain("исходники оставлены");
});
