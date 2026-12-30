import { expect, it } from "vitest";
import { connChanged, hasPanels, isPanelLabel, monitorServers, panelErrorText, panelKind, toDetached, unsentSnapshots, without } from "./panelState";
import { RU_EN } from "./i18n";
import type { PanelInfo, Runtime, ServerCfg } from "./types";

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

const cfg = (over: Partial<ServerCfg> = {}): ServerCfg => ({
  id: "s", name: "S", host: "h", port: 22, user: "u", keyPath: "k", auth: "key", jump: null, ...over,
});
const jump = { host: "j", port: 22, user: "ju", keyPath: "jk", auth: "key" as const };

it("a rename or an unrelated edit is not a connection change", () => {
  expect(connChanged(cfg(), cfg({ name: "Other" }))).toBe(false);
  expect(connChanged(cfg(), cfg({ jump: undefined }))).toBe(false);
  expect(connChanged(cfg({ jump }), cfg({ jump: { ...jump } }))).toBe(false);
});

it("each connection field counts as a change", () => {
  expect(connChanged(cfg(), cfg({ host: "h2" }))).toBe(true);
  expect(connChanged(cfg(), cfg({ port: 2222 }))).toBe(true);
  expect(connChanged(cfg(), cfg({ user: "x" }))).toBe(true);
  expect(connChanged(cfg(), cfg({ keyPath: "k2" }))).toBe(true);
  expect(connChanged(cfg(), cfg({ auth: "password" }))).toBe(true);
  expect(connChanged(cfg(), cfg({ jump }))).toBe(true);
  expect(connChanged(cfg({ jump }), cfg())).toBe(true);
  expect(connChanged(cfg({ jump }), cfg({ jump: { ...jump, port: 2200 } }))).toBe(true);
  expect(connChanged(cfg({ jump }), cfg({ jump: { ...jump, keyPath: "z" } }))).toBe(true);
});

it("panel error codes become translated text, unknown errors stay as they are", () => {
  const en = (s: string) => RU_EN[s] ?? s;
  expect(panelErrorText(en, "BAD_PANEL_KIND")).toBe("This kind of panel cannot be moved to a separate window");
  expect(panelErrorText((s) => s, "BAD_PANEL_KIND")).toBe("Такой тип панели нельзя вынести в отдельное окно");
  expect(panelErrorText(en, "PANEL_SPAWN_FAILED\tno display")).toBe("Could not create the window: no display");
  expect(panelErrorText(en, new Error("boom"))).toBe("Error: boom");
});
