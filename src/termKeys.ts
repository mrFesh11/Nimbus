export interface KeyLike {
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

const platform = (): string => (typeof navigator === "undefined" ? "" : `${navigator.platform ?? ""}`);

export const isMac = (): boolean => /mac/i.test(platform());
export const isWindows = (): boolean => /win/i.test(platform());

export function isCopyShortcut(e: KeyLike, mac: boolean): boolean {
  if (e.code !== "KeyC" || e.altKey) return false;
  return mac ? e.metaKey && !e.ctrlKey && !e.shiftKey : e.ctrlKey && e.shiftKey && !e.metaKey;
}

export function forClipboard(text: string, windows: boolean): string {
  return windows ? text.replace(/\r?\n/g, "\r\n") : text;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const prev = document.activeElement as HTMLElement | null;
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        return document.execCommand("copy");
      } finally {
        area.remove();
        if (prev && prev !== document.body && prev !== document.activeElement) prev.focus?.();
      }
    } catch {
      return false;
    }
  }
}

export function osc52Gate(writeGapMs = 1000, toastGapMs = 3000) {
  let lastWrite = -Infinity;
  let lastToast = -Infinity;
  return {
    allowWrite(now: number): boolean {
      if (now - lastWrite < writeGapMs) return false;
      lastWrite = now;
      return true;
    },
    allowToast(now: number): boolean {
      if (now - lastToast < toastGapMs) return false;
      lastToast = now;
      return true;
    },
  };
}

export const OSC52_LIMIT = 1024 * 1024;

export function osc52Payload(data: string): string | null {
  const i = data.indexOf(";");
  const b64 = (i < 0 ? data : data.slice(i + 1)).trim();
  if (!b64 || b64 === "?" || Math.floor((b64.length * 3) / 4) > OSC52_LIMIT) return null;
  return b64;
}

const REPLY = /^\x1b(?:\[[?>=]?[\d;:]*[cRnty]|\[[IO]|\][^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\|\[\??[\d;]*\$y)$/;

export const isTerminalReply = (d: string): boolean => REPLY.test(d);

export const REPLAY_QUERIES = [
  { final: "c" },
  { prefix: ">", final: "c" },
  { prefix: "=", final: "c" },
  { final: "n" },
  { prefix: "?", final: "n" },
  { final: "t" },
  { intermediates: "$", final: "p" },
  { prefix: "?", intermediates: "$", final: "p" },
];
