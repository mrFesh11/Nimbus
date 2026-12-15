import { ipc } from "./ipc";
import { localPaths, remotePaths, type PathOps } from "./paths";
import type { BusySide } from "./busyPaths";
import type { FileEntry, FsInfo, ServerCfg, WriteInfo } from "./types";

export interface Side {
  kind: BusySide;
  paths: PathOps;
  ci: boolean;
  list(dir: string): Promise<FileEntry[]>;
  stat(path: string): Promise<FsInfo>;
  makeDir(dir: string, name: string): Promise<void>;
  createFile(dir: string, name: string): Promise<WriteInfo>;
  move(fromDir: string, fromName: string, toDir: string, toName: string): Promise<void>;
  readText(path: string): Promise<string>;
  writeText(path: string, content: string, allowDirect: boolean): Promise<WriteInfo>;
  chmod: ((path: string, mode: number) => Promise<void>) | null;
}

export function localSide(ci: boolean): Side {
  return {
    kind: "local",
    paths: localPaths,
    ci,
    list: (dir) => ipc.localList(dir),
    stat: (path) => ipc.localStat(path),
    makeDir: (dir, name) => ipc.localMakeDir(dir, name),
    createFile: (dir, name) => ipc.localCreateFile(dir, name),
    move: (fd, fn, td, tn) => ipc.localMove(fd, fn, td, tn),
    readText: (path) => ipc.localReadText(path),
    writeText: (path, content, allow) => ipc.localWriteText(path, content, allow),
    chmod: null,
  };
}

export function remoteSide(server: ServerCfg): Side {
  return {
    kind: "remote",
    paths: remotePaths,
    ci: false,
    list: (dir) => ipc.sftpList(server, dir),
    stat: (path) => ipc.sftpStat(server, path),
    makeDir: (dir, name) => ipc.sftpMakeDir(server, dir, name),
    createFile: (dir, name) => ipc.sftpCreateFile(server, dir, name),
    move: (fd, fn, td, tn) => ipc.sftpMove(server, fd, fn, td, tn),
    readText: (path) => ipc.sftpReadText(server, path),
    writeText: (path, content, allow) => ipc.sftpWriteText(server, path, content, allow),
    chmod: (path, mode) => ipc.sftpChmod(server, path, mode),
  };
}
