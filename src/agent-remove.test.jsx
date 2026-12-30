import React from "react";
import { act, create } from "react-test-renderer";
import { it, expect, vi, beforeEach, afterEach } from "vitest";

const api = vi.hoisted(() => ({
  agentStatus: vi.fn(),
  installAgent: vi.fn(),
  metaOf: vi.fn(),
  syncNow: vi.fn(),
  uninstallAgent: vi.fn(),
}));
vi.mock("./agent/api", () => api);

import { AgentPanel } from "./components/AgentPanel";

const server = { id: "s1", name: "test", host: "agent.example", user: "test", port: 22 };
const status = { supported: true, links: false, installed: true, version: 1, cron: "exact", crond: "running", state: { kind: "ok", ts: 1 }, files: 1, bytes: 10, first: 1, last: 2 };
const done = (cursor, more = false) => ({ added: 1, rejected: { format: 0, time: 0, range: 0 }, pages: 1, more, cursor });
let ui;
vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const button = (text) => ui.root.find((n) => n.type === "button" && [].concat(n.props.children).join("") === text);
const text = () => JSON.stringify(ui.toJSON());

async function removeAgent() {
  act(() => { ui = create(<AgentPanel server={server} online tr={(ru) => ru} />); });
  await act(async () => { button("Проверить").props.onClick(); });
  await flush();
  act(() => { button("Удалить агента…").props.onClick(); });
  await act(async () => { button("Удалить").props.onClick(); });
  await flush();
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.agentStatus.mockResolvedValue(status);
  api.metaOf.mockResolvedValue(null);
});
afterEach(() => {
  act(() => { ui?.unmount(); });
  ui = undefined;
});

it("does not remove the agent when the history sync fails", async () => {
  api.syncNow.mockRejectedValue(new Error("bad-answer"));
  await removeAgent();
  expect(api.uninstallAgent).not.toHaveBeenCalled();
  expect(text()).toContain("Удаление остановлено");
});

it("does not remove the agent when the history is only partly loaded", async () => {
  api.syncNow.mockResolvedValue(done(100, true));
  await removeAgent();
  expect(api.uninstallAgent).not.toHaveBeenCalled();
});

it("removes only up to the synced cursor and syncs again when newer samples remain", async () => {
  api.syncNow.mockResolvedValueOnce(done(100)).mockResolvedValueOnce(done(160));
  api.uninstallAgent.mockResolvedValueOnce({ ok: false, error: "unsynced", detail: ["cron removed"] }).mockResolvedValueOnce({ ok: true, detail: ["cron absent"] });
  await removeAgent();
  expect(api.uninstallAgent.mock.calls.map((c) => c[1])).toEqual([100, 160]);
  expect(text()).toContain("агент удалён");
});

it("stops when the second sync after unsynced samples fails", async () => {
  api.syncNow.mockResolvedValueOnce(done(100)).mockRejectedValueOnce(new Error("x"));
  api.uninstallAgent.mockResolvedValueOnce({ ok: false, error: "unsynced", detail: [] });
  await removeAgent();
  expect(api.uninstallAgent).toHaveBeenCalledTimes(1);
  expect(text()).toContain("Удаление остановлено");
});
