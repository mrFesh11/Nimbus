import type { Side } from "./fileSide";

export type FolderRelation = "same" | "different" | "unknown";

export const isLoopbackHost = (host: string): boolean => {
  const h = host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
};

const PROBE_RE = /^\.nimbus-probe-([0-9a-z]+)-[a-z0-9]{8}$/;
const PROBE_TTL_MS = 7 * 24 * 3600 * 1000;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export const probeName = (now: number = Date.now()): string => {
  let tail = "";
  for (let i = 0; i < 8; i++) tail += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return `.nimbus-probe-${now.toString(36)}-${tail}`;
};

export const isStaleProbeName = (name: string, now: number): boolean => {
  const m = PROBE_RE.exec(name);
  if (!m) return false;
  const born = parseInt(m[1], 36);
  return Number.isFinite(born) && now - born > PROBE_TTL_MS;
};

const drop = async (side: Side, dir: string, name: string): Promise<void> => {
  try {
    await side.remove(dir, [{ name, ftype: "file", recursive: false }], `probe-${name}`);
  } catch {}
};

const sweep = async (side: Side, dir: string, now: number): Promise<void> => {
  try {
    for (const e of await side.list(dir)) {
      if (e.ftype !== "file" || !isStaleProbeName(e.name, now)) continue;
      try {
        const info = await side.stat(side.paths.join(dir, e.name), false);
        if (info.ftype !== "file" || info.error) continue;
        await drop(side, dir, e.name);
      } catch {}
    }
  } catch {}
};

const seenIn = async (side: Side, dir: string, name: string): Promise<boolean | null> => {
  try {
    return (await side.list(dir)).some((e) => e.name === name);
  } catch {
    return null;
  }
};

export async function folderRelation(
  dst: Side,
  dstDir: string,
  src: Side,
  srcDir: string,
  names: [string, string] = [probeName(), probeName()],
  now: number = Date.now()
): Promise<FolderRelation> {
  const dstLocal = dst.kind === "local";
  const local = dstLocal ? dst : src;
  const localDir = dstLocal ? dstDir : srcDir;
  const remote = dstLocal ? src : dst;
  const remoteDir = dstLocal ? srcDir : dstDir;
  const [a, b] = names;
  await sweep(local, localDir, now);
  await sweep(remote, remoteDir, now);
  try {
    await local.createFile(localDir, a);
  } catch {
    return "unknown";
  }
  try {
    await remote.createFile(remoteDir, b);
  } catch {
    await drop(local, localDir, a);
    return "unknown";
  }
  const seenA = await seenIn(remote, remoteDir, a);
  const seenB = await seenIn(local, localDir, b);
  await drop(local, localDir, a);
  await drop(remote, remoteDir, b);
  if (seenA !== false) await drop(remote, remoteDir, a);
  if (seenB !== false) await drop(local, localDir, b);
  if (seenA || seenB) return "same";
  return seenA === false && seenB === false ? "different" : "unknown";
}
