import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n";

interface Props {
  title: string;
  label: string;
  initial: string;
  submitLabel?: string;
  onSubmit: (name: string) => Promise<string | null>;
  onCancel: () => void;
}

export function NameDialog({ title, label, initial, submitLabel, onSubmit, onCancel }: Props) {
  const t = useT();
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const lock = useRef(false);

  useEffect(() => {
    alive.current = true;
    const el = input.current;
    if (el) {
      el.focus();
      const dot = initial.lastIndexOf(".");
      el.setSelectionRange(0, dot > 0 ? dot : initial.length);
    }
    return () => {
      alive.current = false;
    };
  }, []);

  const submit = async () => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      const err = await onSubmit(value);
      if (alive.current && err !== null) setError(err);
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  };

  return (
    <div className="overlay" style={{ zIndex: 110 }} onClick={() => !busy && onCancel()}>
      <div className="modal" style={{ width: 420 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          {title}
          <span className="modal-x" onClick={() => !busy && onCancel()}>×</span>
        </div>
        <div style={{ padding: 18 }}>
          <div className="field-label">{label}</div>
          <input
            ref={input}
            className="mono"
            value={value}
            spellCheck={false}
            aria-invalid={error !== null}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                if (!e.nativeEvent?.isComposing) void submit();
              }
              else if (e.key === "Escape" && !busy) onCancel();
            }}
          />
          {error !== null && (
            <div className="path-err" role="alert" style={{ marginTop: 8 }}>
              {error}
            </div>
          )}
        </div>
        <div className="modal-foot">
          <span style={{ flex: 1 }} />
          <div className="btn-text" onClick={() => !busy && onCancel()}>{t("Отмена")}</div>
          <div className={"btn-accent" + (busy ? " disabled" : "")} onClick={() => void submit()}>
            {busy ? "…" : submitLabel ?? t("Применить")}
          </div>
        </div>
      </div>
    </div>
  );
}
