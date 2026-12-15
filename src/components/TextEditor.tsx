import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { errText, writeSuffix, writeWarning } from "../execNote";
import { errCode } from "./transfer";
import { clearNavGuard, setNavGuard, type GuardAnswer } from "../navGuard";
import { detectEol, hasMixedEol, toDisk, toDisplay, type Eol } from "../textEol";
import type { FsInfo, TextRead } from "../types";
import type { Side } from "../fileSide";
import type { BusyPaths } from "../busyPaths";
import type { ToastFn } from "./Toasts";

interface Props {
  path: string;
  side: Side;
  serverId: string;
  registry: BusyPaths;
  confirmDirect: () => Promise<boolean>;
  toast: ToastFn;
  onClose: () => void;
  onSaved?: () => void;
}

type Ask = { kind: "leave"; resolve: (go: boolean) => void } | { kind: "changed" } | { kind: "deleted" } | { kind: "unknown" } | { kind: "mixed" };
interface Base {
  mtime: number;
  ns: number;
  size: number;
}

const fromInfo = (i: FsInfo): Base | null => (i.error || !i.mtime ? null : { mtime: i.mtime, ns: i.mtimeNs ?? 0, size: i.size });
const fromRead = (r: TextRead): Base | null => (r.mtime == null || r.size == null ? null : { mtime: r.mtime, ns: r.mtimeNs ?? 0, size: r.size });
const ASK_TEXT = {
  changed: "Файл изменён на диске",
  deleted: "Файл удалён",
  unknown: "Не удалось проверить, не изменён ли файл",
} as const;

const SAVE_LIMIT_MS = 30000;
const MISSING = /NOT_FOUND|No such file|не найден|os error 2|ENOENT/i;

export function TextEditor({ path, side, serverId, registry, confirmDirect, toast, onClose, onSaved }: Props) {
  const t = useT();
  const [content, setContent] = useState("");
  const [original, setOriginal] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [lossy, setLossy] = useState(false);
  const [ask, setAskState] = useState<Ask | null>(null);
  const askRef = useRef<Ask | null>(null);
  const setAsk = (a: Ask | null) => {
    askRef.current = a;
    setAskState(a);
  };
  const leaveRef = useRef<((go: boolean) => void) | null>(null);
  const leaveP = useRef<Promise<boolean> | null>(null);
  const [mixed, setMixed] = useState(false);
  const mixedOk = useRef(false);
  const alive = useRef(true);
  const savingRef = useRef(false);
  const eol = useRef<Eol>("\n");
  const base = useRef<Base | null>(null);
  const dirty = !loading && !lossy && content !== original;

  const snapshot = async (): Promise<Base | null> => {
    try {
      return fromInfo(await side.stat(path, true));
    } catch {
      return null;
    }
  };

  useEffect(() => {
    alive.current = true;
    side
      .readText(path)
      .then((r) => {
        if (!alive.current) return;
        eol.current = detectEol(r.text);
        const shown = toDisplay(r.text);
        base.current = fromRead(r);
        setMixed(hasMixedEol(r.text));
        setContent(shown);
        setOriginal(shown);
        setLossy(r.lossy);
        setLoading(false);
      })
      .catch((e) => {
        if (!alive.current) return;
        toast(`${t("Ошибка:")} ${errText(e, t)}`, true);
        onClose();
      });
    return () => {
      alive.current = false;
      leaveRef.current?.(false);
    };
  }, []);

  const verify = async (): Promise<"ok" | "changed" | "deleted" | "unknown"> => {
    let info;
    try {
      info = await side.stat(path, true);
    } catch (e) {
      if (MISSING.test(String(e))) return "deleted";
      throw e;
    }
    if (info.error) {
      if (MISSING.test(info.error)) return "deleted";
      throw info.error;
    }
    const b = base.current;
    if (!b) return "unknown";
    return info.mtime !== b.mtime || (info.mtimeNs ?? 0) !== b.ns || info.size !== b.size ? "changed" : "ok";
  };

  const save = async (force = false): Promise<boolean> => {
    if (loading || lossy || savingRef.current) return false;
    if (content === original) return true;
    if (mixed && !mixedOk.current) {
      setAsk({ kind: "mixed" });
      return false;
    }
    savingRef.current = true;
    setSaving(true);
    let claimed = false;
    try {
      if (!force) {
        const v = await verify();
        if (v !== "ok") {
          if (alive.current) setAsk({ kind: v });
          return false;
        }
      }
      if (!registry.claim(side.kind, serverId, path)) {
        toast(t("Эта передача уже выполняется"), true);
        return false;
      }
      claimed = true;
      const text = content;
      const data = toDisk(text, eol.current);
      let info;
      try {
        info = await side.writeText(path, data, false);
      } catch (e) {
        if (errCode(e) !== "NEED_DIRECT" || !alive.current || !(await confirmDirect())) throw e;
        info = await side.writeText(path, data, true);
      }
      toast(`${t("Сохранено")}${writeSuffix(info, t)}`);
      const warn = writeWarning(info, t);
      if (warn) toast(warn);
      const after = await snapshot();
      base.current = after && after.size === new TextEncoder().encode(data).length ? after : null;
      if (alive.current) setOriginal(text);
      onSaved?.();
      return true;
    } catch (e) {
      toast(`${t("Ошибка:")} ${errText(e, t)}`, true);
      return false;
    } finally {
      if (claimed) registry.release(side.kind, serverId, path);
      savingRef.current = false;
      if (alive.current) setSaving(false);
    }
  };

  const askLeave = (): Promise<boolean> => {
    if (leaveP.current) return leaveP.current;
    const p = new Promise<boolean>((resolve) => {
      const settle = (go: boolean) => {
        if (leaveRef.current !== settle) return;
        leaveRef.current = null;
        leaveP.current = null;
        resolve(go);
      };
      leaveRef.current = settle;
      setAsk({ kind: "leave", resolve: settle });
    });
    leaveP.current = p;
    return p;
  };

  const guard = (): Promise<GuardAnswer> => (askRef.current ? Promise.resolve("asking") : savingRef.current ? Promise.resolve("saving") : askLeave());

  useEffect(() => {
    if (!dirty) return;
    setNavGuard(guard);
    return () => clearNavGuard(guard);
  }, [dirty]);

  const requestClose = () => {
    if (savingRef.current || askRef.current) return;
    if (dirty) void askLeave().then((go) => go && onClose());
    else onClose();
  };

  const answerLeave = async (choice: "save" | "discard" | "cancel") => {
    if (ask?.kind !== "leave") return;
    const { resolve } = ask;
    setAsk(null);
    if (choice === "cancel") return resolve(false);
    if (choice === "discard") return resolve(true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<boolean>((r) => {
      timer = setTimeout(() => {
        if (alive.current) toast(t("Сохранение не завершилось за 30 с"), true);
        r(false);
      }, SAVE_LIMIT_MS);
    });
    const done = await Promise.race([save().catch(() => false), limit]);
    clearTimeout(timer);
    resolve(done);
  };

  return (
    <div className="overlay" style={{ zIndex: 120 }} onClick={requestClose}>
      <div
        className="modal"
        style={{ width: "min(900px, 88vw)", height: "82vh", display: "flex", flexDirection: "column" }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && (e.code === "KeyS" || e.key.toLowerCase() === "s")) {
            e.preventDefault();
            void save();
          } else if (e.key === "Escape" && !ask) {
            e.preventDefault();
            requestClose();
          }
        }}
      >
        <div className="modal-head">
          <span className="mono" style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {path}
            {dirty && <span style={{ color: "var(--yellow)" }}> ●</span>}
          </span>
          <span className="modal-x" onClick={requestClose}>×</span>
        </div>
        {lossy && (
          <div className="editor-ask" role="alert">
            {t("Файл не в UTF-8: он открыт только для чтения, иначе при сохранении часть символов была бы повреждена")}
          </div>
        )}
        {mixed && !lossy && (
          <div className="editor-ask" role="status">
            {`${t("Смешанные переводы строк — при сохранении будут приведены к")} ${eol.current === "\r\n" ? "CRLF" : "LF"}`}
          </div>
        )}
        {loading ? (
          <div className="ex-state" style={{ flex: 1 }}>
            <span className="spin" style={{ width: 16, height: 16 }} />
            <span style={{ color: "var(--muted)" }}>{t("загрузка файла…")}</span>
          </div>
        ) : (
          <textarea
            className="mono editor-area"
            autoFocus
            spellCheck={false}
            readOnly={lossy}
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
        )}
        {ask?.kind === "leave" && (
          <div className="editor-ask" role="alertdialog">
            <span>{t("Есть несохранённые изменения")}</span>
            <span style={{ flex: 1 }} />
            <div className="btn-text" onClick={() => void answerLeave("cancel")}>{t("Отмена")}</div>
            <div className="btn-text" onClick={() => void answerLeave("discard")}>{t("Не сохранять")}</div>
            <div className="btn-accent" onClick={() => void answerLeave("save")}>{t("Сохранить")}</div>
          </div>
        )}
        {ask?.kind === "mixed" && (
          <div className="editor-ask" role="alertdialog">
            <span>{`${t("Строки в файле смешанные. Привести все к")} ${eol.current === "\r\n" ? "CRLF" : "LF"}`}</span>
            <span style={{ flex: 1 }} />
            <div className="btn-text" onClick={() => setAsk(null)}>{t("Отмена")}</div>
            <div
              className="btn-accent"
              onClick={() => {
                mixedOk.current = true;
                setAsk(null);
                void save();
              }}
            >
              {t("Привести и сохранить")}
            </div>
          </div>
        )}
        {(ask?.kind === "changed" || ask?.kind === "deleted" || ask?.kind === "unknown") && (
          <div className="editor-ask" role="alertdialog">
            <span>{t(ASK_TEXT[ask.kind])}</span>
            <span style={{ flex: 1 }} />
            <div className="btn-text" onClick={() => setAsk(null)}>{t("Отмена")}</div>
            <div
              className="btn-accent"
              onClick={() => {
                setAsk(null);
                void save(true);
              }}
            >
              {ask.kind === "deleted" ? t("Создать заново") : t("Перезаписать")}
            </div>
          </div>
        )}
        <div className="modal-foot">
          <span style={{ flex: 1 }} />
          <div className="btn-text" onClick={requestClose}>{t("Закрыть")}</div>
          {!lossy && (
            <div className={"btn-accent" + (saving || loading || !dirty ? " disabled" : "")} onClick={() => void save()}>
              {saving ? "…" : t("Сохранить (Ctrl+S)")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
