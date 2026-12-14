import { describe, expect, it } from "vitest";
import { STALE_TICK_MS, staleMinutes } from "./StaleBadge";
import { emptyRuntime } from "../pollState";
import type { Metrics } from "../types";

describe("staleMinutes", () => {
  const rt = { ...emptyRuntime(), stale: true, metrics: { ts: 0 } as Metrics };
  it("is null for fresh data", () => {
    expect(staleMinutes({ ...rt, stale: false }, 600_000)).toBeNull();
    expect(staleMinutes(undefined, 1)).toBeNull();
  });
  it("counts whole minutes, at least one", () => {
    expect(staleMinutes(rt, 10_000)).toBe(1);
    expect(staleMinutes(rt, 7 * 60_000)).toBe(7);
  });

  it("refreshes every 30 seconds", () => {
    expect(STALE_TICK_MS).toBe(30000);
  });
});
