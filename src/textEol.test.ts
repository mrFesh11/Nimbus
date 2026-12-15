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
