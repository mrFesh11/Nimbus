import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { errText } from "../execNote";
import { fmtBytes, fmtMtime } from "../metrics";
import type { Side } from "../fileSide";
import type { FsInfo } from "../types";
import type { ToastFn } from "./Toasts";

interface Props {
  side: Side;
  path: string;
  onClose: () => void;
  toast: ToastFn;
}

const TYPE_TEXT: Record<FsInfo["ftype"], string> = {
  dir: "Папка",
  file: "Файл",
  link: "Ссылка",
  other: "Другое",
};

export const parseMode = (text: string): number | null => {
  const s = text.trim();
  return /^[0-7]{3,4}$/.test(s) ? parseInt(s, 8) : null;
};

export function PropsDialog({ side, path, onClose, toast }: Props) {
  const t = useT();
  const [info, setInfo] = useState<FsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<"view" | "edit" | "confirm">("view");
  const [modeText, setModeText] = useState("");
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  const load = async () => {
    try {
      const r = await side.stat(path);
      if (!alive.current) return;
      setInfo(r);
      setError(null);
      return r;
    } catch (e) {
      if (alive.current) setError(errText(e, t));
    }
  };

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, []);

  const mode = parseMode(modeText);
  const canChmod = !!side.chmod && !!info && (info.ftype === "file" || info.ftype === "dir");

  const apply = async () => {
    if (mode === null || !side.chmod || busy) return;
    setBusy(true);
    try {
      await side.chmod(path, mode);
      toast(`chmod ${modeText.trim()} ${t("применён")}`);
      setStep("view");
      await load();
    } catch (e) {
      toast(`${t("Ошибка:")} ${errText(e, t)}`, true);
      setStep("edit");
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const row = (label: string, value: string | null | undefined) =>
    value ? (
      <>
        <span style={{ color: "var(--dim)" }}>{label}</span>
        <span className="mono" style={{ color: "var(--body)", wordBreak: "break-all" }}>{value}</span>
      </>
    ) : null;

  return (
    <div className="overlay" style={{ zIndex: 110 }} onClick={onClose}>
      <div
        className="modal"
        style={{ width: 460 }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === "Escape" && !busy && onClose()}
      >
        <div className="modal-head">
          {t("Свойства")}
          <span className="modal-x" onClick={onClose}>×</span>
        </div>
        <div style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
          {error && <div className="path-err" role="alert">{error}</div>}
          {info?.error && <div className="path-err" role="alert">{errText(info.error, t)}</div>}
          {!info && !error && <span style={{ color: "var(--muted)", fontSize: 12 }}>…</span>}
          {info && (
            <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "8px 14px", fontSize: 12 }}>
              {row(t("Имя"), info.name)}
              {row(t("Полный путь"), info.path || path)}
              {row(t("Тип"), t(TYPE_TEXT[info.ftype]))}
              {row(t("Ссылка на"), info.target)}
              {row(t("Размер"), info.ftype === "file" ? `${fmtBytes(info.size)} (${info.size} B)` : null)}
              {row(t("Объектов внутри"), info.children !== null && info.children !== undefined ? String(info.children) : null)}
              {row(t("Изменён"), info.mtime ? fmtMtime(info.mtime) : null)}
              {side.chmod && row(t("Владелец"), info.owner)}
              {side.chmod && row(t("Права"), info.perms ? `${info.perms} (${(info.mode & 0o7777).toString(8).padStart(4, "0")})` : null)}
            </div>
          )}
          {step === "edit" && (
            <div>
              <div className="field-label">{t("Режим (октально)")}</div>
              <input
                className="mono"
                autoFocus
                value={modeText}
                aria-invalid={mode === null}
                onChange={(e) => setModeText(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && mode !== null && setStep("confirm")}
              />
            </div>
          )}
          {step === "confirm" && info && (
            <div role="alert" style={{ fontSize: 12.5, color: "var(--body)", lineHeight: 1.5 }}>
              {t("Изменить права на")} <b className="mono">{modeText.trim()}</b>: <span className="mono">{path}</span>?
              {info.ftype === "dir" && <div style={{ color: "var(--muted)", marginTop: 4 }}>{t("Только для этой папки, вложенные объекты не меняются")}</div>}
            </div>
          )}
        </div>
        <div className="modal-foot">
          {canChmod && step === "view" && (
            <div
              className="btn-text"
              onClick={() => {
                setModeText((info!.mode & 0o7777).toString(8).padStart(4, "0"));
                setStep("edit");
              }}
            >
              {t("Изменить права…")}
            </div>
          )}
          <span style={{ flex: 1 }} />
          {step === "view" && <div className="btn-text" onClick={onClose}>{t("Закрыть")}</div>}
          {step === "edit" && (
            <>
              <div className="btn-text" onClick={() => setStep("view")}>{t("Отмена")}</div>
              <div className={"btn-accent" + (mode === null ? " disabled" : "")} onClick={() => mode !== null && setStep("confirm")}>{t("Далее")}</div>
            </>
          )}
          {step === "confirm" && (
            <>
              <div className="btn-text" onClick={() => setStep("edit")}>{t("Назад")}</div>
              <div className={"btn-accent" + (busy ? " disabled" : "")} onClick={() => void apply()}>{busy ? "…" : t("Подтвердить")}</div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
