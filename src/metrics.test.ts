import { describe, expect, it } from "vitest";
import { metricsQuality, parseMetrics, sparkSegments } from "./metrics";

const cpu1 = "cpu  100 0 100 800 0 0 0 0 0 0";
const cpu2 = "cpu  200 0 200 1600 0 0 0 0 0 0";

const full = (cpu: string) => `@CPU@
${cpu}
@MEM@
Mem: 1000 250 500 0 250 750
@DISK@
/dev/sda1 2000 500 1500 25% /
@LOAD@
0.50 0.40 0.30 1/100 123
@UP@
3600.5 7000.1
@OS@
Ubuntu 22.04
4
@NET@
5000`;

describe("parseMetrics", () => {
  it("returns nulls for empty output", () => {
    const m = parseMetrics("");
    expect(m.cpu).toBeNull();
    expect(m.ramPct).toBeNull();
    expect(m.ramUsed).toBeNull();
    expect(m.diskPct).toBeNull();
    expect(m.load1).toBeNull();
    expect(m.uptimeSec).toBeNull();
    expect(m.cpus).toBeNull();
    expect(m.rxBytes).toBeNull();
    expect(m.rxRate).toBeNull();
  });

  it("keeps present sections and nulls missing ones", () => {
    const m = parseMetrics(`@CPU@
${cpu1}
@MEM@
@DISK@
@LOAD@
0.10 0.20 0.30 1/10 5
@UP@
100.0 200.0`);
    expect(m.ramPct).toBeNull();
    expect(m.ramTotal).toBeNull();
    expect(m.diskPct).toBeNull();
    expect(m.load1).toBe(0.1);
    expect(m.uptimeSec).toBe(100);
  });

  it("parses a full sample", () => {
    const m = parseMetrics(full(cpu1));
    expect(m.ramPct).toBe(25);
    expect(m.diskPct).toBe(25);
    expect(m.load15).toBe(0.3);
    expect(m.cpus).toBe(4);
    expect(m.os).toBe("Ubuntu 22.04");
    expect(m.rxBytes).toBe(5000);
  });

  it("keeps a real zero as zero", () => {
    const m = parseMetrics(`@MEM@
Mem: 1000 0 1000
@LOAD@
0.00 0.00 0.00 1/10 5
@NET@
0`);
    expect(m.ramUsed).toBe(0);
    expect(m.ramPct).toBe(0);
    expect(m.load1).toBe(0);
    expect(m.rxBytes).toBe(0);
  });

  it("gives null cpu on the first sample", () => {
    expect(parseMetrics(full(cpu1)).cpu).toBeNull();
  });

  it("computes cpu from two lines in one sample", () => {
    const m = parseMetrics(`@CPU@\n${cpu1}\n${cpu2}`);
    expect(m.cpu).toBeCloseTo(20, 5);
  });

  it("computes cpu against the previous sample", () => {
    const prev = parseMetrics(full(cpu1));
    const m = parseMetrics(full(cpu2), prev);
    expect(m.cpu).toBeCloseTo(20, 5);
  });

  it("gives null cpu when the counter was reset", () => {
    const prev = parseMetrics(full(cpu2));
    const m = parseMetrics(full(cpu1), prev);
    expect(m.cpu).toBeNull();
    expect(m.cpuSample).toEqual({ total: 1000, idle: 800 });
  });

  it("gives null net rate without a valid previous sample", () => {
    const prev = parseMetrics(full(cpu1));
    expect(prev.rxRate).toBeNull();
    const m = parseMetrics(full(cpu2).replace("5000", "100"), prev);
    expect(m.rxRate).toBeNull();
  });
});

describe("sparkSegments", () => {
  it("breaks the line at null values", () => {
    const segs = sparkSegments([1, 2, null, 3, 4]);
    expect(segs).toHaveLength(2);
  });

  it("draws nothing when all values are null", () => {
    expect(sparkSegments([null, null, null])).toEqual([]);
  });

  it("renders an isolated point as a dot", () => {
    const segs = sparkSegments([1, null, 2]);
    expect(segs).toHaveLength(2);
    const [a, b] = segs[0].split(" ");
    expect(a).toBe(b);
  });
});

describe("metricsQuality", () => {
  it("classifies full, partial and empty metrics", () => {
    const m = parseMetrics(full(cpu1));
    expect(metricsQuality(m)).toBe("full");
    expect(metricsQuality({ ...m, diskPct: null })).toBe("partial");
    expect(metricsQuality(parseMetrics(""))).toBe("none");
  });
});
