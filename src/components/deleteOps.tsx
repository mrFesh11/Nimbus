import { useEffect, useRef, useState, type ReactNode } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ipc } from "../ipc";
import { useT } from "../i18n";
import { errText } from "../execNote";
import { fmtBytes } from "../metrics";
import { REASON_TEXT, type Reason } from "../moveCheck";
import { checkInspect, itemLine, nearestRemaining, outcome, stillListed, toTargets, withRecursive } from "../deleteFlow";
import type { Side } from "../fileSide";
import type { BusyPaths } from "../busyPaths";
import type { FileEntry, FsInfo, FsProgress, RemoveReport, RemoveTarget } from "../types";
import type { ToastFn } from "./Toasts";

export interface MoveCheck {
  copied: number;
  states: Map<string, Pick<RemoveTarget, "expect" | "manifest">>;
  recheck: (names: string[], opId: string, stopped: () => boolean) => Promise<{ ok: string[]; kept: { name: string; reason: Reason }[] }>;
  kept: { name: string; reason: Reason }[];
}

interface Ctx {
  side: Side;
  serverId: string;
  serverName: string;
  userHost: string;
  connKey: string;
  dir: string;
  items: RemoveTarget[];
  order: string[];
  infos: FsInfo[];
  nonEmpty: string[];
  move?: MoveCheck;
}

type State =
  | { phase: "confirm"; ctx: Ctx; permanent: boolean; consent: boolean; dirConsent: boolean; list: boolean; sources: string | null }
  | { phase: "running"; ctx: Ctx; opId: string; permanent: boolean; stopping: boolean }
  | { phase: "report"; ctx: Ctx; report: RemoveReport | null; error: string | null; permanent: boolean };

export type RequestResult = "opened" | "busy" | "failed";

export interface DeleteNow {
  dir: string;
  ready: boolean;
  files: FileEntry[];
  editing: boolean;
  connKey: string;
}

export interface DeleteOpts {
  side: Side;
  serverId: string;
  serverName: string;
  userHost: string;
  registry: BusyPaths;
  toast: ToastFn;
  alive: () => boolean;
  now: () => DeleteNow;
  refresh: (dir: string, select: string | null) => void;
}

let opSeq = 0;
const TYPE_LABEL = { dir: "Папка", file: "Файл", link: "Ссылка" } as const;

export function useDeleteFlow(opts: DeleteOpts) {
  const t = useT();
  const o = useRef(opts);
  o.current = opts;
  const [state, setStateRaw] = useState<State | null>(null);
  const stateRef = useRef<State | null>(null);
  const setState = (s: State | null) => {
    stateRef.current = s;
    setStateRaw(s);
  };
  const [prog, setProg] = useState<{ done: number; total: number; name: string } | null>(null);
  const opIdRef = useRef<string | null>(null);
  const requesting = useRef(false);
  const confirming = useRef(false);
  const [checking, setChecking] = useState(false);
  const checkOp = useRef<{ id: string; stop: boolean } | null>(null);
  const [checkProg, setCheckProg] = useState<{ done: number; total: number; name: string } | null>(null);
  const [checkStopping, setCheckStopping] = useState(false);
  const stopCheck = () => {
    const c = checkOp.current;
    if (!c || c.stop) return;
    c.stop = true;
    setCheckStopping(true);
    void ipc.opCancel(c.id).catch(() => {});
  };

  useEffect(() => {
    const un = getCurrentWebview().listen<FsProgress>("fs-progress", (e) => {
      if (e.payload.opId === opIdRef.current) setProg({ done: e.payload.done, total: e.payload.total, name: e.payload.name });
      else if (e.payload.opId === checkOp.current?.id) setCheckProg({ done: e.payload.done, total: e.payload.total, name: e.payload.name });
    });
    return () => {
      void un.then((u) => u());
    };
  }, []);

  const stale = (dir: string) => {
    o.current.toast(t("Список устарел: папка обновлена, повторите действие"), true);
    if (o.current.alive()) o.current.refresh(dir, null);
  };

  const requestTargets = async (targets: RemoveTarget[], order: string[], permanent: boolean, expect?: { dir: string; connKey: string }, sources: string | null = null, move?: MoveCheck): Promise<RequestResult> => {
    const c = o.current;
    if (stateRef.current || requesting.current) return "busy";
    if (targets.length === 0) return "failed";
    const fail = (m: string): RequestResult => {
      c.toast(m, true);
      return "failed";
    };
    const n = c.now();
    if (expect && (n.dir !== expect.dir || n.connKey !== expect.connKey)) return fail(t("Список устарел: папка обновлена, повторите действие"));
    if (n.editing) return fail(t("Завершите ввод адреса"));
    if (!n.ready) return fail(t("Дождитесь загрузки списка"));
    const side = c.side;
    let infos: FsInfo[];
    requesting.current = true;
    try {
      infos = await side.inspect(n.dir, targets.map((x) => x.name));
    } catch (e) {
      if (o.current.alive()) o.current.toast(`${t("Ошибка:")} ${errText(e, t)}`, true);
      return "failed";
    } finally {
      requesting.current = false;
    }
    if (!o.current.alive()) return "failed";
    const n2 = o.current.now();
    if (n2.dir !== n.dir || n2.connKey !== n.connKey || !n2.ready) return "failed";
    const v = checkInspect(targets, infos);
    if (!v.ok) {
      stale(n.dir);
      return "failed";
    }
    if (move) targets = targets.map((x) => ({ ...x, ...move.states.get(x.name) }));
    setProg(null);
    setState({
      phase: "confirm",
      ctx: { side, serverId: c.serverId, serverName: c.serverName, userHost: c.userHost, connKey: n.connKey, dir: n.dir, items: targets, order, infos, nonEmpty: v.nonEmpty, move },
      permanent: side.trash === null || permanent,
      consent: false,
      dirConsent: false,
      list: false,
      sources,
    });
    return "opened";
  };

  const request = (entries: readonly FileEntry[], order: readonly string[], permanent = false, opts?: { sources?: string; expect?: { dir: string; connKey: string }; move?: MoveCheck }): Promise<RequestResult> =>
    entries.some((e) => e.ftype === "other")
      ? (o.current.toast(t("Этот тип объекта нельзя удалить из панели"), true), Promise.resolve<RequestResult>("failed"))
      : requestTargets(toTargets(entries), [...order], permanent, opts?.expect, opts?.sources ?? null, opts?.move);

  const finish = (ctx: Ctx, permanent: boolean, report: RemoveReport | null, error: string | null) => {
    const prefix = ctx.side.kind === "remote" ? `${ctx.serverName}: ` : "";
    const names = ctx.items.map((i) => i.name);
    if (report && ctx.move) {
      const out = outcome(report);
      const left = ctx.move.copied - out.gone;
      const why = [
        ...ctx.move.kept.map((k) => `${k.name}: ${t(REASON_TEXT[k.reason])}`),
        ...out.problems.map((it) => `${it.name}: ${itemLine(it, t)}`),
      ];
      o.current.toast(
        `${prefix}${t("Скопировано")}: ${ctx.move.copied}. ${t("Исходник удалён")}: ${out.gone} ${t("из")} ${ctx.move.copied}${left > 0 ? `. ${t("Исходник оставлен")}: ${why.join("; ")}` : ""}${out.unknown ? `. ${t("Результат неизвестен, обновите папку")}` : ""}`,
        left > 0 || out.unknown
      );
    } else if (report) {
      const out = outcome(report);
      const clean = out.gone === out.total && !out.unknown;
      const verb = permanent || ctx.side.trash === null ? t("Удалено") : t("Перемещено в корзину");
      o.current.toast(
        clean ? `${prefix}${verb}: ${out.gone}` : `${prefix}${verb}: ${out.gone} ${t("из")} ${out.total}. ${out.unknown ? t("Результат неизвестен, обновите папку") : t("Часть объектов осталась")}`,
        !clean
      );
    } else o.current.toast(`${prefix}${error ?? ""}. ${t("Результат неизвестен, обновите папку")}`, true);
    if (!o.current.alive()) return;
    const n = o.current.now();
    if (n.dir === ctx.dir && n.connKey === ctx.connKey) o.current.refresh(ctx.dir, nearestRemaining(ctx.order, names, report));
    if (stateRef.current) setState({ phase: "report", ctx, report, error, permanent });
  };

  const confirm = async () => {
    const st = stateRef.current;
    if (!st || st.phase !== "confirm" || confirming.current) return;
    let { ctx } = st;
    const fresh = () => {
      const n = o.current.now();
      return n.connKey === ctx.connKey && n.dir === ctx.dir && n.ready && !n.editing && stillListed(ctx.items, n.files);
    };
    if (!o.current.alive()) return setState(null);
    if (!fresh()) {
      setState(null);
      return stale(ctx.dir);
    }
    const local = ctx.side.kind === "local";
    if (st.permanent && local && !st.consent) return;
    if (st.permanent && ctx.nonEmpty.length > 0 && !st.dirConsent) return;
    let infos: FsInfo[];
    let verdict: Awaited<ReturnType<MoveCheck["recheck"]>> | null = null;
    confirming.current = true;
    const check = ctx.move ? { id: `hash-${Date.now().toString(36)}-${++opSeq}`, stop: false } : null;
    if (check) {
      checkOp.current = check;
      setCheckProg(null);
      setCheckStopping(false);
      setChecking(true);
    }
    try {
      infos = await ctx.side.inspect(ctx.dir, ctx.items.map((x) => x.name));
      if (ctx.move && check) verdict = await ctx.move.recheck(ctx.items.map((x) => x.name), check.id, () => check.stop);
    } catch (e) {
      if (o.current.alive()) o.current.toast(`${t("Ошибка:")} ${errText(e, t)}`, true);
      return;
    } finally {
      confirming.current = false;
      if (checkOp.current === check) checkOp.current = null;
      setChecking(false);
      setCheckProg(null);
      setCheckStopping(false);
    }
    if (stateRef.current !== st) return;
    if (!o.current.alive()) return setState(null);
    if (check?.stop) {
      setState(null);
      return void o.current.toast(t("Проверка копии остановлена, исходники оставлены"), true);
    }
    const v = checkInspect(ctx.items, infos);
    if (!v.ok || !fresh()) {
      setState(null);
      return stale(ctx.dir);
    }
    if (st.permanent && v.nonEmpty.some((x) => !ctx.nonEmpty.includes(x))) {
      setState({ ...st, ctx: { ...ctx, infos, nonEmpty: v.nonEmpty }, dirConsent: false });
      return void o.current.toast(t("Содержимое папки изменилось: подтвердите удаление вместе с содержимым"), true);
    }
    if (verdict && ctx.move) {
      const okNames = new Set(verdict.ok);
      const kept = [...ctx.move.kept, ...verdict.kept];
      const items = ctx.items.filter((x) => okNames.has(x.name));
      const move = { ...ctx.move, kept };
      ctx = { ...ctx, items, move };
      if (items.length === 0) {
        setState(null);
        const prefix = ctx.side.kind === "remote" ? `${ctx.serverName}: ` : "";
        return void o.current.toast(`${prefix}${t("Скопировано")}: ${move.copied}. ${t("Исходник удалён")}: 0 ${t("из")} ${move.copied}. ${t("Исходник оставлен")}: ${kept.map((k) => `${k.name}: ${t(REASON_TEXT[k.reason])}`).join("; ")}`, true);
      }
    }
    const final = withRecursive(ctx.items, v.nonEmpty, !st.permanent || st.dirConsent);
    const claimed: string[] = [];
    for (const it of ctx.items) {
      if (!o.current.registry.claim(ctx.side.kind, ctx.serverId, ctx.side.paths.join(ctx.dir, it.name))) {
        for (const p of claimed) o.current.registry.release(ctx.side.kind, ctx.serverId, p);
        setState(null);
        return void o.current.toast(t("Эта передача уже выполняется"), true);
      }
      claimed.push(ctx.side.paths.join(ctx.dir, it.name));
    }
    const opId = `rm-${Date.now().toString(36)}-${++opSeq}`;
    opIdRef.current = opId;
    setProg(null);
    setState({ phase: "running", ctx, opId, permanent: st.permanent, stopping: false });
    let report: RemoveReport | null = null;
    let error: string | null = null;
    try {
      report = await (st.permanent || !ctx.side.trash ? ctx.side.remove : ctx.side.trash)(ctx.dir, final, opId);
    } catch (e) {
      error = errText(e, t);
    } finally {
      for (const p of claimed) o.current.registry.release(ctx.side.kind, ctx.serverId, p);
      opIdRef.current = null;
    }
    finish(ctx, st.permanent, report, error);
  };

  const stop = () => {
    const st = stateRef.current;
    if (!st || st.phase !== "running" || st.stopping) return;
    setState({ ...st, stopping: true });
    void ipc.opCancel(st.opId).catch(() => {});
  };

  const close = () => {
    stopCheck();
    if (stateRef.current?.phase !== "running") setState(null);
  };

  const patch = (p: Partial<Extract<State, { phase: "confirm" }>>) => {
    const st = stateRef.current;
    if (st?.phase === "confirm") setState({ ...st, ...p });
  };

  const onKeys = (e: { key: string; preventDefault(): void }) => {
    const st = stateRef.current;
    if (!st) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (st.phase !== "running") close();
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (st.phase === "running") stop();
      else close();
    }
  };

  const body = (st: State): ReactNode => {
    const { ctx } = st;
    const remote = ctx.side.kind === "remote";
    const counts = { dir: 0, file: 0, link: 0 };
    for (const it of ctx.items) counts[it.ftype]++;
    const where = remote ? `${ctx.serverName} · ${ctx.userHost}` : t("Мой компьютер");
    const full = (name: string) => ctx.side.paths.join(ctx.dir, name);

    if (st.phase === "running")
      return (
        <>
          <div className="modal-head">{st.permanent ? t("Удаление…") : t("Перемещение в корзину…")}</div>
          <div style={{ padding: 18, fontSize: 12.5, color: "var(--muted)", display: "flex", flexDirection: "column", gap: 8 }}>
            <div className="mono">{where}</div>
            <div className="mono">{prog ? `${prog.done}/${prog.total} · ${prog.name}` : ctx.move ? t("Проверка…") : t("Подготовка…")}</div>
            {st.stopping && <div>{t("Останавливаю: уже начатый объект будет доведён")}</div>}
          </div>
          <div className="modal-foot">
            <span style={{ flex: 1 }} />
            <button className="btn-text" autoFocus disabled={st.stopping} onClick={stop}>{t("Остановить")}</button>
          </div>
        </>
      );

    if (st.phase === "report") {
      const rep = st.report;
      const out = rep ? outcome(rep) : null;
      const clean = !!out && out.gone === out.total && !out.unknown;
      return (
        <>
          <div className="modal-head">{clean ? t("Готово") : t("Итог удаления")}</div>
          <div style={{ padding: 18, fontSize: 12.5, color: "var(--body)", display: "flex", flexDirection: "column", gap: 10, maxHeight: "50vh", overflowY: "auto" }}>
            <div className="mono" style={{ color: "var(--muted)" }}>{where} · {ctx.dir}</div>
            {out && <div>{t("Удалено")}: <b>{out.gone}</b> {t("из")} {out.total}</div>}
            {st.error && <div className="path-err" role="alert">{st.error}</div>}
            {(!rep || out!.unknown) && <div role="alert" style={{ color: "var(--yellow)" }}>{t("Результат неизвестен, обновите папку")}</div>}
            {out && out.problems.map((it) => (
              <div key={it.name}>
                <div className="mono" style={{ wordBreak: "break-all" }}>{it.path || full(it.name)}</div>
                <div style={{ color: "var(--muted)" }}>{itemLine(it, t)}</div>
                {it.left.length > 0 && (
                  <div className="mono" style={{ fontSize: 11, color: "var(--dim)", wordBreak: "break-all" }}>
                    {t("Осталось")}: {it.left.slice(0, 10).join(", ")}{it.left.length > 10 ? ` … +${it.left.length - 10}` : ""}
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="modal-foot">
            {out && !ctx.move && out.unavailable.length > 0 && (
              <button
                className="btn-text"
                onClick={() => {
                  const names = out.unavailable.map((i) => i.name);
                  const targets = ctx.items.filter((i) => names.includes(i.name));
                  setState(null);
                  void requestTargets(targets, ctx.order, true, { dir: ctx.dir, connKey: ctx.connKey });
                }}
              >
                {t("Удалить безвозвратно…")}
              </button>
            )}
            <span style={{ flex: 1 }} />
            {(!rep || out!.unknown) && (
              <button className="btn-text" onClick={() => o.current.alive() && o.current.refresh(ctx.dir, null)}>{t("Обновить папку")}</button>
            )}
            <button className="btn-accent" autoFocus onClick={close}>{t("Закрыть")}</button>
          </div>
        </>
      );
    }

    const perm = st.permanent;
    const needConsent = perm && !remote;
    const needDir = perm && ctx.nonEmpty.length > 0;
    const can = (!needConsent || st.consent) && (!needDir || st.dirConsent);
    const single = ctx.items.length === 1 ? ctx.items[0] : null;
    return (
      <>
        <div className="modal-head">{st.sources ? t("Удалить исходники?") : perm ? t("Удалить безвозвратно") : t("Переместить в корзину")}</div>
        <div style={{ padding: 18, fontSize: 12.5, color: "var(--body)", display: "flex", flexDirection: "column", gap: 10, maxHeight: "60vh", overflowY: "auto" }}>
          <div className="mono" style={{ color: "var(--muted)" }}>{where}</div>
          {st.sources && (
            <div role="status">
              {t("Копирование завершено без ошибок. Объекты скопированы в:")} <span className="mono" style={{ wordBreak: "break-all" }}>{st.sources}</span>
            </div>
          )}
          {perm && (
            <div role="alert" style={{ color: "var(--red)" }}>
              {remote ? t("На сервере нет корзины: удалённое нельзя вернуть.") : t("Объекты не попадут в корзину и не будут восстановлены.")}
            </div>
          )}
          {single ? (
            <div>
              <div style={{ color: "var(--muted)" }}>{t(TYPE_LABEL[single.ftype])}</div>
              <div className="mono" style={{ wordBreak: "break-all" }}>{full(single.name)}</div>
            </div>
          ) : (
            <div>
              <div>
                {t("Объектов")}: <b>{ctx.items.length}</b> ({t("папок")} {counts.dir}, {t("файлов")} {counts.file}, {t("ссылок")} {counts.link})
              </div>
              <div className="link" role="button" onClick={() => patch({ list: !st.list })}>{st.list ? t("Скрыть список") : t("Показать список")}</div>
              {st.list && (
                <div className="mono" style={{ fontSize: 11, marginTop: 6, wordBreak: "break-all" }}>
                  {ctx.items.map((it) => (
                    <div key={it.name}>{t(TYPE_LABEL[it.ftype])} · {full(it.name)}</div>
                  ))}
                </div>
              )}
            </div>
          )}
          {counts.link > 0 && <div style={{ color: "var(--muted)" }}>{t("Ссылки удаляются как ссылки, их цель не затрагивается")}</div>}
          {needDir && (
            <div role="alert" style={{ color: "var(--yellow)" }}>
              {t("Папки не пусты, их содержимое будет удалено:")} <span className="mono">{ctx.nonEmpty.join(", ")}</span>
            </div>
          )}
          {needDir && (
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input type="checkbox" checked={st.dirConsent} onChange={(e) => patch({ dirConsent: !!e.target.checked })} />
              {t("Удалить папки вместе с содержимым")}
            </label>
          )}
          {needConsent && (
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input type="checkbox" checked={st.consent} onChange={(e) => patch({ consent: !!e.target.checked })} />
              {t("Я понимаю, что удалённое не вернуть")}
            </label>
          )}
        </div>
        <div className="modal-foot">
          {checking && ctx.move && (
            <div role="status" className="mono" style={{ fontSize: 11.5, color: "var(--muted)", marginRight: 8 }}>
              {checkStopping
                ? t("Останавливаю проверку…")
                : checkProg && checkProg.total > 0
                ? `${t("Проверка копии")}: ${fmtBytes(checkProg.done)} / ${fmtBytes(checkProg.total)}`
                : t("Проверка копии…")}
            </div>
          )}
          {!perm && !checking && <button className="btn-text" onClick={() => patch({ permanent: true })}>{t("Удалить безвозвратно…")}</button>}
          <span style={{ flex: 1 }} />
          {checking && ctx.move ? (
            <button className="btn-text" disabled={checkStopping} onClick={stopCheck}>{t("Остановить проверку")}</button>
          ) : (
            <button className="btn-text" autoFocus onClick={close}>{t("Отмена")}</button>
          )}
          <button
            className={perm ? "btn-danger" : "btn-accent"}
            disabled={!can || checking}
            onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
            onClick={() => void confirm()}
          >
            {checking ? t("Проверка…") : perm ? t("Удалить безвозвратно") : t("Переместить в корзину")}
          </button>
        </div>
      </>
    );
  };

  const dialog: ReactNode = state ? (
    <div className="overlay dlg" style={{ zIndex: 125 }} onKeyDown={onKeys}>
      <div className="modal" role="alertdialog" style={{ width: 480 }} onClick={(e) => e.stopPropagation()}>
        {body(state)}
      </div>
    </div>
  ) : null;

  return { request, dialog, open: state !== null };
}
