import { record, forget, prune } from "./history";
import { AgentAuto } from "./agent/auto";
import { invalidateAgent, metaOf, syncNow } from "./agent/api";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { guarded } from "./navGuard";
import { setCloseNotice } from "./windowEvents";
import { ipc } from "./ipc";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { LangContext, loadLang, storeLang, useT, type Lang } from "./i18n";
import { nextTerminalNumber, removeServerTabs, tabTitle } from "./tabState";
import { usePanels } from "./usePanels";
import { connChanged, hasPanels, panelErrorText, panelKind } from "./panelState";
import { PanelStub } from "./components/PanelStub";
import { PollEngine, connKey, emptyRuntime, saveAction } from "./pollState";
import type { Runtime, ServerCfg, Settings, Snippet, Tab, TabMode } from "./types";
import { DEFAULT_SETTINGS, applyAccent } from "./types";
import { Sidebar, Rail } from "./components/Sidebar";
import { TabBar } from "./components/TabBar";
import { ModeBar } from "./components/ModeBar";
import { isServerMode } from "./modes";
import { ordered } from "./serverOrder";
import { TerminalPane } from "./components/TerminalPane";
import { Overview } from "./components/Overview";
import { Explorer } from "./components/Explorer";
import { FilesView } from "./components/FilesView";
import { SnippetsView } from "./components/SnippetsView";
import { Palette } from "./components/Palette";
import { ServerModal } from "./components/ServerModal";
import { EmptyState } from "./components/EmptyState";
import { ToastHost, useToasts } from "./components/Toasts";
import { SecretPrompt, HostKeyDialog, type SecretReq, type HostKeyReq } from "./components/AuthDialogs";
import { ImportModal } from "./components/ImportModal";
import { UpdateBanner } from "./components/UpdateBanner";
import { SettingsModal } from "./components/SettingsModal";
import { Dashboard } from "./components/Dashboard";
import { LiveMetrics } from "./components/LiveMetrics";
import { HealthView } from "./components/HealthView";
import { parseAuthError } from "./authFlow";
import { PaneMemory } from "./paneMemory";
import { BusyPaths } from "./busyPaths";
import { localCaseInsensitive } from "./fileNames";

export const uid = () => Math.random().toString(36).slice(2, 10);

const DEFAULT_SNIPPETS: Snippet[] = [
  { id: "sn1", title: "Docker: очистить неиспользуемое", cmd: "docker system prune -af", tags: ["docker", "cleanup"] },
  { id: "sn2", title: "Дисковое пространство", cmd: "df -h /", tags: ["monitoring"] },
  { id: "sn3", title: "Топ процессов по CPU", cmd: "ps aux --sort=-%cpu | head -6", tags: ["monitoring"] },
  { id: "sn4", title: "Активные docker-контейнеры", cmd: "docker ps --format 'table {{.Names}}\\t{{.Status}}'", tags: ["docker"] },
  { id: "sn5", title: "Обновить пакеты", cmd: "sudo apt update && sudo apt upgrade -y", tags: ["system"] },
  { id: "sn6", title: "Топ процессов по памяти", cmd: "ps aux --sort=-%mem | head -6", tags: ["monitoring"] },
  { id: "sn7", title: "Docker: потребление ресурсов", cmd: "docker stats --no-stream", tags: ["docker", "monitoring"] },
  { id: "sn8", title: "Docker: занятое место", cmd: "docker system df", tags: ["docker", "monitoring"] },
  { id: "sn9", title: "Открытые порты и процессы", cmd: "ss -tulpn", tags: ["network", "security"] },
  { id: "sn10", title: "Публичный IP", cmd: "curl -s --max-time 5 ifconfig.me && echo", tags: ["network"] },
  { id: "sn11", title: "Статистика сетевых интерфейсов", cmd: "ip -s -h link", tags: ["network"] },
  { id: "sn12", title: "UFW: статус файрвола", cmd: "sudo ufw status verbose", tags: ["security", "network"] },
  { id: "sn13", title: "Упавшие systemd-сервисы", cmd: "systemctl --failed --no-pager", tags: ["system", "monitoring"] },
  { id: "sn14", title: "Ошибки в журнале за час", cmd: "journalctl -p err --since '-1h' --no-pager | tail -30", tags: ["logs", "system"] },
  { id: "sn15", title: "Неудачные SSH-попытки за сутки", cmd: "journalctl -u ssh -u sshd --since '-24h' --no-pager 2>/dev/null | grep -iE 'failed|invalid' | tail -20", tags: ["security", "logs"] },
  { id: "sn16", title: "Последние входы в систему", cmd: "last -n 10 -w", tags: ["security"] },
  { id: "sn17", title: "Fail2ban: статус sshd", cmd: "sudo fail2ban-client status sshd 2>/dev/null || echo 'fail2ban не установлен'", tags: ["security"] },
  { id: "sn18", title: "Самые тяжёлые директории в /", cmd: "sudo du -xh --max-depth=1 / 2>/dev/null | sort -hr | head -15", tags: ["monitoring", "cleanup"] },
  { id: "sn19", title: "Файлы больше 100 МБ", cmd: "sudo find / -xdev -type f -size +100M -exec du -h {} + 2>/dev/null | sort -hr | head -10", tags: ["cleanup"] },
  { id: "sn20", title: "Доступные обновления", cmd: "apt list --upgradable 2>/dev/null | tail -n +2", tags: ["system"] },
  { id: "sn21", title: "Нужна ли перезагрузка", cmd: "[ -f /var/run/reboot-required ] && cat /var/run/reboot-required || echo 'перезагрузка не требуется'", tags: ["system"] },
  { id: "sn22", title: "Версия ОС и ядра", cmd: "uname -srmo && grep PRETTY_NAME /etc/os-release", tags: ["system"] },
  { id: "sn23", title: "Certbot: сертификаты и сроки", cmd: "sudo certbot certificates 2>/dev/null | grep -E 'Name|Expiry' || echo 'certbot не установлен'", tags: ["security", "web"] },
  { id: "sn24", title: "Активные соединения (сводка)", cmd: "ss -s", tags: ["network", "monitoring"] },
];

export default function App() {
  const [lang, setLangState] = useState<Lang>(loadLang);
  const setLang = useCallback((l: Lang) => {
    storeLang(l);
    setLangState(l);
  }, []);
  return (
    <LangContext.Provider value={{ lang, setLang }}>
      <AppInner />
    </LangContext.Provider>
  );
}

function AppInner() {
  const t = useT();
  const [servers, setServers] = useState<ServerCfg[]>([]);
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const [serverOrder, setServerOrder] = useState<string[]>([]);
  const [runtimes, setRuntimes] = useState<Record<string, Runtime>>({});
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [palette, setPalette] = useState(false);
  const [serverModal, setServerModal] = useState<ServerCfg | "new" | null>(null);
  const [pendingSave, setPendingSave] = useState<{ cfg: ServerCfg; count: number } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [vaultLocked, setVaultLocked] = useState(false);
  const [vaultUnlocked, setVaultUnlocked] = useState(false);
  const [vaultPw, setVaultPw] = useState("");
  const [vaultErr, setVaultErr] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [secretPrompt, setSecretPrompt] = useState<(SecretReq & { serverId: string }) | null>(null);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<(HostKeyReq & { serverId: string }) | null>(null);
  const { toasts, toast } = useToasts();
  useEffect(() => {
    setCloseNotice((text) => toast(t(text), true));
    return () => setCloseNotice(null);
  }, [toast, t]);
  const errToastAt = useRef<Record<string, number>>({});
  const toastThrottled = useCallback((text: string) => {
    const now = Date.now();
    if (now - (errToastAt.current[text] ?? 0) < 30000) return;
    errToastAt.current[text] = now;
    toast(text, true);
  }, [toast]);

  const secretPromptRef = useRef(secretPrompt);
  secretPromptRef.current = secretPrompt;
  const hostKeyPromptRef = useRef(hostKeyPrompt);
  hostKeyPromptRef.current = hostKeyPrompt;

  const serversRef = useRef(servers);
  serversRef.current = servers;
  const runtimesRef = useRef(runtimes);
  runtimesRef.current = runtimes;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const { detached, detach, giveBack, detaching, hasMonitor, ready: panelsReady } = usePanels(runtimes);
  const detachedRef = useRef(detached);
  detachedRef.current = detached;
  const monitorOpenRef = useRef(hasMonitor);
  monitorOpenRef.current = hasMonitor;
  const paneMemory = useRef(new PaneMemory());
  const busyPaths = useRef(new BusyPaths(localCaseInsensitive()));

  useEffect(() => {
    ipc.vaultStatus()
      .then((v) => {
        setVaultUnlocked(v.unlocked);
        if (v.exists && !v.unlocked) setVaultLocked(true);
      })
      .catch(() => {});
  }, []);

  const unlockVault = useCallback(async () => {
    if (!vaultPw) return;
    try {
      await ipc.vaultUnlock(vaultPw);
      setVaultLocked(false);
      setVaultUnlocked(true);
      setVaultPw("");
      setVaultErr("");
      serversRef.current.forEach((s) => setTimeout(() => void pollServer(s), 50));
    } catch (e) {
      setVaultErr(/WRONG_PASSWORD/.test(String(e)) ? "Неверный пароль" : String(e));
    }
  }, [vaultPw]);

  const notify = useCallback(async (title: string, body: string) => {
    try {
      let granted = await isPermissionGranted();
      if (!granted) granted = (await requestPermission()) === "granted";
      if (granted) sendNotification({ title, body });
    } catch {}
  }, []);

  useEffect(() => {
    ipc.loadConfig().then((cfg) => {
      const srv = cfg?.servers ?? [];
      setServers(srv);
      setServerOrder(Array.isArray(cfg?.serverOrder) ? cfg.serverOrder : []);
      const saved = cfg?.snippets ?? [];
      const ids = new Set(saved.map((s) => s.id));
      setSnippets([...saved, ...DEFAULT_SNIPPETS.filter((s) => !ids.has(s.id))]);
      const st = { ...DEFAULT_SETTINGS, ...(cfg?.settings ?? {}) };
      setSettings(st);
      applyAccent(st.accent);
      engine.init(srv);
      try {
        const st = JSON.parse(localStorage.getItem("sd-tabs") || "null");
        if (st?.tabs?.length) {
          const valid: Tab[] = st.tabs.filter(
            (tb: Tab) => tb.serverId === null || srv.some((s) => s.id === tb.serverId)
          );
          setTabs(valid);
          setActiveTabId(
            valid.some((tb) => tb.id === st.activeTabId) ? st.activeTabId : valid[0]?.id ?? null
          );
        }
      } catch {}
      void ipc.connLogSetEnabled(st.connLog !== false).catch(() => {}).then(() => setLoaded(true));
    }).catch((e) => setConfigError(String(e)));
  }, []);

  useEffect(() => {
    if (loaded)
      ipc
        .saveConfig({ servers, snippets, settings, serverOrder })
        .catch((e) => toastThrottled(`${t("Не удалось сохранить настройки")}: ${String(e)}`));
  }, [servers, snippets, settings, serverOrder, loaded, toastThrottled, t]);

  useEffect(() => {
    if (loaded) ipc.connLogSetEnabled(settings.connLog !== false).catch(() => {});
  }, [loaded, settings.connLog]);

  useEffect(() => {
    applyAccent(settings.accent);
  }, [settings.accent]);

  useEffect(() => {
    if (loaded) localStorage.setItem("sd-tabs", JSON.stringify({ tabs, activeTabId }));
  }, [tabs, activeTabId, loaded]);

  const handleAuthError = useCallback((server: ServerCfg, err: unknown): string | null => {
    const ev = parseAuthError(err);
    if (!ev) return null;
    if (ev.kind === "hostkey") {
      if (!hostKeyPromptRef.current)
        setHostKeyPrompt({ serverId: server.id, serverName: server.name, label: ev.label, known: ev.known, got: ev.got });
      return "проверка ключа сервера";
    }
    if (!secretPromptRef.current || secretPromptRef.current.serverId !== server.id)
      setSecretPrompt({
        serverId: server.id,
        serverName: server.name,
        secretKey: ev.secretKey,
        kind: ev.kind,
        wrong: ev.wrong,
      });
    return ev.kind === "password" ? "нужен пароль" : "нужна passphrase";
  }, []);

  const prunedRef = useRef(false);
  useEffect(() => {
    if (!loaded || !panelsReady || prunedRef.current) return;
    prunedRef.current = true;
    const keep = tabs.filter((x) => x.mode === "terminal").map((x) => x.id);
    Promise.resolve()
      .then(() => ipc.termPrune(keep))
      .catch(() => {});
  }, [loaded, panelsReady, tabs]);

  const historyError = useCallback(() => toastThrottled("Не удалось обновить локальную историю метрик"), [toastThrottled]);
  const historyErrorRef = useRef(historyError);
  historyErrorRef.current = historyError;
  useEffect(() => {
    if (!loaded || typeof indexedDB === "undefined") return;
    const clean = () => void prune().catch(historyErrorRef.current);
    clean();
    const timer = setInterval(clean, 3600000);
    return () => clearInterval(timer);
  }, [loaded]);

  const handleAuthRef = useRef(handleAuthError);
  handleAuthRef.current = handleAuthError;
  const engine = useMemo(
    () =>
      new PollEngine({
        fetch: (s, cmd) => ipc.poll(s, cmd),
        publish: setRuntimes,
        archive: (id, m) => void record(id, m).catch(historyErrorRef.current),
        settings: () => settingsRef.current,
        notify: (title, body) => void notify(title, body),
        friendly: (s, e) => handleAuthRef.current(s, e),
      }),
    [notify]
  );

  const agentAuto = useMemo(
    () =>
      new AgentAuto({
        installed: (s) => metaOf(s).then((m) => m.installed),
        sync: syncNow,
        key: (s) => JSON.stringify([s.id, connKey(s)]),
        onError: () => toastThrottled("Не удалось догрузить историю агента"),
      }),
    [toastThrottled]
  );
  useEffect(() => {
    if (!loaded || typeof indexedDB === "undefined") return;
    agentAuto.tick(serversRef.current, runtimes, Date.now());
  }, [loaded, runtimes, agentAuto]);

  const pollServer = useCallback(async (s: ServerCfg, withDocker?: boolean) => {
    const docker = withDocker ?? tabsRef.current.some((t) => t.serverId === s.id && t.mode === "overview");
    await engine.poll(s, docker);
  }, [engine]);

  useEffect(() => {
    if (!loaded) return;
    let stop = false;
    let n = 0;
    const cycle = (force = false) => {
      if (stop || (document.visibilityState === "hidden" && !force && !monitorOpenRef.current)) return;
      engine.beginCycle(Date.now(), settingsRef.current.pollIntervalSec);
      n++;
      serversRef.current.forEach((s) => {
        const st = runtimesRef.current[s.id]?.status ?? "unknown";
        if (st === "offline" && n % 4 !== 1) return;
        void pollServer(s);
      });
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") cycle(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    cycle(true);
    const iv = setInterval(() => cycle(), Math.max(2, settings.pollIntervalSec) * 1000);
    return () => {
      stop = true;
      clearInterval(iv);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [loaded, pollServer, engine, settings.pollIntervalSec]);

  useEffect(() => {
    const live = new Map<string, string>();
    for (const tb of tabs) {
      const s = servers.find((x) => x.id === tb.serverId);
      if (s) live.set(tb.id, connKey(s));
    }
    paneMemory.current.retain(live);
  }, [tabs, servers]);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;

  const openTabNow = useCallback((serverId: string | null, mode: TabMode) => {
    setTabs((ts) => {
      const existing = ts.find((t) => t.serverId === serverId && t.mode === mode);
      if (existing) {
        setActiveTabId(existing.id);
        return ts;
      }
      const tab: Tab = { id: "t" + uid(), serverId, mode };
      setActiveTabId(tab.id);
      return [...ts, tab];
    });
    if (mode === "overview" && serverId) {
      const s = serversRef.current.find((x) => x.id === serverId);
      if (s) void pollServer(s, true);
    }
    setPalette(false);
  }, [pollServer]);
  const openTab = useCallback((serverId: string | null, mode: TabMode) => guarded(() => openTabNow(serverId, mode)), [openTabNow]);
  const newTerminal = useCallback((serverId: string) => guarded(() => {
    const tab: Tab = { id: "t" + uid(), serverId, mode: "terminal", n: nextTerminalNumber(tabsRef.current, serverId) };
    setTabs((ts) => [...ts, tab]);
    setActiveTabId(tab.id);
    setPalette(false);
  }), []);
  const detachTab = useCallback((tab: Tab) => {
    const kind = panelKind(tab);
    const srv = serversRef.current.find((s) => s.id === tab.serverId);
    if (!kind || !srv) return;
    return detach(kind, tab.id, srv.id, `Nimbus — ${tabTitle(tab, srv.name)}`).catch((e) =>
      toast(`${t("Не удалось открыть отдельное окно")}: ${panelErrorText(t, e)}`, true)
    );
  }, [detach, toast, t]);
  const showPanel = useCallback((tabId: string) => {
    const p = detachedRef.current[tabId];
    if (p) ipc.panelFocus(p.label).catch(() => {});
  }, []);
  const selectTab = useCallback((id: string) => guarded(() => setActiveTabId(id)), []);

  const closeTabNow = useCallback((id: string) => {
    giveBack(id);
    if (tabsRef.current.some((t) => t.id === id && t.mode === "terminal")) ipc.termClose(id).catch(() => {});
    setTabs((ts) => {
      const idx = ts.findIndex((t) => t.id === id);
      const next = ts.filter((t) => t.id !== id);
      setActiveTabId((cur) =>
        cur === id ? (next.length ? next[Math.min(idx, next.length - 1)].id : null) : cur
      );
      return next;
    });
  }, [giveBack]);
  const closeTab = useCallback((id: string) => (id === activeTabIdRef.current ? guarded(() => closeTabNow(id)) : closeTabNow(id)), [closeTabNow]);

  const applySave = useCallback(async (cfg: ServerCfg, renew: boolean) => {
    const termTabs = tabsRef.current.filter((x) => x.serverId === cfg.id && x.mode === "terminal");
    const prev = serversRef.current.find((s) => s.id === cfg.id);
    if (prev && (hasPanels(detachedRef.current, cfg.id) || detaching(cfg.id)) && connChanged(prev, cfg)) await ipc.panelCloseServer(cfg.id).catch(() => {});
    if (renew) await Promise.all(termTabs.map((x) => ipc.termClose(x.id).catch(() => {})));
    const old = serversRef.current.find(s => s.id === cfg.id);
    if (old && (old.host !== cfg.host || old.port !== cfg.port || old.user !== cfg.user)) {
      invalidateAgent(cfg.id);
      if (old.host !== cfg.host || old.port !== cfg.port) void forget(cfg.id).catch(historyErrorRef.current);
    }
    const act = saveAction(engine.save(cfg));
    if (act.disconnect) await ipc.disconnect(cfg.id, cfg).catch(() => {});
    setServers((ss) => {
      const i = ss.findIndex((s) => s.id === cfg.id);
      if (i >= 0) return ss.map((s) => (s.id === cfg.id ? cfg : s));
      return [...ss, cfg];
    });
    setServerModal(null);
    setPendingSave(null);
    if (renew && termTabs.length) {
      const fresh = new Map(termTabs.map((x) => [x.id, "t" + uid()]));
      setTabs((ts) => ts.map((x) => (fresh.has(x.id) ? { ...x, id: fresh.get(x.id)! } : x)));
      setActiveTabId((cur) => (cur !== null && fresh.has(cur) ? fresh.get(cur)! : cur));
    }
    if (act.poll) void pollServer(cfg);
  }, [pollServer, engine, detaching]);

  const saveServer = useCallback((cfg: ServerCfg) => {
    const old = serversRef.current.find((s) => s.id === cfg.id);
    if (old && connKey(old) !== connKey(cfg)) {
      guarded(() => {
        const count = tabsRef.current.filter(
          (x) => x.serverId === cfg.id && (x.mode === "terminal" || x.mode === "files" || x.mode === "explorer")
        ).length;
        if (count > 0) setPendingSave({ cfg, count });
        else void applySave(cfg, false);
      });
      return;
    }
    void applySave(cfg, false);
  }, [applySave]);

  const deleteServer = useCallback((id: string) => guarded(() => {
    tabsRef.current.filter((x) => x.serverId === id).forEach((x) => giveBack(x.id));
    if (hasPanels(detachedRef.current, id) || detaching(id)) ipc.panelCloseServer(id).catch(() => {});
    setServers((ss) => ss.filter((s) => s.id !== id));
    setServerOrder((o) => o.filter((x) => x !== id));
    tabsRef.current
      .filter((x) => x.serverId === id && x.mode === "terminal")
      .forEach((x) => ipc.termClose(x.id).catch(() => {}));
    const r = removeServerTabs(tabsRef.current, activeTabIdRef.current, id);
    setTabs(r.tabs);
    setActiveTabId(r.activeId);
    invalidateAgent(id);
    engine.remove(id);
    void forget(id).catch(historyErrorRef.current);
    setServerModal(null);
    ipc.disconnect(id).catch(() => {});
  }), [engine, giveBack, detaching]);

  const submitSecret = useCallback(async (value: string, remember: boolean) => {
    const p = secretPromptRef.current;
    if (!p) return;
    if (remember) {
      try {
        await ipc.vaultStore(p.secretKey, value);
      } catch (e) {
        toastThrottled(`${t("Не удалось сохранить пароль в хранилище")}: ${String(e)}`);
        await ipc.provideSecret(p.secretKey, value).catch(() => {});
      }
    } else await ipc.provideSecret(p.secretKey, value).catch(() => {});
    setSecretPrompt(null);
    const s = serversRef.current.find((x) => x.id === p.serverId);
    if (s) setTimeout(() => void pollServer(s), 50);
  }, [pollServer, toastThrottled, t]);

  const acceptHostKey = useCallback(async () => {
    const p = hostKeyPromptRef.current;
    if (!p) return;
    await ipc.trustHostKey(p.label, p.got).catch(() => {});
    setHostKeyPrompt(null);
    const s = serversRef.current.find((x) => x.id === p.serverId);
    if (s) setTimeout(() => void pollServer(s), 50);
  }, [pollServer]);

  const importServers = useCallback((incoming: ServerCfg[]) => {
    setServers((ss) => {
      const seen = new Set(ss.map((s) => `${s.host}:${s.port}`));
      const fresh = incoming.filter((s) => !seen.has(`${s.host}:${s.port}`));
      fresh.forEach((s) => engine.save(s));
      if (fresh.length) toast(`Импортировано серверов: ${fresh.length}`);
      return [...ss, ...fresh];
    });
    setImportOpen(false);
  }, [toast]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        const inEditor = !!(e.target as Element | null)?.closest?.(".editor-area");
        const overlay = !palette && !!document.querySelector?.(".overlay");
        if (inEditor || overlay) return;
        e.preventDefault();
        setPalette((p) => !p);
      } else if ((e.ctrlKey || e.metaKey) && /^[1-9]$/.test(e.key)) {
        const t = tabs[+e.key - 1];
        if (t && !(e.target as Element | null)?.closest?.(".editor-area")) {
          e.preventDefault();
          selectTab(t.id);
        }
      } else if (e.key === "Escape") {
        setPalette(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tabs, selectTab, palette]);

  const shownServers = useMemo(() => ordered(servers, serverOrder), [servers, serverOrder]);

  const serverOf = (t: Tab | null) => servers.find((s) => s.id === t?.serverId) ?? null;
  const terminalTabs = tabs.filter((t) => t.mode === "terminal");
  const view = activeTab?.mode;
  const viewServer = serverOf(activeTab);

  const content = useMemo(() => {
    if (!activeTab) return null;
    if (view === "dashboard")
      return <Dashboard
          servers={shownServers}
          runtimes={runtimes}
          onOpen={(id) => openTab(id, "overview")}
          onReorder={setServerOrder}
        />;
    if (view === "metrics") return (
      <LiveMetrics pollIntervalSec={settings.pollIntervalSec} servers={shownServers} runtimes={runtimes}
        thresholds={{ cpu: settings.cpuThreshold, ram: settings.ramThreshold, disk: settings.diskThreshold }}
        onOpen={(id) => openTab(id, "overview")}
        onRefresh={(server) => void pollServer(server)} />
    );
    if (view === "health") return <HealthView toast={toast} />;
    if (activeTab.mode !== "terminal" && !viewServer && activeTab.mode !== "snippets") return null;
    if (!panelsReady && view === "overview") return null;
    switch (view) {
      case "overview":
        if (detached[activeTab.id])
          return <PanelStub onShow={() => showPanel(activeTab.id)} onReturn={() => giveBack(activeTab.id)} />;
        return (
          <Overview
            key={activeTab.id}
            server={viewServer!}
            runtime={runtimes[viewServer!.id] ?? emptyRuntime()}
            onRefresh={() => void pollServer(viewServer!)}
            onDetach={() => detachTab(activeTab)}
            toast={toast}
          />
        );
      case "explorer":
        return <Explorer key={`${activeTab.id}|${connKey(viewServer!)}`} server={viewServer!} toast={toast} memory={paneMemory.current} tabId={activeTab.id} busy={busyPaths.current} />;
      case "files":
        return <FilesView
            key={`${activeTab.id}|${connKey(viewServer!)}`}
            server={viewServer!}
            toast={toast}
            memory={paneMemory.current}
            tabId={activeTab.id}
            busy={busyPaths.current}
          />;
      case "snippets":
        return (
          <SnippetsView
            snippets={snippets}
            setSnippets={setSnippets}
            servers={servers}
            runtimes={runtimes}
            toast={toast}
          />
        );
      default:
        return null;
    }
  }, [panelsReady, activeTab?.id, view, viewServer, settings, runtimes, snippets, servers, shownServers, pollServer, toast, openTab, detached, detachTab, showPanel, giveBack]);

  return (
    <div className="app">
      <UpdateBanner />
      {collapsed ? (
        <Rail
          servers={shownServers}
          runtimes={runtimes}
          onExpand={() => setCollapsed(false)}
          onServer={(s) => openTab(s.id, "terminal")}
          onOpenTab={openTab}
          onNewTerminal={newTerminal}
          onEdit={(s) => setServerModal(s)}
          onAdd={() => setServerModal("new")}
        />
      ) : (
        <Sidebar
          servers={shownServers}
          runtimes={runtimes}
          snippets={snippets}
          activeServerId={activeTab?.serverId ?? null}
          onCollapse={() => setCollapsed(true)}
          onOpenTab={openTab}
          onNewTerminal={newTerminal}
          onReorder={setServerOrder}
          onAdd={() => setServerModal("new")}
          onImport={() => setImportOpen(true)}
          onEdit={(s) => setServerModal(s)}
          onPalette={() => setPalette(true)}
          onSnippets={() => openTab(null, "snippets")}
          onDashboard={() => openTab(null, "dashboard")}
          onHealth={() => openTab(null, "health")}
          onSettings={() => setSettingsOpen(true)}
        />
      )}

      <div className="main">
        {tabs.length > 0 && (
          <TabBar
            tabs={tabs}
            servers={servers}
            runtimes={runtimes}
            activeTabId={activeTabId}
            onSelect={selectTab}
            onClose={closeTab}
            onPlus={() => setPalette(true)}
            onNewTerminal={newTerminal}
          />
        )}

        {activeTab && viewServer && isServerMode(activeTab.mode) && (
          <ModeBar server={viewServer} mode={activeTab.mode} onOpen={openTab} />
        )}

        {terminalTabs.map((t) => {
          const srv = servers.find((s) => s.id === t.serverId);
          if (!srv) return null;
          if (!panelsReady) return null;
          if (detached[t.id])
            return t.id === activeTabId ? (
              <PanelStub key={t.id} onShow={() => showPanel(t.id)} onReturn={() => giveBack(t.id)} />
            ) : null;
          return (
            <TerminalPane
              key={t.id}
              tab={t}
              server={srv}
              runtime={runtimes[srv.id] ?? emptyRuntime()}
              visible={t.id === activeTabId}
              onAuthError={handleAuthError}
              toast={toast}
              osc52={settings.osc52 === true}
              onDetach={detachTab}
            />
          );
        })}

        {view !== "terminal" && content}

        {servers.length === 0 && tabs.length === 0 && loaded && (
          <EmptyState onAdd={() => setServerModal("new")} onDemo={() => openTab(null, "health")} />
        )}
        {configError !== null && (
          <div className="ex-state" role="alert" style={{ flex: 1 }}>
            <div style={{ fontSize: 14, color: "var(--red)" }}>{t("Не удалось прочитать настройки, изменения не будут сохранены")}</div>
            <div className="mono" style={{ fontSize: 11.5, color: "var(--muted)" }}>config.json: {configError}</div>
            <div style={{ fontSize: 12.5, color: "var(--muted)" }}>{t("Файл не изменён. Исправьте его или восстановите из копии и перезапустите Nimbus.")}</div>
          </div>
        )}
        {servers.length > 0 && tabs.length === 0 && (
          <div className="ex-state" style={{ flex: 1 }}>
            <div style={{ fontSize: 14, color: "var(--muted)" }}>
              {t("Выберите сервер слева или нажмите")} <span className="kbd">Ctrl K</span>
            </div>
            <span style={{ fontSize: 12.5, color: "var(--accent)", cursor: "pointer", marginTop: 10 }} onClick={() => openTab(null, "health")}>
              {t("Демо: разбор инцидента")}
            </span>
          </div>
        )}
      </div>

      {palette && (
        <Palette
          onMetrics={() => openTab(null, "metrics")}
          servers={shownServers}
          runtimes={runtimes}
          onClose={() => setPalette(false)}
          onServer={(s, mode) => openTab(s.id, mode)}
          onNewTerminal={(s) => newTerminal(s.id)}
          onAdd={() => {
            setPalette(false);
            setServerModal("new");
          }}
          onSnippets={() => openTab(null, "snippets")}
          onHealth={() => openTab(null, "health")}
        />
      )}

      {serverModal && (
        <ServerModal
          initial={serverModal === "new" ? null : serverModal}
          onClose={() => setServerModal(null)}
          onSave={saveServer}
          onDelete={deleteServer}
        />
      )}

      {importOpen && (
        <ImportModal existing={servers} onClose={() => setImportOpen(false)} onImport={importServers} />
      )}

      {settingsOpen && (
        <SettingsModal settings={settings} setSettings={setSettings} serverIds={servers.map((s) => s.id)} onClose={() => setSettingsOpen(false)} toast={toast} />
      )}

      {pendingSave && (
        <div className="overlay" style={{ zIndex: 130 }}>
          <div className="modal" style={{ width: 420 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">{t("Параметры подключения изменились")}</div>
            <div style={{ padding: 18, fontSize: 12.5, color: "var(--muted)" }}>
              {t("Открытые сессии")} ({pendingSave.count}) {t("будут закрыты")}
            </div>
            <div className="modal-foot">
              <span style={{ flex: 1 }} />
              <div className="btn-text" onClick={() => setPendingSave(null)}>{t("Отмена")}</div>
              <div className="btn-accent" onClick={() => void applySave(pendingSave.cfg, true)}>{t("Закрыть и сохранить")}</div>
            </div>
          </div>
        </div>
      )}

      {vaultLocked && (
        <div className="overlay" style={{ zIndex: 120 }}>
          <div className="modal" style={{ width: 400 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">🔒 {t("Хранилище паролей")}</div>
            <div style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
                {t("Введите мастер-пароль, чтобы разблокировать сохранённые секреты.")}
              </div>
              {vaultErr && <div style={{ fontSize: 12, color: "var(--red)" }}>{t(vaultErr)}</div>}
              <input
                type="password"
                autoFocus
                placeholder={t("Мастер-пароль")}
                value={vaultPw}
                onChange={(e) => setVaultPw(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void unlockVault()}
              />
            </div>
            <div className="modal-foot">
              <span style={{ flex: 1 }} />
              <div className="btn-text" onClick={() => { setVaultLocked(false); setVaultPw(""); setVaultErr(""); }}>
                {t("Пропустить")}
              </div>
              <div className={"btn-accent" + (vaultPw ? "" : " disabled")} onClick={() => void unlockVault()}>
                {t("Разблокировать")}
              </div>
            </div>
          </div>
        </div>
      )}

      {secretPrompt && (
        <SecretPrompt req={secretPrompt} vaultUnlocked={vaultUnlocked} onSubmit={submitSecret} onCancel={() => setSecretPrompt(null)} />
      )}
      {hostKeyPrompt && (
        <HostKeyDialog req={hostKeyPrompt} onAccept={acceptHostKey} onReject={() => setHostKeyPrompt(null)} />
      )}

      <ToastHost toasts={toasts} />
    </div>
  );
}
