import { describe, expect, it } from "vitest";
import { errCode, writeLoop } from "./transfer";
import { errText } from "../execNote";

describe("transfer codes", () => {
  it("recognises codes followed by a tab, a space or the end", () => {
    expect(errCode("CONFLICT")).toBe("CONFLICT");
    expect(errCode("CONFLICT\t(уже записано файлов: 2)")).toBe("CONFLICT");
    expect(errCode("NEED_DIRECT (x)")).toBe("NEED_DIRECT");
    expect(errCode("CONFLICTS")).toBeNull();
    expect(errCode("x CONFLICT")).toBeNull();
  });

  it("renders them with folder context", () => {
    expect(errText("CONFLICT\t(уже записано файлов: 2, из них без временного файла: 1)")).toBe("Файл изменился: имя уже занято (уже записано файлов: 2, из них без временного файла: 1)");
    expect(errText("DIR_EXISTS\t(уже записано файлов: 1, из них без временного файла: 0)")).toContain("файлов: 1");
    expect(errText("PUBLISH_FAILED\t/d/.a.part\tno space\t(уже записано файлов: 3, из них без временного файла: 0)")).toMatch(/Не удалось сохранить файл: no space\. Полная копия сохранена: \/d\/.a.part .*файлов: 3/);
    expect(errText("NEED_DIRECT")).toBe("Нельзя создать временный файл");
  });

  it("translates the changed-target marker", () => {
    const en = (s: string) => (s === "цель изменена другой программой, не удалена" ? "TARGET-EN" : s);
    expect(errText("PUBLISH_FAILED\t/d/.a.part\tno space\tTARGET_CHANGED", en)).toBe("Не удалось сохранить файл: no space; TARGET-EN. Полная копия сохранена: /d/.a.part");
  });

  it("translates the partial-target marker", () => {
    const en = (s: string) => (s === "частично записанный файл остался под целевым именем" ? "PARTIAL-EN" : s);
    expect(errText("PUBLISH_FAILED\t/d/.a.part\tno space\tTARGET_PARTIAL", en)).toBe("Не удалось сохранить файл: no space; PARTIAL-EN. Полная копия сохранена: /d/.a.part");
  });

  it("gives up after repeated conflicts with a readable text", async () => {
    let err: unknown = null;
    try {
      await writeLoop({
        fresh: async () => [],
        pick: async (_e) => ({ name: "a", replace: false }),
        claim: () => true,
        release: () => {},
        confirmDirect: async () => true,
        alive: () => true,
        run: async () => {
          throw "CONFLICT";
        },
      });
    } catch (e) {
      err = e;
    }
    expect(errText(err)).toBe("Файл изменился: имя уже занято");
  });
});
