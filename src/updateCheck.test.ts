import { describe, expect, it, vi } from "vitest";
import { UpdateController, classifyUpdateError, type UpdateHandle } from "./updateCheck";

function mem() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

function setup(checks: Array<() => Promise<UpdateHandle | null>>) {
  let i = 0;
  let t = 1000;
  const relaunch = vi.fn(async () => {});
  const c = new UpdateController({
    check: () => checks[Math.min(i++, checks.length - 1)](),
    relaunch,
    storage: mem(),
    now: () => (t += 1000),
  });
  return { c, relaunch };
}

const handle = (install: UpdateHandle["downloadAndInstall"] = async () => {}): UpdateHandle => ({
  version: "0.3.1",
  available: true,
  downloadAndInstall: vi.fn(install),
});

describe("UpdateController", () => {
  it("reports latest", async () => {
    const { c } = setup([async () => null]);
    await c.check();
    expect(c.getState()).toEqual({ kind: "latest" });
    expect(c.lastSuccess()).toBe(2000);
  });

  it("reports an available version", async () => {
    const { c } = setup([async () => handle()]);
    await c.check();
    expect(c.getState()).toEqual({ kind: "available", version: "0.3.1" });
  });

  it("reports no network without losing the last success time", async () => {
    const { c } = setup([async () => null, async () => Promise.reject(new Error("error sending request for url"))]);
    await c.check();
    const ok = c.lastSuccess();
    await c.check();
    expect(c.getState()).toMatchObject({ kind: "failed", reason: "network" });
    expect(c.lastSuccess()).toBe(ok);
  });

  it("reports an invalid manifest", async () => {
    const { c } = setup([async () => Promise.reject(new Error("Could not fetch a valid release JSON from the remote"))]);
    await c.check();
    expect(c.getState()).toMatchObject({ kind: "failed", reason: "manifest" });
  });

  it("does not install or relaunch on a bad signature", async () => {
    const h = handle(async () => {
      throw new Error("The signature was not valid for the update package");
    });
    const { c, relaunch } = setup([async () => h]);
    await c.check();
    await c.install();
    expect(c.getState()).toMatchObject({ kind: "failed", reason: "signature" });
    expect(relaunch).not.toHaveBeenCalled();
  });

  it("relaunches after a successful install", async () => {
    const { c, relaunch } = setup([async () => handle()]);
    await c.check();
    await c.install();
    expect(relaunch).toHaveBeenCalledTimes(1);
  });

  it("blocks a repeated check while one is running", async () => {
    let release: (v: UpdateHandle | null) => void = () => {};
    const check = vi.fn(() => new Promise<UpdateHandle | null>((r) => (release = r)));
    const { c } = setup([check]);
    const p1 = c.check();
    const p2 = c.check();
    expect(c.getState()).toEqual({ kind: "checking" });
    release(null);
    await Promise.all([p1, p2]);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("recovers after the network returns and refreshes the success time", async () => {
    const { c } = setup([async () => Promise.reject(new Error("network down")), async () => null]);
    await c.check();
    expect(c.getState().kind).toBe("failed");
    expect(c.lastSuccess()).toBeNull();
    await c.check();
    expect(c.getState()).toEqual({ kind: "latest" });
    expect(c.lastSuccess()).not.toBeNull();
  });

  it("classifies errors", () => {
    expect(classifyUpdateError("minisign signature mismatch")).toBe("signature");
    expect(classifyUpdateError("dns error")).toBe("network");
    expect(classifyUpdateError("error sending request for url (https://example.invalid/releases/latest.json)")).toBe("network");
    expect(classifyUpdateError("boom")).toBe("other");
  });
});
