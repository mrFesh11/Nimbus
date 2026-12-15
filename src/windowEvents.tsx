import { useEffect } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ipc } from "./ipc";
import { guarded } from "./navGuard";

const swallow = () => {};

let notice: ((text: string) => void) | null = null;

export function setCloseNotice(fn: ((text: string) => void) | null): void {
  notice = fn;
}

export const BUSY_NOTICE = "Идёт сохранение — нажмите «Выход» ещё раз, чтобы выйти без сохранения";

export function handleWindowEvent(id: unknown, kind: "close" | "quit"): void {
  const num = typeof id === "number" ? id : null;
  if (num !== null) void ipc.closeAck(num).catch(swallow);
  guarded(
    () => void (kind === "quit" ? ipc.quitApp() : ipc.hideWindow()).catch(swallow),
    {
      rank: kind === "quit" ? 1 : 0,
      cancelled: (busy) => {
        if (busy) notice?.(BUSY_NOTICE);
        else void ipc.closeDone().catch(swallow);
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
