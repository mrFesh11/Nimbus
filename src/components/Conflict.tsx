import { useCallback, useRef, useState } from "react";
import { copyName } from "../fileNames";
import { useT } from "../i18n";

export type ConflictChoice = { kind: "replace" } | { kind: "copy"; name: string } | { kind: "cancel" };

interface Pending {
  name: string;
  copy: string;
}

export function useConflict() {
  const t = useT();
  const [pending, setPending] = useState<Pending | null>(null);
  const resolver = useRef<((c: ConflictChoice) => void) | null>(null);

  const ask = useCallback(
    (name: string, taken: Iterable<string>) =>
      new Promise<ConflictChoice>((resolve) => {
        resolver.current = resolve;
        setPending({ name, copy: copyName(name, taken) });
      }),
    []
  );

  const finish = (c: ConflictChoice) => {
    resolver.current?.(c);
    resolver.current = null;
    setPending(null);
  };

  const dialog = pending ? (
    <div className="overlay" style={{ zIndex: 130 }}>
      <div className="modal" style={{ width: 420 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">{t("Такое имя уже есть")}</div>
        <div style={{ padding: 18, fontSize: 12.5, color: "var(--muted)" }}>
          <span className="mono">{pending.name}</span>
        </div>
        <div className="modal-foot">
          <span style={{ flex: 1 }} />
          <div className="btn-text" onClick={() => finish({ kind: "cancel" })}>{t("Отмена")}</div>
          <div className="btn-text" onClick={() => finish({ kind: "copy", name: pending.copy })}>
            {t("Сохранить как")} {pending.copy}
          </div>
          <div className="btn-accent" onClick={() => finish({ kind: "replace" })}>{t("Заменить")}</div>
        </div>
      </div>
    </div>
  ) : null;

  return { ask, dialog };
}
