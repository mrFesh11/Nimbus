import type { TabMode } from "./types";

export type ServerMode = Extract<TabMode, "terminal" | "overview" | "explorer" | "files">;

export interface ModeDef {
  mode: ServerMode;
  label: string;
  icon: string;
  keywords: string[];
}

export const SERVER_MODES: ModeDef[] = [
  { mode: "terminal", label: "Терминал", icon: ">_", keywords: ["терминал", "terminal", "ssh", "shell", "консоль"] },
  { mode: "overview", label: "Обзор", icon: "▤", keywords: ["обзор", "overview", "метрики", "metrics"] },
  { mode: "explorer", label: "Проводник", icon: "▦", keywords: ["проводник", "explorer", "файлы", "files"] },
  { mode: "files", label: "SFTP", icon: "⇅", keywords: ["sftp", "передача", "transfer", "двухпанельный"] },
];

export const isServerMode = (m: TabMode): m is ServerMode => SERVER_MODES.some((d) => d.mode === m);
