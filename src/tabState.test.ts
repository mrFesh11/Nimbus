import { describe, expect, it } from "vitest";
import { removeServerTabs } from "./tabState";
import type { Tab } from "./types";

const tab = (id: string, serverId: string | null): Tab => ({ id, serverId, mode: "overview" });

describe("removeServerTabs", () => {
  const tabs = [tab("t1", "a"), tab("t2", "b"), tab("t3", "c")];
  it("keeps the active tab when another server is removed", () => {
    expect(removeServerTabs(tabs, "t1", "b")).toEqual({ tabs: [tabs[0], tabs[2]], activeId: "t1" });
  });
  it("moves to the nearest following tab when the active one is removed", () => {
    expect(removeServerTabs(tabs, "t2", "b").activeId).toBe("t3");
  });
  it("falls back to the previous tab when there is none after", () => {
    expect(removeServerTabs(tabs, "t3", "c").activeId).toBe("t2");
  });
  it("skips other tabs of the removed server", () => {
    const multi = [tab("t1", "a"), tab("t2", "b"), tab("t3", "b"), tab("t4", "c")];
    expect(removeServerTabs(multi, "t2", "b").activeId).toBe("t4");
  });
  it("shows the start screen when nothing is left", () => {
    expect(removeServerTabs([tab("t1", "a")], "t1", "a")).toEqual({ tabs: [], activeId: null });
  });
});
