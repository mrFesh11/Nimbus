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
