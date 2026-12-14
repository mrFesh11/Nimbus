import type { ExecNote, ExecOut } from "./types";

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
  INPLACE_UNAVAILABLE: "Не удалось заменить файл на месте: на сервере недоступна оболочка",
  INPLACE_PARTIAL: "Замена файла не завершилась, файл мог быть записан частично",
  CONN_CHANGED: "Параметры подключения изменились",
};

export function errText(e: unknown): string {
  const s = String(e);
  const known = /(DIR_EXISTS|INPLACE_UNAVAILABLE|INPLACE_PARTIAL|CONN_CHANGED)/.exec(s);
  if (known) return CODE_TEXT[known[1]];
  const m = /NOTE\t([a-z_]+)/.exec(s);
  const code = m?.[1] as ExecNote | undefined;
  return code && code in NOTE_TEXT ? NOTE_TEXT[code] : s;
}

export function withNote(t: (s: string) => string, res: ExecOut, empty: string): string {
  const body = res.out || empty;
  return isIncomplete(res) && res.note ? `${body}\n\n⚠ ${t("Результат неполный")}: ${t(NOTE_TEXT[res.note])}` : body;
}

