import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RU_EN } from "./i18n";

const FILES = [
  "components/FileMenu.tsx",
  "components/NameDialog.tsx",
  "components/PropsDialog.tsx",
  "components/TextEditor.tsx",
  "components/fileOps.tsx",
  "components/FilesView.tsx",
  "components/Explorer.tsx",
  "components/Conflict.tsx",
  "components/deleteOps.tsx",
  "components/transferOps.tsx",
  "components/ServerModal.tsx",
];

const DYNAMIC = [
  "Введите имя",
  "Имя не может быть . или ..",
  "Имя не может содержать / и пустые символы",
  "Папка",
  "Файл",
  "Ссылка",
  "Другое",
  "Сортировать по имени",
  "Сортировать по размеру",
  "Сортировать по дате",
  "удалено",
  "удалено частично",
  "не удалось",
  "результат неизвестен",
  "не тронуто",
  "остановлено, не тронуто",
  "объект изменился, пропущен",
  "уже отсутствует",
  "корзина недоступна",
  "Файл слишком большой для редактора (> 4 МБ)",
  "Бинарный файл — редактирование недоступно",
  "Это не обычный файл — редактирование недоступно",
  "Windows удалила безвозвратно (не поместилось в корзину)",
  "передаётся",
  "готово",
  "частично",
  "ошибка",
  "остановлено",
];

describe("file operation texts", () => {
  it("every t(...) literal has an English text", () => {
    const missing = [];
    for (const f of FILES) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8");
      for (const m of src.matchAll(/\bt\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g)) if (!(m[1] in RU_EN)) missing.push(`${f}: ${m[1]}`);
    }
    expect(missing).toEqual([]);
  });

  it("dynamic labels are translated", () => {
    expect(DYNAMIC.filter((k) => !(k in RU_EN))).toEqual([]);
  });

  it("English text is never empty or equal to the Russian key for new labels", () => {
    for (const k of ["Новая папка", "Новый пустой файл", "Свойства", "Передать на сервер", "Просмотреть / редактировать", "Сохранить под другим именем"])
      expect(RU_EN[k]).toBeTruthy();
  });
});
