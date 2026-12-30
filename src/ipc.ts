import { invoke } from "@tauri-apps/api/core";
import type { ConnLogExport, ConnLogInfo } from "./connLog";
import type { DirResult, ExecOut, FsInfo, FileEntry, HashItem, ManifestEntry, PanelInfo, PanelKind, ParsedHost, RemoveReport, RemoveTarget, Runtime, ServerCfg, Settings, Snippet, TermAttach, TextRead, WriteInfo, WriteMode } from "./types";

export interface AppConfig {
  servers: ServerCfg[];
  snippets: Snippet[];
  settings?: Settings;
  serverOrder?: string[];
}

export interface ServiceUnit {
  name: string;
  load: string;
  active: string;
  sub: string;
  desc: string;
}

export const ipc = {
  connLogSetEnabled: (on: boolean) => invoke<void>("conn_log_set_enabled", { on }),
  connLogInfo: () => invoke<ConnLogInfo>("conn_log_info"),
  connLogClear: () => invoke<void>("conn_log_clear"),
  connLogExport: () => invoke<ConnLogExport>("conn_log_export"),
  loadConfig: () => invoke<AppConfig | null>("load_config"),
  saveConfig: (cfg: AppConfig) => invoke<void>("save_config", { cfg }),
  exec: (cfg: ServerCfg, cmd: string) => invoke<ExecOut>("ssh_exec", { cfg, cmd }),
  poll: (cfg: ServerCfg, cmd: string) => invoke<ExecOut>("ssh_poll", { cfg, cmd }),
  execPty: (cfg: ServerCfg, cmd: string) => invoke<ExecOut>("ssh_exec_pty", { cfg, cmd }),
  dockerAction: (cfg: ServerCfg, action: string, name: string) =>
    invoke<ExecOut>("docker_action", { cfg, action, name }),
  systemdAction: (cfg: ServerCfg, action: string, unit: string) =>
    invoke<ExecOut>("systemd_action", { cfg, action, unit }),
  listServices: (cfg: ServerCfg) => invoke<ServiceUnit[]>("list_services", { cfg }),
  vaultStatus: () => invoke<{ exists: boolean; unlocked: boolean }>("vault_status"),
  vaultCreate: (password: string) => invoke<void>("vault_create", { password }),
  vaultUnlock: (password: string) => invoke<void>("vault_unlock", { password }),
  vaultStore: (id: string, value: string) => invoke<void>("vault_store", { id, value }),
  vaultForget: (id: string) => invoke<void>("vault_forget", { id }),
  vaultLock: () => invoke<void>("vault_lock"),
  sftpUploadDir: (cfg: ServerCfg, local: string, remote: string, mode: WriteMode = "create", allowDirect = false, opId?: string, hash = false) =>
    invoke<DirResult>("sftp_upload_dir", { cfg, local, remote, mode, allowDirect, ...(opId ? { opId } : {}), ...(hash ? { hash } : {}) }),
  sftpDownloadDir: (cfg: ServerCfg, remote: string, local: string, mode: WriteMode = "create", allowDirect = false, opId?: string, hash = false) =>
    invoke<DirResult>("sftp_download_dir", { cfg, remote, local, mode, allowDirect, ...(opId ? { opId } : {}), ...(hash ? { hash } : {}) }),
  sftpHashFiles: (cfg: ServerCfg, dir: string, name: string, paths: string[], opId: string) =>
    invoke<HashItem[]>("sftp_hash_files", { cfg, dir, name, paths, opId }),
  localHashFiles: (dir: string, name: string, paths: string[], opId: string) =>
    invoke<HashItem[]>("local_hash_files", { dir, name, paths, opId }),
  clearSecret: (key: string) => invoke<void>("clear_secret", { key }),
  provideSecret: (key: string, value: string) => invoke<void>("provide_secret", { key, value }),
  trustHostKey: (label: string, fingerprint: string) =>
    invoke<void>("trust_host_key", { label, fingerprint }),
  importSshConfig: () => invoke<ParsedHost[]>("import_ssh_config"),
  testConnection: (cfg: ServerCfg) => invoke<number>("test_connection", { cfg }),
  sftpList: (cfg: ServerCfg, path: string) => invoke<FileEntry[]>("sftp_list", { cfg, path }),
  sftpPreview: (cfg: ServerCfg, path: string) =>
    invoke<{ text: string | null; size: number }>("sftp_preview", { cfg, path }),
  sftpReadText: (cfg: ServerCfg, path: string) => invoke<TextRead>("sftp_read_text", { cfg, path }),
  sftpWriteText: (cfg: ServerCfg, path: string, content: string, allowDirect = false) =>
    invoke<WriteInfo>("sftp_write_text", { cfg, path, content, allowDirect }),
  sftpDownload: (cfg: ServerCfg, remote: string, local: string, mode: WriteMode = "create", allowDirect = false, hash = false) =>
    invoke<WriteInfo>("sftp_download", { cfg, remote, local, mode, allowDirect, ...(hash ? { hash } : {}) }),
  sftpUpload: (cfg: ServerCfg, local: string, remote: string, mode: WriteMode = "create", allowDirect = false, hash = false) =>
    invoke<WriteInfo>("sftp_upload", { cfg, local, remote, mode, allowDirect, ...(hash ? { hash } : {}) }),
  sftpRename: (cfg: ServerCfg, from: string, to: string) =>
    invoke<void>("sftp_rename", { cfg, from, to }),
  sftpChmod: (cfg: ServerCfg, path: string, mode: number) =>
    invoke<void>("sftp_chmod", { cfg, path, mode }),
  sftpMkdir: (cfg: ServerCfg, path: string) => invoke<void>("sftp_mkdir", { cfg, path }),
  localList: (path: string) => invoke<FileEntry[]>("local_list", { path }),
  sftpInspect: (cfg: ServerCfg, dir: string, names: string[]) => invoke<FsInfo[]>("sftp_inspect", { cfg, dir, names }),
  sftpStat: (cfg: ServerCfg, path: string, follow = false) => invoke<FsInfo>("sftp_stat", { cfg, path, follow }),
  sftpTreeManifest: (cfg: ServerCfg, dir: string, name: string, opId?: string) => invoke<ManifestEntry[]>("sftp_tree_manifest", { cfg, dir, name, opId }),
  localTreeManifest: (dir: string, name: string, opId?: string) => invoke<ManifestEntry[]>("local_tree_manifest", { dir, name, opId }),
  localInspect: (dir: string, names: string[]) => invoke<FsInfo[]>("local_inspect", { dir, names }),
  localStat: (path: string, follow = false) => invoke<FsInfo>("local_stat", { path, follow }),
  sftpRemove: (cfg: ServerCfg, dir: string, items: RemoveTarget[], opId: string) =>
    invoke<RemoveReport>("sftp_remove", { cfg, dir, items, opId }),
  localRemove: (dir: string, items: RemoveTarget[], opId: string) =>
    invoke<RemoveReport>("local_remove", { dir, items, opId }),
  localTrash: (dir: string, items: RemoveTarget[], opId: string) =>
    invoke<RemoveReport>("local_trash", { dir, items, opId }),
  closeAck: (id: number) => invoke<void>("close_ack", { id }),
  closeDone: () => invoke<void>("close_done"),
  hideWindow: () => invoke<void>("hide_main_window"),
  quitApp: () => invoke<void>("quit_app"),
  opCancel: (opId: string) => invoke<boolean>("op_cancel", { opId }),
  sftpMakeDir: (cfg: ServerCfg, dir: string, name: string) => invoke<void>("sftp_make_dir", { cfg, dir, name }),
  sftpCreateFile: (cfg: ServerCfg, dir: string, name: string) => invoke<WriteInfo>("sftp_create_file", { cfg, dir, name }),
  localMakeDir: (dir: string, name: string) => invoke<void>("local_make_dir", { dir, name }),
  localCreateFile: (dir: string, name: string) => invoke<WriteInfo>("local_create_file", { dir, name }),
  sftpMove: (cfg: ServerCfg, fromDir: string, fromName: string, toDir: string, toName: string) =>
    invoke<void>("sftp_move", { cfg, fromDir, fromName, toDir, toName }),
  localMove: (fromDir: string, fromName: string, toDir: string, toName: string) =>
    invoke<void>("local_move", { fromDir, fromName, toDir, toName }),
  sftpCopy: (cfg: ServerCfg, fromDir: string, fromName: string, toDir: string, toName: string, opId: string, mode: WriteMode = "create", allowDirect = false) =>
    invoke<DirResult>("sftp_copy", { cfg, fromDir, fromName, toDir, toName, mode, allowDirect, opId }),
  localCopy: (fromDir: string, fromName: string, toDir: string, toName: string, opId: string, mode: WriteMode = "create", allowDirect = false) =>
    invoke<DirResult>("local_copy", { fromDir, fromName, toDir, toName, mode, allowDirect, opId }),
  localReadText: (path: string) => invoke<TextRead>("local_read_text", { path }),
  localWriteText: (path: string, content: string, allowDirect = false) =>
    invoke<WriteInfo>("local_write_text", { path, content, allowDirect }),
  homeDir: () => invoke<string>("home_dir"),
  termOpen: (cfg: ServerCfg, termId: string, cols: number, rows: number) =>
    invoke<boolean>("term_open", { cfg, termId, cols, rows }),
  termAttach: (termId: string) => invoke<TermAttach | null>("term_attach", { termId }),
  termWrite: (termId: string, data: string) => invoke<void>("term_write", { termId, data }),
  termResize: (termId: string, cols: number, rows: number) =>
    invoke<void>("term_resize", { termId, cols, rows }),
  termClose: (termId: string) => invoke<void>("term_close", { termId }),
  termPrune: (keep: string[]) => invoke<number>("term_prune", { keep }),
  panelDetach: (kind: PanelKind, tabId: string, serverId: string, title: string) =>
    invoke<string>("panel_detach", { kind, tabId, serverId, title }),
  panelInfo: () => invoke<PanelInfo | null>("panel_info"),
  panelList: () => invoke<PanelInfo[]>("panel_list"),
  panelReturn: (label: string) => invoke<void>("panel_return", { label }),
  panelFocus: (label: string) => invoke<void>("panel_focus", { label }),
  panelCloseServer: (serverId: string) => invoke<void>("panel_close_server", { serverId }),
  metricsPublish: (serverId: string, snapshot: Runtime) => invoke<void>("metrics_publish", { serverId, snapshot }),
  metricsSnapshot: (serverId: string) => invoke<Runtime | null>("metrics_snapshot", { serverId }),
  disconnect: (serverId: string, cfg: ServerCfg | null = null) => invoke<void>("disconnect_server", { serverId, cfg }),
};

export function b64encode(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function b64decode(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
