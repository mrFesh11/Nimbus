import type { ExecOut } from "./types";

export type QueueMode = "parallel" | "sequential";

export type QueueResult =
  | { status: "ok"; out: ExecOut }
  | { status: "unknown"; out: ExecOut }
  | { status: "error"; error: string }
  | { status: "skipped" };

export interface QueueOptions {
  mode: QueueMode;
  stopOnError: boolean;
  shouldStop?: () => boolean;
  onStart: (id: string) => void;
  onResult: (id: string, result: QueueResult) => void;
}

export async function runQueue<T extends { id: string }>(
  targets: readonly T[],
  run: (target: T) => Promise<ExecOut>,
  opts: QueueOptions
): Promise<void> {
  const one = async (target: T): Promise<boolean> => {
    if (opts.shouldStop?.()) {
      opts.onResult(target.id, { status: "skipped" });
      return true;
    }
    opts.onStart(target.id);
    try {
      const out = await run(target);
      if (out.outcome === "timeout" || out.outcome === "lost") {
        opts.onResult(target.id, { status: "unknown", out });
        return false;
      }
      opts.onResult(target.id, { status: "ok", out });
      return out.outcome === "exited" && out.code === 0;
    } catch (e) {
      opts.onResult(target.id, { status: "error", error: String(e) });
      return false;
    }
  };

  if (opts.mode === "parallel") {
    await Promise.all(targets.map(one));
    return;
  }

  let halted = false;
  for (const target of targets) {
    if (halted || opts.shouldStop?.()) {
      opts.onResult(target.id, { status: "skipped" });
      continue;
    }
    const ok = await one(target);
    if (!ok && opts.stopOnError) halted = true;
  }
}
