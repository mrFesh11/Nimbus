import { useEffect, useRef, useState } from "react";
import type { ServerCfg } from "../types";
import { fmtBytes } from "../metrics";
import { agentStatus, installAgent, metaOf, restoreCron, syncNow, uninstallAgent, updateAgent } from "../agent/api";
import { AGENT_DIR_SHOWN, AGENT_VERSION, DAY_FILE_LIMIT, ODD, RETENTION_DAYS, skippedLines, toCursor, type AgentStatus } from "../agent/protocol";
import type { AgentMeta } from "../agent/store";
import type { SyncResult } from "../agent/sync";

type Tr = (ru: string, en: string) => string;

const ERRORS: Record<string, [string, string]> = {
  home: ["у пользователя нет домашнего каталога", "the user has no home directory"],
  "home-chars": ["путь домашнего каталога содержит символы, небезопасные для cron", "the home path has characters unsafe for cron"],
  "not-linux": ["агент работает только на Linux", "the agent runs on Linux only"],
  "no-proc": ["нет доступа к /proc", "/proc is not readable"],
  "no-crontab": ["на сервере нет crontab", "crontab is not available on the server"],
  symlink: ["в путях агента есть символические ссылки — ничего не менялось", "the agent paths contain symlinks — nothing was changed"],
  "foreign-dir": ["каталог агента занят чужими файлами — ничего не менялось", "the agent directory holds foreign files — nothing was changed"],
  "cron-read": ["не удалось прочитать crontab — ничего не менялось", "could not read crontab — nothing was changed"],
  "cron-modified": ["строка агента в crontab изменена вручную — проверьте её сами", "the agent crontab line was edited by hand — check it yourself"],
  "cron-changed": ["crontab изменился во время операции — повторите", "crontab changed during the operation — try again"],
  "cron-verify": ["проверка нового crontab не прошла — ничего не записано", "the new crontab failed verification — nothing was written"],
  "cron-write": ["не удалось записать crontab", "could not write crontab"],
  "cron-check": ["crontab после записи не совпал с ожидаемым", "crontab did not match after writing"],
  mkdir: ["не удалось создать каталог агента", "could not create the agent directory"],
  write: ["не удалось записать файлы агента", "could not write the agent files"],
  tmp: ["не удалось создать временный каталог", "could not create a temporary directory"],
  probe: ["агент записан, но пробный замер не прочитан — удалите его или проверьте cron", "the agent was written but the test sample was not read — remove it or check cron"],
  left: ["задание снято, но в каталоге агента остались чужие файлы — они не тронуты", "the job was removed, but foreign files remain in the agent directory — left untouched"],
  "backup": ["Удаление остановлено. Не удалось догрузить историю. Проверьте соединение и повторите.", "Removal stopped. History sync was incomplete. Check your connection and retry."],
  partial: ["collect.sh уже заменён, но VERSION не записан — повторите обновление", "collect.sh was replaced but VERSION was not written — run the update again"],
  "not-installed": ["агент на сервере не найден — обновлять нечего", "no agent on the server — nothing to update"],
  newer: ["на сервере сборщик новее этой версии Nimbus — обновите приложение", "the server has a newer collector than this Nimbus — update the app"],
  "no-data": ["нет каталога data агента — переустановите агента", "the agent data directory is missing — reinstall the agent"],
  read: ["файл истории на сервере не читается — данные не удалены", "a history file on the server is unreadable — nothing was deleted"],
  unsynced: ["на сервере остались не догруженные замеры — данные не удалены, повторите", "the server still has samples that were not loaded — nothing was deleted, try again"],
  busy: ["каталог агента занят другой операцией или сборщиком — повторите через несколько минут", "the agent directory is busy with another operation or the collector — retry in a few minutes"],
  "old-version": ["установлен старый сборщик — установка его не заменяет; обновите сборщик отдельно", "an old collector is installed — install does not replace it; update the collector separately"],
  "no-collector": ["collect.sh отсутствует или не исполняемый — задание cron не добавлено. Для старого сборщика нажмите «Обновить сборщик…», иначе удалите и установите агента заново", "collect.sh is missing or not executable — the cron job was not added. For an old collector use “Update the collector…”, otherwise remove and install the agent again"],
  "no-answer": ["сервер не ответил ожидаемым образом", "the server did not answer as expected"],
  "bad-answer": ["сервер не ответил ожидаемым образом", "the server did not answer as expected"],
};

const oddText = (code: string, tr: Tr) => {
  const [kind, name] = code.split(" ");
  return kind === "not-dir"
    ? tr(`${name} в каталоге агента — не каталог`, `${name} in the agent directory is not a directory`)
    : tr(`${name} в каталоге агента — не обычный файл`, `${name} in the agent directory is not a regular file`);
};
const errText = (code: string, tr: Tr) => {
  if (ODD.test(code)) return oddText(code, tr) + tr(". Ничего не изменено: уберите его вручную и повторите", ". Nothing was changed: remove it by hand and retry");
  return ERRORS[code] ? tr(...ERRORS[code]) : tr(`ошибка: ${code}`, `error: ${code}`);
};
const failText = (e: unknown, tr: Tr) => (e instanceof Error && ERRORS[e.message] ? errText(e.message, tr) : tr("SSH-команда не выполнилась", "the SSH command failed"));

function ago(sec: number | null, nowMs: number, tr: Tr): string {
  if (sec === null) return tr("замеров нет", "no samples");
  const m = Math.max(0, Math.round((nowMs / 1000 - sec) / 60));
  return m < 1 ? tr("меньше минуты назад", "under a minute ago") : m < 120 ? tr(`${m} мин назад`, `${m} min ago`) : tr(`${Math.round(m / 60)} ч назад`, `${Math.round(m / 60)} h ago`);
}

function syncText(r: SyncResult, tr: Tr): string {
  const bad = r.skipped;
  return (
    tr(`догружено замеров: ${r.added}`, `samples loaded: ${r.added}`) +
    (bad ? tr(`, отброшено некорректных: ${bad}`, `, invalid dropped: ${bad}`) : "") +
    (r.pending.length ? tr(`, недописанная строка в ${r.pending.join(", ")} — дочитаем позже`, `, unfinished line in ${r.pending.join(", ")} — will be read later`) : "") +
    (r.more ? tr(" · осталось ещё — нажмите снова", " · more remain — press again") : "")
  );
}

function Confirm({ title, children, action, busy, onOk, onCancel, tr }: {
  title: string; children: React.ReactNode; action: string; busy: boolean; onOk: () => void; onCancel: () => void; tr: Tr;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!busy) cancel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy]);
  return (
    <div className="overlay" style={{ zIndex: 110 }} onClick={() => !busy && onCancel()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} style={{ width: 520, maxWidth: "95vw", maxHeight: "92vh", overflowY: "auto" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span style={{ fontWeight: 600 }}>{title}</span>
          <span style={{ flex: 1 }} />
          <button type="button" className="modal-x" style={{ background: "none", border: 0 }} aria-label={tr("Закрыть", "Close")} onClick={() => !busy && onCancel()}>×</button>
        </div>
        <div style={{ padding: 18, fontSize: 12.5, lineHeight: 1.55, display: "flex", flexDirection: "column", gap: 8 }}>{children}</div>
        <div className="modal-foot">
          <span style={{ flex: 1 }} />
          <button type="button" ref={cancel} className="btn-text" style={{ background: "none", border: 0 }} disabled={busy} onClick={onCancel}>{tr("Отмена", "Cancel")}</button>
          <button type="button" className={"btn-accent" + (busy ? " disabled" : "")} style={{ border: 0 }} disabled={busy} onClick={onOk}>
            {busy ? "…" : action}
          </button>
        </div>
      </div>
    </div>
  );
}

export function AgentPanel({ server, online, tr }: { server: ServerCfg; online: boolean; tr: Tr }) {
  const [meta, setMeta] = useState<AgentMeta | null>(null);
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [busy, setBusy] = useState<null | "status" | "install" | "remove" | "sync" | "update" | "restore">(null);
  const [ask, setAsk] = useState<null | "install" | "remove" | "pending" | "update">(null);
  const [pending, setPending] = useState<string[]>([]);
  const [msg, setMsg] = useState<{ bad: boolean; text: string } | null>(null);
  const [now, setNow] = useState(Date.now);
  const gen = useRef(0);
  const ident = `${server.id}|${server.host}|${server.port}|${server.user}`;

  const reloadMeta = () => {
    const g = gen.current;
    if (typeof indexedDB === "undefined") return;
    metaOf(server).then((m) => g === gen.current && setMeta(m), () => g === gen.current && setMeta(null));
  };

  useEffect(() => {
    gen.current++;
    setStatus(null);
    setMsg(null);
    setAsk(null);
    setBusy(null);
    reloadMeta();
  }, [ident]);

  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(iv);
  }, []);

  const step = async <T,>(kind: NonNullable<typeof busy>, work: () => Promise<T>, done: (r: T) => void) => {
    const g = gen.current;
    setBusy(kind);
    setMsg(null);
    try {
      const r = await work();
      if (g === gen.current) done(r);
    } catch (e) {
      if (g === gen.current) setMsg({ bad: true, text: failText(e, tr) });
    } finally {
      if (g === gen.current) {
        setBusy(null);
        reloadMeta();
      }
    }
  };

  const check = () => step("status", () => agentStatus(server), setStatus);
  const sync = () =>
    step("sync", () => syncNow(server), (r) => {
      setMsg({ bad: false, text: syncText(r, tr) });
    });
  const install = () =>
    step("install", () => installAgent(server), (r) => {
      setAsk(null);
      setMsg(r.ok ? { bad: false, text: tr("агент установлен, пробный замер прочитан", "agent installed, test sample read") } : { bad: true, text: errText(r.error, tr) });
      void agentStatus(server).then((s) => setStatus(s), () => {});
      if (r.ok) void syncNow(server).catch(() => {});
    });
  const remove = (skipPending = false) =>
    step(
      "remove",
      async () => {
        const full = async () => {
          const r = await syncNow(server).catch(() => null);
          if (!r || r.more) {
            setAsk(null);
            throw new Error("backup");
          }
          return r;
        };
        let synced = await full();
        let res = await uninstallAgent(server, synced.cursor, skipPending);
        for (let i = 0; i < 2 && !res.ok && res.error === "unsynced"; i++) {
          synced = await full();
          res = await uninstallAgent(server, synced.cursor, skipPending);
        }
        return { synced, res };
      },
      ({ synced, res }) => {
        setAsk(!res.ok && res.error === "unsynced" && synced.pending.length > 0 && !skipPending ? "pending" : null);
        setPending(synced.pending);
        const cronNote = res.detail.includes("cron unavailable") ? tr(" · crontab на сервере нет, задание не проверялось", " · no crontab on the server, the job was not checked") : "";
        const pre = syncText(synced, tr) + " · ";
        const kept = res.detail.includes("cron removed")
          ? tr(" · задание cron снято", " · the cron job was removed")
          : !res.ok && (res.error === "cron-check" || res.error === "cron-write")
            ? tr(" · состояние crontab неизвестно — нажмите «Проверить»", " · the crontab state is unknown — press Check")
            : tr(" · задание cron не тронуто, сбор продолжается", " · the cron job is untouched, collection continues");
        setMsg(res.ok ? { bad: false, text: pre + tr("агент удалён", "agent removed") + cronNote } : { bad: true, text: pre + errText(res.error, tr) + kept });
        void agentStatus(server).then((s) => setStatus(s), () => setStatus(null));
      }
    );
  const update = () =>
    step("update", () => updateAgent(server), (r) => {
      setAsk(null);
      setMsg(r.ok ? { bad: false, text: tr(`сборщик обновлён до v${AGENT_VERSION}, история и crontab не тронуты`, `collector updated to v${AGENT_VERSION}, history and crontab untouched`) } : { bad: true, text: errText(r.error, tr) + (r.error === "partial" || ODD.test(r.error) ? "" : tr(" · сборщик не изменён", " · the collector was not changed")) });
      void agentStatus(server).then((s) => setStatus(s), () => {});
    });
  const restore = () =>
    step("restore", () => restoreCron(server), (r) => {
      setMsg(r.ok ? { bad: false, text: tr("задание cron восстановлено, сборщик, история и ID не тронуты", "the cron job is restored, the collector, history and ID untouched") } : { bad: true, text: r.error === "not-installed" ? tr("агент на сервере не найден — восстанавливать нечего", "no agent on the server — nothing to restore") : errText(r.error, tr) });
      void agentStatus(server).then((s) => setStatus(s), () => {});
      if (r.ok) void syncNow(server).catch(() => {});
    });

  const skipped = (() => {
    try {
      return meta ? skippedLines(toCursor(meta.cursor)) : 0;
    } catch {
      return 0;
    }
  })();
  const installed = status ? status.installed : meta?.installed ?? false;
  const warn: string[] = [];
  if (status) {
    if (!status.supported) warn.push(tr("сервер не Linux или нет /proc — агент недоступен", "not Linux or no /proc — the agent is unavailable"));
    if (status.links) warn.push(tr("в путях агента есть символические ссылки", "the agent paths contain symlinks"));
    if (status.installed && status.cron === "absent") warn.push(tr("файлы есть, но задания в crontab нет — замеры не идут", "files exist but there is no crontab job — no samples are taken"));
    if (status.cron === "modified") warn.push(tr("строка агента в crontab изменена вручную", "the agent crontab line was edited by hand"));
    if (status.cron === "unreadable") warn.push(tr("crontab не читается", "crontab is not readable"));
    if (status.installed && status.crond === "notfound") warn.push(tr("процесс cron не найден — замеры могут не идти", "no cron process found — samples may not be taken"));
    if (status.installed && status.version !== null && status.version < AGENT_VERSION)
      warn.push(tr(`установлен старый сборщик v${status.version}: его плановая очистка ищет файлы и во вложенных папках data и может удалить посторонние .tsv старше ${RETENTION_DAYS} дня; запись после оборванной строки теряет следующий замер. Обновите сборщик.`, `an old collector v${status.version} is installed: its cleanup also searches nested folders in data and may delete foreign .tsv files older than ${RETENTION_DAYS} days; a write after a cut line loses the next sample. Update the collector.`));
    if (status.odd) warn.push(oddText(status.odd, tr) + tr(" — установка, обновление и восстановление откажут, уберите его вручную", " — install, update and restore will refuse, remove it by hand"));
    if (status.state.kind === "err") warn.push(tr("последняя запись замера не удалась — проверьте место на диске и права", "the last sample could not be written — check disk space and permissions"));
    if (status.state.kind === "full") warn.push(tr("дневной лимит файла достигнут — замеры до конца суток пропущены", "daily file limit reached — samples skipped until the day ends"));
    if (status.installed && status.last !== null && Date.now() / 1000 - status.last > 600) warn.push(tr("последний замер старше 10 минут", "the last sample is older than 10 minutes"));
  }
  const dis = !online || busy !== null;

  return (
    <div className="card" style={{ gap: 8 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span className="card-label" style={{ flex: 1 }}>{tr("Агент Nimbus (необязательно)", "Nimbus Agent (optional)")}</span>
        <span className="mono" style={{ fontSize: 11, color: installed ? "var(--accent)" : "var(--dim)" }}>
          {status ? (installed ? `v${status.version} · ${tr("установлен", "installed")}` : tr("не установлен", "not installed")) : meta?.installed ? tr("установлен (по последней проверке)", "installed (as last checked)") : tr("не проверялся", "not checked")}
        </span>
      </div>
      <div className="card-sub">
        {tr(
          "Замеры раз в минуту по cron пользователя, пока ваш компьютер выключен. Работает с правами SSH-пользователя, без sudo и открытых портов, хранит 31 день. Без агента Nimbus работает как обычно.",
          "One sample per minute from the user's cron while your computer is off. Runs as the SSH user, no sudo, no open ports, keeps 31 days. Nimbus works as usual without it."
        )}
      </div>
      {status && status.installed && (
        <div className="card-sub mono">
          {tr("последний замер", "last sample")}: {ago(status.last, now, tr)} · {tr("файлов", "files")} {status.files} · {fmtBytes(status.bytes)} · cron {status.cron}
        </div>
      )}
      {meta?.lastSync && (
        <div className="card-sub mono">
          {tr("история догружена", "history loaded")}: {ago(Math.floor(meta.lastSync / 1000), now, tr)}
          {meta.lastSample ? ` · ${tr("последний замер в Nimbus", "latest sample in Nimbus")}: ${ago(meta.lastSample, now, tr)}` : ""}
        </div>
      )}
      {warn.map((w) => (
        <div key={w} className="mono" style={{ fontSize: 10.5, color: "var(--yellow)" }}>{w}</div>
      ))}
      {msg && (
        <div role="status" className="mono" style={{ fontSize: 10.5, color: msg.bad ? "var(--red)" : "var(--muted)" }}>{msg.text}</div>
      )}
      {!online && <div className="card-sub">{tr("сервер не в сети — действия с агентом недоступны", "the server is offline — agent actions are unavailable")}</div>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn-ghost" style={{ padding: "6px 11px" }} disabled={dis} aria-disabled={dis} onClick={() => void check()}>
          {busy === "status" ? tr("Проверка…", "Checking…") : tr("Проверить", "Check")}
        </button>
        {installed ? (
          <>
            <button type="button" className="btn-ghost" style={{ padding: "6px 11px" }} disabled={dis} aria-disabled={dis} onClick={() => void sync()}>
              {busy === "sync" ? tr("Догрузка…", "Loading…") : tr("Догрузить историю", "Load history")}
            </button>
            {status?.installed && status.version !== null && status.version < AGENT_VERSION && (
              <button type="button" className="btn-ghost" style={{ padding: "6px 11px" }} disabled={dis} aria-disabled={dis} onClick={() => setAsk("update")}>
                {tr("Обновить сборщик…", "Update the collector…")}
              </button>
            )}
            {status?.installed && status.cron === "absent" && (
              <button type="button" className="btn-ghost" style={{ padding: "6px 11px" }} disabled={dis} aria-disabled={dis} onClick={() => void restore()}>
                {busy === "restore" ? tr("Восстановление…", "Restoring…") : tr("Восстановить задание cron", "Restore the cron job")}
              </button>
            )}
            <button type="button" className="btn-ghost" style={{ padding: "6px 11px" }} disabled={dis} aria-disabled={dis} onClick={() => setAsk("remove")}>
              {tr("Удалить агента…", "Remove agent…")}
            </button>
          </>
        ) : (
          <button type="button" className="btn-ghost" style={{ padding: "6px 11px" }} disabled={dis || (status !== null && !status.supported)} aria-disabled={dis} onClick={() => setAsk("install")}>
            {tr("Установить агента…", "Install agent…")}
          </button>
        )}
      </div>
      {ask === "install" && (
        <Confirm title={tr(`Установить агента на «${server.name}»?`, `Install the agent on “${server.name}”?`)} action={tr("Установить", "Install")} busy={busy === "install"} onOk={() => void install()} onCancel={() => setAsk(null)} tr={tr}>
          <div>{tr(`Будет создан каталог ${AGENT_DIR_SHOWN} пользователя ${server.user}: collect.sh, VERSION, state, .created и data/ДАТА.tsv. Если нет ~/.local или ~/.local/share — они тоже будут созданы и удалены вместе с агентом, если останутся пустыми.`, `The directory ${AGENT_DIR_SHOWN} of user ${server.user} will be created: collect.sh, VERSION, state, .created and data/DATE.tsv. Missing ~/.local or ~/.local/share are created too and removed with the agent if left empty.`)}</div>
          <div>{tr("В crontab этого пользователя добавится одна строка:", "One line is added to this user's crontab:")}</div>
          <div className="mono" style={{ fontSize: 11, background: "var(--border2)", padding: "6px 8px", borderRadius: 6, wordBreak: "break-all" }}>
            {`* * * * * ${AGENT_DIR_SHOWN}/collect.sh >/dev/null 2>&1 # nimbus-agent`}
          </div>
          <div>{tr("Остальные строки crontab не меняются: если crontab не читается, изменился во время установки или уже содержит изменённую строку агента — установка отменяется.", "Other crontab lines are not changed: if crontab cannot be read, changes during install or already has an edited agent line, the install is cancelled.")}</div>
          <div>{tr(`Агент читает /proc и df, работает от имени SSH-пользователя без повышения прав, не открывает порты и не ходит в сеть. Хранит ${RETENTION_DAYS} день, не больше ${Math.round(DAY_FILE_LIMIT / 1000)} КБ в сутки. Nimbus забирает замеры по этому же SSH.`, `The agent reads /proc and df, runs as the SSH user without elevation, opens no ports and makes no network connections. Keeps ${RETENTION_DAYS} days, at most ${Math.round(DAY_FILE_LIMIT / 1000)} KB per day. Nimbus fetches the samples over this same SSH.`)}</div>
          <div>{tr("Успех будет показан только после пробного замера.", "Success is shown only after a test sample is read.")}</div>
        </Confirm>
      )}
      {ask === "remove" && (
        <Confirm title={tr(`Удалить агента с «${server.name}»?`, `Remove the agent from “${server.name}”?`)} action={tr("Удалить", "Remove")} busy={busy === "remove"} onOk={() => void remove()} onCancel={() => setAsk(null)} tr={tr}>
          <div>{tr("Nimbus сначала догрузит историю. Если хоть один файл или страница не прочитаны, удаление остановится и данные на сервере останутся. Затем будут удалены строка агента из crontab, файлы агента и замеры на сервере.", "Nimbus loads the history first. If any file or page is not read, the removal stops and the data on the server stays. Then the agent crontab line, the agent files and the samples on the server are removed.")}</div>
          {skipped > 0 && (
            <div style={{ color: "var(--yellow)" }}>{tr(`На сервере ${skipped} повреждённых строк, их нельзя загрузить. Чтобы сохранить исходник, скопируйте ${AGENT_DIR_SHOWN}/data до удаления.`, `The server has ${skipped} damaged lines that cannot be loaded. To keep the original, copy ${AGENT_DIR_SHOWN}/data before removal.`)}</div>
          )}
          <div>{tr("Пока проверка не пройдёт, задание cron не снимается и сбор продолжается.", "Until the check passes, the cron job stays and collection continues.")}</div>
          <div>{tr("Чужие строки crontab и чужие файлы не трогаются. Если строку агента изменили вручную, удаление остановится. История, уже загруженная в Nimbus, останется.", "Foreign crontab lines and foreign files are not touched. If the agent line was edited by hand, the removal stops. History already in Nimbus stays.")}</div>
        </Confirm>
      )}
      {ask === "pending" && (
        <Confirm title={tr("Удалить, пропустив недописанные строки?", "Remove, skipping unfinished lines?")} action={tr("Удалить с пропуском", "Remove and skip")} busy={busy === "remove"} onOk={() => void remove(true)} onCancel={() => setAsk(null)} tr={tr}>
          <div>{tr(`Последняя строка в ${pending.join(", ")} так и не дописана, Nimbus не может её загрузить. Всё остальное загружено.`, `The last line in ${pending.join(", ")} was never finished and Nimbus cannot load it. Everything else is loaded.`)}</div>
          <div>{tr(`Чтобы сохранить исходник, скопируйте ${AGENT_DIR_SHOWN}/data до удаления. Если файл изменится после проверки, удаление остановится.`, `To keep the original, copy ${AGENT_DIR_SHOWN}/data before removal. If the file changes after the check, the removal stops.`)}</div>
        </Confirm>
      )}
      {ask === "update" && status && (
        <Confirm title={tr(`Обновить сборщик на «${server.name}»?`, `Update the collector on “${server.name}”?`)} action={tr("Обновить", "Update")} busy={busy === "update"} onOk={() => void update()} onCancel={() => setAsk(null)} tr={tr}>
          <div>{tr(`Сейчас на сервере сборщик v${status.version}. До обновления он продолжает работать как раньше: при плановой очистке может удалить посторонние файлы .tsv старше ${RETENTION_DAYS} дня во вложенных папках ${AGENT_DIR_SHOWN}/data.`, `The server runs collector v${status.version}. Until updated it keeps working as before: its cleanup may delete foreign .tsv files older than ${RETENTION_DAYS} days in nested folders of ${AGENT_DIR_SHOWN}/data.`)}</div>
          <div>{tr(`Будут заменены только collect.sh и VERSION (v${AGENT_VERSION}) под блокировкой сборщика. Замеры в data, crontab и другие задания не меняются.`, `Only collect.sh and VERSION (v${AGENT_VERSION}) are replaced, under the collector lock. Samples in data, crontab and other jobs stay unchanged.`)}</div>
        </Confirm>
      )}
    </div>
  );
}
