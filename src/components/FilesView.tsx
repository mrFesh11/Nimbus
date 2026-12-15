import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ipc } from "../ipc";
import { useT } from "../i18n";
import { fmtBytes, fmtMtime } from "../metrics";
import type { DirResult, FileEntry, ServerCfg, WriteInfo, WriteMode } from "../types";
import type { ToastFn } from "./Toasts";
import { useConflict } from "./Conflict";
import { writeLoop, type Plan } from "./transfer";
import { dirSummary, errText, writeSuffix, writeWarning } from "../execNote";
import { localCaseInsensitive } from "../fileNames";
import { useDirPane, CANCELLED, type OpenResult } from "./useDirPane";
import { isAddressShortcut } from "../addressShortcut";
import { PathField } from "./PathField";
import { localPaths, remotePaths, PathError, type PathOps } from "../paths";
import { connKey } from "../pollState";
import { BusyPaths } from "../busyPaths";
import type { PaneMemory, PaneView } from "../paneMemory";
import { localSide, remoteSide, type Side } from "../fileSide";
import { useFileOps } from "./fileOps";
import { useDeleteFlow } from "./deleteOps";
import { FileMenu, type MenuItem } from "./FileMenu";
import { EMPTY_SELECTION, clickSelect, contextSelect, effective, selectAll, stepSelect, type Selection } from "../selection";
import { DEFAULT_SORT, hiddenReason, toggleSort, visibleRows, type SortKey } from "../fileSort";
import { fileKey, isMacPlatform } from "../fileKeys";

interface Props {
  server: ServerCfg;
  toast: ToastFn;
  memory?: PaneMemory;
  tabId?: string;
  busy?: BusyPaths;
}

type SideId = "L" | "R";

interface MenuState {
  x: number;
  y: number;
  kind: "row" | "blank" | "more";
  names: string[];
}

function usePaneUi(init?: PaneView) {
  const [sel, setSel] = useState<Selection>(EMPTY_SELECTION);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState(init?.sort ?? DEFAULT_SORT);
  const [showHidden, setShowHidden] = useState(init?.showHidden ?? true);
  const [menu, setMenu] = useState<MenuState | null>(null);
  return { sel, setSel, q, setQ, sort, setSort, showHidden, setShowHidden, menu, setMenu };
}

const UP_ENTRY = { name: "..", ftype: "dir", size: 0, perms: "", owner: "", mtime: 0, hidden: false } as FileEntry;

export function FilesView({ server, toast, memory, tabId, busy: sharedBusy }: Props) {
  const t = useT();
  const key = connKey(server);
  const [saved] = useState(() => (memory && tabId ? memory.read(tabId, key) : null));
  const remember = useCallback(
    (patch: { local: string } | { remote: string }) => {
      if (!memory || !tabId) return;
      if ("local" in patch ? !localPaths.isAbsolute(patch.local) : !remotePaths.isAbsolute(patch.remote)) return;
      memory.write(tabId, key, patch);
    },
    [memory, tabId, key]
  );
  const onLocalError = useCallback((e: unknown) => toast(`${t("Локально")}: ${e}`, true), [toast, t]);
  const onRemoteError = useCallback((e: unknown) => toast(`SFTP: ${e}`, true), [toast]);
  const local = useDirPane((p) => ipc.localList(p), onLocalError, "", (p) => remember({ local: p }));
  const remote = useDirPane((p) => ipc.sftpList(server, p), onRemoteError, "/", (p) => remember({ remote: p }));
  const ui = { L: usePaneUi(saved?.view?.local), R: usePaneUi(saved?.view?.remote) };
  const [busy, setBusy] = useState<string | null>(null);
  const [transfers, setTransfers] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [prog, setProg] = useState<{ done: number; total: number; name: string } | null>(null);
  const { pick, confirmDirect, dialog } = useConflict();
  const ci = useMemo(() => localCaseInsensitive(), []);
  const aliveRef = useRef(true);
  const ownBusy = useRef<BusyPaths | null>(null);
  if (!ownBusy.current) ownBusy.current = new BusyPaths(ci);
  const registry = sharedBusy ?? ownBusy.current;
  const [, setBusyCount] = useState(0);
  const editRef = useRef({ L: false, R: false });
  const [editing, setEditing] = useState(false);
  const [openReq, setOpenReq] = useState({ L: 0, R: 0 });
  const activeSide = useRef<"L" | "R">("L");
  const dialogOpen = useRef(false);
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const listEls = useRef<Record<SideId, HTMLDivElement | null>>({ L: null, R: null });
  const rowEls = useRef<Record<SideId, Map<string, HTMLElement>>>({ L: new Map(), R: new Map() });
  const reveal = useRef<{ side: SideId; name: string } | null>(null);
  const sides = useMemo<Record<SideId, Side>>(() => ({ L: localSide(ci), R: remoteSide(server) }), [ci, server]);
  const panes = { L: local, R: remote };
  const mac = useMemo(() => isMacPlatform(), []);

  useEffect(() => {
    const un = getCurrentWebview().listen<[number, number, string]>("transfer-progress", (e) => {
      setProg({ done: e.payload[0], total: e.payload[1], name: e.payload[2] });
    });
    return () => {
      void un.then((u) => u());
    };
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const initLocal = async () => {
    try {
      const h = await ipc.homeDir();
      if (aliveRef.current) await local.restore(h);
    } catch (e) {
      if (aliveRef.current) local.fail(e);
    }
  };

  useEffect(() => {
    if (saved?.local) void local.restore(saved.local);
    else void initLocal();
    if (saved?.remote) void remote.restore(saved.remote);
    else void remote.go("/");
  }, []);

  const opsOf = (side: "L" | "R"): PathOps => (side === "L" ? localPaths : remotePaths);
  const busySide = (side: "L" | "R") => (side === "L" ? "local" : "remote");

  const claim = (side: "L" | "R", dir: string, name: string): boolean => {
    if (!registry.claim(busySide(side), server.id, opsOf(side).join(dir, name))) {
      toastRef.current(t("Эта передача уже выполняется"), true);
      return false;
    }
    setBusyCount(registry.size);
    return true;
  };

  const release = (side: "L" | "R", dir: string, name: string) => {
    registry.release(busySide(side), server.id, opsOf(side).join(dir, name));
    if (aliveRef.current) setBusyCount(registry.size);
  };

  const changed = async (side: SideId, dir: string, name: string | null) => {
    const pane = panes[side];
    if (!aliveRef.current || pane.stateRef.current.path !== dir) return;
    const ok = await pane.go(dir);
    if (!aliveRef.current || !ok || pane.stateRef.current.path !== dir || !name) return;
    const u = ui[side];
    const why = hiddenReason(pane.stateRef.current.files, name, u.q, u.showHidden);
    u.setSel({ names: [name], anchor: name });
    if (why) toastRef.current(`${why === "filter" ? t("Фильтр скрывает") : t("Скрытые файлы не показаны:")} «${name}»`);
    else reveal.current = { side, name };
  };

  const opsCommon = {
    serverId: server.id,
    registry,
    toast,
    alive: () => aliveRef.current,
    pick,
    confirmDirect,
  };
  const opsL = useFileOps({ ...opsCommon, side: sides.L, onChanged: (d, n) => void changed("L", d, n) });
  const opsR = useFileOps({ ...opsCommon, side: sides.R, onChanged: (d, n) => void changed("R", d, n) });
  const ops = { L: opsL, R: opsR };

  const nowOf = (side: SideId) => {
    const pane = panes[side];
    const st = pane.stateRef.current;
    return {
      dir: st.path,
      ready: st.ready && !pane.loadingRef.current && !pane.failed,
      files: st.files,
      editing: editRef.current[side],
      connKey: key,
    };
  };
  const delCommon = {
    serverId: server.id,
    serverName: server.name,
    userHost: `${server.user}@${server.host}`,
    registry,
    toast,
    alive: () => aliveRef.current,
  };
  const delL = useDeleteFlow({ ...delCommon, side: sides.L, now: () => nowOf("L"), refresh: (d, n) => void changed("L", d, n) });
  const delR = useDeleteFlow({ ...delCommon, side: sides.R, now: () => nowOf("R"), refresh: (d, n) => void changed("R", d, n) });
  const del = { L: delL, R: delR };
  const requestDelete = (side: SideId, names: string[], permanent = false) => {
    const entries = names.map((n) => entryOf(side, n)).filter((f): f is FileEntry => !!f);
    void del[side].request(entries, namesOf(side).filter((n) => n !== ".."), permanent);
  };

  const canTransfer = (): boolean => {
    if (editRef.current.L || editRef.current.R) {
      toastRef.current(t("Завершите ввод адреса"), true);
      return false;
    }
    const ok =
      remote.stateRef.current.ready && !remote.loadingRef.current && local.stateRef.current.ready && !local.loadingRef.current;
    if (!ok) toastRef.current(t("Дождитесь загрузки списка"), true);
    return ok;
  };

  const uploadBlocked = (): boolean => {
    const name = selName("L");
    return editing || !!name && registry.has("remote", server.id, remotePaths.join(remote.path, name));
  };
  const downloadBlocked = (): boolean => {
    const name = selName("R");
    return editing || !!name && registry.has("local", server.id, localPaths.join(local.path, name));
  };

  const runWrite = <T,>(
    side: "L" | "R",
    dir: string,
    name: string,
    srcIsDir: boolean,
    run: (plan: Plan, allow: boolean) => Promise<T>
  ) =>
    writeLoop<T>({
      fresh: () => (side === "R" ? ipc.sftpList(server, dir) : ipc.localList(dir)),
      pick: (entries) => pick(name, entries, side === "L" && ci, srcIsDir),
      claim: (n) => claim(side, dir, n),
      release: (n) => release(side, dir, n),
      confirmDirect,
      alive: () => aliveRef.current,
      run,
    });

  const modeOf = (plan: Plan): WriteMode => (plan.replace ? "replace" : "create");

  const afterWrite = (info: WriteInfo, head: string) => {
    toastRef.current(`${head}${writeSuffix(info, t)}`);
    const warn = writeWarning(info, t);
    if (warn) toastRef.current(warn);
  };

  useEffect(() => {
    let alive = true;
    const unlisten = getCurrentWebview().onDragDropEvent((ev) => {
      if (!alive) return;
      if (ev.payload.type === "over") setDragOver(true);
      else if (ev.payload.type === "drop") {
        setDragOver(false);
        const paths = ev.payload.paths;
        if (!canTransfer()) return;
        void (async () => {
          const dir = remote.stateRef.current.path;
          for (const src of paths) {
            if (!alive) return;
            const name = src.split(/[/\\]/).pop()!;
            try {
              const done = await runWrite("R", dir, name, false, async (plan, allow) => {
                setBusy(name);
                return ipc.sftpUpload(server, src, remotePaths.join(dir, plan.name), modeOf(plan), allow);
              });
              if (!alive) return;
              if (done) {
                setTransfers((n) => n + 1);
                afterWrite(done.value, `${t("Загружено:")} ${done.plan.name}`);
              }
            } catch (e) {
              if (alive) toastRef.current(`${t("Ошибка:")} ${errText(e, t)}`, true);
            } finally {
              if (alive) setBusy(null);
            }
          }
          if (alive && remote.stateRef.current.path === dir) void remote.go(dir);
        })();
      } else setDragOver(false);
    });
    return () => {
      alive = false;
      void unlisten.then((u) => u());
    };
  }, []);

  const upload = async () => {
    const sel = selName("L");
    if (!sel) return;
    const f = local.files.find((x) => x.name === sel);
    if (!f || !canTransfer()) return;
    const dir = remote.path;
    const isDir = f.ftype === "dir";
    try {
      const done = await runWrite("R", dir, f.name, isDir, async (plan, allow) => {
        setBusy(f.name);
        const mode = modeOf(plan);
        if (isDir) return ipc.sftpUploadDir(server, localPaths.join(local.path, f.name), remotePaths.join(dir, plan.name), mode, allow);
        return ipc.sftpUpload(server, localPaths.join(local.path, f.name), remotePaths.join(dir, plan.name), mode, allow);
      });
      if (!done || !aliveRef.current) return;
      setTransfers((n) => n + 1);
      if (isDir) toast(`${t("Загружено:")} ${done.plan.name} (${dirSummary(done.value as DirResult, t)})`);
      else afterWrite(done.value as WriteInfo, `${t("Загружено:")} ${done.plan.name}`);
      if (remote.stateRef.current.path === dir) void remote.go(dir);
    } catch (e) {
      if (aliveRef.current) toast(`${t("Ошибка:")} ${errText(e, t)}`, true);
    } finally {
      if (aliveRef.current) {
        setBusy(null);
        setProg(null);
      }
    }
  };

  const download = async () => {
    const sel = selName("R");
    if (!sel) return;
    const f = remote.files.find((x) => x.name === sel);
    if (!f || !canTransfer()) return;
    const dir = local.path;
    const isDir = f.ftype === "dir";
    try {
      const done = await runWrite("L", dir, f.name, isDir, async (plan, allow) => {
        setBusy(f.name);
        const mode = modeOf(plan);
        if (isDir) return ipc.sftpDownloadDir(server, remotePaths.join(remote.path, f.name), localPaths.join(dir, plan.name), mode, allow);
        return ipc.sftpDownload(server, remotePaths.join(remote.path, f.name), localPaths.join(dir, plan.name), mode, allow);
      });
      if (!done || !aliveRef.current) return;
      setTransfers((n) => n + 1);
      if (isDir) toast(`${t("Скачано:")} ${done.plan.name} (${dirSummary(done.value as DirResult, t)})`);
      else afterWrite(done.value as WriteInfo, `${t("Скачано:")} ${done.plan.name} → ${dir}`);
      if (local.stateRef.current.path === dir) void local.go(dir);
    } catch (e) {
      if (aliveRef.current) toast(`${t("Ошибка:")} ${errText(e, t)}`, true);
    } finally {
      if (aliveRef.current) {
        setBusy(null);
        setProg(null);
      }
    }
  };

  const anyDialog = !!dialog || opsL.open || opsR.open || delL.open || delR.open;
  dialogOpen.current = anyDialog;
  const wasDialog = useRef(false);
  useEffect(() => {
    if (wasDialog.current && !anyDialog) listEls.current[activeSide.current]?.focus?.();
    wasDialog.current = anyDialog;
  }, [anyDialog]);

  const localAtRoot = !local.path || localPaths.isRoot(local.path);
  const remoteAtRoot = remotePaths.isRoot(remote.path);
  const atRoot = { L: localAtRoot, R: remoteAtRoot };
  const localRows = useMemo(() => {
    const list = visibleRows(local.files, ui.L.q, ui.L.showHidden, ui.L.sort);
    return localAtRoot ? list : [UP_ENTRY, ...list];
  }, [local.files, ui.L.q, ui.L.showHidden, ui.L.sort, localAtRoot]);
  const remoteRows = useMemo(() => {
    const list = visibleRows(remote.files, ui.R.q, ui.R.showHidden, ui.R.sort);
    return remoteAtRoot ? list : [UP_ENTRY, ...list];
  }, [remote.files, ui.R.q, ui.R.showHidden, ui.R.sort, remoteAtRoot]);
  const rows = { L: localRows, R: remoteRows };
  const namesOf = (side: SideId) => rows[side].map((f) => f.name);
  const selNames = (side: SideId) => effective(ui[side].sel, namesOf(side));
  const selName = (side: SideId): string | null => {
    const n = selNames(side);
    return n.length === 1 ? n[0] : null;
  };

  const scrollNow = useRef({ L: saved?.view?.local.scroll ?? 0, R: saved?.view?.remote.scroll ?? 0 });
  const scrollPending = useRef({ L: scrollNow.current.L > 0, R: scrollNow.current.R > 0 });
  const viewNow = () => ({
    local: { sort: ui.L.sort, showHidden: ui.L.showHidden, scroll: scrollNow.current.L },
    remote: { sort: ui.R.sort, showHidden: ui.R.showHidden, scroll: scrollNow.current.R },
  });
  const viewRef = useRef(viewNow);
  viewRef.current = viewNow;
  useEffect(() => {
    if (!memory || !tabId) return;
    memory.write(tabId, key, { view: viewNow() });
  }, [ui.L.sort, ui.L.showHidden, ui.R.sort, ui.R.showHidden]);
  useEffect(
    () => () => {
      if (memory && tabId) memory.write(tabId, key, { view: viewRef.current() });
    },
    []
  );

  useEffect(() => {
    ui.L.setSel(EMPTY_SELECTION);
    ui.L.setMenu(null);
    if (!scrollPending.current.L && listEls.current.L) listEls.current.L.scrollTop = 0;
  }, [local.path]);
  useEffect(() => {
    ui.R.setSel(EMPTY_SELECTION);
    ui.R.setMenu(null);
    if (!scrollPending.current.R && listEls.current.R) listEls.current.R.scrollTop = 0;
  }, [remote.path]);
  const restoreScroll = (side: SideId, files: FileEntry[]) => {
    if (!scrollPending.current[side] || files.length === 0) return;
    scrollPending.current[side] = false;
    const el = listEls.current[side];
    if (el) el.scrollTop = scrollNow.current[side];
  };
  useEffect(() => restoreScroll("L", local.files), [local.files]);
  useEffect(() => restoreScroll("R", remote.files), [remote.files]);
  useEffect(() => {
    ui.L.setSel((s) => (s.names.length ? { ...s, names: s.names.filter((n) => local.files.some((f) => f.name === n)) } : s));
  }, [local.files]);
  useEffect(() => {
    ui.R.setSel((s) => (s.names.length ? { ...s, names: s.names.filter((n) => remote.files.some((f) => f.name === n)) } : s));
  }, [remote.files]);
  useEffect(() => {
    const r = reveal.current;
    if (!r) return;
    reveal.current = null;
    rowEls.current[r.side].get(r.name)?.scrollIntoView?.({ block: "nearest" });
  }, [ui.L.sel, ui.R.sel]);

  const goUp = async (side: "L" | "R", quiet = false): Promise<OpenResult> => {
    const pane = side === "L" ? local : remote;
    const ops = opsOf(side);
    if (!pane.path || ops.isRoot(pane.path)) return { kind: "ok" };
    ui[side].setQ("");
    const r = await pane.open(ops.parent(pane.path), !!pane.failed);
    if (r.kind === "error" && !quiet && !pane.failed) (side === "L" ? onLocalError : onRemoteError)(r.error);
    return r;
  };

  const submitPath = async (side: "L" | "R", text: string): Promise<string | null> => {
    const pane = side === "L" ? local : remote;
    const raw = text.trim();
    if (!raw) return null;
    let r: OpenResult;
    if (raw === "..") r = await goUp(side, true);
    else {
      try {
        const home = raw.startsWith("~") && side === "L" ? await ipc.homeDir().catch(() => undefined) : undefined;
        r = await pane.open(opsOf(side).resolve(pane.path, raw, home));
      } catch (e) {
        return e instanceof PathError ? t(e.message) : errText(e, t);
      }
    }
    if (r.kind === "stale") return t("Переход отменён");
    return r.kind === "error" ? errText(r.error, t) : null;
  };

  const fieldOf = (side: "L" | "R") => (
    <PathField
      path={side === "L" ? local.path : remote.path}
      openRequest={openReq[side]}
      onOpenChange={(open) => {
        editRef.current[side] = open;
        setEditing(editRef.current.L || editRef.current.R);
      }}
      onSubmit={(text) => submitPath(side, text)}
      onCancel={() => (side === "L" ? local : remote).cancel()}
    />
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isAddressShortcut(e, dialogOpen.current)) return;
      e.preventDefault();
      const side = activeSide.current;
      setOpenReq((r) => ({ ...r, [side]: r[side] + 1 }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const failure = (side: "L" | "R") => {
    const pane = side === "L" ? local : remote;
    if (!pane.failed) return null;
    const retry = () => void (side === "L" && !pane.path ? initLocal() : pane.restore(pane.path));
    const atRoot = !pane.path || opsOf(side).isRoot(pane.path);
    return (
      <div className="pane-failed">
        <div className="mono" style={{ fontSize: 12, color: "var(--muted)", wordBreak: "break-all" }}>{pane.path}</div>
        <div style={{ fontSize: 12, color: "var(--red)" }}>
          {pane.failed.error === CANCELLED ? t("Переход отменён") : errText(pane.failed.error, t)}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <div className="btn-text" onClick={retry}>{t("Повторить")}</div>
          {!atRoot && <div className="btn-text" onClick={() => goUp(side)}>{t("На уровень вверх")}</div>}
        </div>
      </div>
    );
  };

  const entryOf = (side: SideId, name: string) => panes[side].files.find((f) => f.name === name);
  const joinIn = (side: SideId, name: string) => sides[side].paths.join(panes[side].path, name);

  const refresh = (side: SideId) => {
    const pane = panes[side];
    if (pane.path) void pane.go(pane.path);
  };

  const openEntry = async (side: SideId, f: FileEntry) => {
    if (f.name === "..") return void goUp(side);
    if (f.ftype === "other") return;
    const pane = panes[side];
    const dir = pane.path;
    if (f.ftype === "dir") {
      ui[side].setQ("");
      void pane.go(sides[side].paths.join(dir, f.name));
      return;
    }
    if (f.ftype === "link") {
      ui[side].setQ("");
      const r = await pane.open(sides[side].paths.join(dir, f.name));
      if (r.kind === "error" && aliveRef.current) ops[side].edit(dir, f.name);
      return;
    }
    ops[side].edit(dir, f.name);
  };

  const rowClick = (side: SideId, f: FileEntry, e?: ReactMouseEvent) => {
    ui[side].setMenu(null);
    const mods = { ctrl: !!(e?.ctrlKey || e?.metaKey), shift: !!e?.shiftKey };
    ui[side].setSel((cur) => clickSelect(cur, namesOf(side), f.name, mods));
  };

  const rowContext = (side: SideId, f: FileEntry, e?: ReactMouseEvent) => {
    e?.preventDefault?.();
    e?.stopPropagation?.();
    if (f.name === "..") return;
    const next = contextSelect(ui[side].sel, f.name);
    ui[side].setSel(next);
    ui[side].setMenu({ x: e?.clientX ?? 0, y: e?.clientY ?? 0, kind: "row", names: effective(next, namesOf(side)) });
  };

  const blankContext = (side: SideId, e?: ReactMouseEvent) => {
    e?.preventDefault?.();
    ui[side].setMenu({ x: e?.clientX ?? 0, y: e?.clientY ?? 0, kind: "blank", names: [] });
  };

  const listKeys = (side: SideId, e: React.KeyboardEvent) => {
    const act = fileKey(e);
    if (!act) return;
    const u = ui[side];
    const names = namesOf(side);
    const dir = panes[side].path;
    const one = selName(side);
    const entry = one ? entryOf(side, one) : undefined;
    e.preventDefault();
    if (act === "rename") {
      if (entry) ops[side].rename(dir, entry);
    } else if (act === "newFolder") {
      if (panes[side].stateRef.current.ready) ops[side].newFolder(dir);
    } else if (act === "open") {
      if (entry) void openEntry(side, entry);
    } else if (act === "delete" || act === "deletePermanent") {
      requestDelete(side, selNames(side), act === "deletePermanent");
    } else if (act === "selectAll") u.setSel((s) => selectAll(names, s));
    else if (act === "clear") {
      if (u.menu) u.setMenu(null);
      else u.setSel(EMPTY_SELECTION);
    } else {
      const next = stepSelect(u.sel, names, act === "prev" || act === "extendPrev" ? -1 : 1, act === "extendPrev" || act === "extendNext");
      u.setSel(next);
      const last = next.names[next.names.length - 1];
      if (last) reveal.current = { side, name: last };
    }
  };

  const buildMenu = (side: SideId): { title?: string; items: MenuItem[] } | null => {
    const u = ui[side];
    const m = u.menu;
    if (!m) return null;
    const pane = panes[side];
    const dir = pane.path;
    const ready = pane.ready && !pane.failed;
    const mod = mac ? "⌘" : "Ctrl+";
    const base: MenuItem[] = [
      { id: "folder", icon: "+", label: t("Новая папка"), hint: mac ? "⌘⇧N" : "Ctrl+Shift+N", disabled: !ready, onSelect: () => ops[side].newFolder(dir) },
      { id: "file", icon: "+", label: t("Новый пустой файл"), disabled: !ready, onSelect: () => ops[side].newFile(dir) },
    ];
    const hidden: MenuItem = { id: "hidden", label: t("Показать скрытые файлы"), checked: u.showHidden, onSelect: () => u.setShowHidden(!u.showHidden) };
    const reload: MenuItem = { id: "refresh", icon: "⟳", label: t("Обновить"), disabled: !dir, onSelect: () => refresh(side) };
    if (m.kind === "blank") return { items: [...base, { id: "paste", label: t("Вставить"), hint: mod + "V", disabled: true, onSelect: () => {} }, reload, hidden] };
    if (m.kind === "more") {
      const sorts: [SortKey, string][] = [["name", "Сортировать по имени"], ["size", "Сортировать по размеру"], ["mtime", "Сортировать по дате"]];
      return {
        items: [
          ...base,
          reload,
          hidden,
          ...sorts.map(([k, label], i): MenuItem => ({
            id: "sort-" + k,
            label: t(label),
            checked: u.sort.key === k,
            divider: i === 0,
            onSelect: () => u.setSort(toggleSort(u.sort, k)),
          })),
          { id: "clear", label: t("Снять выделение"), divider: true, disabled: selNames(side).length === 0, onSelect: () => u.setSel(EMPTY_SELECTION) },
        ],
      };
    }
    const entries = m.names.map((n) => entryOf(side, n)).filter((f): f is FileEntry => !!f);
    const one = entries.length === 1 ? entries[0] : null;
    const items: MenuItem[] = [
      { id: "open", icon: "↗", label: t("Открыть"), hint: "Enter", disabled: !one, onSelect: () => one && void openEntry(side, one) },
      { id: "edit", icon: "✎", label: t("Просмотреть / редактировать"), disabled: !one || one.ftype === "dir", onSelect: () => one && ops[side].edit(dir, one.name) },
      { id: "rename", icon: "✎", label: t("Переименовать"), hint: "F2", disabled: !one, onSelect: () => one && ops[side].rename(dir, one) },
      { id: "copy", label: t("Копировать"), hint: mod + "C", disabled: true, divider: true, onSelect: () => {} },
      { id: "cut", label: t("Вырезать"), hint: mod + "X", disabled: true, onSelect: () => {} },
      { id: "paste", label: t("Вставить в папку"), hint: mod + "V", disabled: true, onSelect: () => {} },
      {
        id: "send",
        icon: side === "L" ? "→" : "←",
        label: side === "L" ? t("Передать на сервер") : t("Передать на ПК"),
        disabled: !one || (side === "L" ? uploadBlocked() : downloadBlocked()),
        onSelect: () => void (side === "L" ? upload() : download()),
      },
      {
        id: "path",
        icon: "⧉",
        label: t("Копировать полный путь"),
        disabled: entries.length === 0,
        onSelect: () => {
          const text = entries.map((f) => joinIn(side, f.name)).join("\n");
          navigator.clipboard?.writeText(text).catch(() => {});
          toast(t("Путь скопирован"));
        },
      },
      { id: "props", icon: "ⓘ", label: t("Свойства"), disabled: !one, onSelect: () => one && ops[side].props(dir, one.name) },
      { id: "delete", icon: "✕", label: t("Удалить"), hint: mac ? "⌘⌫" : "Del", danger: true, disabled: entries.length === 0, divider: true, onSelect: () => requestDelete(side, m.names) },
    ];
    return { title: one ? one.name : `${entries.length} ${t("объектов")}`, items };
  };

  const renderPane = (side: SideId) => {
    const isL = side === "L";
    const pane = panes[side];
    const u = ui[side];
    const root = atRoot[side];
    const picked = new Set(selNames(side));
    const count = picked.size;
    const one = selName(side);
    const oneEntry = one ? entryOf(side, one) : undefined;
    const ready = pane.ready && !pane.failed;
    const cols = isL ? "1fr 70px 110px" : "1fr 70px 100px 110px";
    const arrow = (k: SortKey) => (u.sort.key === k ? (u.sort.dir === 1 ? " ↑" : " ↓") : "");
    const menu = buildMenu(side);
    const btn = (title: string, glyph: string, onClick: () => void, off = false) => (
      <div
        role="button"
        tabIndex={0}
        className={"nav-btn" + (off ? " disabled" : "")}
        title={title}
        aria-label={title}
        aria-disabled={off}
        onKeyDown={(e) => e.key === "Enter" && !off && onClick()}
        onClick={() => !off && onClick()}
      >
        {glyph}
      </div>
    );
    return (
      <div className="pane" onMouseDown={() => (activeSide.current = side)} onFocus={() => (activeSide.current = side)}>
        <div className="pane-head">
          <div className="sec-label" style={{ marginBottom: 5 }}>
            {isL ? t("Локально") : <>{t("Удалённо")} · {server.name}</>}
          </div>
          <div className="pane-addr">
            <div role="button" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && void goUp(side)} className={"nav-btn" + (root ? " disabled" : "")} title={t("На уровень вверх")} aria-label={t("На уровень вверх")} aria-disabled={root} onClick={() => goUp(side)}>↑</div>
            {fieldOf(side)}
            {btn(t("Обновить"), "⟳", () => refresh(side), !pane.path)}
            {btn(t("Новая папка"), "+", () => ops[side].newFolder(pane.path), !ready)}
            <div
              role="button"
              tabIndex={0}
              className="nav-btn"
              title={t("Ещё")}
              aria-label={t("Ещё")}
              onClick={(e) => u.setMenu({ x: e?.clientX ?? 0, y: e?.clientY ?? 0, kind: "more", names: [] })}
            >
              ⋯
            </div>
          </div>
          <div className="pane-filter">
            <span style={{ color: "var(--dim)", fontSize: 11 }}>⌕</span>
            <input
              placeholder={t("Фильтр…")}
              value={u.q}
              onChange={(e) => u.setQ(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && u.setQ("")}
            />
          </div>
          {count > 0 && (
            <div className="pane-sel">
              <span><b>{count}</b> {t("выбрано")}</span>
              <span style={{ flex: 1 }} />
              {oneEntry && <span className="link" onClick={() => ops[side].rename(pane.path, oneEntry)}>{t("Переименовать")}</span>}
              {oneEntry && <span className="link" onClick={() => ops[side].props(pane.path, oneEntry.name)}>{t("Свойства")}</span>}
              <span className="link" onClick={() => u.setSel(EMPTY_SELECTION)}>{t("Снять")}</span>
              <span className="link pane-del" role="button" onClick={() => requestDelete(side, selNames(side))}>{t("Удалить")}</span>
            </div>
          )}
        </div>
        {!pane.failed && (
          <div className="pane-cols" style={{ gridTemplateColumns: cols }}>
            <span className="pane-th" onClick={() => u.setSort(toggleSort(u.sort, "name"))}>{t("Имя")}{arrow("name")}</span>
            <span className="pane-th" style={{ textAlign: "right" }} onClick={() => u.setSort(toggleSort(u.sort, "size"))}>{t("Размер")}{arrow("size")}</span>
            {!isL && <span>{t("Права")}</span>}
            <span className="pane-th" style={{ textAlign: "right" }} onClick={() => u.setSort(toggleSort(u.sort, "mtime"))}>{t("Изменён")}{arrow("mtime")}</span>
          </div>
        )}
        <div
          className="pane-list"
          ref={(el) => {
            listEls.current[side] = el;
          }}
          tabIndex={0}
          role="listbox"
          aria-multiselectable="true"
          onKeyDown={(e) => listKeys(side, e)}
          onScroll={(e) => {
            scrollNow.current[side] = e.currentTarget.scrollTop;
          }}
          onClick={(e) => e && e.target === e.currentTarget && u.setSel(EMPTY_SELECTION)}
          onContextMenu={(e) => blankContext(side, e)}
        >
          {failure(side)}
          {!pane.failed && rows[side].map((f) => (
            <div
              key={f.name}
              role="option"
              aria-selected={picked.has(f.name)}
              ref={(el) => {
                const m = rowEls.current[side];
                if (el) m.set(f.name, el);
                else m.delete(f.name);
              }}
              className={"frow" + (picked.has(f.name) ? " selected" : "")}
              style={{ gridTemplateColumns: cols }}
              onClick={(e) => rowClick(side, f, e)}
              onDoubleClick={() => void openEntry(side, f)}
              onContextMenu={(e) => rowContext(side, f, e)}
            >
              <span className="fname" style={{ color: f.ftype === "dir" ? "#a3cdb4" : "var(--body)" }}>
                <span style={f.ftype === "dir" ? { width: 11, height: 9, borderRadius: 2, background: "var(--accent)", opacity: 0.85, flex: "none" } : { width: 10, height: 12, borderRadius: 2, border: "1px solid #4a4f58", flex: "none" }} />
                <span>{f.ftype === "dir" && f.name !== ".." ? f.name + "/" : f.name}</span>
              </span>
              <span className="fmeta" style={{ textAlign: "right" }}>{f.ftype === "dir" ? "—" : fmtBytes(f.size)}</span>
              {!isL && <span className="fmeta">{f.perms}</span>}
              <span className="fmeta" style={{ textAlign: "right" }}>{fmtMtime(f.mtime)}</span>
            </div>
          ))}
          {ready && rows[side].every((f) => f.name === "..") && (
            <div className="pane-empty">{u.q.trim() ? t("Ничего не найдено") : t("Папка пуста")}</div>
          )}
        </div>
        {menu && <FileMenu x={u.menu!.x} y={u.menu!.y} title={menu.title} items={menu.items} onClose={() => u.setMenu(null)} />}
      </div>
    );
  };

  return (
    <div className="files">
      <div className="files-toolbar">
        <span style={{ color: "var(--dim)" }}>SFTP</span>
        <span className="sep">·</span>
        <span style={{ color: "var(--dim)" }}>{server.user}@{server.name}</span>
        <span style={{ flex: 1 }} />
        <div className={"btn-ghost" + (uploadBlocked() ? " disabled" : "")} style={{ padding: "5px 12px", fontSize: 11.5 }} onClick={() => !uploadBlocked() && void upload()}>
          {t("Загрузить →")}
        </div>
        <div className={"btn-ghost" + (downloadBlocked() ? " disabled" : "")} style={{ padding: "5px 12px", fontSize: 11.5 }} onClick={() => !downloadBlocked() && void download()}>
          {t("← Скачать")}
        </div>
        <span style={{ fontSize: 11, color: "var(--dim)", marginLeft: 8 }}>
          {busy
            ? prog
              ? `${prog.done}/${prog.total} · ${prog.name}`
              : `${t("передача:")} ${busy}…`
            : transfers
            ? `${transfers} ${t("передач завершено")}`
            : ""}
        </span>
      </div>

      <div className="files-panes">
        {renderPane("L")}
        {renderPane("R")}
      </div>

      {opsL.dialogs}
      {opsR.dialogs}
      {delL.dialog}
      {delR.dialog}
      {dialog}
      <div className={"dropzone" + (dragOver ? " over" : "")}>
        <span style={{ fontSize: 15 }}>↥</span>
        <span>
          {t("Перетащите файлы сюда для загрузки в")}{" "}
          <span className="mono" style={{ color: "var(--muted)" }}>{remote.path}</span>
        </span>
      </div>
    </div>
  );
}
