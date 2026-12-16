import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ipc } from "../ipc";
import { useT } from "../i18n";
import { copyText } from "../termKeys";
import { fmtBytes, fmtMtime } from "../metrics";
import type { FileEntry, ServerCfg } from "../types";
import type { ToastFn } from "./Toasts";
import { useConflict } from "./Conflict";
import { unitsOf, useTransfer, type JobPhase } from "./transferOps";
import { errText } from "../execNote";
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
import { useDeleteFlow, type MoveCheck } from "./deleteOps";
import { REASON_TEXT, guards, takeSnap, verifyAll, verifyDestAll, type MoveUnit, type Reason, type Snap } from "../moveCheck";
import { FileMenu, type MenuItem } from "./FileMenu";
import { EMPTY_SELECTION, clickSelect, contextSelect, effective, selectAll, stepSelect, type Selection } from "../selection";
import { DEFAULT_SORT, hiddenReason, toggleSort, visibleRows, type SortKey } from "../fileSort";
import { fileKey, isMacPlatform } from "../fileKeys";
import { folderRelation, isLoopbackHost } from "../sameFolder";
import { clearClip, clipFrom, getClip, insideSelf, sameDir, setClip, usable } from "../fileClipboard";
import { dragPast, dropScale, osDropTarget, paneAt, type Box } from "../transferFlow";

let snapSeq = 0;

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

const PHASE_TEXT: Record<JobPhase, string> = {
  running: "передаётся",
  done: "готово",
  partial: "частично",
  failed: "ошибка",
  stopped: "остановлено",
};

const boxOf = (el: HTMLElement | null): Box | null => {
  const r = el?.getBoundingClientRect?.();
  return r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null;
};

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
  const [dragOver, setDragOver] = useState(false);
  const [drag, setDrag] = useState<{ from: SideId; names: string[]; x: number; y: number; over: SideId | null } | null>(null);
  const [, setClipTick] = useState(0);
  const dragRef = useRef<{ from: SideId; names: string[]; x0: number; y0: number; active: boolean } | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  const paneEls = useRef<Record<SideId, HTMLElement | null>>({ L: null, R: null });
  const zoneEl = useRef<HTMLElement | null>(null);
  const osInflight = useRef(new Set<string>());
  const serverRef = useRef(server);
  serverRef.current = server;
  const { pick, confirmDirect, confirmKeep, dialog } = useConflict();
  const [checking, setChecking] = useState<string | null>(null);
  const snapOp = useRef<{ id: string; stop: boolean } | null>(null);
  const cancelSnap = () => {
    const op = snapOp.current;
    if (!op || op.stop) return false;
    op.stop = true;
    void ipc.opCancel(op.id).catch(() => {});
    return true;
  };
  const ci = useMemo(() => localCaseInsensitive(), []);
  const aliveRef = useRef(true);
  const ownBusy = useRef<BusyPaths | null>(null);
  if (!ownBusy.current) ownBusy.current = new BusyPaths(ci);
  const registry = sharedBusy ?? ownBusy.current;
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
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      cancelSnap();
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
  const xfer = useTransfer({ registry, toast, alive: () => aliveRef.current, ci, pick, confirmDirect });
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

  const sendNames = (side: SideId) => selNames(side).filter((n) => n !== "..");
  const xferBusy = (side: SideId): boolean => {
    if (editing) return true;
    const to = side === "L" ? "R" : "L";
    return sendNames(side).some((n) => registry.has(to === "R" ? "remote" : "local", server.id, opsOf(to).join(panes[to].path, n)));
  };
  const xferBlocked = (side: SideId): boolean => sendNames(side).length === 0 || xferBusy(side);

  const startTransfer = async (entries: readonly { name: string; ftype: FileEntry["ftype"] }[], from: SideId, srcDir: string, dstDir: string, cut: boolean) => {
    if (!canTransfer()) return;
    const to: SideId = from === "L" ? "R" : "L";
    const units = unitsOf(entries, srcDir, (d, n) => opsOf(from).join(d, n));
    if (units.length === 0) return;
    const srv = serverRef.current;
    const k = connKey(srv);
    const loopback = cut && isLoopbackHost(srv.host);
    const snaps = new Map<string, Snap>();
    const copies = new Map<string, Snap>();
    let keepAll = false;
    const unsnapped: { name: string; reason: Reason }[] = [];
    if (cut) {
      if (snapOp.current) return void toastRef.current(t("Дождитесь окончания проверки исходника"), true);
      const op = { id: `snap-${Date.now().toString(36)}-${++snapSeq}`, stop: false };
      snapOp.current = op;
      setChecking(t("Проверка исходника…"));
      try {
        for (const u of units) {
          if (op.stop) break;
          const r = await takeSnap(sides[from], srcDir, u.name, op.id, () => op.stop);
          if (r.ok) snaps.set(u.name, r.snap);
          else unsnapped.push({ name: u.name, reason: r.reason });
        }
      } finally {
        if (snapOp.current === op) snapOp.current = null;
        if (aliveRef.current) setChecking(null);
      }
      if (op.stop) return void toastRef.current(t("Перенос отменён, ничего не скопировано"));
      keepAll = unsnapped.some((x) => x.reason === "too_big");
      if (keepAll && !(await confirmKeep())) return;
    }
    const outcome = await xfer.run({
      server: srv, from, to, dstDir, units,
      hash: cut && !keepAll && !loopback,
      onPlaced: cut && !keepAll && !loopback ? async (p) => {
        if (!snaps.has(p.name) || !aliveRef.current) return;
        const copy = await takeSnap(sides[to], dstDir, p.dstName);
        if (copy.ok) copies.set(p.name, copy.snap);
        else unsnapped.push({ name: p.name, reason: copy.reason });
      } : undefined,
    });
    const refreshDst = () => {
      if (aliveRef.current && panes[to].stateRef.current.path === dstDir) void panes[to].go(dstDir);
    };
    refreshDst();
    if (!cut) return;
    const say = (m: string, err = false) => toastRef.current(aliveRef.current ? m : `${srv.name}: ${m}`, err);
    if (!outcome.clean) return say(t("Исходники оставлены: копирование завершено не полностью"), true);
    if (keepAll) return say(t("Все исходники оставлены: в папке слишком много объектов для проверки"));
    if (!aliveRef.current) return say(t("Исходники оставлены: вкладка была закрыта"));
    const relation = loopback ? "same" : await folderRelation(sides[to], dstDir, sides[from], srcDir);
    if (!loopback) refreshDst();
    if (relation === "same") return say(t("Папка на сервере и на ПК — одно и то же место; исходники оставлены"), true);
    if (relation === "unknown") return say(t("Не удалось проверить, что папки на сервере и на ПК разные; исходники оставлены"), true);
    if (!aliveRef.current) return say(t("Исходники оставлены: вкладка была закрыта"));
    const moves: MoveUnit[] = [];
    const kept: { name: string; reason: Reason }[] = [];
    for (const p of outcome.placed) {
      const snap = snaps.get(p.name);
      const destination = copies.get(p.name);
      if (snap && destination && p.hashes) moves.push({ name: p.name, dstName: p.dstName, snap, destination, hashes: p.hashes });
      else if (snap && destination) kept.push({ name: p.name, reason: "unverified" });
      else kept.push(unsnapped.find((x) => x.name === p.name) ?? { name: p.name, reason: "unreadable" });
    }
    const checked = await verifyDestAll(sides[to], dstDir, moves);
    kept.push(...checked.kept);
    const copied = outcome.placed.length;
    const reasons = (l: { name: string; reason: Reason }[]) => l.map((x) => `${x.name}: ${t(REASON_TEXT[x.reason])}`).join("; ");
    if (!aliveRef.current) return say(t("Исходники оставлены: вкладка была закрыта"));
    if (kept.length) say(`${t("Скопировано")}: ${copied}. ${t("Исходник оставлен")}: ${reasons(kept)}`, true);
    if (checked.ok.length === 0) return;
    const names = checked.ok.map((u) => u.name);
    const found = names.map((n) => entryOf(from, n)).filter((f): f is FileEntry => !!f);
    if (found.length !== names.length || panes[from].stateRef.current.path !== srcDir) return say(t("Исходники оставлены: папка изменилась"), true);
    const target = to === "R" ? `${srv.name} · ${dstDir}` : dstDir;
    const move: MoveCheck = {
      copied,
      kept,
      states: guards(checked.ok),
      recheck: async (ns, opId, stopped) => {
        const r = await verifyAll(sides[from], srcDir, sides[to], dstDir, checked.ok.filter((u) => ns.includes(u.name)), opId, stopped);
        return { ok: r.ok.map((u) => u.name), kept: r.kept };
      },
    };
    const asked = await del[from].request(found, namesOf(from).filter((n) => n !== ".."), false, { sources: target, expect: { dir: srcDir, connKey: k }, move });
    if (asked === "opened") clearClip();
    else if (asked === "busy") say(t("Копирование выполнено; исходники не удалены — закройте окно удаления и удалите их вручную"), true);
  };

  const sendSelected = (from: SideId, names: readonly string[] = sendNames(from)) => {
    const entries = names.map((n) => entryOf(from, n)).filter((f): f is FileEntry => !!f);
    if (entries.length) void startTransfer(entries, from, panes[from].stateRef.current.path, panes[from === "L" ? "R" : "L"].stateRef.current.path, false);
  };

  const toClip = (side: SideId, op: "copy" | "cut", names: readonly string[]) => {
    const entries = names.map((n) => entryOf(side, n)).filter((f): f is FileEntry => !!f);
    const c = clipFrom(op, side, server.id, key, panes[side].stateRef.current.path, entries);
    if (!c) return;
    setClip(c);
    setClipTick((n) => n + 1);
    toast(`${op === "copy" ? t("Скопировано") : t("Вырезано")}: ${c.items.length}`);
  };

  const paste = async (side: SideId, into: string | null = null) => {
    const c = getClip();
    if (!c) return void toast(t("Нечего вставлять"), true);
    if (!usable(c, key)) return void toast(t("Буфер относится к другому серверу"), true);
    const pane = panes[side];
    const st = pane.stateRef.current;
    if (!st.ready || pane.loadingRef.current || pane.failed) return void toast(t("Дождитесь загрузки списка"), true);
    if (editRef.current.L || editRef.current.R) return void toast(t("Завершите ввод адреса"), true);
    if (into !== null && entryOf(side, into)?.ftype !== "dir") return;
    const ps = sides[side].paths;
    const dst = into === null ? st.path : ps.join(st.path, into);
    if (c.side === side) {
      const ci = sides[side].ci;
      if (insideSelf(ps, c.dir, c.items.map((i) => i.name), dst, ci)) return void toast(t("Нельзя копировать или переносить папку внутрь себя"), true);
      if (c.op === "cut") {
        if (sameDir(ps, c.dir, dst, ci)) return;
        const moved = await ops[side].moveInto(c.dir, c.items, dst);
        if (moved === c.items.length) clearClip();
      } else await ops[side].copyInto(c.dir, c.items, dst);
      if (aliveRef.current) void changed(side, dst, null);
      return;
    }
    await startTransfer(c.items, c.side, c.dir, dst, c.op === "cut");
  };

  const osDrop = (p: { type: string; paths?: string[]; position?: { x: number; y: number } }) => {
    if (dragRef.current?.active) return;
    const target = osDropTarget(p.position, dropScale(window.devicePixelRatio || 1, typeof navigator === "undefined" ? "" : `${navigator.platform ?? ""}`), { local: boxOf(paneEls.current.L), remote: boxOf(paneEls.current.R), zone: boxOf(zoneEl.current) });
    if (p.type === "enter" || p.type === "over") return setDragOver(target === "remote");
    setDragOver(false);
    if (p.type !== "drop" || !p.paths?.length || target === "none") return;
    if (target === "local") return void toastRef.current(t("Файлы из ОС загружаются только на сервер: бросьте их на правую панель"), true);
    const sig = p.paths.join("\0");
    if (osInflight.current.has(sig) || !canTransfer()) return;
    osInflight.current.add(sig);
    const units = p.paths.map((src) => ({ name: src.split(/[/\\]/).pop()!, isDir: false, srcPath: src }));
    const dir = remote.stateRef.current.path;
    void (async () => {
      try {
        await xfer.run({ server: serverRef.current, from: "L", to: "R", dstDir: dir, units });
      } finally {
        osInflight.current.delete(sig);
      }
      if (aliveRef.current && remote.stateRef.current.path === dir) void remote.go(dir);
    })();
  };
  const osRef = useRef(osDrop);
  osRef.current = osDrop;

  useEffect(() => {
    const unlisten = getCurrentWebview().onDragDropEvent((ev) => {
      if (aliveRef.current) osRef.current(ev.payload as Parameters<typeof osDrop>[0]);
    });
    return () => {
      void unlisten.then((u) => u());
    };
  }, []);

  const finishDrag = (go: boolean, x: number, y: number) => {
    const s = dragRef.current;
    dragRef.current = null;
    stopDrag.current?.();
    stopDrag.current = null;
    setDrag(null);
    if (!s?.active) return;
    suppressClick.current = true;
    setTimeout(() => (suppressClick.current = false), 0);
    if (!go) return;
    const over = paneAt({ L: boxOf(paneEls.current.L), R: boxOf(paneEls.current.R) }, x, y);
    if (over && over !== s.from) sendSelected(s.from, s.names);
  };

  const beginDrag = (side: SideId, f: FileEntry, e: ReactPointerEvent) => {
    if (f.name === ".." || (e.button ?? 0) !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const inSel = selNames(side).includes(f.name);
    const names = (inSel ? sendNames(side) : [f.name]).filter((n) => n !== "..");
    if (names.length === 0) return;
    stopDrag.current?.();
    dragRef.current = { from: side, names, x0: e.clientX, y0: e.clientY, active: false };
    const move = (ev: PointerEvent) => {
      const s = dragRef.current;
      if (!s) return;
      if (!s.active) {
        if (!dragPast(s.x0, s.y0, ev.clientX, ev.clientY)) return;
        s.active = true;
      }
      const over = paneAt({ L: boxOf(paneEls.current.L), R: boxOf(paneEls.current.R) }, ev.clientX, ev.clientY);
      setDrag({ from: s.from, names: s.names, x: ev.clientX, y: ev.clientY, over: over && over !== s.from ? over : null });
    };
    const up = (ev: PointerEvent) => finishDrag(true, ev.clientX, ev.clientY);
    const cancel = () => finishDrag(false, 0, 0);
    const onEsc = (ev: KeyboardEvent) => ev.key === "Escape" && cancel();
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", onEsc);
    window.addEventListener("blur", cancel);
    stopDrag.current = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", onEsc);
      window.removeEventListener("blur", cancel);
    };
  };

  useEffect(
    () => () => {
      dragRef.current = null;
      stopDrag.current?.();
    },
    []
  );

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
    if (suppressClick.current) return;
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
    } else if (act === "copy" || act === "cut") toClip(side, act, selNames(side));
    else if (act === "paste") void paste(side);
    else if (act === "selectAll") u.setSel((s) => selectAll(names, s));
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
    if (m.kind === "blank") return { items: [...base, { id: "paste", label: t("Вставить"), hint: mod + "V", disabled: !getClip() || !ready, onSelect: () => void paste(side) }, reload, hidden] };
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
      { id: "copy", label: t("Копировать"), hint: mod + "C", disabled: entries.length === 0, divider: true, onSelect: () => toClip(side, "copy", m.names) },
      { id: "cut", label: t("Вырезать"), hint: mod + "X", disabled: entries.length === 0, onSelect: () => toClip(side, "cut", m.names) },
      { id: "paste", label: t("Вставить в папку"), hint: mod + "V", disabled: !getClip() || !ready || one?.ftype !== "dir" || one.name === "..", onSelect: () => one && void paste(side, one.name) },
      {
        id: "send",
        icon: side === "L" ? "→" : "←",
        label: side === "L" ? t("Передать на сервер") : t("Передать на ПК"),
        disabled: entries.length === 0 || xferBlocked(side),
        onSelect: () => sendSelected(side, m.names),
      },
      {
        id: "path",
        icon: "⧉",
        label: t("Копировать полный путь"),
        disabled: entries.length === 0,
        onSelect: () => {
          const text = entries.map((f) => joinIn(side, f.name)).join("\n");
          void copyText(text).then((ok) => (ok ? toast(t("Путь скопирован")) : toast(`${t("Не удалось скопировать путь")}: ${text}`, true)));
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
      <div
        className="pane"
        data-side={side}
        data-drop={drag?.over === side || (!isL && dragOver) ? "true" : undefined}
        ref={(el) => {
          paneEls.current[side] = el;
        }}
        onMouseDown={() => (activeSide.current = side)}
        onFocus={() => (activeSide.current = side)}
      >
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
              onPointerDown={(e) => beginDrag(side, f, e)}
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
        <div className="pane-sel">
          {count > 0 ? (
            <>
              <span><b>{count}</b> {t("выбрано")}</span>
              <span style={{ flex: 1 }} />
              {oneEntry && <button type="button" className="link" onClick={() => ops[side].rename(pane.path, oneEntry)}>{t("Переименовать")}</button>}
              {oneEntry && <button type="button" className="link" onClick={() => ops[side].props(pane.path, oneEntry.name)}>{t("Свойства")}</button>}
              <button type="button" className="link" onClick={() => u.setSel(EMPTY_SELECTION)}>{t("Снять")}</button>
              <button type="button" className="link pane-del" onClick={() => requestDelete(side, selNames(side))}>{t("Удалить")}</button>
            </>
          ) : (
            ready && <span>{t("Объектов")}: {rows[side].length - (root ? 0 : 1)}</span>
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
        <div className={"btn-ghost" + (xferBusy("L") ? " disabled" : "")} aria-disabled={xferBlocked("L")} style={{ padding: "5px 12px", fontSize: 11.5 }} onClick={() => !xferBlocked("L") && sendSelected("L")}>
          {t("На сервер →")}
        </div>
        <div className={"btn-ghost" + (xferBusy("R") ? " disabled" : "")} aria-disabled={xferBlocked("R")} style={{ padding: "5px 12px", fontSize: 11.5 }} onClick={() => !xferBlocked("R") && sendSelected("R")}>
          {t("← На ПК")}
        </div>
        <span role="status" className="xfer-status" style={{ fontSize: 11, color: "var(--dim)", marginLeft: 8 }}>
          {checking
            ? <>
                {checking}
                {snapOp.current && !snapOp.current.stop && (
                  <button type="button" className="btn-text" style={{ marginLeft: 8, padding: "2px 8px", fontSize: 11 }} onClick={() => {
                    if (cancelSnap()) setChecking(t("Отменяю…"));
                  }}>{t("Отменить")}</button>
                )}
              </>
            : xfer.active > 1
            ? `${xfer.active} ${t("передач выполняется")}`
            : xfer.job
            ? [
                xfer.job.label,
                xfer.job.from === "L" ? t("ПК → сервер") : t("сервер → ПК"),
                t(PHASE_TEXT[xfer.job.phase]),
                xfer.job.phase === "running" && xfer.job.current && xfer.job.current !== xfer.job.label ? xfer.job.current : null,
                xfer.job.phase === "running" && xfer.job.prog ? `${xfer.job.prog.done}/${xfer.job.prog.total}` : null,
              ]
                .filter(Boolean)
                .join(" · ")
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
      {drag?.over && (
        <div className="drag-label mono" style={{ left: drag.x + 14, top: drag.y + 14 }}>
          {drag.names.length === 1 ? drag.names[0] : `${drag.names.length} ${t("объектов")}`} → {panes[drag.over].path}
        </div>
      )}
      <div
        className={"dropzone" + (dragOver ? " over" : "")}
        ref={(el) => {
          zoneEl.current = el;
        }}
      >
        <span style={{ fontSize: 15 }}>↥</span>
        <span>
          {t("Перетащите файлы сюда для загрузки в")}{" "}
          <span className="mono" style={{ color: "var(--muted)" }}>{remote.path}</span>
        </span>
      </div>
    </div>
  );
}
