const EDITABLE = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export function isAddressShortcut(e: KeyboardEvent, blocked: boolean): boolean {
  if (blocked || e.code !== "KeyL" || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return false;
  const el = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
  if (el && (EDITABLE.has(el.tagName) || el.isContentEditable)) return false;
  return !(typeof document !== "undefined" && document.querySelector?.(".overlay"));
}
