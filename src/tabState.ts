import type { Tab } from "./types";

export function removeServerTabs(
  tabs: readonly Tab[],
  activeId: string | null,
  serverId: string
): { tabs: Tab[]; activeId: string | null } {
  const next = tabs.filter((t) => t.serverId !== serverId);
  if (activeId !== null && next.some((t) => t.id === activeId)) return { tabs: next, activeId };
  const at = tabs.findIndex((t) => t.id === activeId);
  if (!next.length) return { tabs: next, activeId: null };
  if (at < 0) return { tabs: next, activeId: next[0].id };
  const after = tabs.slice(at + 1).find((t) => t.serverId !== serverId);
  const before = tabs.slice(0, at).reverse().find((t) => t.serverId !== serverId);
  return { tabs: next, activeId: (after ?? before ?? next[0]).id };
}
