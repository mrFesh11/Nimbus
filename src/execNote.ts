import type { ExecNote, ExecOut } from "./types";

export const NOTE_TEXT: Record<ExecNote, string> = {
  timeout: "Nimbus перестал ждать. Команда продолжает работать на сервере, пока открыто подключение",
  lost: "Соединение прервано. Результат команды неизвестен",
  wrong_sudo: "sudo снова запросил пароль — вероятно, неверный пароль",
  needs_input: "Команда ждёт ввода пароля (su/doas/sudo -p не поддерживаются)",
};

export const isIncomplete = (o: ExecOut): boolean => o.outcome !== "exited";

export const exitLabel = (t: (s: string) => string, code: number | null): string =>
  code === null ? t("код неизвестен") : `${t("код")} ${code}`;
