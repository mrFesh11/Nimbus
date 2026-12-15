import { invoke } from "@tauri-apps/api/core";
import type { ConnLogExport, ConnLogInfo } from "./connLog";
import type { DirResult, ExecOut, WriteInfo, WriteMode, FileEntry, ParsedHost, ServerCfg, Settings, Snippet } from "./types";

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
  sftpUploadDir: (cfg: ServerCfg, local: string, remote: string, mode: WriteMode = "create", allowDirect = false) =>
    invoke<DirResult>("sftp_upload_dir", { cfg, local, remote, mode, allowDirect }),
  sftpDownloadDir: (cfg: ServerCfg, remote: string, local: string, mode: WriteMode = "create", allowDirect = false) =>
    invoke<DirResult>("sftp_download_dir", { cfg, remote, local, mode, allowDirect }),
  clearSecret: (key: string) => invoke<void>("clear_secret", { key }),
  provideSecret: (key: string, value: string) => invoke<void>("provide_secret", { key, value }),
  trustHostKey: (label: string, fingerprint: string) =>
    invoke<void>("trust_host_key", { label, fingerprint }),
  importSshConfig: () => invoke<ParsedHost[]>("import_ssh_config"),
  testConnection: (cfg: ServerCfg) => invoke<number>("test_connection", { cfg }),
  sftpList: (cfg: ServerCfg, path: string) => invoke<FileEntry[]>("sftp_list", { cfg, path }),
  sftpPreview: (cfg: ServerCfg, path: string) =>
    invoke<{ text: string | null; size: number }>("sftp_preview", { cfg, path }),
  sftpReadText: (cfg: ServerCfg, path: string) => invoke<string>("sftp_read_text", { cfg, path }),
  sftpWriteText: (cfg: ServerCfg, path: string, content: string, allowDirect = false) =>
    invoke<WriteInfo>("sftp_write_text", { cfg, path, content, allowDirect }),
  sftpDownload: (cfg: ServerCfg, remote: string, local: string, mode: WriteMode = "create", allowDirect = false) =>
    invoke<WriteInfo>("sftp_download", { cfg, remote, local, mode, allowDirect }),
  sftpUpload: (cfg: ServerCfg, local: string, remote: string, mode: WriteMode = "create", allowDirect = false) =>
    invoke<WriteInfo>("sftp_upload", { cfg, local, remote, mode, allowDirect }),
  sftpRename: (cfg: ServerCfg, from: string, to: string) =>
    invoke<void>("sftp_rename", { cfg, from, to }),
  sftpDelete: (cfg: ServerCfg, path: string, isDir: boolean) =>
    invoke<void>("sftp_delete", { cfg, path, isDir }),
  sftpChmod: (cfg: ServerCfg, path: string, mode: number) =>
    invoke<void>("sftp_chmod", { cfg, path, mode }),
  sftpMkdir: (cfg: ServerCfg, path: string) => invoke<void>("sftp_mkdir", { cfg, path }),
  localList: (path: string) => invoke<FileEntry[]>("local_list", { path }),
  homeDir: () => invoke<string>("home_dir"),
  termOpen: (cfg: ServerCfg, termId: string, cols: number, rows: number) =>
    invoke<void>("term_open", { cfg, termId, cols, rows }),
  termWrite: (termId: string, data: string) => invoke<void>("term_write", { termId, data }),
  termResize: (termId: string, cols: number, rows: number) =>
    invoke<void>("term_resize", { termId, cols, rows }),
  termClose: (termId: string) => invoke<void>("term_close", { termId }),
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
