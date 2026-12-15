import { describe, expect, it } from "vitest";
import { detectEol, toDisk, toDisplay } from "./textEol";

describe("textEol", () => {
  it("keeps the dominant line ending", () => {
    expect(detectEol("a\r\nb\r\n")).toBe("\r\n");
    expect(detectEol("a\nb\n")).toBe("\n");
    expect(detectEol("a\r\nb\nc\n")).toBe("\n");
    expect(detectEol("")).toBe("\n");
  });

  it("round-trips CRLF", () => {
    expect(toDisk(toDisplay("a\r\nb\r\n"), "\r\n")).toBe("a\r\nb\r\n");
    expect(toDisk("a\nb", "\n")).toBe("a\nb");
  });
});

import { hasMixedEol } from "./textEol";

describe("hasMixedEol", () => {
  it("sees both endings and nothing else", () => {
    expect(hasMixedEol("a\r\nb\nc")).toBe(true);
    expect(hasMixedEol("a\r\nb\r\n")).toBe(false);
    expect(hasMixedEol("a\nb\n")).toBe(false);
    expect(hasMixedEol("abc")).toBe(false);
  });
});
