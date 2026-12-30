import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ipc } from "./ipc";
import { unsentSnapshots, toDetached, without, monitorServers, type Detached } from "./panelState";
import type { PanelKind, Runtime } from "./types";

const swallow = () => {};

export function usePanels(runtimes: Record<string, Runtime>) {
  const [detached, setDetached] = useState<Detached>({});
  const [ready, setReady] = useState(false);
  const inflight = useRef(new Map<string, Promise<void>>());
  const detachedRef = useRef(detached);
  detachedRef.current = detached;
  const sent = useRef(new Map<string, Runtime>());

  useEffect(() => {
    let off = false;
    let unlisten: (() => void) | null = null;
    Promise.resolve()
      .then(() => listen<{ tabId: string }>("panel-returned", (e) => setDetached((d) => without(d, e.payload.tabId))))
      .then((u) => {
        if (off) u();
        else unlisten = u;
      })
      .catch(swallow);
    Promise.resolve()
      .then(() => ipc.panelList())
      .then((list) => {
        if (!off && Array.isArray(list)) setDetached((d) => ({ ...toDetached(list), ...d }));
      })
      .catch(swallow)
      .then(() => {
        if (!off) setReady(true);
      });
    return () => {
      off = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    for (const [id, rt] of unsentSnapshots(detached, runtimes, sent.current)) ipc.metricsPublish(id, rt).catch(swallow);
  }, [detached, runtimes]);

  const detach = useCallback(async (kind: PanelKind, tabId: string, serverId: string, title: string) => {
    const running = inflight.current.get(tabId);
    if (running) return running;
    const job = ipc
      .panelDetach(kind, tabId, serverId, title)
      .then((label) => setDetached((d) => ({ ...d, [tabId]: { label, kind, tabId, serverId } })))
      .finally(() => inflight.current.delete(tabId));
    inflight.current.set(tabId, job);
    return job;
  }, []);

  const giveBack = useCallback((tabId: string) => {
    const p = detachedRef.current[tabId];
    if (!p) return;
    setDetached((d) => without(d, tabId));
    ipc.panelReturn(p.label).catch(swallow);
  }, []);

  const hasMonitor = monitorServers(detached).length > 0;
  return { detached, detach, giveBack, hasMonitor, ready };
}
