import React from "react";
import { act, create } from "react-test-renderer";
import { it, expect, vi, afterEach } from "vitest";

const { metaOf } = vi.hoisted(() => ({ metaOf: vi.fn() }));
vi.mock("./agent/api", () => ({ metaOf }));
vi.mock("./App", () => ({ uid: () => "x" }));
vi.mock("./ipc", () => ({ ipc: {} }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

import { ServerModal } from "./components/ServerModal";

const server = { id: "s1", name: "test", host: "agent.example", user: "test", port: 22 };
let ui;
afterEach(() => {
  act(() => ui.unmount());
});
const click = (label) => act(async () => {
  ui.root.findAll((n) => n.type === "div" && n.children.length === 1 && n.children[0] === label)[0].props.onClick();
});

async function remove(meta) {
  metaOf.mockImplementation(meta);
  const onDelete = vi.fn();
  act(() => { ui = create(<ServerModal initial={server} onClose={() => {}} onSave={() => {}} onDelete={onDelete} />); });
  expect(ui.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  await click("Удалить");
  return onDelete;
}

it("warns that an installed agent stays on the server and still lets the user delete the profile", async () => {
  const onDelete = await remove(async () => ({ installed: true }));
  expect(ui.root.findByProps({ role: "alert" }).children.join("")).toContain("останется Nimbus Agent");
  expect(onDelete).not.toHaveBeenCalled();
  await click("Точно удалить?");
  expect(onDelete).toHaveBeenCalledWith("s1");
});

it("does not warn without an agent or without local history", async () => {
  await remove(async () => ({ installed: false }));
  expect(ui.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  act(() => ui.unmount());
  const onDelete = await remove(async () => { throw new Error("no indexedDB"); });
  expect(ui.root.findAllByProps({ role: "alert" })).toHaveLength(0);
  await click("Точно удалить?");
  expect(onDelete).toHaveBeenCalledWith("s1");
});
