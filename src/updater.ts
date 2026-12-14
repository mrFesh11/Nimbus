import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { UpdateController } from "./updateCheck";

export const updates = new UpdateController({
  check: () => check(),
  relaunch,
  storage: localStorage,
  now: Date.now,
  online: () => navigator.onLine !== false,
});
