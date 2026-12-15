import type { SortSpec } from "./fileSort";

export interface ExplorerMemory {
  path: string;
  hist: string[];
  histIdx: number;
}

export interface PaneView {
  sort: SortSpec;
  showHidden: boolean;
  scroll?: number;
}

export interface ViewMemory {
  local: PaneView;
  remote: PaneView;
}

export interface TabMemory {
  connKey: string;
  local: string | null;
  remote: string | null;
  explorer: ExplorerMemory | null;
  view: ViewMemory | null;
}

export class PaneMemory {
  private tabs = new Map<string, TabMemory>();

  read(tabId: string, connKey: string): TabMemory {
    const hit = this.tabs.get(tabId);
    if (hit && hit.connKey === connKey) return hit;
    if (hit) this.tabs.delete(tabId);
    return { connKey, local: null, remote: null, explorer: null, view: null };
  }

  write(tabId: string, connKey: string, patch: Partial<Omit<TabMemory, "connKey">>): void {
    this.tabs.set(tabId, { ...this.read(tabId, connKey), ...patch });
  }

  clear(tabId: string): void {
    this.tabs.delete(tabId);
  }

  retain(live: ReadonlyMap<string, string>): void {
    for (const [id, mem] of this.tabs) if (live.get(id) !== mem.connKey) this.tabs.delete(id);
  }
}
