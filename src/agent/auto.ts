import type { Runtime, ServerCfg } from "../types";

export const AUTO_SYNC_EVERY_MS = 30 * 60_000;

export interface AutoDeps {
  installed: (s: ServerCfg) => Promise<boolean>;
  sync: (s: ServerCfg) => Promise<unknown>;
  key: (s: ServerCfg) => string;
  onError: (e: unknown) => void;
}

export class AgentAuto {
  private last = new Map<string, number>();

  constructor(private deps: AutoDeps, private every = AUTO_SYNC_EVERY_MS) {}

  tick(servers: readonly ServerCfg[], runtimes: Record<string, Runtime>, now: number): Promise<void>[] {
    const jobs: Promise<void>[] = [];
    for (const s of servers) {
      if (runtimes[s.id]?.status !== "online") continue;
      const key = this.deps.key(s);
      const prev = this.last.get(key);
      if (prev !== undefined && now - prev < this.every) continue;
      this.last.set(key, now);
      jobs.push(
        this.deps
          .installed(s)
          .then((yes) => (yes ? this.deps.sync(s) : undefined))
          .then(() => undefined, this.deps.onError)
      );
    }
    return jobs;
  }
}
