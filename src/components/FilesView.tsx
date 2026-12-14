import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ipc } from "../ipc";
import { useT } from "../i18n";
import { fmtBytes, fmtMtime } from "../metrics";
import type { FileEntry, ServerCfg } from "../types";
import type { ToastFn } from "./Toasts";
import { useConflict } from "./Conflict";
import { dirSummary, errText, writeSuffix, writeWarning } from "../execNote";
import { localCaseInsensitive } from "../fileNames";
import { useDirPane } from "./useDirPane";

const join = (base: string, name: string) => (base.replace(/\/+$/, "") || "") + "/" + name;
const parentOf = (p: string) => {
  const a = p.replace(/\/+$/, "").split("/");
  a.pop();
  return a.join("/") || "/";
};

interface Props {
  server: ServerCfg;
  toast: ToastFn;
}

export function FilesView({ server, toast }: Props) {
  const t = useT();
  const onLocalError = useCallback((e: unknown) => toast(`${t("Локально")}: ${e}`, true), [toast, t]);
  const onRemoteError = useCallback((e: unknown) => toast(`SFTP: ${e}`, true), [toast]);
  const local = useDirPane((p) => ipc.localList(p), onLocalError, "");
  const remote = useDirPane((p) => ipc.sftpList(server, p), onRemoteError, "/");
  const [localQ, setLocalQ] = useState("");
  const [remoteQ, setRemoteQ] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [transfers, setTransfers] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [prog, setProg] = useState<{ done: number; total: number; name: string } | null>(null);
  const { pick, dialog } = useConflict();
  const ci = useMemo(() => localCaseInsensitive(), []);
  const aliveRef = useRef(true);
  const busyRef = useRef(new Set<string>());
  const [busyCount, setBusyCount] = useState(0);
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

  useEffect(() => {
    void ipc.homeDir().then((h) => local.go(h));
    void remote.go("/");
  }, []);

  const slotKey = (side: "L" | "R", dir: string, name: string): string => {
    const p = join(dir, name);
    return side === "L" && ci ? `L:${p.toLowerCase()}` : `${side}:${p}`;
  };

  const claim = (key: string): boolean => {
    if (busyRef.current.has(key)) {
      toastRef.current(t("Эта передача уже выполняется"), true);
      return false;
    }
    busyRef.current.add(key);
    setBusyCount(busyRef.current.size);
    return true;
  };

  const release = (key: string) => {
    busyRef.current.delete(key);
    if (aliveRef.current) setBusyCount(busyRef.current.size);
  };

  const canTransfer = (): boolean => {
    const ok =
      remote.stateRef.current.ready && !remote.loadingRef.current && local.stateRef.current.ready && !local.loadingRef.current;
    if (!ok) toastRef.current(t("Дождитесь загрузки списка"), true);
    return ok;
  };

  const uploadBlocked = (): boolean => !!local.sel && busyRef.current.has(slotKey("R", remote.path, local.sel));
  const downloadBlocked = (): boolean => !!remote.sel && busyRef.current.has(slotKey("L", local.path, remote.sel));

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
          const entries = [...remote.stateRef.current.files];
          for (const src of paths) {
            if (!alive) return;
            const name = src.split(/[/\\]/).pop()!;
            const target = await pick(name, entries, false, false);
            if (target === null || !alive) continue;
            const key = slotKey("R", dir, target);
            if (!claim(key)) continue;
            entries.push({ name: target, ftype: "file", size: 0, perms: "", owner: "", mtime: 0, hidden: false } as FileEntry);
            try {
              setBusy(name);
              await ipc.sftpUpload(server, src, join(dir, target));
              if (!alive) return;
              setTransfers((n) => n + 1);
              toastRef.current(`${t("Загружено:")} ${target}`);
            } catch (e) {
              if (alive) toastRef.current(`${t("Ошибка:")} ${errText(e, t)}`, true);
            } finally {
              release(key);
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
    const target = await pick(f.name, remote.files, false, f.ftype === "dir");
    if (target === null || !aliveRef.current) return;
    const key = slotKey("R", dir, target);
    if (!claim(key)) return;
    try {
      setBusy(f.name);
      if (f.ftype === "dir") {
        const r = await ipc.sftpUploadDir(server, join(local.path, f.name), join(dir, target));
        toast(`${t("Загружено:")} ${target} (${dirSummary(r, t)})`);
      } else {
        const info = await ipc.sftpUpload(server, join(local.path, f.name), join(dir, target));
        toast(`${t("Загружено:")} ${target}${writeSuffix(info, t)}`);
        const warn = writeWarning(info, t);
        if (warn) toast(warn);
      }
      setTransfers((n) => n + 1);
      if (aliveRef.current && remote.stateRef.current.path === dir) void remote.go(dir);
    } catch (e) {
      if (aliveRef.current) toast(`${t("Ошибка:")} ${errText(e, t)}`, true);
    } finally {
      release(key);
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
    const fresh = await ipc.localList(dir).catch(() => local.files);
    const target = await pick(f.name, fresh, ci, f.ftype === "dir");
    if (target === null || !aliveRef.current) return;
    const key = slotKey("L", dir, target);
    if (!claim(key)) return;
    try {
      setBusy(f.name);
      if (f.ftype === "dir") {
        const r = await ipc.sftpDownloadDir(server, join(remote.path, f.name), join(dir, target));
        toast(`${t("Скачано:")} ${target} (${dirSummary(r, t)})`);
      } else {
        const info = await ipc.sftpDownload(server, join(remote.path, f.name), join(dir, target));
        toast(`${t("Скачано:")} ${target} → ${dir}${writeSuffix(info, t)}`);
        const warn = writeWarning(info, t);
        if (warn) toast(warn);
      }
      setTransfers((n) => n + 1);
      if (aliveRef.current && local.stateRef.current.path === dir) void local.go(dir);
    } catch (e) {
      if (aliveRef.current) toast(`${t("Ошибка:")} ${errText(e, t)}`, true);
    } finally {
      release(key);
      if (aliveRef.current) {
        setBusy(null);
        setProg(null);
      }
    }
  };

  const up = { name: "..", ftype: "dir", size: 0, perms: "", owner: "", mtime: 0, hidden: false } as FileEntry;
  const localRows = useMemo(() => {
    const q = localQ.trim().toLowerCase();
    return [up, ...(q ? local.files.filter((f) => f.name.toLowerCase().includes(q)) : local.files)];
  }, [local.files, localQ]);
  const remoteRows = useMemo(() => {
    const q = remoteQ.trim().toLowerCase();
    return [up, ...(q ? remote.files.filter((f) => f.name.toLowerCase().includes(q)) : remote.files)];
  }, [remote.files, remoteQ]);

  const openLocal = (f: FileEntry) => {
    if (f.ftype !== "dir") return;
    const p = f.name === ".." ? parentOf(local.path) : join(local.path, f.name);
    setLocalQ("");
    void local.go(p);
  };
  const openRemote = (f: FileEntry) => {
    if (f.ftype !== "dir") return;
    const p = f.name === ".." ? parentOf(remote.path) : join(remote.path, f.name);
    setRemoteQ("");
    void remote.go(p);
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
        <div className="pane">
          <div className="pane-head">
            <div className="sec-label" style={{ marginBottom: 5 }}>{t("Локально")}</div>
            <div className="pane-path">{local.path}</div>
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
            {localRows.map((f) => (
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

        <div className="pane">
          <div className="pane-head">
            <div className="sec-label" style={{ marginBottom: 5 }}>{t("Удалённо")} · {server.name}</div>
            <div className="pane-path">{remote.path}</div>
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
