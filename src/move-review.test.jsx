import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, create } from "react-test-renderer";
import React from "react";
const { ipc, hooks } = vi.hoisted(() => ({
  ipc: {},
  hooks: { drop: null, events: {} },
}));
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
    localHashFiles: vi.fn(hashing("L")),
    sftpHashFiles: vi.fn(hashing("R")),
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

it.each(["unchanged", "server file updated", "local copy missing"])(
  "cut to PC, then confirm removal when %s",
  async (scenario) => {
    await mount();
    await click(1, "x.conf");
    await cutKey(1);
    await pasteKey(0);
    expect(ipc.sftpDownload).toHaveBeenCalledTimes(1);
    const serverFile = () => fsys.R["/"].find((e) => e.name === "x.conf");
    const localFile = () => fsys.L["/home"].find((e) => e.name === "x.conf");
    expect(serverFile()?.size).toBe(10);
    expect(localFile()?.size).toBe(10);
    expect(dlgText()).toContain("Удалить исходники?");
    if (scenario === "server file updated")
      Object.assign(serverFile(), { size: 24, mtime: 200 });
    if (scenario === "local copy missing")
      fsys.L["/home"] = fsys.L["/home"].filter((e) => e.name !== "x.conf");
    const removals = () =>
      ipc.sftpRemove.mock.calls.filter((c) =>
        c[2].some((t) => t.name === "x.conf"),
      );
    expect(removals()).toHaveLength(0);
    await step(() => btn("Удалить безвозвратно").props.onClick());
    console.log({
      scenario,
      serverBytes: serverFile()?.size,
      localBytes: localFile()?.size,
      requests: removals().length,
    });
    expect(removals()).toHaveLength(scenario === "unchanged" ? 1 : 0);
  },
);
it.each([true, false])(
  "SFTP only claims path copied if clipboard accepts it (ok=%s)",
  async (ok) => {
    const writeText = vi.fn(async () => {
      if (!ok) throw Error("Clipboard unavailable");
    });
    vi.stubGlobal("navigator", {
      platform: "MacIntel",
      clipboard: { writeText },
    });
    try {
      await mount();
      await step(() =>
        row(1, "x.conf").props.onContextMenu(ev({ clientX: 1, clientY: 1 })),
      );
      const item = ui.root
        .findAll((n) => n.props.role === "menuitem")
        .find(
          (n) =>
            n.findAllByType("span")[1].children.join("") ===
            "Копировать полный путь",
        );
      await step(() => item.props.onClick());
      expect(writeText).toHaveBeenCalledWith("/x.conf");
      expect(toasts.some(([m]) => m === "Путь скопирован")).toBe(ok);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
