import type { ExecNote, ExecOut, WriteInfo } from "./types";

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
};

function codeText(code: string, a: string, b: string, tr: (s: string) => string): string {
  if (code === "INPLACE_OPEN") return `${tr("Не удалось открыть файл для записи")}: ${a}; ${tr("файл не изменён")}`;
  if (code === "INPLACE_PARTIAL") return `${tr("Файл записан частично. Полная новая версия сохранена")}: ${a}${b ? ` (${b})` : ""}`;
  return tr(CODE_TEXT[code]);
}

export function errText(e: unknown, tr: (s: string) => string = (s) => s): string {
  const s = String(e);
  const known = /^(DIR_EXISTS|INPLACE_OPEN|INPLACE_PARTIAL|CONN_CHANGED)(?:\t([^\t]*))?(?:\t(.*))?$/s.exec(s);
  if (known) return codeText(known[1], known[2] ?? "", known[3] ?? "", tr);
  const m = /NOTE\t([a-z_]+)/.exec(s);
  const code = m?.[1] as ExecNote | undefined;
  return code && code in NOTE_TEXT ? NOTE_TEXT[code] : s;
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
