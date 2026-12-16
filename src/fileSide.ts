import { ipc } from "./ipc";
import { localPaths, remotePaths, type PathOps } from "./paths";
import type { BusySide } from "./busyPaths";
import type { DirResult, FileEntry, FsInfo, HashItem, ManifestEntry, RemoveReport, RemoveTarget, ServerCfg, TextRead, WriteInfo } from "./types";

export interface Side {
  kind: BusySide;
  paths: PathOps;
  ci: boolean;
  list(dir: string): Promise<FileEntry[]>;
  stat(path: string, follow?: boolean): Promise<FsInfo>;
  makeDir(dir: string, name: string): Promise<void>;
  createFile(dir: string, name: string): Promise<WriteInfo>;
  move(fromDir: string, fromName: string, toDir: string, toName: string): Promise<void>;
  copy(fromDir: string, fromName: string, toDir: string, toName: string, opId: string, replace: boolean, allowDirect: boolean): Promise<DirResult>;
  readText(path: string): Promise<TextRead>;
  writeText(path: string, content: string, allowDirect: boolean): Promise<WriteInfo>;
  inspect(dir: string, names: string[]): Promise<FsInfo[]>;
  manifest(dir: string, name: string, opId?: string): Promise<ManifestEntry[]>;
  hashFiles(dir: string, name: string, paths: string[], opId: string): Promise<HashItem[]>;
  remove(dir: string, items: RemoveTarget[], opId: string): Promise<RemoveReport>;
  trash: ((dir: string, items: RemoveTarget[], opId: string) => Promise<RemoveReport>) | null;
  chmod: ((path: string, mode: number) => Promise<void>) | null;
}

export function localSide(ci: boolean): Side {
  return {
    kind: "local",
    paths: localPaths,
    ci,
    list: (dir) => ipc.localList(dir),
    stat: (path, follow) => ipc.localStat(path, follow),
    makeDir: (dir, name) => ipc.localMakeDir(dir, name),
    createFile: (dir, name) => ipc.localCreateFile(dir, name),
    move: (fd, fn, td, tn) => ipc.localMove(fd, fn, td, tn),
    copy: (fd, fn, td, tn, opId, replace, allow) => ipc.localCopy(fd, fn, td, tn, opId, replace ? "replace" : "create", allow),
    readText: (path) => ipc.localReadText(path),
    writeText: (path, content, allow) => ipc.localWriteText(path, content, allow),
    inspect: (dir, names) => ipc.localInspect(dir, names),
    manifest: (dir, name, opId) => ipc.localTreeManifest(dir, name, opId),
    hashFiles: (dir, name, paths, opId) => ipc.localHashFiles(dir, name, paths, opId),
    remove: (dir, items, opId) => ipc.localRemove(dir, items, opId),
    trash: (dir, items, opId) => ipc.localTrash(dir, items, opId),
    chmod: null,
  };
}

export function remoteSide(server: ServerCfg): Side {
  return {
    kind: "remote",
    paths: remotePaths,
    ci: false,
    list: (dir) => ipc.sftpList(server, dir),
    stat: (path, follow) => ipc.sftpStat(server, path, follow),
    makeDir: (dir, name) => ipc.sftpMakeDir(server, dir, name),
    createFile: (dir, name) => ipc.sftpCreateFile(server, dir, name),
    move: (fd, fn, td, tn) => ipc.sftpMove(server, fd, fn, td, tn),
    copy: (fd, fn, td, tn, opId, replace, allow) => ipc.sftpCopy(server, fd, fn, td, tn, opId, replace ? "replace" : "create", allow),
    readText: (path) => ipc.sftpReadText(server, path),
    writeText: (path, content, allow) => ipc.sftpWriteText(server, path, content, allow),
    inspect: (dir, names) => ipc.sftpInspect(server, dir, names),
    manifest: (dir, name, opId) => ipc.sftpTreeManifest(server, dir, name, opId),
    hashFiles: (dir, name, paths, opId) => ipc.sftpHashFiles(server, dir, name, paths, opId),
    remove: (dir, items, opId) => ipc.sftpRemove(server, dir, items, opId),
    trash: null,
    chmod: (path, mode) => ipc.sftpChmod(server, path, mode),
  };
}
