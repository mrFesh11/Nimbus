import type { DirResult, ExecNote, ExecOut, WriteInfo } from "./types";

export const NOTE_TEXT: Record<ExecNote, string> = {
  timeout: "Nimbus перестал ждать. Команда продолжает работать на сервере, пока открыто подключение",
  lost: "Соединение прервано. Результат команды неизвестен",
  wrong_sudo: "sudo снова запросил пароль — вероятно, неверный пароль",
  needs_input: "Команда ждёт ввода пароля (su/doas/sudo -p не поддерживаются)",
  poll_timeout: "Сервер не ответил за 25 с",
};

export const isIncomplete = (o: ExecOut): boolean => o.outcome !== "exited";

export const exitLabel = (t: (s: string) => string, code: number | null): string =>
  code === null ? t("код неизвестен") : `${t("код")} ${code}`;

const CODE_TEXT: Record<string, string> = {
  DIR_EXISTS: "В папке уже есть каталог с таким именем",
  CONN_CHANGED: "Параметры подключения изменились",
  CONFLICT: "Файл изменился: имя уже занято",
  NEED_DIRECT: "Нельзя создать временный файл",
  PATH_INVALID: "Недопустимый путь или имя",
  INSIDE_SELF: "Нельзя поместить папку внутрь самой себя",
  EXDEV: "Перенос между разными дисками недоступен: скопируйте и удалите исходник",
  NOT_FOUND: "Объект не найден",
  TOO_MANY: "Слишком много объектов (больше 10 000)",
  TOO_DEEP: "Слишком глубокая вложенность (больше 256 уровней)",
  CANCELLED: "Операция остановлена",
  OP_BUSY: "Операция с таким номером уже выполняется",
  CHANGED: "Объект изменился: тип не совпал с ожидаемым",
  NOT_EMPTY: "В папке появилось содержимое: она не удалена",
  DENIED: "Нет прав",
  FAILED: "Операция не выполнена",
  UNKNOWN: "Связь прервалась, результат неизвестен",
  SAME_FILE: "Источник и цель — один и тот же файл",
  NAME_NOT_UTF8: "Имя не в UTF-8: объект пропущен, ничего не удалено",
  TRASH_UNAVAILABLE: "Корзина недоступна",
  DELETED_PERMANENTLY: "Windows удалила безвозвратно (не поместилось в корзину)",
  TRASH_UNKNOWN: "Неизвестно, попал ли объект в корзину",
};

const PATH_REASON: Record<string, string> = {
  backslash: "обратная косая черта в имени на сервере недопустима",
  chars: "в имени есть символы, запрещённые в Windows",
  trailing: "имя не может заканчиваться точкой или пробелом",
  reserved: "это зарезервированное имя Windows",
};

const DETAILED = ["DENIED", "FAILED", "UNKNOWN", "TRASH_UNAVAILABLE"];

function codeText(code: string, a: string, b: string, tr: (s: string) => string): string {
  if (code === "INPLACE_OPEN") return `${tr("Не удалось открыть файл для записи")}: ${a}; ${tr("файл не изменён")}`;
  if (code === "INPLACE_PARTIAL") return `${tr("Файл записан частично. Полная новая версия сохранена")}: ${a}${b ? ` (${b})` : ""}`;
  if (code === "INPLACE_UNKNOWN") return `${tr("Связь прервалась; файл мог быть изменён. Полная новая версия")}: ${a}`;
  if (code === "PUBLISH_FAILED") {
    const mark = [" TARGET_CHANGED", " TARGET_PARTIAL"].find((m) => b.endsWith(m));
    const reason = mark
      ? `${b.slice(0, -mark.length)}; ${tr(mark === " TARGET_CHANGED" ? "цель изменена другой программой, не удалена" : "частично записанный файл остался под целевым именем")}`
      : b;
    return `${tr("Не удалось сохранить файл")}: ${reason}. ${tr("Полная копия сохранена")}: ${a}`;
  }
  if (code === "DIRECT_PARTIAL") return tr("Файл записан частично, временной копии нет");
  if (code === "PATH_INVALID" && PATH_REASON[a]) return `${tr(CODE_TEXT[code])}: ${tr(PATH_REASON[a])}`;
  if (DETAILED.includes(code)) return a ? `${tr(CODE_TEXT[code])}: ${a}` : tr(CODE_TEXT[code]);
  return tr(CODE_TEXT[code]);
}

function folderCtx(ctx: string, tr: (s: string) => string): string {
  const m = /\((уже записано файлов): (\d+), (из них без временного файла): (\d+)\)/.exec(ctx);
  return m ? `(${tr(m[1])}: ${m[2]}, ${tr(m[3])}: ${m[4]})` : ctx;
}

export function errText(e: unknown, tr: (s: string) => string = (s) => s): string {
  const s = String(e);
  const known = /^(DIR_EXISTS|INPLACE_OPEN|INPLACE_UNKNOWN|INPLACE_PARTIAL|DIRECT_PARTIAL|PUBLISH_FAILED|CONN_CHANGED|CONFLICT|NEED_DIRECT|PATH_INVALID|INSIDE_SELF|EXDEV|NOT_FOUND|TOO_MANY|TOO_DEEP|CANCELLED|OP_BUSY|CHANGED|DENIED|FAILED|UNKNOWN|SAME_FILE|NAME_NOT_UTF8|TRASH_UNAVAILABLE|DELETED_PERMANENTLY|TRASH_UNKNOWN)(?:[\t ](.*))?$/s.exec(s);
  if (known) {
    const fields = (known[2] ?? "").split("\t");
    const last = fields[fields.length - 1];
    const ctx = last.startsWith("(уже записано") ? fields.pop()! : "";
    const [a = "", ...rest] = fields;
    const text = codeText(known[1], a, rest.join(" "), tr);
    return ctx ? `${text} ${folderCtx(ctx, tr)}` : text;
  }
  const m = /NOTE\t([a-z_]+)/.exec(s);
  const code = m?.[1] as ExecNote | undefined;
  return code && code in NOTE_TEXT ? NOTE_TEXT[code] : tr(s);
}

export function withNote(t: (s: string) => string, res: ExecOut, empty: string): string {
  const body = res.out || empty;
  return isIncomplete(res) && res.note ? `${body}\n\n⚠ ${t("Результат неполный")}: ${t(NOTE_TEXT[res.note])}` : body;
}


export function writeSuffix(info: WriteInfo, tr: (s: string) => string): string {
  return info.direct ? ` (${tr("записано без временного файла")})` : "";
}

export function writeWarning(info: WriteInfo, tr: (s: string) => string): string | null {
  return info.warning ? `${tr("Временный файл не удалён")}: ${info.warning}` : null;
}

export function dirSummary(r: DirResult, tr: (s: string) => string): string {
  const parts = [`${r.count}`];
  if (r.direct) parts.push(`${r.direct} ${tr("файлов записано без временного файла")}`);
  if (r.warnings.length) parts.push(`${tr("Временный файл не удалён")}: ${r.warnings.join(", ")}`);
  return parts.join("; ");
}
