import { useEffect } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ipc } from "./ipc";
import { guarded, type Busy } from "./navGuard";
import { isMacPlatform } from "./fileKeys";

const swallow = () => {};

let notice: ((text: string) => void) | null = null;

export function setCloseNotice(fn: ((text: string) => void) | null): void {
  notice = fn;
}

export const CLOSE_REPEAT_MS = 10_000;

let lastCloseBusy: { at: number; busy: Busy } | null = null;

export function busyNotice(kind: "close" | "quit", busy: Busy, mac: boolean = isMacPlatform()): string {
  if (kind === "close") return busy === "saving" ? "Идёт сохранение…" : "В редакторе открыт вопрос — ответьте на него";
  if (mac) {
    return busy === "saving"
      ? "Идёт сохранение — нажмите ⌘Q ещё раз, чтобы выйти без сохранения"
      : "В редакторе открыт вопрос — ответьте на него или нажмите ⌘Q ещё раз, чтобы выйти без сохранения";
  }
  return busy === "saving"
    ? "Идёт сохранение — нажмите «Выход» ещё раз, чтобы выйти без сохранения"
    : "В редакторе открыт вопрос — ответьте на него или нажмите «Выход» ещё раз, чтобы выйти без сохранения";
}

export function handleWindowEvent(id: unknown, kind: "close" | "quit"): void {
  const num = typeof id === "number" ? id : null;
  if (num !== null) void ipc.closeAck(num).catch(swallow);
  guarded(
    () => {
      lastCloseBusy = null;
      void (kind === "quit" ? ipc.quitApp() : ipc.hideWindow()).catch(swallow);
    },
    {
      rank: kind === "quit" ? 1 : 0,
      cancelled: (busy) => {
        if (!busy) {
          lastCloseBusy = null;
          void ipc.closeDone().catch(swallow);
          return;
        }
        if (kind === "close") {
          const now = Date.now();
          if (lastCloseBusy !== null && now - lastCloseBusy.at < CLOSE_REPEAT_MS && lastCloseBusy.busy === busy) {
            lastCloseBusy = null;
            void ipc.hideWindow().catch(swallow);
            return;
          }
          lastCloseBusy = { at: now, busy };
        }
        notice?.(busyNotice(kind, busy));
      },
    }
  );
}

export function WindowEvents() {
  useEffect(() => {
    let subs: Promise<() => void>[] = [];
    try {
      const w = getCurrentWebview();
      subs = [
        w.listen<number>("app-close", (e) => handleWindowEvent(e?.payload, "close")),
        w.listen<number>("app-quit", (e) => handleWindowEvent(e?.payload, "quit")),
      ];
    } catch {}
    return () => {
      subs.forEach((p) => void p.then((u) => u()).catch(swallow));
    };
  }, []);
  return null;
}
