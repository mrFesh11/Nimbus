import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { errText, writeSuffix, writeWarning } from "../execNote";
import { errCode } from "./transfer";
import { clearNavGuard, setNavGuard } from "../navGuard";
import { detectEol, toDisk, toDisplay, type Eol } from "../textEol";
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

type Ask = { kind: "leave"; resolve: (go: boolean) => void } | { kind: "changed" } | { kind: "deleted" };
interface Base {
  mtime: number;
  size: number;
}

const MISSING = /NOT_FOUND|No such file|не найден|os error 2|ENOENT/i;

export function TextEditor({ path, side, serverId, registry, confirmDirect, toast, onClose, onSaved }: Props) {
  const t = useT();
  const [content, setContent] = useState("");
  const [original, setOriginal] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [lossy, setLossy] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  const alive = useRef(true);
  const savingRef = useRef(false);
  const eol = useRef<Eol>("\n");
  const base = useRef<Base | null>(null);
  const dirty = !loading && !lossy && content !== original;

  const snapshot = async (): Promise<Base | null> => {
    try {
      const i = await side.stat(path);
      return i.error ? null : { mtime: i.mtime, size: i.size };
    } catch {
      return null;
    }
  };

  useEffect(() => {
    alive.current = true;
    side
      .readText(path)
      .then(async (r) => {
        if (!alive.current) return;
        eol.current = detectEol(r.text);
        const shown = toDisplay(r.text);
        base.current = await snapshot();
        if (!alive.current) return;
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
    };
  }, []);

  const verify = async (): Promise<"ok" | "changed" | "deleted"> => {
    if (!base.current) return "ok";
    let info;
    try {
      info = await side.stat(path);
    } catch (e) {
      if (MISSING.test(String(e))) return "deleted";
      throw e;
    }
    if (info.error) {
      if (MISSING.test(info.error)) return "deleted";
      throw info.error;
    }
    return info.mtime !== base.current.mtime || info.size !== base.current.size ? "changed" : "ok";
  };

  const save = async (force = false): Promise<boolean> => {
    if (loading || lossy || savingRef.current) return false;
    if (content === original) return true;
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
      base.current = await snapshot();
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

  const guard = () => new Promise<boolean>((resolve) => setAsk({ kind: "leave", resolve }));

  useEffect(() => {
    if (!dirty) return;
    setNavGuard(guard);
    return () => clearNavGuard(guard);
  }, [dirty]);

  const requestClose = () => {
    if (savingRef.current || ask) return;
    if (dirty) setAsk({ kind: "leave", resolve: (go) => go && onClose() });
    else onClose();
  };

  const answerLeave = async (choice: "save" | "discard" | "cancel") => {
    if (ask?.kind !== "leave") return;
    const { resolve } = ask;
    setAsk(null);
    if (choice === "cancel") return resolve(false);
    if (choice === "discard") return resolve(true);
    resolve(await save());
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
        {(ask?.kind === "changed" || ask?.kind === "deleted") && (
          <div className="editor-ask" role="alertdialog">
            <span>{ask.kind === "changed" ? t("Файл изменён на диске") : t("Файл удалён")}</span>
            <span style={{ flex: 1 }} />
            <div className="btn-text" onClick={() => setAsk(null)}>{t("Отмена")}</div>
            <div
              className="btn-accent"
              onClick={() => {
                setAsk(null);
                void save(true);
              }}
            >
              {ask.kind === "changed" ? t("Перезаписать") : t("Создать заново")}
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
