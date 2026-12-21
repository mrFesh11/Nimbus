import type { Side } from "./fileSide";
import type { FileHash, FsInfo, ManifestEntry, RemoveTarget } from "./types";

export const MANIFEST_LIMIT = 20_000;

export type Reason = "changed" | "missing" | "mismatch" | "unreadable" | "too_big" | "link" | "cancelled" | "unverified";

export interface Snap {
  ftype: FsInfo["ftype"];
  size: number;
  mtime: number;
  mtimeNs: number;
  manifest: ManifestEntry[] | null;
}

export type SnapResult = { ok: true; snap: Snap } | { ok: false; reason: Reason };

const same = (a: ManifestEntry, b: ManifestEntry): boolean => a.path === b.path && a.ftype === b.ftype && a.size === b.size && a.mtime === b.mtime;

export function sameManifest(a: readonly ManifestEntry[], b: readonly ManifestEntry[]): boolean {
  if (a.length !== b.length) return false;
  const byPath = new Map(b.map((e) => [e.path, e]));
  return a.every((e) => {
    const o = byPath.get(e.path);
    return !!o && same(e, o);
  });
}

export function covers(src: readonly ManifestEntry[], dst: readonly ManifestEntry[]): boolean {
  const byPath = new Map(dst.map((e) => [e.path, e]));
  return src.every((e) => {
    const o = byPath.get(e.path);
    return !!o && o.ftype === e.ftype && (e.ftype !== "file" || o.size === e.size);
  });
}

export function sameSnap(a: Snap, b: Snap): boolean {
  if (a.ftype !== b.ftype) return false;
  if (a.ftype === "dir") return !!a.manifest && !!b.manifest && sameManifest(a.manifest, b.manifest);
  return a.size === b.size && a.mtime === b.mtime && a.mtimeNs === b.mtimeNs;
}

const tooBig = (e: unknown): boolean => /TOO_MANY|TOO_DEEP/.test(String(e));

export async function takeSnap(side: Side, dir: string, name: string, opId?: string, stopped?: () => boolean): Promise<SnapResult> {
  let info: FsInfo | undefined;
  try {
    info = (await side.inspect(dir, [name]))[0];
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (!info || info.name !== name) return { ok: false, reason: "unreadable" };
  if (info.error) return { ok: false, reason: info.error === "NOT_FOUND" ? "missing" : "unreadable" };
  if (info.ftype === "link" || info.ftype === "other") return { ok: false, reason: "link" };
  const snap: Snap = { ftype: info.ftype, size: info.size ?? 0, mtime: info.mtime ?? 0, mtimeNs: info.mtimeNs ?? 0, manifest: null };
  if (info.ftype === "dir") {
    if (stopped?.()) return { ok: false, reason: "unreadable" };
    try {
      snap.manifest = await side.manifest(dir, name, opId);
    } catch (e) {
      return { ok: false, reason: tooBig(e) ? "too_big" : "unreadable" };
    }
  }
  return { ok: true, snap };
}

export interface MoveUnit {
  name: string;
  dstName: string;
  destination: Snap;
  snap: Snap;
  hashes?: FileHash[];
}

async function verifyHashes(side: Side, dir: string, name: string, hashes: readonly FileHash[], opId: string): Promise<Reason | null> {
  if (hashes.length === 0) return null;
  let got;
  try {
    got = await side.hashFiles(dir, name, hashes.map((h) => h.path), opId);
  } catch (e) {
    return /CANCELLED/.test(String(e)) ? "cancelled" : "unreadable";
  }
  if (got.length !== hashes.length) return "unreadable";
  for (let i = 0; i < got.length; i++) {
    const g = got[i];
    const want = hashes[i];
    if (g.path !== want.path) return "unreadable";
    if (g.error) return g.error === "NOT_FOUND" ? "missing" : "unreadable";
    if (g.sha256 !== want.sha256) return "mismatch";
  }
  return null;
}

async function sourceFresh(src: Side, srcDir: string, u: MoveUnit): Promise<Reason | null> {
  const now = await takeSnap(src, srcDir, u.name);
  if (!now.ok) return now.reason === "missing" ? "changed" : now.reason;
  return sameSnap(u.snap, now.snap) ? null : "changed";
}

export async function verifyUnit(src: Side, srcDir: string, dst: Side, dstDir: string, u: MoveUnit, opId?: string, stopped: () => boolean = () => false): Promise<Reason | null> {
  const before = await sourceFresh(src, srcDir, u);
  if (before) return before;
  const dest = await verifyDest(dst, dstDir, u);
  if (dest || opId === undefined) return dest;
  if (stopped()) return "cancelled";
  const hashes = u.hashes;
  if (!hashes || (u.snap.ftype === "file" && hashes.length !== 1)) return "unverified";
  const content = await verifyHashes(dst, dstDir, u.dstName, hashes, opId);
  if (content) return content;
  if (stopped()) return "cancelled";
  // Compare both sides with the bytes actually transferred, not just file metadata.
  const sourceContent = await verifyHashes(src, srcDir, u.name, hashes, opId);
  if (sourceContent) return sourceContent === "mismatch" || sourceContent === "missing" ? "changed" : sourceContent;
  if (stopped()) return "cancelled";
  const destinationAfter = await verifyDest(dst, dstDir, u);
  if (destinationAfter) return destinationAfter;
  if (stopped()) return "cancelled";
  const after = await sourceFresh(src, srcDir, u);
  return after ?? (stopped() ? "cancelled" : null);
}

export async function verifyDest(dst: Side, dstDir: string, u: MoveUnit): Promise<Reason | null> {
  const got = await takeSnap(dst, dstDir, u.dstName);
  if (!got.ok) return got.reason === "link" ? "mismatch" : got.reason;
  if (got.snap.ftype !== u.snap.ftype || !sameSnap(u.destination, got.snap)) return "mismatch";
  if (u.snap.ftype === "file") return got.snap.size === u.snap.size ? null : "mismatch";
  return covers(u.snap.manifest ?? [], got.snap.manifest ?? []) ? null : "mismatch";
}

type Checked = { ok: MoveUnit[]; kept: { name: string; reason: Reason }[] };

async function checkEach(units: readonly MoveUnit[], one: (u: MoveUnit) => Promise<Reason | null>): Promise<Checked> {
  const ok: MoveUnit[] = [];
  const kept: { name: string; reason: Reason }[] = [];
  for (const u of units) {
    let reason: Reason | null;
    try {
      reason = await one(u);
    } catch {
      reason = "unreadable";
    }
    if (reason) kept.push({ name: u.name, reason });
    else ok.push(u);
  }
  return { ok, kept };
}

export const verifyAll = (src: Side, srcDir: string, dst: Side, dstDir: string, units: readonly MoveUnit[], opId?: string, stopped: () => boolean = () => false): Promise<Checked> =>
  checkEach(units, (u) => (stopped() ? Promise.resolve<Reason>("cancelled") : verifyUnit(src, srcDir, dst, dstDir, u, opId, stopped)));

export const verifyDestAll = (dst: Side, dstDir: string, units: readonly MoveUnit[]): Promise<Checked> => checkEach(units, (u) => verifyDest(dst, dstDir, u));

export function guards(units: readonly MoveUnit[]): Map<string, Pick<RemoveTarget, "expect" | "manifest">> {
  return new Map(
    units.map((u) => [
      u.name,
      u.snap.ftype === "dir" ? { manifest: u.snap.manifest ?? [] } : { expect: { size: u.snap.size, mtime: u.snap.mtime, mtimeNs: u.snap.mtimeNs } },
    ])
  );
}

export const REASON_TEXT: Record<Reason, string> = {
  changed: "исходник изменился после копирования",
  missing: "объект не найден",
  mismatch: "копия не совпала с исходником",
  unreadable: "не удалось проверить",
  too_big: "в папке слишком много объектов для проверки",
  link: "ссылки и особые файлы не удаляются при переносе",
  cancelled: "проверка копии остановлена",
  unverified: "нет контрольной суммы копии",
};
