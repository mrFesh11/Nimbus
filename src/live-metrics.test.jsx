import React from "react";
import { act, create } from "react-test-renderer";
import { it, expect, vi, afterEach } from "vitest";
import { LiveMetrics } from "./components/LiveMetrics";
import { emptyRuntime } from "./pollState";
import { parseMetrics } from "./metrics";

const servers = ["a","b"].map(id => ({id, name:id, host:id+".example", user:"test", port:22}));
const onRefresh = vi.fn(), onOpen = vi.fn();
let ui;
function show(runtimes, list = servers) {
  const view = <LiveMetrics servers={list} runtimes={runtimes} pollIntervalSec={7} onRefresh={onRefresh} onOpen={onOpen}/>;
  act(() => { if (ui) ui.update(view); else ui = create(view); });
}
const contents = () => JSON.stringify(ui.toJSON());
const options = () => ui.root.findAllByProps({role:"option"});
const named = (text) => ui.root.find(n => n.type === "button" && [].concat(n.props.children).join("") === text);
afterEach(() => {
  act(() => { ui?.unmount(); });
  ui = undefined;
});
it("never substitutes demo data for missing servers", () => {
  show({}, []);
  expect(contents()).toContain("Серверов нет");
  expect(options()).toHaveLength(0);
});
it("pins the displayed server across failures and routes both actions to the selection", () => {
  const metrics = parseMetrics("@MEM@\nMem: 1000 500\n@OS@\nTestOS\n2\n@NET@\n0\n");
  const a = {...emptyRuntime(), status:"online", metrics};
  show({a});
  expect(contents()).toContain("TestOS");
  show({a:{...a,status:"offline"}, b:{...emptyRuntime(),status:"online"}});
  expect(options()[0].props["aria-selected"]).toBe(true);
  expect(contents()).toContain("данные устарели");
  act(() => { options()[1].props.onClick(); });
  expect(contents()).not.toContain("TestOS");
  act(() => { named("Обновить").props.onClick(); named("Открыть обзор").props.onClick(); });
  expect(onRefresh).toHaveBeenCalledWith(servers[1]);
  expect(onOpen).toHaveBeenCalledWith("b");
  show({a}, [servers[0]]);
  expect(contents()).toContain("TestOS");
});
it("distinguishes a zero counter from a missing interface and a counter reset", () => {
  const prev = {ts: Date.now()-1000,rxBytes:0};
  expect(parseMetrics("@NET@\n42",prev).rxRate).toBeGreaterThan(0);
  expect(parseMetrics("@NET@\n",prev).rxRate).toBeNull();
  expect(parseMetrics("@NET@\n42",{...prev,rxBytes:99}).rxRate).toBeNull();
});
it("shows storage errors separately and returns to live readings", async () => {
  show({a:{...emptyRuntime(),status:"online",metrics:parseMetrics("@OS@\nTestOS\n2\n")}});
  const ranges = ui.root.findAllByProps({role:"group"})[0].findAllByType("button");
  expect(ranges.map(b=>b.children[0])).toEqual(["Сейчас","Сутки","Неделя","Месяц"]);
  await act(async () => { ranges[1].props.onClick(); });
  expect(contents()).toContain("Не удалось прочитать историю");
  act(() => { ranges[0].props.onClick(); });
  expect(contents()).toContain("TestOS");
});
