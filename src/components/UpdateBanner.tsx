import { useEffect, useState } from "react";
import { useT } from "../i18n";
import { updates } from "../updater";
import { useUpdateState } from "../updateCheck";

export function UpdateBanner() {
  const t = useT();
  const state = useUpdateState(updates);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    void updates.check();
  }, []);

  const installing = state.kind === "installing";
  const version = state.kind === "available" || state.kind === "installing" ? state.version : null;
  const installFailed = state.kind === "failed" && updates.hasPending();
  if ((!version && !installFailed) || dismissed) return null;

  return (
    <div className="update-banner">
      <span style={{ color: "var(--accent)" }}>↑</span>
      <span style={{ fontSize: 12.5 }}>
        {t("Доступно обновление")} {version && <b className="mono">{version}</b>}
      </span>
      {state.kind === "failed" && <span style={{ fontSize: 11, color: "var(--red)" }}>{state.detail}</span>}
      <span style={{ flex: 1 }} />
      <div className={"btn-accent" + (installing ? " disabled" : "")} style={{ padding: "6px 14px", fontSize: 12 }} onClick={() => void updates.install()}>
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
