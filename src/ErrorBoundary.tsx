import { Component, type ReactNode } from "react";
import { ipc } from "./ipc";
import { RU_EN, loadLang } from "./i18n";

interface State {
  failed: boolean;
}

export class ErrorBoundary extends Component<{ children: ReactNode; panel?: boolean }, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const en = loadLang() === "en";
    const t = (s: string) => (en ? RU_EN[s] ?? s : s);
    return (
      <div className="ex-state" role="alert" style={{ flex: 1, height: "100vh", gap: 14 }}>
        <div style={{ fontSize: 16 }}>{t("Ошибка интерфейса")}</div>
        <div style={{ display: "flex", gap: 10 }}>
          <button className="btn-accent" onClick={() => window.location.reload()}>{t("Перезагрузить интерфейс")}</button>
          {this.props.panel ? (
            <button className="btn-text" onClick={() => void ipc.panelInfo().then((p) => p && ipc.panelReturn(p.label)).catch(() => {})}>{t("Вернуть в главное окно")}</button>
          ) : (
            <button className="btn-text" onClick={() => void ipc.quitApp().catch(() => {})}>{t("Выйти")}</button>
          )}
        </div>
      </div>
    );
  }
}
