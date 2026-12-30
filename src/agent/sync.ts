import { FETCH_LIMIT, fetchScript, parseFetch, wrap, type RawSample, type Reject } from "./protocol";

export type Runner = (cmd: string) => Promise<{ out: string }>;

export interface SyncDeps {
  run: Runner;
  cursor: () => Promise<number>;
  save: (samples: RawSample[], cursor: number) => Promise<void>;
  now: () => number;
}

export interface SyncResult {
  added: number;
  rejected: Record<Reject, number>;
  pages: number;
  more: boolean;
  cursor: number;
}

export const MAX_PAGES = 12;

const running = new Map<string, Promise<SyncResult>>();

export class SyncError extends Error {}

export function syncAgent(key: string, deps: SyncDeps, maxPages = MAX_PAGES, limit = FETCH_LIMIT): Promise<SyncResult> {
  const held = running.get(key);
  if (held) return held;
  const job = (async () => {
    let cursor = await deps.cursor();
    const result: SyncResult = { added: 0, rejected: { format: 0, time: 0, range: 0 }, pages: 0, more: false, cursor };
    for (let page = 0; page < maxPages; page++) {
      const now = deps.now();
      const { out } = await deps.run(wrap(fetchScript(cursor, limit + 1, now)));
      const batch = parseFetch(out, cursor, now);
      if (!batch.ok) throw new SyncError("bad-answer");
      result.pages++;
      for (const k of Object.keys(batch.rejected) as Reject[]) result.rejected[k] += batch.rejected[k];
      const next = Math.max(cursor, batch.next);
      if (batch.samples.length || next > cursor) await deps.save(batch.samples, next);
      result.added += batch.samples.length;
      result.more = batch.lines > limit && next > cursor;
      cursor = next;
      result.cursor = cursor;
      if (!result.more) break;
    }
    return result;
  })().finally(() => running.delete(key));
  running.set(key, job);
  return job;
}
