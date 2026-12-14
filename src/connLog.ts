export interface ConnLogRecord {
  ts: number;
  stage: string;
  class: string;
  server: string;
}

export interface ConnLogExport {
  version: string;
  os: string;
  now: number;
  records: ConnLogRecord[];
}

export interface ConnLogInfo {
  bytes: number;
  files: number;
}

const STAGES = new Set(["resolve", "tcp", "handshake", "host_key", "auth", "jump", "test"]);
const CLASSES = new Set(["ok", "timeout", "refused", "dns", "auth", "host_key", "protocol", "other"]);

const safeToken = (v: unknown, allowed: Set<string>): string =>
  typeof v === "string" && allowed.has(v) ? v : "?";

export function buildReport(data: ConnLogExport, serverIds: readonly string[]): string {
  const alias = (id: unknown): string => {
    const i = typeof id === "string" ? serverIds.indexOf(id) : -1;
    return i >= 0 ? `server-${i + 1}` : "server-?";
  };
  const iso = (ms: unknown): string => {
    const d = new Date(typeof ms === "number" ? ms : NaN);
    return Number.isNaN(d.getTime()) ? "?" : d.toISOString();
  };
  const version = /^\d{1,3}\.\d{1,3}\.\d{1,3}(-[0-9A-Za-z.]{1,12})?$/.test(data.version) ? data.version : "?";
  const os = /^[a-z0-9]{1,16}$/.test(data.os) ? data.os : "?";
  const lines = data.records.map(
    (r) => `${iso(r.ts)} ${safeToken(r.stage, STAGES)} ${safeToken(r.class, CLASSES)} ${alias(r.server)}`
  );
  return [`Nimbus ${version}`, `OS: ${os}`, `Generated: ${iso(data.now)}`, "", ...lines].join("\n");
}

export type ClearState = "idle" | "confirm" | "busy";

export const askClear = (s: ClearState): ClearState => (s === "idle" ? "confirm" : s);
export const cancelClear = (s: ClearState): ClearState => (s === "confirm" ? "idle" : s);

export async function confirmClear(
  s: ClearState,
  clear: () => Promise<void>
): Promise<{ state: ClearState; cleared: boolean; error?: string }> {
  if (s !== "confirm") return { state: s, cleared: false };
  try {
    await clear();
    return { state: "idle", cleared: true };
  } catch (e) {
    return { state: "idle", cleared: false, error: String(e) };
  }
}

export function fmtLogSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}
