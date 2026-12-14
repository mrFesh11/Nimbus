import { describe, expect, it } from "vitest";
import { NOTE_TEXT, errText, exitLabel, isIncomplete } from "./execNote";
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
    expect(NOTE_TEXT.poll_timeout).toBe("Сервер не ответил за 25 с");
  });
});

describe("errText and withNote", () => {
  it("maps a NOTE error code to its text and leaves other errors alone", async () => {
    const { errText, withNote } = await import("./execNote");
    expect(errText("NOTE\ttimeout")).toBe(NOTE_TEXT.timeout);
    expect(errText(new Error("NOTE\tlost"))).toBe(NOTE_TEXT.lost);
    expect(errText("connect failed")).toBe("connect failed");
    const t = (s: string) => s;
    expect(withNote(t, { code: null, outcome: "timeout", note: "timeout", ms: 1, out: "x" }, "-")).toContain(NOTE_TEXT.timeout);
    expect(withNote(t, { code: 0, outcome: "exited", ms: 1, out: "" }, "(empty)")).toBe("(empty)");
  });
});

describe("transfer error codes", () => {
  it("renders known codes as text", () => {
    expect(errText("DIR_EXISTS")).toBe("В папке уже есть каталог с таким именем");
    expect(errText("CONN_CHANGED")).toBe("Параметры подключения изменились");
    expect(errText("INPLACE_PARTIAL\t/r/.a.part\tboom")).toContain("/r/.a.part");
  });
});

describe("errText anchoring", () => {
  it("recognises codes only at the start", () => {
    expect(errText("failed: DIR_EXISTS in message")).toBe("failed: DIR_EXISTS in message");
    expect(errText("INPLACE_OPEN\tdenied")).toContain("denied");
    expect(errText("INPLACE_OPEN\tdenied")).toContain("файл не изменён");
  });
});

describe("new write codes", () => {
  it("renders unknown and direct-partial codes", () => {
    expect(errText("INPLACE_UNKNOWN\t/r/.a.part\tlost")).toContain("/r/.a.part");
    expect(errText("DIRECT_PARTIAL\tboom")).toContain("временной копии нет");
  });
});
