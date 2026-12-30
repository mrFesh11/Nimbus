import { useT } from "../i18n";

interface Props {
  onShow: () => void;
  onReturn: () => void;
}

export function PanelStub({ onShow, onReturn }: Props) {
  const t = useT();
  return (
    <div className="ex-state" style={{ flex: 1 }}>
      <div style={{ fontSize: 14, color: "var(--muted)" }}>{t("Панель открыта в отдельном окне")}</div>
      <div style={{ display: "flex", gap: 10, marginTop: 12 }}>
        <div className="btn-ghost" style={{ padding: "6px 14px", fontSize: 12.5 }} onClick={onShow}>
          {t("Показать окно")}
        </div>
        <div className="btn-ghost" style={{ padding: "6px 14px", fontSize: 12.5 }} onClick={onReturn}>
          {t("Вернуть сюда")}
        </div>
      </div>
    </div>
  );
}
