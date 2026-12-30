export type Status = "unknown" | "connecting" | "online" | "offline";

export type AuthMethod = "key" | "password" | "agent";

export interface JumpCfg {
  host: string;
  port: number;
  user: string;
  keyPath: string;
  auth: AuthMethod;
}

export interface ServerCfg {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  keyPath: string;
  auth: AuthMethod;
  jump?: JumpCfg | null;
}

export interface Settings {
  pollIntervalSec: number;
  notifyOffline: boolean;
  notifyThresholds: boolean;
  cpuThreshold: number;
  ramThreshold: number;
  diskThreshold: number;
  accent: string;
  connLog: boolean;
  osc52: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  pollIntervalSec: 7,
  notifyOffline: true,
  notifyThresholds: true,
  cpuThreshold: 90,
  ramThreshold: 90,
  diskThreshold: 90,
  accent: "#46a86e",
  connLog: true,
  osc52: false,
};

export function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

export function applyAccent(accent: string) {
  const root = document.documentElement;
  root.style.setProperty("--accent", accent);
  root.style.setProperty("--accent-soft", hexToRgba(accent, 0.16));
}

export interface ParsedHost {
  name: string;
  host: string;
  port: number;
  user: string;
  keyPath: string;
  proxyJump: string;
}

export interface Container {
  name: string;
  image: string;
  state: string;
  status: string;
}

export interface Metrics {
  cpu: number | null;
  cpuSample?: { total: number; idle: number };
  ramPct: number | null;
  ramUsed: number | null;
  ramTotal: number | null;
  diskPct: number | null;
  diskUsed: number | null;
  diskTotal: number | null;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  uptimeSec: number | null;
  os: string;
  cpus: number | null;
  rxBytes: number | null;
  rxRate: number | null;
  containers: Container[];
  ts: number;
}

export type MetricsQuality = "full" | "partial" | "none";

export interface Runtime {
  quality?: MetricsQuality;
  status: Status;
  metrics?: Metrics;
  hist: {
    cpu: (number | null)[];
    ram: (number | null)[];
    disk: (number | null)[];
    net: (number | null)[];
    load: (number | null)[];
    ts: number[];
  };
  stale?: boolean;
  latency?: number;
  error?: string;
}

export interface Snippet {
  id: string;
  title: string;
  cmd: string;
  tags: string[];
}

export type TabMode = "terminal" | "overview" | "explorer" | "files" | "snippets" | "dashboard" | "health" | "metrics";

export interface Tab {
  id: string;
  serverId: string | null;
  mode: TabMode;
  n?: number;
}

export interface TermOut {
  seq: number;
  data: string;
}

export interface TermAttach extends TermOut {
  started: number;
  alive: boolean;
  error: string | null;
}

export interface FileEntry {
  name: string;
  ftype: "dir" | "file" | "link" | "other";
  size: number;
  perms: string;
  owner: string;
  mtime: number;
  hidden: boolean;
}

export type ExecOutcome = "exited" | "timeout" | "lost" | "needs_input";

export type ExecNote = "timeout" | "lost" | "wrong_sudo" | "needs_input" | "poll_timeout";

export interface ExecOut {
  code: number | null;
  outcome: ExecOutcome;
  note?: ExecNote | null;
  ms: number;
  out: string;
}

export interface SnippetResult {
  serverId: string;
  name: string;
  running: boolean;
  queued?: boolean;
  skipped?: boolean;
  code?: number | null;
  unknown?: boolean;
  note?: ExecNote | null;
  ms?: number;
  lines?: string[];
  error?: string;
}

export const MODE_LABEL: Record<TabMode, string> = {
  terminal: "Терминал",
  overview: "Обзор",
  explorer: "Проводник",
  files: "Файлы",
  snippets: "Библиотека",
  dashboard: "Дашборд",
  metrics: "Метрики",
  health: "Здоровье",
};

export const C = {
  bg: "#0e1013",
  term: "#0b0d10",
  panel: "#15171c",
  panel2: "#131519",
  border: "#22252c",
  border2: "#1c1f25",
  text: "#d6d9df",
  body: "#c2c6cd",
  muted: "#868c96",
  dim: "#5b616b",
  dimmer: "#4a4f58",
  accent: "#46a86e",
  accentSoft: "rgba(70, 168, 110,0.16)",
  green: "#6ea36b",
  yellow: "#d1a24d",
  red: "#c85c58",
};

export interface WriteInfo {
  direct: boolean;
  warning: string | null;
  sha256?: string;
}

export interface FileHash {
  path: string;
  sha256: string;
}

export interface HashItem {
  path: string;
  sha256?: string;
  error?: string;
}

export interface DirResult {
  count: number;
  direct: number;
  warnings: string[];
  skipped?: string[];
  total?: number;
  hashes?: FileHash[];
}

export interface TextRead {
  text: string;
  lossy: boolean;
  mtime: number | null;
  mtimeNs: number;
  size: number | null;
}

export type WriteMode = "create" | "replace";

export interface FsInfo {
  name: string;
  path: string;
  ftype: "dir" | "file" | "link" | "other";
  size: number;
  mtime: number;
  mtimeNs?: number;
  mode: number;
  perms: string;
  owner: string;
  children: number | null;
  target: string | null;
  error: string | null;
}

export interface ManifestEntry {
  path: string;
  ftype: "dir" | "file" | "link" | "other";
  size: number;
  mtime: number;
}

export interface RemoveTarget {
  name: string;
  ftype: "dir" | "file" | "link";
  recursive?: boolean;
  expect?: { size: number; mtime: number; mtimeNs?: number };
  manifest?: ManifestEntry[];
}

export type RemoveStatus = "removed" | "partial" | "failed" | "unknown" | "not_started" | "cancelled" | "changed" | "missing" | "unavailable" | "deleted_permanently" | "not_empty";

export interface RemoveItem {
  name: string;
  path: string;
  status: RemoveStatus;
  removed: number;
  left: string[];
  code: string | null;
  message: string | null;
}

export interface RemoveReport {
  items: RemoveItem[];
  removed: number;
  unknown: boolean;
  cancelled: boolean;
}

export interface FsProgress {
  opId: string;
  op: "remove" | "trash" | "copy" | "transfer" | "hash";
  done: number;
  total: number;
  name: string;
}

export type PanelKind = "terminal" | "monitor";

export interface PanelInfo {
  label: string;
  kind: PanelKind;
  tabId: string;
  serverId: string;
}
