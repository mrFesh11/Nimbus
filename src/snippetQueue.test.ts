import { describe, expect, it } from "vitest";
import { runQueue, type QueueResult } from "./snippetQueue";
import type { ExecOut } from "./types";

const targets = [{ id: "a" }, { id: "b" }, { id: "c" }];
const ok: ExecOut = { code: 0, ms: 1, out: "" };

function collect() {
  const results: Record<string, QueueResult> = {};
  const started: string[] = [];
  return {
    results,
    started,
    onStart: (id: string) => void started.push(id),
    onResult: (id: string, r: QueueResult) => void (results[id] = r),
  };
}

describe("runQueue", () => {
  it("skips the rest after a failure in sequential mode", async () => {
    const c = collect();
    await runQueue(targets, async (t) => (t.id === "b" ? { ...ok, code: 1 } : ok), {
      mode: "sequential",
      stopOnError: true,
      ...c,
    });
    expect(c.results.a.status).toBe("ok");
    expect(c.results.b.status).toBe("ok");
    expect(c.results.c).toEqual({ status: "skipped" });
    expect(c.started).toEqual(["a", "b"]);
  });

  it("skips the rest after an exception", async () => {
    const c = collect();
    await runQueue(
      targets,
      async (t) => {
        if (t.id === "a") throw new Error("boom");
        return ok;
      },
      { mode: "sequential", stopOnError: true, ...c }
    );
    expect(c.results.a.status).toBe("error");
    expect(c.results.b).toEqual({ status: "skipped" });
    expect(c.results.c).toEqual({ status: "skipped" });
  });

  it("skips the rest after cancellation", async () => {
    const c = collect();
    let stop = false;
    await runQueue(
      targets,
      async () => {
        stop = true;
        return ok;
      },
      { mode: "sequential", stopOnError: false, shouldStop: () => stop, ...c }
    );
    expect(c.results.a.status).toBe("ok");
    expect(c.results.b).toEqual({ status: "skipped" });
    expect(c.results.c).toEqual({ status: "skipped" });
    expect(c.started).toEqual(["a"]);
  });

  it("continues after a failure when stopOnError is off", async () => {
    const c = collect();
    await runQueue(targets, async (t) => (t.id === "a" ? { ...ok, code: 2 } : ok), {
      mode: "sequential",
      stopOnError: false,
      ...c,
    });
    expect(c.started).toEqual(["a", "b", "c"]);
    expect(c.results.c.status).toBe("ok");
  });

  it("runs sequentially one at a time", async () => {
    let active = 0;
    let peak = 0;
    await runQueue(
      targets,
      async () => {
        active++;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active--;
        return ok;
      },
      { mode: "sequential", stopOnError: true, ...collect() }
    );
    expect(peak).toBe(1);
  });

  it("starts everything in parallel mode regardless of failures", async () => {
    const c = collect();
    let active = 0;
    let peak = 0;
    await runQueue(
      targets,
      async (t) => {
        active++;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active--;
        return t.id === "a" ? { ...ok, code: 1 } : ok;
      },
      { mode: "parallel", stopOnError: true, ...c }
    );
    expect(peak).toBe(3);
    expect(c.started).toHaveLength(3);
    expect(Object.values(c.results).every((r) => r.status === "ok")).toBe(true);
  });
});
