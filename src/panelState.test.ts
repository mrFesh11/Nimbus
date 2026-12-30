import { expect, it } from "vitest";
import { hasPanels, isPanelLabel, monitorServers, panelKind, toDetached, unsentSnapshots, without } from "./panelState";
import type { PanelInfo, Runtime } from "./types";

const p = (label: string, kind: PanelInfo["kind"], tabId: string, serverId: string): PanelInfo => ({ label, kind, tabId, serverId });
const rt = (): Runtime => ({ status: "online", hist: { cpu: [], ram: [], disk: [], net: [], load: [], ts: [] } });

it("only panel-* labels are panels", () => {
  expect(isPanelLabel("panel-3")).toBe(true);
  expect(isPanelLabel("main")).toBe(false);
});

it("only terminals and overviews can be detached", () => {
  expect(panelKind({ id: "1", serverId: "a", mode: "terminal" })).toBe("terminal");
  expect(panelKind({ id: "1", serverId: "a", mode: "overview" })).toBe("monitor");
  expect(panelKind({ id: "1", serverId: "a", mode: "files" })).toBeNull();
});

it("detached map keyed by tab, removal is by tab and keeps identity when absent", () => {
  const d = toDetached([p("panel-1", "terminal", "t1", "a"), p("panel-2", "monitor", "o1", "a")]);
  expect(Object.keys(d)).toEqual(["t1", "o1"]);
  expect(without(d, "zz")).toBe(d);
  expect(Object.keys(without(d, "t1"))).toEqual(["o1"]);
  expect(hasPanels(d, "a")).toBe(true);
  expect(hasPanels(d, "b")).toBe(false);
  expect(monitorServers(d)).toEqual(["a"]);
});

it("snapshots go out once per change and only for detached monitors", () => {
  const d = toDetached([p("panel-1", "terminal", "t1", "b"), p("panel-2", "monitor", "o1", "a")]);
  const sent = new Map<string, Runtime>();
  const a1 = rt();
  const all = { a: a1, b: rt() };
  expect(unsentSnapshots(d, all, sent)).toEqual([["a", a1]]);
  expect(unsentSnapshots(d, all, sent)).toEqual([]);
  const a2 = rt();
  expect(unsentSnapshots(d, { ...all, a: a2 }, sent)).toEqual([["a", a2]]);
  expect(unsentSnapshots({}, all, sent)).toEqual([]);
  expect(sent.size).toBe(0);
  expect(unsentSnapshots(d, {}, sent)).toEqual([]);
});
