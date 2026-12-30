import { transact } from "../history";
import { emptyCursor, type Cursor, type RawSample } from "./protocol";

export interface AgentMeta {
  id: string;
  target: string;
  installed: boolean;
  cursor: Cursor | number;
  lastSync: number | null;
  lastSample: number | null;
}

export const emptyMeta = (id: string, target = ""): AgentMeta => ({ id, target, installed: false, cursor: emptyCursor(), lastSync: null, lastSample: null });

export async function getMeta(id: string, target: string): Promise<AgentMeta> {
  let meta: AgentMeta | undefined;
  await transact(["agentMeta"], "readonly", (tx) => {
    const req = tx.objectStore("agentMeta").get(id);
    req.onsuccess = () => {
      meta = req.result;
    };
  });
  return meta && meta.target === target ? meta : emptyMeta(id, target);
}

export async function patchMeta(id: string, target: string, patch: Partial<Omit<AgentMeta, "id" | "target">>): Promise<void> {
  await transact(["agentMeta"], "readwrite", (tx) => {
    const store = tx.objectStore("agentMeta");
    const req = store.get(id);
    req.onsuccess = () => {
      const old: AgentMeta | undefined = req.result;
      store.put({ ...(old && old.target === target ? old : emptyMeta(id, target)), ...patch, id, target });
    };
  });
}

export function agentEnd(lastPointMs: number | null, lastSyncMs: number | null, nowMs: number): number | null {
  const end = Math.max(lastPointMs ?? -Infinity, lastSyncMs ?? -Infinity);
  return Number.isFinite(end) ? Math.min(nowMs, end) : null;
}

export async function markSynced(id: string, target: string, now: number): Promise<void> {
  await patchMeta(id, target, { lastSync: now });
}

export async function putSamples(id: string, target: string, samples: RawSample[], cursor: Cursor): Promise<void> {
  await transact(["agent", "agentMeta"], "readwrite", (tx) => {
    const agent = tx.objectStore("agent");
    for (const s of samples) agent.put({ ...s, id });
    const meta = tx.objectStore("agentMeta");
    const req = meta.get(id);
    req.onsuccess = () => {
      const prev: AgentMeta | undefined = req.result;
      const old = prev && prev.target === target ? prev : emptyMeta(id, target);
      const last = samples.length ? samples[samples.length - 1].ts : null;
      meta.put({
        ...old,
        id,
        target,
        cursor,
        lastSample: last !== null ? Math.max(old.lastSample ?? 0, last) : old.lastSample,
      });
    };
  });
}

export async function readAgent(id: string, fromSec: number, toSec: number): Promise<RawSample[]> {
  let rows: (RawSample & { id?: string })[] = [];
  await transact(["agent"], "readonly", (tx) => {
    const req = tx.objectStore("agent").getAll(IDBKeyRange.bound([id, Math.floor(fromSec)], [id, Math.ceil(toSec)]));
    req.onsuccess = () => {
      rows = req.result;
    };
  });
  return rows.map(({ id: _id, ...s }) => s);
}
