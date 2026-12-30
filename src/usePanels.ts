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
  const inflightServer = useRef(new Map<string, string>());
  const cancelled = useRef(new Set<string>());
  const retired = useRef(new Set<string>());
  const detachedRef = useRef(detached);
  detachedRef.current = detached;
  const sent = useRef(new Map<string, Runtime>());

  useEffect(() => {
    let off = false;
    let unlisten: (() => void) | null = null;
    Promise.resolve()
      .then(() => listen<{ tabId: string; label?: string }>("panel-returned", (e) => {
          const { tabId, label } = e.payload;
          const old = !!label && (retired.current.delete(label) || detachedRef.current[tabId]?.label === label);
          if (!old && inflight.current.has(tabId)) cancelled.current.add(tabId);
          setDetached((d) => (label && d[tabId] && d[tabId].label !== label ? d : without(d, tabId)));
        })
      )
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
    cancelled.current.delete(tabId);
    inflightServer.current.set(tabId, serverId);
    const job = ipc
      .panelDetach(kind, tabId, serverId, title)
      .then((label) => {
        if (cancelled.current.has(tabId)) {
          retired.current.add(label);
          ipc.panelReturn(label).catch(swallow);
          return;
        }
        setDetached((d) => ({ ...d, [tabId]: { label, kind, tabId, serverId } }));
      })
      .catch((e) => {
        if (!String(e).startsWith("PANEL_CANCELLED")) throw e;
      })
      .finally(() => {
        inflight.current.delete(tabId);
        inflightServer.current.delete(tabId);
        cancelled.current.delete(tabId);
      });
    inflight.current.set(tabId, job);
    return job;
  }, []);

  const giveBack = useCallback((tabId: string) => {
    if (inflight.current.has(tabId)) cancelled.current.add(tabId);
    const p = detachedRef.current[tabId];
    if (!p) return;
    retired.current.add(p.label);
    setDetached((d) => without(d, tabId));
    ipc.panelReturn(p.label).catch(swallow);
  }, []);

  const detaching = useCallback((serverId: string) => [...inflightServer.current.values()].includes(serverId), []);

  const hasMonitor = monitorServers(detached).length > 0;
  return { detached, detach, giveBack, detaching, hasMonitor, ready };
}
