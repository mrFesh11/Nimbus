import { useEffect, useState } from "react";
import { useT } from "../i18n";
import { updates } from "../updater";
import { guarded } from "../navGuard";
import { useUpdateState } from "../updateCheck";

export function UpdateBanner() {
  const t = useT();
  const state = useUpdateState(updates);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    void updates.check();
  }, []);

  const version = updates.pendingVersion();
  if (!version || dismissed) return null;

  const installing = state.kind === "installing";
  return (
    <div className="update-banner">
      <span style={{ color: "var(--accent)" }}>↑</span>
      <span style={{ fontSize: 12.5 }}>
        {t("Доступно обновление")} <b className="mono">{version}</b>
      </span>
      {state.kind === "failed" && state.phase === "install" && (
        <span style={{ fontSize: 11, color: "var(--red)" }}>{state.detail}</span>
      )}
      <span style={{ flex: 1 }} />
      <div
        className={"btn-accent" + (installing || state.kind === "checking" ? " disabled" : "")}
        style={{ padding: "6px 14px", fontSize: 12 }}
        onClick={() => guarded(() => void updates.install(), { rank: 1 })}
      >
        {state.kind === "installing" ? `${state.progress}%` : t("Обновить и перезапустить")}
      </div>
      {!installing && (
        <span className="btn-text" style={{ padding: "6px 10px", fontSize: 12 }} onClick={() => setDismissed(true)}>
          {t("Позже")}
        </span>
      )}
    </div>
  );
}
