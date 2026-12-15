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

describe("file operation codes", () => {
  const codes = ["PATH_INVALID", "INSIDE_SELF", "EXDEV", "NOT_FOUND", "TOO_MANY", "TOO_DEEP", "CANCELLED", "OP_BUSY", "CHANGED", "DENIED", "FAILED", "UNKNOWN"];

  it("renders every code in Russian and English", () => {
    for (const c of codes) {
      const ru = errText(c);
      expect(ru).not.toBe(c);
      expect(errText(c, (s) => RU_EN[s] ?? s)).not.toBe(ru);
    }
  });

  it("keeps the detail of permission and failure codes", () => {
    expect(errText("DENIED\t/srv/a: permission denied")).toBe("Нет прав: /srv/a: permission denied");
    expect(errText("CANCELLED\t(уже записано файлов: 2, из них без временного файла: 0)")).toBe("Операция остановлена (уже записано файлов: 2, из них без временного файла: 0)");
  });
});

describe("review codes", () => {
  it("explains why a name was refused and the new codes", () => {
    const en = (s: string) => RU_EN[s] ?? s;
    expect(errText("PATH_INVALID\tbackslash")).toContain("обратная косая черта");
    expect(errText("PATH_INVALID\treserved", en)).toBe("Invalid path or name: this is a reserved Windows name");
    expect(errText("PATH_INVALID")).toBe("Недопустимый путь или имя");
    expect(errText("TRASH_UNAVAILABLE\tdisk is removable")).toBe("Корзина недоступна: disk is removable");
    expect(errText("TRASH_UNAVAILABLE\tdisk is removable", en)).toBe("Trash is unavailable: disk is removable");
    for (const c of ["SAME_FILE", "NAME_NOT_UTF8", "TRASH_UNAVAILABLE", "DELETED_PERMANENTLY", "TRASH_UNKNOWN"]) {
      expect(errText(c)).not.toBe(c);
      expect(errText(c, en)).not.toBe(errText(c));
    }
  });
});
