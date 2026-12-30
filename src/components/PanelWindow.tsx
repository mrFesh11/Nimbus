import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { LangContext, loadLang, storeLang, useT, type Lang } from "../i18n";
import { ipc } from "../ipc";
import { parseAuthError } from "../authFlow";
import { emptyRuntime } from "../pollState";
import { DEFAULT_SETTINGS, applyAccent } from "../types";
import type { PanelInfo, Runtime, ServerCfg, Settings, Tab } from "../types";
import { TerminalPane } from "./TerminalPane";
import { Overview } from "./Overview";
import { ToastHost, useToasts } from "./Toasts";

const swallow = () => {};

export default function PanelWindow() {
  const [lang, setLangState] = useState<Lang>(loadLang);
  const setLang = useCallback((l: Lang) => {
    storeLang(l);
    setLangState(l);
  }, []);
  return (
    <LangContext.Provider value={{ lang, setLang }}>
      <PanelInner />
    </LangContext.Provider>
  );
}

function PanelInner() {
  const t = useT();
  const { toasts, toast } = useToasts();
  const [info, setInfo] = useState<PanelInfo | null | undefined>(undefined);
  const [server, setServer] = useState<ServerCfg | null | undefined>(undefined);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [runtime, setRuntime] = useState<Runtime | null>(null);

  useEffect(() => {
    let off = false;
    void (async () => {
      const [pi, cfg] = await Promise.all([ipc.panelInfo().catch(() => null), ipc.loadConfig().catch(() => null)]);
      if (off) return;
      const st = { ...DEFAULT_SETTINGS, ...(cfg?.settings ?? {}) };
      applyAccent(st.accent);
      setSettings(st);
      setServer(pi ? (cfg?.servers ?? []).find((s) => s.id === pi.serverId) ?? null : null);
      setInfo(pi);
    })();
    return () => {
      off = true;
    };
  }, []);

  useEffect(() => {
    if (info?.kind !== "monitor") return;
    let off = false;
    let unlisten: (() => void) | null = null;
    void (async () => {
      try {
        const u = await listen<Runtime>(`metrics-${info.serverId}`, (e) => setRuntime(e.payload));
        if (off) u();
        else unlisten = u;
        const snap = await ipc.metricsSnapshot(info.serverId);
        if (!off && snap) setRuntime((cur) => cur ?? snap);
      } catch {}
    })();
    return () => {
      off = true;
      unlisten?.();
    };
  }, [info]);

  const giveBack = () => {
    if (info) ipc.panelReturn(info.label).catch(swallow);
  };

  const authNote = useCallback(
    (_: ServerCfg, err: unknown): string | null =>
      parseAuthError(err) ? t("Введите пароль или подтвердите ключ в главном окне и нажмите «Переподключиться»") : null,
    [t]
  );

  if (info === undefined || server === undefined) return null;
  if (!info || !server)
    return (
      <div className="ex-state" style={{ height: "100%" }}>
        <div style={{ fontSize: 14, color: "var(--muted)" }}>{t(info ? "Сервер не найден" : "Панель не найдена")}</div>
      </div>
    );

  const tab: Tab = { id: info.tabId, serverId: info.serverId, mode: "terminal" };
  return (
    <div className="app">
    <div className="main">
      <div className="pane-head" style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>{server.name}</span>
        <span className="mono" style={{ fontSize: 11.5, color: "var(--dim)" }}>
          {info.kind === "terminal" ? t("Терминал") : t("Мониторинг")}
        </span>
        <span style={{ flex: 1 }} />
        <div className="btn-ghost" style={{ padding: "5px 12px", fontSize: 12 }} onClick={giveBack}>
          {t("Вернуть в главное окно")}
        </div>
      </div>
      {info.kind === "terminal" ? (
        <TerminalPane
          tab={tab}
          server={server}
          runtime={emptyRuntime()}
          visible
          onAuthError={authNote}
          toast={toast}
          osc52={settings.osc52 === true}
        />
      ) : runtime ? (
        <Overview server={server} runtime={runtime} toast={toast} />
      ) : (
        <div className="ex-state" style={{ flex: 1 }}>
          <span className="spin" style={{ width: 18, height: 18 }} />
          <div style={{ color: "var(--muted)" }}>{t("Ожидание данных из главного окна…")}</div>
        </div>
      )}
      <ToastHost toasts={toasts} />
    </div>
    </div>
  );
}
