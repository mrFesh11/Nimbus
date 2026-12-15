import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { errText, writeSuffix, writeWarning } from "../execNote";
import { errCode } from "./transfer";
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

export function TextEditor({ path, side, serverId, registry, confirmDirect, toast, onClose, onSaved }: Props) {
  const t = useT();
  const [content, setContent] = useState("");
  const [original, setOriginal] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const alive = useRef(true);
  const savingRef = useRef(false);
  const dirty = !loading && content !== original;

  useEffect(() => {
    alive.current = true;
    side
      .readText(path)
      .then((text) => {
        if (!alive.current) return;
        setContent(text);
        setOriginal(text);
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

  const save = async (): Promise<boolean> => {
    if (loading || savingRef.current || content === original) return content === original;
    if (!registry.claim(side.kind, serverId, path)) {
      toast(t("Эта передача уже выполняется"), true);
      return false;
    }
    savingRef.current = true;
    setSaving(true);
    const text = content;
    try {
      let info;
      try {
        info = await side.writeText(path, text, false);
      } catch (e) {
        if (errCode(e) !== "NEED_DIRECT" || !alive.current || !(await confirmDirect())) throw e;
        info = await side.writeText(path, text, true);
      }
      toast(`${t("Сохранено")}${writeSuffix(info, t)}`);
      const warn = writeWarning(info, t);
      if (warn) toast(warn);
      if (alive.current) setOriginal(text);
      onSaved?.();
      return true;
    } catch (e) {
      toast(`${t("Ошибка:")} ${errText(e, t)}`, true);
      return false;
    } finally {
      registry.release(side.kind, serverId, path);
      savingRef.current = false;
      if (alive.current) setSaving(false);
    }
  };

  const requestClose = () => {
    if (savingRef.current) return;
    if (dirty) setAsking(true);
    else onClose();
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
          } else if (e.key === "Escape" && !asking) {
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
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
        )}
        {asking && (
          <div className="editor-ask" role="alertdialog">
            <span>{t("Есть несохранённые изменения")}</span>
            <span style={{ flex: 1 }} />
            <div className="btn-text" onClick={() => setAsking(false)}>{t("Продолжить редактирование")}</div>
            <div className="btn-text" onClick={onClose}>{t("Закрыть без сохранения")}</div>
            <div
              className="btn-accent"
              onClick={() =>
                void save().then((ok) => {
                  if (ok && alive.current) onClose();
                  else if (alive.current) setAsking(false);
                })
              }
            >
              {t("Сохранить и закрыть")}
            </div>
          </div>
        )}
        <div className="modal-foot">
          <span style={{ flex: 1 }} />
          <div className="btn-text" onClick={requestClose}>{t("Закрыть")}</div>
          <div className={"btn-accent" + (saving || loading || !dirty ? " disabled" : "")} onClick={() => void save()}>
            {saving ? "…" : t("Сохранить (Ctrl+S)")}
          </div>
        </div>
      </div>
    </div>
  );
}
