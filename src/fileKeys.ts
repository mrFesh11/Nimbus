export type FileKey = "rename" | "newFolder" | "open" | "selectAll" | "clear" | "prev" | "next" | "extendPrev" | "extendNext" | "delete" | "deletePermanent" | "copy" | "cut" | "paste";

export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  target?: unknown;
}

const EDITABLE = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export function isEditableTarget(target: unknown): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean; closest?: (s: string) => unknown } | null | undefined;
  if (!el) return false;
  if (el.tagName && EDITABLE.has(el.tagName.toUpperCase())) return true;
  if (el.isContentEditable) return true;
  return !!el.closest?.(".xterm, .editor-area, [contenteditable='true'], input, textarea, select");
}

export function fileKey(e: KeyLike): FileKey | null {
  if (e.isComposing || e.altKey || isEditableTarget(e.target)) return null;
  const mod = !!(e.ctrlKey || e.metaKey);
  const shift = !!e.shiftKey;
  if (e.key === "F2" && !mod && !shift) return "rename";
  if (mod && shift && (e.code === "KeyN" || e.key.toLowerCase() === "n")) return "newFolder";
  if (mod && !shift && (e.code === "KeyA" || e.key.toLowerCase() === "a")) return "selectAll";
  if (e.key === "Delete" && !mod) return shift ? "deletePermanent" : "delete";
  if (e.key === "Backspace" && e.metaKey && !e.ctrlKey && !shift) return "delete";
  if (mod && !shift) {
    if (e.code === "KeyC" || e.key.toLowerCase() === "c") return "copy";
    if (e.code === "KeyX" || e.key.toLowerCase() === "x") return "cut";
    if (e.code === "KeyV" || e.key.toLowerCase() === "v") return "paste";
  }
  if (mod) return null;
  if (e.key === "Enter" && !shift) return "open";
  if (e.key === "Escape") return "clear";
  if (e.key === "ArrowUp") return shift ? "extendPrev" : "prev";
  if (e.key === "ArrowDown") return shift ? "extendNext" : "next";
  return null;
}

export const isMacPlatform = (): boolean => typeof navigator !== "undefined" && /mac/i.test(navigator.platform ?? "");
