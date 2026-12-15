import type { Side } from "./fileSide";

export type FolderRelation = "same" | "different" | "unknown";

export const isLoopbackHost = (host: string): boolean => {
  const h = host.trim().replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
};

const probeName = (): string => `.nimbus-probe-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

const drop = async (side: Side, dir: string, name: string): Promise<void> => {
  try {
    await side.remove(dir, [{ name, ftype: "file", recursive: false }], `probe-${name}`);
  } catch {}
};

export async function folderRelation(dst: Side, dstDir: string, src: Side, srcDir: string, name: string = probeName()): Promise<FolderRelation> {
  try {
    await dst.createFile(dstDir, name);
  } catch {
    return "unknown";
  }
  let rel: FolderRelation;
  try {
    const seen = (await src.list(srcDir)).some((e) => e.name === name);
    rel = seen ? "same" : "different";
  } catch {
    rel = "unknown";
  }
  await drop(dst, dstDir, name);
  if (rel !== "different") await drop(src, srcDir, name);
  return rel;
}
