import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import type { PaneMemory } from "../paneMemory";

interface Props {
  server: ServerCfg;
  toast: ToastFn;
  memory?: PaneMemory;
  tabId?: string;
  busy?: BusyPaths;
}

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
  const [localQ, setLocalQ] = useState("");
  const [remoteQ, setRemoteQ] = useState("");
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

  const uploadBlocked = (): boolean => editing || !!local.sel && registry.has("remote", server.id, remotePaths.join(remote.path, local.sel));
  const downloadBlocked = (): boolean => editing || !!remote.sel && registry.has("local", server.id, localPaths.join(local.path, remote.sel));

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
    if (!local.sel) return;
    const f = local.files.find((x) => x.name === local.sel);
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
    if (!remote.sel) return;
    const f = remote.files.find((x) => x.name === remote.sel);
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

  dialogOpen.current = !!dialog;

  const up = { name: "..", ftype: "dir", size: 0, perms: "", owner: "", mtime: 0, hidden: false } as FileEntry;
  const localAtRoot = !local.path || localPaths.isRoot(local.path);
  const remoteAtRoot = remotePaths.isRoot(remote.path);
  const localRows = useMemo(() => {
    const q = localQ.trim().toLowerCase();
    const list = q ? local.files.filter((f) => f.name.toLowerCase().includes(q)) : local.files;
    return localAtRoot ? list : [up, ...list];
  }, [local.files, localQ, localAtRoot]);
  const remoteRows = useMemo(() => {
    const q = remoteQ.trim().toLowerCase();
    const list = q ? remote.files.filter((f) => f.name.toLowerCase().includes(q)) : remote.files;
    return remoteAtRoot ? list : [up, ...list];
  }, [remote.files, remoteQ, remoteAtRoot]);

  const goUp = async (side: "L" | "R", quiet = false): Promise<OpenResult> => {
    const pane = side === "L" ? local : remote;
    const ops = opsOf(side);
    if (!pane.path || ops.isRoot(pane.path)) return { kind: "ok" };
    if (side === "L") setLocalQ("");
    else setRemoteQ("");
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

  const openLocal = (f: FileEntry) => {
    if (f.ftype !== "dir") return;
    if (f.name === "..") return void goUp("L");
    setLocalQ("");
    void local.go(localPaths.join(local.path, f.name));
  };
  const openRemote = (f: FileEntry) => {
    if (f.ftype !== "dir") return;
    if (f.name === "..") return void goUp("R");
    setRemoteQ("");
    void remote.go(remotePaths.join(remote.path, f.name));
  };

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
        <div className="pane" onMouseDown={() => (activeSide.current = "L")} onFocus={() => (activeSide.current = "L")}>
          <div className="pane-head">
            <div className="sec-label" style={{ marginBottom: 5 }}>{t("Локально")}</div>
            <div className="pane-addr">
              <div role="button" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && void goUp("L")} className={"nav-btn" + (localAtRoot ? " disabled" : "")} title={t("На уровень вверх")} aria-label={t("На уровень вверх")} aria-disabled={localAtRoot} onClick={() => goUp("L")}>↑</div>
              {fieldOf("L")}
            </div>
            <div className="pane-filter">
              <span style={{ color: "var(--dim)", fontSize: 11 }}>⌕</span>
              <input
                placeholder={t("Фильтр…")}
                value={localQ}
                onChange={(e) => setLocalQ(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && setLocalQ("")}
              />
            </div>
          </div>
          <div style={{ flex: 1, overflowY: "auto", padding: "4px 6px" }}>
            {failure("L")}
            {!local.failed && localRows.map((f) => (
              <div
                key={f.name}
                className={"frow" + (local.sel === f.name ? " selected" : "")}
                style={{ gridTemplateColumns: "1fr 70px" }}
                onClick={() => local.select(f.name === ".." ? null : f.name)}
                onDoubleClick={() => openLocal(f)}
              >
                <span className="fname" style={{ color: f.ftype === "dir" ? "#a3cdb4" : "var(--body)" }}>
                  <span style={f.ftype === "dir" ? { width: 11, height: 9, borderRadius: 2, background: "var(--accent)", opacity: 0.85, flex: "none" } : { width: 10, height: 12, borderRadius: 2, border: "1px solid #4a4f58", flex: "none" }} />
                  <span>{f.ftype === "dir" && f.name !== ".." ? f.name + "/" : f.name}</span>
                </span>
                <span className="fmeta" style={{ textAlign: "right" }}>{f.ftype === "dir" ? "—" : fmtBytes(f.size)}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="pane" onMouseDown={() => (activeSide.current = "R")} onFocus={() => (activeSide.current = "R")}>
          <div className="pane-head">
            <div className="sec-label" style={{ marginBottom: 5 }}>{t("Удалённо")} · {server.name}</div>
            <div className="pane-addr">
              <div role="button" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && void goUp("R")} className={"nav-btn" + (remoteAtRoot ? " disabled" : "")} title={t("На уровень вверх")} aria-label={t("На уровень вверх")} aria-disabled={remoteAtRoot} onClick={() => goUp("R")}>↑</div>
              {fieldOf("R")}
            </div>
            <div className="pane-filter">
              <span style={{ color: "var(--dim)", fontSize: 11 }}>⌕</span>
              <input
                placeholder={t("Фильтр…")}
                value={remoteQ}
                onChange={(e) => setRemoteQ(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && setRemoteQ("")}
              />
            </div>
          </div>
          <div style={{ flex: 1, overflowY: "auto", padding: "4px 6px" }}>
            {failure("R")}
            {!remote.failed && (
            <>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 70px 100px 110px", gap: 8, padding: "3px 8px 5px", fontSize: 9.5, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--dimmer)" }}>
              <span>{t("Имя")}</span>
              <span style={{ textAlign: "right" }}>{t("Размер")}</span>
              <span>{t("Права")}</span>
              <span style={{ textAlign: "right" }}>{t("Изменён")}</span>
            </div>
            {remoteRows.map((f) => (
              <div
                key={f.name}
                className={"frow" + (remote.sel === f.name ? " selected" : "")}
                style={{ gridTemplateColumns: "1fr 70px 100px 110px" }}
                onClick={() => remote.select(f.name === ".." ? null : f.name)}
                onDoubleClick={() => openRemote(f)}
              >
                <span className="fname" style={{ color: f.ftype === "dir" ? "#a3cdb4" : "var(--body)" }}>
                  <span style={f.ftype === "dir" ? { width: 11, height: 9, borderRadius: 2, background: "var(--accent)", opacity: 0.85, flex: "none" } : { width: 10, height: 12, borderRadius: 2, border: "1px solid #4a4f58", flex: "none" }} />
                  <span>{f.ftype === "dir" && f.name !== ".." ? f.name + "/" : f.name}</span>
                </span>
                <span className="fmeta" style={{ textAlign: "right" }}>{f.ftype === "dir" ? "—" : fmtBytes(f.size)}</span>
                <span className="fmeta">{f.perms}</span>
                <span className="fmeta" style={{ textAlign: "right" }}>{fmtMtime(f.mtime)}</span>
              </div>
            ))}
            </>
            )}
          </div>
        </div>
      </div>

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
