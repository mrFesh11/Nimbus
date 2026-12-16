import { useEffect, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ipc } from "../ipc";
import { useT } from "../i18n";
import { dirSummary, errText, writeSuffix, writeWarning } from "../execNote";
import { localPaths, remotePaths } from "../paths";
import { dirClean, fileClean } from "../transferFlow";
import type { BusyPaths } from "../busyPaths";
import type { DirResult, FileEntry, FileHash, FsProgress, ServerCfg, WriteInfo } from "../types";
import type { ToastFn } from "./Toasts";
import { writeLoop, type Plan } from "./transfer";

export type PaneId = "L" | "R";

export interface TransferUnit {
  name: string;
  isDir: boolean;
  srcPath: string;
}

export interface TransferBatch {
  server: ServerCfg;
  from: PaneId;
  to: PaneId;
  dstDir: string;
  units: TransferUnit[];
  hash?: boolean;
  onPlaced?: (p: Placed) => Promise<void>;
}

export interface Placed {
  name: string;
  dstName: string;
  isDir: boolean;
  hashes?: FileHash[];
}

function hashesOf(isDir: boolean, v: WriteInfo | DirResult): FileHash[] | undefined {
  if (!isDir) {
    const sha = (v as WriteInfo).sha256;
    return sha ? [{ path: "", sha256: sha }] : undefined;
  }
  const r = v as DirResult;
  const hs = r.hashes ?? [];
  return hs.length === r.count ? hs : undefined;
}

export interface TransferOutcome {
  total: number;
  ok: number;
  clean: boolean;
  placed: Placed[];
}

export type JobPhase = "running" | "done" | "partial" | "failed" | "stopped";

export interface Job {
  label: string;
  from: PaneId;
  phase: JobPhase;
  current: string | null;
  prog: { done: number; total: number } | null;
}

export interface TransferOpts {
  registry: BusyPaths;
  toast: ToastFn;
  alive: () => boolean;
  ci: boolean;
  pick: (name: string, entries: FileEntry[], ci: boolean, srcIsDir: boolean | null, allowReplace?: boolean) => Promise<Plan | null>;
  confirmDirect: () => Promise<boolean>;
}

let seq = 0;
let runSeq = 0;

export function unitsOf(entries: readonly { name: string; ftype: FileEntry["ftype"] }[], dir: string, join: (d: string, n: string) => string): TransferUnit[] {
  return entries
    .filter((e) => e.name !== ".." && e.name !== "." && e.ftype !== "other")
    .map((e) => ({ name: e.name, isDir: e.ftype === "dir", srcPath: join(dir, e.name) }));
}

export function useTransfer(opts: TransferOpts) {
  const t = useT();
  const o = useRef(opts);
  o.current = opts;
  const [jobs, setJobs] = useState<Map<number, Job>>(new Map());
  const ops = useRef(new Map<string, number>());
  const totals = useRef(new Map<string, number>());

  useEffect(() => {
    const un = getCurrentWebview().listen<FsProgress>("fs-progress", (e) => {
      const rid = ops.current.get(e.payload.opId);
      if (rid === undefined) return;
      totals.current.set(e.payload.opId, e.payload.total);
      if (o.current.alive()) {
        setJobs((m) => {
          const j = m.get(rid);
          return j ? new Map(m).set(rid, { ...j, prog: { done: e.payload.done, total: e.payload.total } }) : m;
        });
      }
    });
    return () => {
      void un.then((u) => u());
    };
  }, []);

  const run = async (b: TransferBatch): Promise<TransferOutcome> => {
    const toRemote = b.to === "R";
    const dstOps = toRemote ? remotePaths : localPaths;
    const srcKind = toRemote ? "local" : "remote";
    const dstKind = toRemote ? "remote" : "local";
    const say = (m: string, err = false) => o.current.toast(o.current.alive() ? m : `${b.server.name}: ${m}`, err);
    const rid = ++runSeq;
    const live = (j: Job) => {
      if (o.current.alive()) setJobs((m) => new Map(j.phase === "running" && !m.has(rid) ? [...m].filter(([, x]) => x.phase === "running") : m).set(rid, j));
    };
    const verb = toRemote ? t("Загружено:") : t("Скачано:");
    const total = b.units.length;
    const label = total === 1 ? b.units[0].name : `${total} ${t("объектов")}`;
    const base: Job = { label, from: b.from, phase: "running", current: null, prog: null };
    let ok = 0;
    const placed: Placed[] = [];
    let clean = true;
    let failed = false;
    let stopped = false;
    live(base);
    for (const u of b.units) {
      const reg = o.current.registry;
      if (!reg.claim(srcKind, b.server.id, u.srcPath)) {
        say(t("Эта передача уже выполняется"), true);
        clean = false;
        continue;
      }
      const opId = u.isDir ? `tx-${Date.now().toString(36)}-${++seq}` : null;
      if (opId) ops.current.set(opId, rid);
      live({ ...base, current: u.name });
      try {
        const done = await writeLoop<WriteInfo | DirResult>({
          fresh: () => (toRemote ? ipc.sftpList(b.server, b.dstDir) : ipc.localList(b.dstDir)),
          pick: (entries) => o.current.pick(u.name, entries, !toRemote && o.current.ci, u.isDir),
          claim: (n) => {
            const got = reg.claim(dstKind, b.server.id, dstOps.join(b.dstDir, n));
            if (!got) say(t("Эта передача уже выполняется"), true);
            return got;
          },
          release: (n) => reg.release(dstKind, b.server.id, dstOps.join(b.dstDir, n)),
          confirmDirect: () => o.current.confirmDirect(),
          alive: () => true,
          run: (plan, allow) => {
            const mode = plan.replace ? "replace" : "create";
            const dst = dstOps.join(b.dstDir, plan.name);
            const h: [] | [true] = b.hash ? [true] : [];
            if (toRemote) return u.isDir ? ipc.sftpUploadDir(b.server, u.srcPath, dst, mode, allow, opId!, ...h) : ipc.sftpUpload(b.server, u.srcPath, dst, mode, allow, ...h);
            return u.isDir ? ipc.sftpDownloadDir(b.server, u.srcPath, dst, mode, allow, opId!, ...h) : ipc.sftpDownload(b.server, u.srcPath, dst, mode, allow, ...h);
          },
        });
        if (!done) {
          stopped = true;
          clean = false;
          break;
        }
        ok++;
        const result: Placed = { name: u.name, dstName: done.plan.name, isDir: u.isDir, ...(b.hash ? { hashes: hashesOf(u.isDir, done.value) } : {}) };
        placed.push(result);
        if (b.onPlaced) await b.onPlaced(result);
        const where = toRemote ? "" : ` → ${b.dstDir}`;
        if (u.isDir) {
          const r = done.value as DirResult;
          if (!dirClean(r, totals.current.get(opId!))) clean = false;
          if (total === 1) say(`${verb} ${done.plan.name} (${dirSummary(r, t)})${where}`);
          if (r.skipped?.length) say(`${t("Пропущено")}: ${r.skipped.join(", ")}`, true);
        } else {
          const info = done.value as WriteInfo;
          if (!fileClean(info)) clean = false;
          if (total === 1) say(`${verb} ${done.plan.name}${writeSuffix(info, t)}${where}`);
          const warn = writeWarning(info, t);
          if (warn) say(warn);
        }
      } catch (e) {
        clean = false;
        failed = true;
        say(`${t("Ошибка:")} ${u.name}: ${errText(e, t)}`, true);
        break;
      } finally {
        reg.release(srcKind, b.server.id, u.srcPath);
        if (opId) {
          totals.current.delete(opId);
          ops.current.delete(opId);
        }
      }
    }
    if (total > 1) say(`${verb} ${ok} ${t("из")} ${total}`, ok < total);
    const complete = ok === total && clean && !stopped && !failed;
    live({ ...base, phase: complete ? "done" : failed ? "failed" : stopped ? "stopped" : ok ? "partial" : "failed" });
    return { total, ok, clean: complete, placed };
  };

  const all = [...jobs.values()];
  const running = all.filter((j) => j.phase === "running");
  const job = running[running.length - 1] ?? all[all.length - 1] ?? null;
  return { job, active: running.length, run };
}
