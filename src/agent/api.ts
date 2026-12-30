import { ipc } from "../ipc";
import type { ServerCfg } from "../types";
import { FETCH_LIMIT, UPDATE, INSTALL, RESTORE, emptyCursor, STATUS, fetchScript, type Cursor, uninstallScript, parseAction, parseFetch, parseStatus, wrap, type ActionResult, type AgentStatus } from "./protocol";
import { getMeta, markSynced, patchMeta, putSamples, type AgentMeta } from "./store";
import { syncAgent, type SyncResult } from "./sync";

export function targetOf(s: ServerCfg): string {
  let h = 0x811c9dc5;
  for (const ch of `${s.host}|${s.port}|${s.user}`) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// A late SSH page must never restore data after deletion or a change of endpoint.
const generations = new Map<string, number>();
const epoch = (id: string) => generations.get(id) ?? 0;
export function invalidateAgent(id: string) {
  generations.set(id, epoch(id) + 1);
}

const synced = new Set<(id: string) => void>();

export function onAgentSynced(fn: (id: string) => void): () => void {
  synced.add(fn);
  return () => void synced.delete(fn);
}

export const metaOf = (s: ServerCfg): Promise<AgentMeta> => getMeta(s.id, targetOf(s));

export class AgentError extends Error {}

export async function agentStatus(s: ServerCfg): Promise<AgentStatus> {
  const gen = epoch(s.id);
  const st = parseStatus((await ipc.poll(s, wrap(STATUS))).out);
  if (gen !== epoch(s.id)) throw new AgentError("changed");
  if (!st) throw new AgentError("bad-answer");
  await patchMeta(s.id, targetOf(s), { installed: st.installed && st.cron === "exact" });
  return st;
}

export function syncNow(s: ServerCfg): Promise<SyncResult> {
  const target = targetOf(s);
  const gen = epoch(s.id);
  return syncAgent(`${s.id}|${target}|${gen}`, {
    run: (cmd) => ipc.poll(s, cmd),
    cursor: () => getMeta(s.id, target).then((m) => m.cursor),
    save: async (samples, cursor) => {
      if (gen !== epoch(s.id)) throw new AgentError("changed");
      await putSamples(s.id, target, samples, cursor);
    },
    now: Date.now,
  }).then(async (r) => {
    if (gen !== epoch(s.id)) throw new AgentError("changed");
    if (!r.more) await markSynced(s.id, target, Date.now());
    if (r.added > 0 || !r.more) for (const fn of synced) fn(s.id);
    return r;
  });
}

export async function installAgent(s: ServerCfg): Promise<ActionResult> {
  const res = parseAction((await ipc.exec(s, wrap(INSTALL))).out, "installed");
  if (!res.ok) return res;
  const now = Date.now();
  const from = (await getMeta(s.id, targetOf(s))).cursor;
  const probe = parseFetch((await ipc.poll(s, wrap(fetchScript(from, FETCH_LIMIT, now)))).out, from, now);
  if (!probe.ok || !(probe.more || probe.samples.some((x) => x.ts * 1000 >= now - 300_000))) return { ok: false, error: "probe", detail: res.detail };
  await patchMeta(s.id, targetOf(s), { installed: true });
  return res;
}

export async function restoreCron(s: ServerCfg): Promise<ActionResult> {
  const gen = epoch(s.id);
  const res = parseAction((await ipc.exec(s, wrap(RESTORE))).out, "restored");
  if (gen !== epoch(s.id)) throw new AgentError("changed");
  return res;
}

export async function updateAgent(s: ServerCfg): Promise<ActionResult> {
  const gen = epoch(s.id);
  const res = parseAction((await ipc.exec(s, wrap(UPDATE))).out, "updated");
  if (gen !== epoch(s.id)) throw new AgentError("changed");
  return res;
}

export async function uninstallAgent(s: ServerCfg, cursor?: Cursor, skipPending = false): Promise<ActionResult> {
  const upTo = cursor ?? (await getMeta(s.id, targetOf(s))).cursor;
  const res = parseAction((await ipc.exec(s, wrap(uninstallScript(upTo, Date.now(), skipPending)))).out, "removed");
  if (res.ok) await patchMeta(s.id, targetOf(s), { installed: false, cursor: emptyCursor() });
  return res;
}
