import { describe, expect, it } from "vitest";
import { BusyPaths } from "./busyPaths";

describe("BusyPaths", () => {
  it("rejects the same path twice and frees it on release", () => {
    const b = new BusyPaths(false);
    expect(b.claim("remote", "s1", "/a/b")).toBe(true);
    expect(b.claim("remote", "s1", "/a/b")).toBe(false);
    b.release("remote", "s1", "/a/b");
    expect(b.claim("remote", "s1", "/a/b")).toBe(true);
  });

  it("conflicts by prefix in both directions", () => {
    const b = new BusyPaths(false);
    expect(b.claim("remote", "s1", "/a/b")).toBe(true);
    expect(b.claim("remote", "s1", "/a")).toBe(false);
    expect(b.claim("remote", "s1", "/a/b/c")).toBe(false);
    expect(b.claim("remote", "s1", "/a/bc")).toBe(true);
    expect(b.claim("remote", "s1", "/")).toBe(false);
  });

  it("separates sides and servers", () => {
    const b = new BusyPaths(false);
    expect(b.claim("remote", "s1", "/a")).toBe(true);
    expect(b.claim("remote", "s2", "/a")).toBe(true);
    expect(b.claim("local", "s1", "/a")).toBe(true);
    expect(b.size).toBe(3);
  });

  it("local case folding follows the platform", () => {
    const ci = new BusyPaths(true);
    expect(ci.claim("local", "s", "C:\\Data\\File.txt")).toBe(true);
    expect(ci.claim("local", "s", "c:\\data\\file.TXT")).toBe(false);
    const cs = new BusyPaths(false);
    expect(cs.claim("local", "s", "/a/File")).toBe(true);
    expect(cs.claim("local", "s", "/a/file")).toBe(true);
    const remote = new BusyPaths(true);
    expect(remote.claim("remote", "s", "/A")).toBe(true);
    expect(remote.claim("remote", "s", "/a")).toBe(true);
  });

  it("windows prefixes", () => {
    const b = new BusyPaths(true);
    expect(b.claim("local", "s", "C:\\Users\\Roman")).toBe(true);
    expect(b.claim("local", "s", "C:\\Users\\Roman\\x.txt")).toBe(false);
    expect(b.claim("local", "s", "C:\\Users\\Romanov")).toBe(true);
  });
});

describe("BusyPaths separators", () => {
  it("backslash is a regular character on POSIX and remote paths", () => {
    const b = new BusyPaths(false);
    expect(b.claim("remote", "s", "/a/b")).toBe(true);
    expect(b.claim("remote", "s", "/a/b\\c")).toBe(true);
    expect(b.claim("local", "s", "/home/x")).toBe(true);
    expect(b.claim("local", "s", "/home/x\\y")).toBe(true);
    expect(b.claim("local", "s", "/home/x/y")).toBe(false);
  });
});
