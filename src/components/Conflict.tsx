import { useCallback, useEffect, useRef, useState } from "react";
import { copyName, findEntry, replaceAllowed } from "../fileNames";
import { useT } from "../i18n";
import type { FileEntry } from "../types";

export type ConflictChoice = { kind: "replace" } | { kind: "copy"; name: string } | { kind: "cancel" };

interface Pending {
  name: string;
  copy: string;
  canReplace: boolean;
}

export function useConflict() {
  const t = useT();
  const [pending, setPending] = useState<Pending | null>(null);
  const resolver = useRef<((c: ConflictChoice) => void) | null>(null);

  useEffect(
    () => () => {
      resolver.current?.({ kind: "cancel" });
      resolver.current = null;
    },
    []
  );

  const ask = useCallback(
    (name: string, taken: Iterable<string>, canReplace: boolean, ci: boolean) =>
      new Promise<ConflictChoice>((resolve) => {
        resolver.current = resolve;
        setPending({ name, copy: copyName(name, taken, ci), canReplace });
      }),
    []
  );

  const finish = (c: ConflictChoice) => {
    resolver.current?.(c);
    resolver.current = null;
    setPending(null);
  };

  const pick = useCallback(
    async (name: string, entries: FileEntry[], ci: boolean, srcIsDir: boolean | null): Promise<string | null> => {
      const hit = findEntry(entries, name, ci);
      if (!hit) return name;
      const choice = await ask(
        name,
        entries.map((e) => e.name),
        replaceAllowed(hit, srcIsDir),
        ci
      );
      if (choice.kind === "cancel") return null;
      return choice.kind === "copy" ? choice.name : hit.name;
    },
    [ask]
  );

  const dialog = pending ? (
    <div className="overlay" style={{ zIndex: 130 }}>
      <div className="modal" style={{ width: 420 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">{t("Такое имя уже есть")}</div>
        <div style={{ padding: 18, fontSize: 12.5, color: "var(--muted)" }}>
          <span className="mono">{pending.name}</span>
          {!pending.canReplace && <div style={{ marginTop: 8 }}>{t("Заменить нельзя: тип не совпадает")}</div>}
        </div>
        <div className="modal-foot">
          <span style={{ flex: 1 }} />
          <div className="btn-text" onClick={() => finish({ kind: "cancel" })}>{t("Отмена")}</div>
          <div className="btn-text" onClick={() => finish({ kind: "copy", name: pending.copy })}>
            {t("Сохранить как")} {pending.copy}
          </div>
          {pending.canReplace && <div className="btn-accent" onClick={() => finish({ kind: "replace" })}>{t("Заменить")}</div>}
        </div>
      </div>
    </div>
  ) : null;

  return { pick, dialog };
}
