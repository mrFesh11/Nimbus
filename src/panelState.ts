import type { PanelInfo, PanelKind, Runtime, ServerCfg, Tab } from "./types";

export const isPanelLabel = (label: string): boolean => label.startsWith("panel-");

export type Detached = Record<string, PanelInfo>;

export const panelKind = (tab: Tab): PanelKind | null =>
  tab.mode === "terminal" ? "terminal" : tab.mode === "overview" ? "monitor" : null;

export function toDetached(list: readonly PanelInfo[]): Detached {
  return Object.fromEntries(list.map((p) => [p.tabId, p]));
}

export function without(d: Detached, tabId: string): Detached {
  if (!(tabId in d)) return d;
  const { [tabId]: _, ...rest } = d;
  return rest;
}

export function monitorServers(d: Detached): string[] {
  return [...new Set(Object.values(d).filter((p) => p.kind === "monitor").map((p) => p.serverId))];
}

export function unsentSnapshots(
  d: Detached,
  runtimes: Record<string, Runtime>,
  sent: Map<string, Runtime>
): Array<[string, Runtime]> {
  const ids = monitorServers(d);
  for (const id of [...sent.keys()]) if (!ids.includes(id)) sent.delete(id);
  const out: Array<[string, Runtime]> = [];
  for (const id of ids) {
    const rt = runtimes[id];
    if (rt && sent.get(id) !== rt) {
      sent.set(id, rt);
      out.push([id, rt]);
    }
  }
  return out;
}

export const hasPanels = (d: Detached, serverId: string): boolean => Object.values(d).some((p) => p.serverId === serverId);

export function connChanged(a: ServerCfg, b: ServerCfg): boolean {
  if (a.host !== b.host || a.port !== b.port || a.user !== b.user || a.keyPath !== b.keyPath || a.auth !== b.auth) return true;
  const x = a.jump ?? null;
  const y = b.jump ?? null;
  if (!x || !y) return x !== y;
  return x.host !== y.host || x.port !== y.port || x.user !== y.user || x.keyPath !== y.keyPath || x.auth !== y.auth;
}

export function panelErrorText(t: (s: string) => string, err: unknown): string {
  const [code, ...rest] = String(err).split("\t");
  if (code === "BAD_PANEL_KIND") return t("Такой тип панели нельзя вынести в отдельное окно");
  if (code === "PANEL_SPAWN_FAILED") return [t("Не удалось создать окно"), ...rest].join(": ");
  return String(err);
}
