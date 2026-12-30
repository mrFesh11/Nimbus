import React from "react";
import { act, create } from "react-test-renderer";
import { it, expect, vi, beforeEach, afterEach } from "vitest";

const api = vi.hoisted(() => ({
  agentStatus: vi.fn(),
  installAgent: vi.fn(),
  metaOf: vi.fn(),
  restoreCron: vi.fn(),
  syncNow: vi.fn(),
  uninstallAgent: vi.fn(),
  updateAgent: vi.fn(),
}));
vi.mock("./agent/api", () => api);

import { AgentPanel } from "./components/AgentPanel";

const server = { id: "s1", name: "test", host: "agent.example", user: "test", port: 22 };
const status = { supported: true, links: false, installed: true, version: 2, cron: "exact", crond: "running", state: { kind: "ok", ts: 1 }, files: 1, bytes: 10, first: 1, last: 2, odd: null };
const done = (off, more = false, pending = []) => ({ added: 1, rejected: { format: 0, time: 0, range: 0 }, skipped: 0, pending, pages: 1, more, cursor: { id: "a1", files: { "20261230.tsv": { off, seen: off + (pending.length ? 5 : 0), bad: 0 } } } });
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
  expect(api.uninstallAgent.mock.calls.map((c) => c[1].files["20261230.tsv"].off)).toEqual([100, 160]);
  expect(api.uninstallAgent.mock.calls.every((c) => c[2] === false)).toBe(true);
  expect(text()).toContain("агент удалён");
});

it("stops when the second sync after unsynced samples fails", async () => {
  api.syncNow.mockResolvedValueOnce(done(100)).mockRejectedValueOnce(new Error("x"));
  api.uninstallAgent.mockResolvedValueOnce({ ok: false, error: "unsynced", detail: [] });
  await removeAgent();
  expect(api.uninstallAgent).toHaveBeenCalledTimes(1);
  expect(text()).toContain("Удаление остановлено");
});

it("keeps collection running and says so when the final check keeps failing", async () => {
  api.syncNow.mockResolvedValue(done(100));
  api.uninstallAgent.mockResolvedValue({ ok: false, error: "unsynced", detail: [] });
  await removeAgent();
  expect(api.uninstallAgent).toHaveBeenCalledTimes(3);
  expect(text()).toContain("сбор продолжается");
  expect(text()).not.toContain("Удаление с пропуском");
});

it("asks before skipping a tail that never completes and passes the explicit skip", async () => {
  api.syncNow.mockResolvedValue(done(100, false, ["20261230.tsv"]));
  api.uninstallAgent.mockResolvedValueOnce({ ok: false, error: "unsynced", detail: [] }).mockResolvedValueOnce({ ok: false, error: "unsynced", detail: [] }).mockResolvedValueOnce({ ok: false, error: "unsynced", detail: [] }).mockResolvedValueOnce({ ok: true, detail: ["cron removed"] });
  await removeAgent();
  expect(text()).toContain("Удалить, пропустив недописанные строки?");
  expect(text()).toContain("20261230.tsv");
  await act(async () => { button("Удалить с пропуском").props.onClick(); });
  await flush();
  expect(api.uninstallAgent.mock.calls.at(-1)[2]).toBe(true);
  expect(text()).toContain("агент удалён");
});

it("does not claim collection continues when the crontab write could not be verified", async () => {
  api.syncNow.mockResolvedValue(done(100));
  api.uninstallAgent.mockResolvedValue({ ok: false, error: "cron-check", detail: [] });
  await removeAgent();
  expect(text()).toContain("состояние crontab неизвестно");
  expect(text()).not.toContain("сбор продолжается");
});

it("restores the cron job when files exist without it", async () => {
  api.agentStatus.mockResolvedValue({ ...status, cron: "absent" });
  api.restoreCron.mockResolvedValue({ ok: true, detail: ["cron added"] });
  api.syncNow.mockResolvedValue(done(100));
  act(() => { ui = create(<AgentPanel server={server} online tr={(ru) => ru} />); });
  await act(async () => { button("Проверить").props.onClick(); });
  await flush();
  await act(async () => { button("Восстановить задание cron").props.onClick(); });
  await flush();
  expect(api.restoreCron).toHaveBeenCalledTimes(1);
  expect(api.installAgent).not.toHaveBeenCalled();
  expect(api.updateAgent).not.toHaveBeenCalled();
  expect(api.uninstallAgent).not.toHaveBeenCalled();
  expect(text()).toContain("задание cron восстановлено, сборщик, история и ID не тронуты");
});

async function checkOld() {
  api.agentStatus.mockResolvedValue({ ...status, version: 1 });
  act(() => { ui = create(<AgentPanel server={server} online tr={(ru) => ru} />); });
  await act(async () => { button("Проверить").props.onClick(); });
  await flush();
}

it("warns about an old collector and updates it only after confirmation", async () => {
  await checkOld();
  expect(text()).toContain("установлен старый сборщик v1");
  expect(api.updateAgent).not.toHaveBeenCalled();
  act(() => { button("Обновить сборщик…").props.onClick(); });
  expect(text()).toContain("может удалить посторонние файлы .tsv");
  api.updateAgent.mockResolvedValue({ ok: true, detail: [] });
  api.agentStatus.mockResolvedValue(status);
  await act(async () => { button("Обновить").props.onClick(); });
  await flush();
  expect(api.updateAgent).toHaveBeenCalledTimes(1);
  expect(api.installAgent).not.toHaveBeenCalled();
  expect(api.uninstallAgent).not.toHaveBeenCalled();
  expect(text()).toContain("сборщик обновлён до v2");
  expect(text()).not.toContain("Обновить сборщик…");
});

it("does nothing when the update is cancelled and reports a refused update", async () => {
  await checkOld();
  act(() => { button("Обновить сборщик…").props.onClick(); });
  act(() => { button("Отмена").props.onClick(); });
  expect(api.updateAgent).not.toHaveBeenCalled();
  expect(text()).not.toContain("может удалить посторонние файлы .tsv");
  api.updateAgent.mockResolvedValue({ ok: false, error: "busy", detail: [] });
  act(() => { button("Обновить сборщик…").props.onClick(); });
  await act(async () => { button("Обновить").props.onClick(); });
  await flush();
  expect(text()).toContain("сборщик не изменён");
  expect(text()).toContain("установлен старый сборщик v1");
});

it("explains a refused update when collect.sh is not a regular file", async () => {
  await checkOld();
  api.updateAgent.mockResolvedValue({ ok: false, error: "not-file collect.sh", detail: [] });
  act(() => { button("Обновить сборщик…").props.onClick(); });
  await act(async () => { button("Обновить").props.onClick(); });
  await flush();
  expect(text()).toContain("collect.sh в каталоге агента — не обычный файл");
  expect(text()).not.toContain("сборщик не изменён");
  expect(text()).toContain("установлен старый сборщик v1");
});

it("explains a refused restore when collect.sh is not a regular file", async () => {
  api.agentStatus.mockResolvedValue({ ...status, cron: "absent" });
  api.restoreCron.mockResolvedValue({ ok: false, error: "not-file collect.sh", detail: [] });
  act(() => { ui = create(<AgentPanel server={server} online tr={(ru) => ru} />); });
  await act(async () => { button("Проверить").props.onClick(); });
  await flush();
  await act(async () => { button("Восстановить задание cron").props.onClick(); });
  await flush();
  expect(text()).toContain("collect.sh в каталоге агента — не обычный файл");
  expect(text()).not.toContain("задание cron восстановлено");
});

it("restores only the cron job of an old collector and keeps the update a separate confirmed step", async () => {
  api.agentStatus.mockResolvedValue({ ...status, version: 1, cron: "absent" });
  api.restoreCron.mockResolvedValue({ ok: true, detail: ["cron added"] });
  api.syncNow.mockResolvedValue(done(100));
  act(() => { ui = create(<AgentPanel server={server} online tr={(ru) => ru} />); });
  await act(async () => { button("Проверить").props.onClick(); });
  await flush();
  api.agentStatus.mockResolvedValue({ ...status, version: 1 });
  await act(async () => { button("Восстановить задание cron").props.onClick(); });
  await flush();
  expect(api.restoreCron).toHaveBeenCalledTimes(1);
  expect(api.installAgent).not.toHaveBeenCalled();
  expect(api.updateAgent).not.toHaveBeenCalled();
  expect(text()).toContain("установлен старый сборщик v1");
  expect(text()).not.toContain("может удалить посторонние файлы .tsv");
  act(() => { button("Обновить сборщик…").props.onClick(); });
  expect(text()).toContain("может удалить посторонние файлы .tsv");
  expect(api.updateAgent).not.toHaveBeenCalled();
});

it("warns when a path in the agent directory has the wrong type, in both languages", async () => {
  api.agentStatus.mockResolvedValue({ ...status, odd: "not-dir data" });
  act(() => { ui = create(<AgentPanel server={server} online tr={(ru) => ru} />); });
  await act(async () => { button("Проверить").props.onClick(); });
  await flush();
  expect(text()).toContain("data в каталоге агента — не каталог — установка, обновление и восстановление откажут");
  act(() => { ui.unmount(); });
  api.agentStatus.mockResolvedValue({ ...status, odd: "not-file .id" });
  act(() => { ui = create(<AgentPanel server={server} online tr={(ru, en) => en} />); });
  await act(async () => { button("Check").props.onClick(); });
  await flush();
  expect(text()).toContain(".id in the agent directory is not a regular file — install, update and restore will refuse");
});

it("explains a refused install of an old collector and a busy lock in English", async () => {
  api.agentStatus.mockResolvedValue({ ...status, installed: false, version: null, cron: "absent" });
  api.installAgent.mockResolvedValue({ ok: false, error: "busy", detail: [] });
  act(() => { ui = create(<AgentPanel server={server} online tr={(ru, en) => en} />); });
  await act(async () => { button("Check").props.onClick(); });
  await flush();
  act(() => { button("Install agent…").props.onClick(); });
  await act(async () => { button("Install").props.onClick(); });
  await flush();
  expect(text()).toContain("the agent directory is busy with another operation or the collector");
});
