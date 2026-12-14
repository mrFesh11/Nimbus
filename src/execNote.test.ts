import { describe, expect, it } from "vitest";
import { NOTE_TEXT, exitLabel, isIncomplete } from "./execNote";
import { RU_EN } from "./i18n";

describe("execNote", () => {
  it("flags non-exited outcomes as incomplete", () => {
    expect(isIncomplete({ code: 0, outcome: "exited", ms: 1, out: "" })).toBe(false);
    expect(isIncomplete({ code: null, outcome: "timeout", ms: 1, out: "" })).toBe(true);
    expect(isIncomplete({ code: null, outcome: "lost", ms: 1, out: "" })).toBe(true);
  });

  it("never prints null as a code", () => {
    const t = (s: string) => s;
    expect(exitLabel(t, null)).toBe("код неизвестен");
    expect(exitLabel(t, 3)).toBe("код 3");
  });

  it("has an English text for every note", () => {
    Object.values(NOTE_TEXT).forEach((ru) => expect(RU_EN[ru]).toBeTruthy());
    expect(RU_EN["Результат неполный"]).toBeTruthy();
  });
});
