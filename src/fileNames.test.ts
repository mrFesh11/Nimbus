import { describe, expect, it } from "vitest";
import { copyName } from "./fileNames";

describe("copyName", () => {
  it("adds a counter before the extension", () => {
    expect(copyName("report.txt", ["report.txt"])).toBe("report (1).txt");
  });
  it("skips taken counters", () => {
    expect(copyName("report.txt", ["report.txt", "report (1).txt", "report (2).txt"])).toBe("report (3).txt");
  });
  it("handles names without extension and dotfiles", () => {
    expect(copyName("data", ["data"])).toBe("data (1)");
    expect(copyName(".bashrc", [".bashrc"])).toBe(".bashrc (1)");
    expect(copyName("a.tar.gz", [])).toBe("a.tar (1).gz");
  });
});

import { findEntry, replaceAllowed } from "./fileNames";
import type { FileEntry } from "./types";

const fe = (name: string, ftype: string): FileEntry => ({ name, ftype, size: 0, mtime: 0, owner: "", perms: "" }) as FileEntry;

describe("case folding and replace rules", () => {
  it("matches names case-insensitively only when asked", () => {
    const list = [fe("Report.TXT", "file")];
    expect(findEntry(list, "report.txt", false)).toBeUndefined();
    expect(findEntry(list, "report.txt", true)?.name).toBe("Report.TXT");
  });
  it("picks a copy name that is free in the folded space", () => {
    expect(copyName("a.txt", ["a.txt", "A (1).txt"], true)).toBe("a (2).txt");
    expect(copyName("a.txt", ["a.txt", "A (1).txt"], false)).toBe("a (1).txt");
  });
  it("forbids replacing a folder with a file and a file with a folder", () => {
    expect(replaceAllowed(fe("x", "dir"), false)).toBe(false);
    expect(replaceAllowed(fe("x", "dir"), null)).toBe(false);
    expect(replaceAllowed(fe("x", "dir"), true)).toBe(true);
    expect(replaceAllowed(fe("x", "file"), true)).toBe(false);
    expect(replaceAllowed(fe("x", "file"), false)).toBe(true);
  });
});
