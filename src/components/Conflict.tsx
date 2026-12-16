import { useCallback, useEffect, useRef, useState } from "react";
import { copyName, findEntry, replaceAllowed } from "../fileNames";
import { useT } from "../i18n";
import type { FileEntry } from "../types";
import type { Plan } from "./transfer";

export type ConflictChoice = { kind: "replace" } | { kind: "copy"; name: string } | { kind: "cancel" };

type Pending = { kind: "conflict"; name: string; copy: string; canReplace: boolean; exclusive: boolean } | { kind: "direct" } | { kind: "keep" };

export function useConflict() {
  const t = useT();
  const [pending, setPending] = useState<Pending | null>(null);
  const resolver = useRef<((c: ConflictChoice) => void) | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      resolver.current?.({ kind: "cancel" });
      resolver.current = null;
    };
  }, []);

  const show = (p: Pending) =>
    new Promise<ConflictChoice>((resolve) => {
      if (!aliveRef.current) {
        resolve({ kind: "cancel" });
        return;
      }
      resolver.current = resolve;
      setPending(p);
    });

  const enqueue = useCallback((make: () => Pending) => {
    const run = queue.current.then(() => show(make()));
    queue.current = run.catch(() => undefined);
    return run;
  }, []);

  const finish = (c: ConflictChoice) => {
    resolver.current?.(c);
    resolver.current = null;
    setPending(null);
  };

  const pick = useCallback(
    async (name: string, entries: FileEntry[], ci: boolean, srcIsDir: boolean | null, allowReplace = true): Promise<Plan | null> => {
      const hit = findEntry(entries, name, ci);
      if (!hit) return { name, replace: false };
      const taken = entries.map((e) => e.name);
      const choice = await enqueue(() => ({
        kind: "conflict",
        name,
        copy: copyName(name, taken, ci),
        canReplace: allowReplace && replaceAllowed(hit, srcIsDir),
        exclusive: !allowReplace,
      }));
      if (choice.kind === "cancel") return null;
      return choice.kind === "copy" ? { name: choice.name, replace: false } : { name: hit.name, replace: true };
    },
    [enqueue]
  );

  const confirmDirect = useCallback(async (): Promise<boolean> => {
    const choice = await enqueue(() => ({ kind: "direct" }));
    return choice.kind === "replace";
  }, [enqueue]);

  const confirmKeep = useCallback(async (): Promise<boolean> => {
    const choice = await enqueue(() => ({ kind: "keep" }));
    return choice.kind === "replace";
  }, [enqueue]);

  const dialog = pending ? (
    <div className="overlay" style={{ zIndex: 130 }}>
      <div className="modal" style={{ width: 440 }} onClick={(e) => e.stopPropagation()}>
        {pending.kind === "keep" ? (
          <>
            <div className="modal-head">{t("Папка слишком большая для проверки")}</div>
            <div style={{ padding: 18, fontSize: 12.5, color: "var(--muted)" }}>
              {t("Папка слишком большая для проверки (>20 000 объектов) — скопировать без удаления исходников?")}
            </div>
            <div className="modal-foot">
              <span style={{ flex: 1 }} />
              <button type="button" className="btn-text" autoFocus onClick={() => finish({ kind: "cancel" })}>{t("Отмена")}</button>
              <button type="button" className="btn-accent" onClick={() => finish({ kind: "replace" })}>{t("Скопировать без удаления")}</button>
            </div>
          </>
        ) : pending.kind === "direct" ? (
          <>
            <div className="modal-head">{t("Нельзя создать временный файл")}</div>
            <div style={{ padding: 18, fontSize: 12.5, color: "var(--muted)" }}>
              {t("Нельзя создать временный файл в этой папке. Запись пойдёт напрямую, без копии: при обрыве связи файл останется повреждённым. Продолжить?")}
            </div>
            <div className="modal-foot">
              <span style={{ flex: 1 }} />
              <div className="btn-text" onClick={() => finish({ kind: "cancel" })}>{t("Отмена")}</div>
              <div className="btn-accent" onClick={() => finish({ kind: "replace" })}>{t("Продолжить")}</div>
            </div>
          </>
        ) : (
          <>
            <div className="modal-head">{t("Такое имя уже есть")}</div>
            <div style={{ padding: 18, fontSize: 12.5, color: "var(--muted)" }}>
              <span className="mono">{pending.name}</span>
              {!pending.canReplace && !pending.exclusive && <div style={{ marginTop: 8 }}>{t("Заменить нельзя: тип не совпадает")}</div>}
              {pending.canReplace && (
                <div style={{ marginTop: 8 }}>
                  {t("При обрыве связи во время замены файл может остаться записанным частично — полная новая версия сохранится рядом во временном файле")}
                </div>
              )}
            </div>
            <div className="modal-foot">
              <span style={{ flex: 1 }} />
              <div className="btn-text" onClick={() => finish({ kind: "cancel" })}>{t("Отмена")}</div>
              <div className="btn-text" onClick={() => finish({ kind: "copy", name: pending.copy })}>
                {pending.exclusive ? t("Сохранить под другим именем") : t("Сохранить как")} {pending.copy}
              </div>
              {pending.canReplace && <div className="btn-accent" onClick={() => finish({ kind: "replace" })}>{t("Заменить")}</div>}
            </div>
          </>
        )}
      </div>
    </div>
  ) : null;

  return { pick, confirmDirect, confirmKeep, dialog };
}
