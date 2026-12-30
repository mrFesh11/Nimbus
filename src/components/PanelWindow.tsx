import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { LangContext, loadLang, storeLang, useT, type Lang } from "../i18n";
import { ipc } from "../ipc";
import { parseAuthError } from "../authFlow";
import { emptyRuntime } from "../pollState";
import { DEFAULT_SETTINGS, applyAccent } from "../types";
import type { PanelInfo, Runtime, ServerCfg, Settings, Tab } from "../types";
import { TerminalPane } from "./TerminalPane";
import { HostKeyDialog, SecretPrompt, type HostKeyReq, type SecretReq } from "./AuthDialogs";
import { Overview } from "./Overview";
import { ToastHost, useToasts } from "./Toasts";

const swallow = () => {};

export const CONFIG_CHANGED = "config-changed";

export default function PanelWindow() {
  const [lang, setLangState] = useState<Lang>(loadLang);
  useEffect(() => {
    const refresh = () => setLangState(loadLang());
    const onStorage = (e: StorageEvent) => {
      if (e.key === "sd-lang" || e.key === null) refresh();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", refresh);
    };
  }, []);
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
  const [secretPrompt, setSecretPrompt] = useState<SecretReq | null>(null);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyReq | null>(null);
  const [vaultUnlocked, setVaultUnlocked] = useState(false);
  const [reconnectSignal, setReconnectSignal] = useState(0);
  const infoRef = useRef(info);
  infoRef.current = info;

  useEffect(() => {
    let off = false;
    const load = async (first: boolean) => {
      const [pi, cfg] = await Promise.all([
        first ? ipc.panelInfo().catch(() => null) : Promise.resolve(infoRef.current ?? null),
        ipc.loadConfig().catch(() => null),
      ]);
      if (off) return;
      const st = { ...DEFAULT_SETTINGS, ...(cfg?.settings ?? {}) };
      applyAccent(st.accent);
      setSettings(st);
      const srv = pi ? (cfg?.servers ?? []).find((s) => s.id === pi.serverId) ?? null : null;
      setServer((cur) => (first || !cur || srv ? srv : cur));
      if (first) setInfo(pi);
    };
    void load(true);
    let unlisten: (() => void) | null = null;
    Promise.resolve()
      .then(() => listen(CONFIG_CHANGED, () => void load(false)))
      .then((u) => {
        if (off) u();
        else unlisten = u;
      })
      .catch(swallow);
    Promise.resolve()
      .then(() => ipc.vaultStatus())
      .then((v) => {
        if (!off) setVaultUnlocked(v?.unlocked === true);
      })
      .catch(swallow);
    return () => {
      off = true;
      unlisten?.();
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

  const authNote = useCallback((srv: ServerCfg, err: unknown): string | null => {
    const ev = parseAuthError(err);
    if (!ev) return null;
    if (ev.kind === "hostkey") {
      setHostKeyPrompt((cur) => cur ?? { serverName: srv.name, label: ev.label, known: ev.known, got: ev.got });
      return "проверка ключа сервера";
    }
    setSecretPrompt((cur) => cur ?? { serverName: srv.name, secretKey: ev.secretKey, kind: ev.kind, wrong: ev.wrong });
    return ev.kind === "password" ? "нужен пароль" : "нужна passphrase";
  }, []);

  const submitSecret = useCallback(
    async (value: string, remember: boolean) => {
      const p = secretPrompt;
      if (!p) return;
      if (remember) {
        try {
          await ipc.vaultStore(p.secretKey, value);
        } catch (e) {
          toast(`${t("Не удалось сохранить пароль в хранилище")}: ${String(e)}`, true);
          await ipc.provideSecret(p.secretKey, value).catch(swallow);
        }
      } else await ipc.provideSecret(p.secretKey, value).catch(swallow);
      setSecretPrompt(null);
      setReconnectSignal((n) => n + 1);
    },
    [secretPrompt, toast, t]
  );

  const acceptHostKey = useCallback(async () => {
    const p = hostKeyPrompt;
    if (!p) return;
    await ipc.trustHostKey(p.label, p.got).catch(swallow);
    setHostKeyPrompt(null);
    setReconnectSignal((n) => n + 1);
  }, [hostKeyPrompt]);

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
          reconnectSignal={reconnectSignal}
          attachOnly
        />
      ) : runtime ? (
        <Overview server={server} runtime={runtime} toast={toast} />
      ) : (
        <div className="ex-state" style={{ flex: 1 }}>
          <span className="spin" style={{ width: 18, height: 18 }} />
          <div style={{ color: "var(--muted)" }}>{t("Ожидание данных из главного окна…")}</div>
        </div>
      )}
      {secretPrompt && (
        <SecretPrompt req={secretPrompt} vaultUnlocked={vaultUnlocked} onSubmit={submitSecret} onCancel={() => setSecretPrompt(null)} />
      )}
      {hostKeyPrompt && <HostKeyDialog req={hostKeyPrompt} onAccept={acceptHostKey} onReject={() => setHostKeyPrompt(null)} />}
      <ToastHost toasts={toasts} />
    </div>
    </div>
  );
}
