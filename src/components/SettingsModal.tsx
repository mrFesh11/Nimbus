import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { ipc } from "../ipc";
import { updates } from "../updater";
import { useUpdateState, type FailReason } from "../updateCheck";
import { askClear, buildReport, cancelClear, confirmClear, fmtLogSize, type ClearState, type ConnLogInfo } from "../connLog";
import { useT, useLang } from "../i18n";
import type { Settings } from "../types";
import type { ToastFn } from "./Toasts";

const ACCENTS = ["#46a86e", "#5b93cc", "#a97bc4", "#c08a4a", "#4a9d9a", "#c85c58"];

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "9px 0", borderBottom: "1px solid var(--border2)" }}>
      <span style={{ flex: 1, fontSize: 13 }}>{label}</span>
      {children}
    </div>
  );
}

const FAIL_TEXT: Record<FailReason, string> = {
  network: "Нет сети",
  manifest: "Некорректный манифест обновлений",
  signature: "Подпись пакета не прошла проверку",
  other: "Не удалось проверить обновления",
};

function Toggle({ on, onClick }: { on: boolean; onClick: () => void }) {
  return (
    <span
      onClick={onClick}
      style={{
        width: 38, height: 21, borderRadius: 11, cursor: "pointer", flex: "none",
        background: on ? "var(--accent)" : "#2a2e36", position: "relative", transition: "background .15s",
      }}
    >
      <span style={{ position: "absolute", top: 2, left: on ? 19 : 2, width: 17, height: 17, borderRadius: "50%", background: "#fff", transition: "left .15s" }} />
    </span>
  );
}

export function SettingsModal({
  settings,
  setSettings,
  serverIds,
  onClose,
  toast,
}: {
  settings: Settings;
  serverIds: string[];
  setSettings: (fn: (s: Settings) => Settings) => void;
  onClose: () => void;
  toast: ToastFn;
}) {
  const t = useT();
  const { lang, setLang } = useLang();
  const [vault, setVault] = useState<{ exists: boolean; unlocked: boolean } | null>(null);
  const [vaultPw, setVaultPw] = useState<string | null>(null);
  const [version, setVersion] = useState("");
  const upd = useUpdateState(updates);
  const [logInfo, setLogInfo] = useState<ConnLogInfo | null>(null);
  const [clearState, setClearState] = useState<ClearState>("idle");
  const [report, setReport] = useState<string | null>(null);

  const refreshVault = () => ipc.vaultStatus().then(setVault).catch(() => {});
  useEffect(() => {
    refreshVault();
    getVersion().then(setVersion).catch(() => {});
  }, []);

  const refreshLog = () => ipc.connLogInfo().then(setLogInfo).catch(() => {});
  useEffect(() => {
    void refreshLog();
  }, []);

  const doClear = async () => {
    const r = await confirmClear(clearState, ipc.connLogClear);
    setClearState(r.state);
    if (r.error) toast(`${t("Ошибка:")} ${r.error}`, true);
    else if (r.cleared) toast(t("Журнал очищен"));
    void refreshLog();
  };

  const showReport = async () => {
    try {
      setReport(buildReport(await ipc.connLogExport(), serverIds));
    } catch (e) {
      toast(`${t("Ошибка:")} ${e}`, true);
    }
  };

  const num = (v: string, min: number, max: number, def: number) => {
    const n = parseInt(v);
    return isNaN(n) ? def : Math.min(max, Math.max(min, n));
  };

  const createVault = async () => {
    if (!vaultPw) return;
    try {
      await ipc.vaultCreate(vaultPw);
      toast(t("Хранилище создано"));
      setVaultPw(null);
      refreshVault();
    } catch (e) {
      toast(`${t("Ошибка:")} ${e}`, true);
    }
  };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="modal" style={{ width: 480, maxHeight: "86vh", display: "flex", flexDirection: "column" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          {t("Настройки")}
          <span className="modal-x" onClick={onClose}>×</span>
        </div>
        <div style={{ padding: "6px 18px 12px", overflowY: "auto" }}>
          <div className="sec-label" style={{ margin: "12px 0 2px" }}>{t("Опрос и уведомления")}</div>
          <Row label={t("Интервал опроса, сек")}>
            <input
              type="number"
              style={{ width: 70 }}
              value={settings.pollIntervalSec}
              onChange={(e) => setSettings((s) => ({ ...s, pollIntervalSec: num(e.target.value, 2, 300, 7) }))}
            />
          </Row>
          <Row label={t("Уведомлять об offline/online")}>
            <Toggle on={settings.notifyOffline} onClick={() => setSettings((s) => ({ ...s, notifyOffline: !s.notifyOffline }))} />
          </Row>
          <Row label={t("Уведомлять о превышении порогов")}>
            <Toggle on={settings.notifyThresholds} onClick={() => setSettings((s) => ({ ...s, notifyThresholds: !s.notifyThresholds }))} />
          </Row>

          <Row label={t("Разрешить серверу копировать в буфер (OSC 52)")}>
            <Toggle on={settings.osc52 === true} onClick={() => setSettings((s) => ({ ...s, osc52: s.osc52 !== true }))} />
          </Row>

          <div className="sec-label" style={{ margin: "16px 0 2px" }}>{t("Журнал подключений")}</div>
          <Row label={t("Вести журнал подключений")}>
            <Toggle on={settings.connLog !== false} onClick={() => setSettings((s) => ({ ...s, connLog: s.connLog === false }))} />
          </Row>
          <Row label={`${t("Размер журнала")}: ${logInfo ? fmtLogSize(logInfo.bytes) : "—"}`}>
            <div className="btn-ghost" style={{ padding: "5px 10px", fontSize: 11.5 }} onClick={() => void showReport()}>
              {t("Показать отчёт")}
            </div>
            {clearState === "confirm" ? (
              <>
                <div className="btn-ghost" style={{ padding: "5px 10px", fontSize: 11.5, color: "var(--red)" }} onClick={() => void doClear()}>
                  {t("Очистить")}?
                </div>
                <div className="btn-ghost" style={{ padding: "5px 10px", fontSize: 11.5 }} onClick={() => setClearState(cancelClear(clearState))}>
                  {t("Отмена")}
                </div>
              </>
            ) : (
              <div className="btn-ghost" style={{ padding: "5px 10px", fontSize: 11.5 }} onClick={() => setClearState(askClear(clearState))}>
                {t("Очистить")}
              </div>
            )}
          </Row>
          {report !== null && (
            <div style={{ padding: "8px 0" }}>
              <div style={{ fontSize: 11.5, color: "var(--muted)", marginBottom: 6 }}>
                {t("Предпросмотр: в отчёте нет адресов, логинов, путей и текстов ошибок")}
              </div>
              <textarea readOnly value={report} style={{ width: "100%", height: 140, fontSize: 11 }} className="mono" />
              <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                <div
                  className="btn-accent"
                  style={{ padding: "5px 12px", fontSize: 12 }}
                  onClick={() => navigator.clipboard.writeText(report).then(() => toast(t("Скопировано")), () => toast(t("Не удалось скопировать"), true))}
                >
                  {t("Скопировать")}
                </div>
                <div className="btn-ghost" style={{ padding: "5px 12px", fontSize: 12 }} onClick={() => setReport(null)}>
                  {t("Закрыть")}
                </div>
              </div>
            </div>
          )}

          <div className="sec-label" style={{ margin: "16px 0 2px" }}>{t("Пороги алертов, %")}</div>
          {(["cpuThreshold", "ramThreshold", "diskThreshold"] as const).map((k, i) => (
            <Row key={k} label={["CPU", "RAM", t("Диск")][i]}>
              <input
                type="number"
                style={{ width: 70 }}
                value={settings[k]}
                onChange={(e) => setSettings((s) => ({ ...s, [k]: num(e.target.value, 1, 100, 90) }))}
              />
            </Row>
          ))}

          <div className="sec-label" style={{ margin: "16px 0 6px" }}>{t("Внешний вид")}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "4px 0" }}>
            <span style={{ flex: 1, fontSize: 13 }}>{t("Акцент")}</span>
            <div style={{ display: "flex", gap: 8 }}>
              {ACCENTS.map((c) => (
                <span
                  key={c}
                  onClick={() => setSettings((s) => ({ ...s, accent: c }))}
                  style={{
                    width: 22, height: 22, borderRadius: 6, background: c, cursor: "pointer",
                    border: settings.accent === c ? "2px solid var(--text)" : "2px solid transparent",
                  }}
                />
              ))}
            </div>
          </div>
          <Row label={t("Язык")}>
            <div className="seg">
              {(["ru", "en"] as const).map((l) => (
                <div key={l} className={"seg-btn" + (lang === l ? " active" : "")} style={{ fontSize: 12, padding: "5px 12px" }} onClick={() => setLang(l)}>
                  {l.toUpperCase()}
                </div>
              ))}
            </div>
          </Row>

          <div className="sec-label" style={{ margin: "16px 0 6px" }}>{t("Хранилище паролей (vault)")}</div>
          {vault?.exists ? (
            <div style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12.5 }}>
              <span style={{ color: vault.unlocked ? "var(--green)" : "var(--yellow)" }}>
                ● {vault.unlocked ? t("разблокировано") : t("заблокировано")}
              </span>
              <span style={{ flex: 1 }} />
              {vault.unlocked && (
                <div className="btn-ghost" style={{ padding: "6px 12px", fontSize: 12 }} onClick={() => ipc.vaultLock().then(refreshVault)}>
                  {t("Заблокировать")}
                </div>
              )}
            </div>
          ) : vaultPw === null ? (
            <div>
              <div style={{ fontSize: 11.5, color: "var(--muted)", marginBottom: 8 }}>
                {t("Зашифрует пароли и passphrase на диске. Открывается мастер-паролем при запуске.")}
              </div>
              <div className="btn-ghost" style={{ padding: "7px 14px", fontSize: 12, display: "inline-block" }} onClick={() => setVaultPw("")}>
                {t("Создать хранилище")}
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", gap: 8 }}>
              <input
                type="password"
                autoFocus
                placeholder={t("Мастер-пароль")}
                value={vaultPw}
                onChange={(e) => setVaultPw(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && vaultPw && void createVault()}
              />
              <div className={"btn-accent" + (vaultPw ? "" : " disabled")} style={{ flex: "none" }} onClick={() => void createVault()}>
                {t("Создать")}
              </div>
            </div>
          )}
        </div>
        <div className="modal-foot">
          <span className="mono" style={{ fontSize: 11, color: "var(--dim)" }}>
            Nimbus{version ? ` v${version}` : ""}
          </span>
          <div
            className={"btn-ghost" + (upd.kind === "checking" || upd.kind === "installing" ? " disabled" : "")}
            style={{ padding: "5px 10px", fontSize: 11.5 }}
            onClick={() => void updates.check()}
          >
            {t("Проверить обновления")}
          </div>
          <span style={{ fontSize: 11, color: upd.kind === "failed" ? "var(--red)" : "var(--dim)" }}>
            {upd.kind === "checking" && t("Проверка обновлений…")}
            {upd.kind === "latest" && t("Установлена последняя версия")}
            {upd.kind === "available" && `${t("Доступно обновление")} ${upd.version}`}
            {upd.kind === "installing" && `${upd.progress}%`}
            {upd.kind === "failed" && t(FAIL_TEXT[upd.reason])}
            {upd.kind !== "checking" && updates.lastSuccess() !== null && ` · ${t("последняя успешная проверка")}: ${new Date(updates.lastSuccess()!).toLocaleString()}`}
          </span>
          <span style={{ flex: 1 }} />
          <div className="btn-accent" onClick={onClose}>{t("Готово")}</div>
        </div>
      </div>
    </div>
  );
}
