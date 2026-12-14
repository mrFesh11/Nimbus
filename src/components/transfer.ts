import type { FileEntry } from "../types";

export interface Plan {
  name: string;
  replace: boolean;
}

export function errCode(e: unknown): string | null {
  const m = /^(CONFLICT|NEED_DIRECT)(?:\t|$)/.exec(String(e));
  return m ? m[1] : null;
}

export interface LoopDeps<T> {
  fresh: () => Promise<FileEntry[]>;
  pick: (entries: FileEntry[]) => Promise<Plan | null>;
  claim: (name: string) => boolean;
  release: (name: string) => void;
  confirmDirect: () => Promise<boolean>;
  alive: () => boolean;
  run: (plan: Plan, allowDirect: boolean) => Promise<T>;
}

const MAX_ROUNDS = 5;

export async function writeLoop<T>(d: LoopDeps<T>): Promise<{ plan: Plan; value: T } | null> {
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const entries = await d.fresh();
    const plan = await d.pick(entries);
    if (!plan || !d.alive()) return null;
    if (!d.claim(plan.name)) return null;
    let conflict = false;
    try {
      let allow = false;
      for (;;) {
        try {
          return { plan, value: await d.run(plan, allow) };
        } catch (e) {
          const code = errCode(e);
          if (code === "NEED_DIRECT" && !allow) {
            if (!d.alive() || !(await d.confirmDirect())) return null;
            allow = true;
            continue;
          }
          if (code === "CONFLICT") {
            conflict = true;
            break;
          }
          throw e;
        }
      }
    } finally {
      d.release(plan.name);
    }
    if (!conflict) return null;
  }
  throw new Error("CONFLICT");
}
