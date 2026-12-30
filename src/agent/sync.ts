import { FETCH_LIMIT, fetchScript, parseFetch, pendingFiles, toCursor, wrap, type Cursor, type RawSample, type Reject } from "./protocol";

export type Runner = (cmd: string) => Promise<{ out: string }>;

export interface SyncDeps {
  run: Runner;
  cursor: () => Promise<Cursor | number>;
  save: (samples: RawSample[], cursor: Cursor) => Promise<void>;
  now: () => number;
}

export interface SyncResult {
  added: number;
  rejected: Record<Reject, number>;
  skipped: number;
  pending: string[];
  pages: number;
  more: boolean;
  cursor: Cursor;
}

export const MAX_PAGES = 12;

const running = new Map<string, Promise<SyncResult>>();

export class SyncError extends Error {}

const same = (a: Cursor, b: Cursor) => a.id === b.id && JSON.stringify(Object.entries(a.files).sort()) === JSON.stringify(Object.entries(b.files).sort());

export function syncAgent(key: string, deps: SyncDeps, maxPages = MAX_PAGES, limit = FETCH_LIMIT): Promise<SyncResult> {
  const held = running.get(key);
  if (held) return held;
  const job = (async () => {
    let cursor = toCursor(await deps.cursor());
    const result: SyncResult = { added: 0, rejected: { format: 0, time: 0, range: 0 }, skipped: 0, pending: [], pages: 0, more: false, cursor };
    for (let page = 0; page < maxPages; page++) {
      const now = deps.now();
      const { out } = await deps.run(wrap(fetchScript(cursor, limit, now)));
      const batch = parseFetch(out, cursor, now);
      if (!batch.ok) throw new SyncError("bad-answer");
      result.pages++;
      for (const k of Object.keys(batch.rejected) as Reject[]) result.rejected[k] += batch.rejected[k];
      if (batch.samples.length || !same(batch.next, cursor)) await deps.save(batch.samples, batch.next);
      result.added += batch.samples.length;
      result.skipped += batch.skipped;
      if (batch.more && same(batch.next, cursor)) throw new SyncError("stuck");
      cursor = batch.next;
      result.cursor = cursor;
      result.more = batch.more;
      if (!result.more) break;
    }
    result.pending = result.more ? [] : pendingFiles(cursor);
    return result;
  })().finally(() => running.delete(key));
  running.set(key, job);
  return job;
}
