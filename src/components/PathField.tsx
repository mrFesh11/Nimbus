import { useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "../i18n";

export type PathSubmit = (text: string) => Promise<string | null>;

interface Props {
  path: string;
  openRequest?: number;
  display?: ReactNode;
  onOpenChange?: (open: boolean) => void;
  onSubmit: PathSubmit;
  onCancel: () => void;
}

export function PathField({ path, openRequest = 0, display, onOpenChange, onSubmit, onCancel }: Props) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(path);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const token = useRef(0);
  const input = useRef<HTMLInputElement>(null);

  const begin = () => {
    setText(path);
    setError(null);
    setEditing(true);
    onOpenChange?.(true);
  };

  useEffect(() => {
    if (openRequest > 0) begin();
  }, [openRequest]);

  useEffect(() => {
    if (!editing) return;
    input.current?.focus();
    input.current?.select();
  }, [editing]);

  useEffect(
    () => () => {
      token.current++;
    },
    []
  );

  const close = () => {
    token.current++;
    setEditing(false);
    setChecking(false);
    setError(null);
    onOpenChange?.(false);
  };

  const cancel = () => {
    close();
    onCancel();
  };

  const submit = async () => {
    const mine = ++token.current;
    setChecking(true);
    setError(null);
    const result = await onSubmit(text);
    if (mine !== token.current) return;
    if (result === null) close();
    else {
      setChecking(false);
      setError(result);
    }
  };

  if (!editing)
    return display !== undefined ? (
      <>{display}</>
    ) : (
      <div className="pane-path" title={t("Нажмите, чтобы ввести путь")} onClick={begin}>
        {path}
      </div>
    );

  return (
    <div className="path-edit">
      <input
        ref={input}
        className="mono"
        value={text}
        spellCheck={false}
        aria-label={t("Адрес")}
        aria-invalid={error !== null}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") void submit();
          else if (e.key === "Escape") (checking || error !== null ? cancel : close)();
        }}
        onBlur={() => {
          if (!checking && error === null && text === path) close();
        }}
      />
      {checking && <div className="path-note">{t("Проверка пути…")}</div>}
      {error !== null && (
        <div className="path-err" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
