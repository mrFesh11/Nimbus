import { memo, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { listen } from "@tauri-apps/api/event";
import { b64decode, b64encode, ipc } from "../ipc";
import { useT } from "../i18n";
import type { Runtime, ServerCfg, Tab, TermOut } from "../types";
import type { ToastFn } from "./Toasts";
import { copyText, forClipboard, isCopyShortcut, isMac, isTerminalReply, isWindows, REPLAY_QUERIES, osc52Gate, osc52Payload } from "../termKeys";

const FONT_KEY = "sd-term-font";
const loadFont = () => {
  const n = parseInt(localStorage.getItem(FONT_KEY) ?? "13");
  return isNaN(n) ? 13 : Math.min(24, Math.max(9, n));
};

interface Props {
  tab: Tab;
  server: ServerCfg;
  runtime: Runtime;
  visible: boolean;
  onAuthError: (server: ServerCfg, err: unknown) => string | null;
  toast?: ToastFn;
  osc52?: boolean;
  onDetach?: (tab: Tab) => unknown;
  reconnectSignal?: number;
  attachOnly?: boolean;
}

export const TerminalPane = memo(
  TerminalPaneInner,
  (a, b) =>
    a.tab.id === b.tab.id &&
    a.visible === b.visible &&
    a.server === b.server &&
    a.runtime.latency === b.runtime.latency &&
    a.osc52 === b.osc52 &&
    a.onDetach === b.onDetach &&
    a.reconnectSignal === b.reconnectSignal &&
    a.attachOnly === b.attachOnly
);

function TerminalPaneInner({ tab, server, runtime, visible, onAuthError, toast, osc52, onDetach, reconnectSignal, attachOnly }: Props) {
  const t = useT();
  const [hasSel, setHasSel] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const osc52Ref = useRef(osc52 === true);
  osc52Ref.current = osc52 === true;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setMenu(null);
      termRef.current?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [menu]);

  const oscGate = useRef(osc52Gate());
  const copyToClipboard = async (text: string, remote = false) => {
    if (!text) return;
    const ok = await copyText(forClipboard(text, isWindows()));
    if (remote) {
      if (oscGate.current.allowToast(Date.now()))
        toastRef.current?.(ok ? tRef.current("Скопировано") : tRef.current("Буфер обмена недоступен без действия пользователя"), !ok);
      return;
    }
    toastRef.current?.(ok ? tRef.current("Скопировано") : tRef.current("Не удалось скопировать"), !ok);
  };
  const copySelection = () => copyToClipboard(termRef.current?.getSelection() ?? "");
  const copyRef = useRef(copySelection);
  copyRef.current = copySelection;
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const [startedAt, setStartedAt] = useState(() => Date.now());
  const [elapsed, setElapsed] = useState("00:00:00");
  const [closed, setClosed] = useState<string | null>(null);
  const [fontSize, setFontSize] = useState(loadFont);
  const [detaching, setDetaching] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQ, setSearchQ] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  const setFont = (n: number) => {
    const v = Math.min(24, Math.max(9, n));
    localStorage.setItem(FONT_KEY, String(v));
    setFontSize(v);
    if (termRef.current) {
      termRef.current.options.fontSize = v;
      requestAnimationFrame(() => fitRef.current?.fit());
    }
  };

  const lastSeqRef = useRef(0);
  const closedShownRef = useRef(false);
  const attachedRef = useRef(false);
  const syncedRef = useRef(false);

  const syncSize = () => {
    const term = termRef.current;
    const host = hostRef.current;
    if (!term || !host || !attachedRef.current || syncedRef.current || !visibleRef.current) return;
    if (host.offsetParent === null || host.clientWidth <= 0 || host.clientHeight <= 0) return;
    syncedRef.current = true;
    ipc.termResize(tab.id, term.cols, term.rows).catch(() => {});
  };
  const syncRef = useRef(syncSize);
  syncRef.current = syncSize;

  const detachingRef = useRef(false);
  const detach = () => {
    if (detachingRef.current || !onDetach) return;
    detachingRef.current = true;
    setDetaching(true);
    Promise.resolve(onDetach(tab)).finally(() => {
      detachingRef.current = false;
      setDetaching(false);
    });
  };

  const reconnect = () => {
    const term = termRef.current;
    if (!term) return;
    term.reset();
    lastSeqRef.current = 0;
    closedShownRef.current = false;
    setClosed(null);
    setStartedAt(Date.now());
    syncedRef.current = false;
    ipc.termOpen(server, tab.id, term.cols, term.rows).catch((e) => {
      term.writeln(`\x1b[31m${t("Ошибка подключения")}: ${e}\x1b[0m`);
    });
  };

  useEffect(() => {
    const term = new Terminal({
      fontFamily: "'JetBrains Mono', monospace",
      fontSize: loadFont(),
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 8000,
      macOptionClickForcesSelection: true,
      rightClickSelectsWord: false,
      theme: {
        background: "#0b0d10",
        foreground: "#c2c6cd",
        cursor: "#c2c6cd",
        selectionBackground: "rgba(70,168,110,0.35)",
        black: "#1c1f25",
        red: "#c85c58",
        green: "#6ea36b",
        yellow: "#d1a24d",
        blue: "#5b93cc",
        magenta: "#a97bc4",
        cyan: "#6ea3a0",
        white: "#c2c6cd",
        brightBlack: "#5b616b",
        brightRed: "#d97a76",
        brightGreen: "#8bc188",
        brightYellow: "#e0b96a",
        brightBlue: "#7fadd9",
        brightMagenta: "#c29ad6",
        brightCyan: "#8fc1be",
        brightWhite: "#e8eaee",
      },
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.open(hostRef.current!);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    let userKey = false;
    term.attachCustomKeyEventHandler((e) => {
      if (e.type === "keydown" || e.type === "keypress") {
        userKey = true;
        queueMicrotask(() => {
          userKey = false;
        });
      }
      if (e.type !== "keydown") return true;
      if (isCopyShortcut(e, isMac())) {
        e.preventDefault();
        void copyRef.current();
        return false;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === "=" || e.key === "+")) {
        setFont(loadFont() + 1);
        return false;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "-") {
        setFont(loadFont() - 1);
        return false;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "0") {
        setFont(13);
        return false;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f") {
        setSearchOpen(true);
        setTimeout(() => searchInputRef.current?.focus(), 0);
        return false;
      }
      return true;
    });

    const unsubs: Array<() => void> = [];
    const selSub = term.onSelectionChange?.(() => setHasSel(term.hasSelection()));
    const quiet = () => replaying;
    const querySubs = REPLAY_QUERIES.map((id) => term.parser?.registerCsiHandler?.(id, quiet));
    const dcsSub = term.parser?.registerDcsHandler?.({ intermediates: "$", final: "q" }, quiet);
    const oscSub = term.parser?.registerOscHandler?.(52, (data) => {
      const b64 = osc52Payload(data);
      if (b64 && !replaying && osc52Ref.current && visibleRef.current && oscGate.current.allowWrite(Date.now())) {
        try {
          void copyToClipboard(new TextDecoder().decode(b64decode(b64)), true);
        } catch {}
      }
      return true;
    });
    let disposed = false;
    let replaying = false;
    let held: string[] = [];

    lastSeqRef.current = 0;
    closedShownRef.current = false;
    attachedRef.current = false;
    syncedRef.current = false;
    let queue: Array<() => void> | null = [];
    const later = (fn: () => void) => (queue ? queue.push(fn) : fn());
    const writeOut = (p: TermOut) => {
      if (p.seq <= lastSeqRef.current) return;
      lastSeqRef.current = p.seq;
      term.write(b64decode(p.data));
    };
    const showClosed = (error: string | null) => {
      if (closedShownRef.current) return;
      closedShownRef.current = true;
      if (error) {
        const friendly = onAuthError(server, error);
        term.writeln(`\r\n\x1b[31m${friendly ?? error}\x1b[0m`);
        setClosed(friendly ?? error);
      } else {
        term.writeln(`\r\n\x1b[90m${t("Сессия завершена")}\x1b[0m`);
        setClosed("closed");
      }
    };

    const start = async () => {
      const subs = await Promise.all([
        listen<TermOut>(`term-out-${tab.id}`, (ev) => later(() => writeOut(ev.payload))),
        listen<string | null>(`term-closed-${tab.id}`, (ev) => later(() => showClosed(ev.payload))),
      ]);
      if (disposed) {
        subs.forEach((u) => u());
        return;
      }
      unsubs.push(...subs);
      try {
        let snap = await ipc.termAttach(tab.id);
        if (disposed) return;
        if (!snap && attachOnly) {
          later(() => showClosed(null));
        } else if (!snap) {
          const opened = await ipc.termOpen(server, tab.id, term.cols, term.rows);
          if (disposed) return;
          if (opened === false) snap = await ipc.termAttach(tab.id);
          if (disposed) return;
        }
        if (snap) {
          if (snap.started) setStartedAt(snap.started);
          lastSeqRef.current = snap.seq;
          if (snap.alive) {
            attachedRef.current = true;
            syncRef.current();
          } else {
            const err = snap.error;
            later(() => showClosed(err));
          }
          if (snap.data) {
            replaying = true;
            term.write(b64decode(snap.data), () => {
              if (disposed) return;
              replaying = false;
              const keep = held.join("");
              held = [];
              if (keep) ipc.termWrite(tab.id, b64encode(keep)).catch(() => {});
              flush();
            });
            return;
          }
        }
      } catch (e) {
        term.writeln(`\x1b[31m${t("Ошибка подключения")}: ${e}\x1b[0m`);
      }
      flush();
    };
    const flush = () => {
      const q = queue ?? [];
      queue = null;
      q.forEach((fn) => fn());
    };
    void start();

    const dataSub = term.onData((d) => {
      if (replaying) {
        if (userKey || !isTerminalReply(d)) held.push(d);
        return;
      }
      ipc.termWrite(tab.id, b64encode(d)).catch(() => {});
    });
    const resizeSub = term.onResize(({ cols, rows }) => {
      if (!visibleRef.current || hostRef.current?.offsetParent === null) return;
      ipc.termResize(tab.id, cols, rows).catch(() => {});
    });

    const ro = new ResizeObserver(() => {
      if (hostRef.current?.offsetParent === null) return;
      fitRef.current?.fit();
      syncRef.current();
    });
    ro.observe(hostRef.current!);

    return () => {
      disposed = true;
      unsubs.forEach((u) => u());
      dataSub.dispose();
      resizeSub.dispose();
      selSub?.dispose();
      oscSub?.dispose();
      querySubs.forEach((s) => s?.dispose());
      dcsSub?.dispose();
      ro.disconnect();
      term.dispose();
    };
  }, [tab.id]);

  useEffect(() => {
    if (visible) {
      requestAnimationFrame(() => {
        fitRef.current?.fit();
        syncRef.current();
        termRef.current?.focus();
      });
    }
  }, [visible]);

  const reconnectRef = useRef(reconnect);
  reconnectRef.current = reconnect;
  const signalRef = useRef(reconnectSignal);
  useEffect(() => {
    if (signalRef.current === reconnectSignal) return;
    signalRef.current = reconnectSignal;
    reconnectRef.current();
  }, [reconnectSignal]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== FONT_KEY && e.key !== null) return;
      const n = loadFont();
      setFontSize(n);
      if (termRef.current) {
        termRef.current.options.fontSize = n;
        requestAnimationFrame(() => fitRef.current?.fit());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    const tick = () => {
      const s = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      const pad = (n: number) => String(n).padStart(2, "0");
      setElapsed(`${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`);
    };
    tick();
    const iv = setInterval(tick, 1000);
    return () => clearInterval(iv);
  }, [startedAt]);

  const runSearch = (dir: 1 | -1) => {
    if (!searchQ) return;
    const opts = { caseSensitive: false };
    if (dir === 1) searchRef.current?.findNext(searchQ, opts);
    else searchRef.current?.findPrevious(searchQ, opts);
  };

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: visible ? "flex" : "none",
        flexDirection: "column",
        position: "relative",
      }}
    >
      {searchOpen && (
        <div className="term-search">
          <span style={{ color: "var(--dim)", fontSize: 12 }}>⌕</span>
          <input
            ref={searchInputRef}
            placeholder={t("Поиск в выводе…")}
            value={searchQ}
            onChange={(e) => {
              setSearchQ(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") runSearch(e.shiftKey ? -1 : 1);
              if (e.key === "Escape") {
                setSearchOpen(false);
                termRef.current?.focus();
              }
            }}
          />
          <span className="term-search-btn" onClick={() => runSearch(-1)}>↑</span>
          <span className="term-search-btn" onClick={() => runSearch(1)}>↓</span>
          <span
            className="term-search-btn"
            onClick={() => {
              setSearchOpen(false);
              termRef.current?.focus();
            }}
          >
            ×
          </span>
        </div>
      )}
      <div
        className="term-wrap"
        ref={hostRef}
        onContextMenu={(e) => {
          const tracking = termRef.current?.modes?.mouseTrackingMode ?? "none";
          const forced = e.shiftKey || (isMac() && e.altKey);
          if (tracking !== "none" && !forced) return;
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      />
      {menu && (
        <>
          <div style={{ position: "fixed", inset: 0, zIndex: 65 }} onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} />
          <div className="ctx-menu" style={{ left: Math.max(0, Math.min(menu.x, window.innerWidth - 230)), top: Math.max(0, Math.min(menu.y, window.innerHeight - 150)) }}>
            <div
              className={"ctx-item" + (hasSel ? "" : " disabled")}
              onClick={() => {
                setMenu(null);
                if (hasSel) void copySelection();
              }}
            >
              <span>{t("Копировать")}</span>
            </div>
            <div
              className="ctx-item"
              onClick={() => {
                setMenu(null);
                termRef.current?.selectAll();
              }}
            >
              <span>{t("Выделить всё")}</span>
            </div>
            <div
              className="ctx-item"
              onClick={() => {
                setMenu(null);
                setSearchOpen(true);
                setTimeout(() => searchInputRef.current?.focus(), 0);
              }}
            >
              <span>{t("Найти")}</span>
            </div>
          </div>
        </>
      )}
      {closed && (
        <div className="term-reconnect">
          <span style={{ color: "var(--muted)", fontSize: 12 }}>{t("Сессия закрыта")}</span>
          <span className="btn-ghost" style={{ padding: "5px 12px", fontSize: 12 }} onClick={reconnect}>
            ↻ {t("Переподключиться")}
          </span>
        </div>
      )}
      <div className="statusbar">
        <span style={{ color: closed ? "var(--red)" : "var(--green)" }}>●</span>
        <span style={{ marginLeft: 6, color: "#b6bac2" }}>{server.name}</span>
        <span className="sep">·</span>
        <span>
          {server.host}:{server.port} · SSH
        </span>
        {runtime.latency !== undefined && (
          <>
            <span className="sep">·</span>
            <span>latency {runtime.latency}ms</span>
          </>
        )}
        <span style={{ flex: 1 }} />
        <div
          className={"term-copy" + (hasSel ? "" : " disabled")}
          title={t("Копировать выделенное. В tmux копируется то, что видно на экране; с мышью tmux выделяй с Shift (Option на macOS).")}
          onClick={() => hasSel && void copySelection()}
        >
          {t("Копировать")}
        </div>
        <span className="sep">·</span>
        <span className="term-font-ctl" title={t("Размер шрифта (Ctrl +/−)")}>
          <span onClick={() => setFont(fontSize - 1)}>A−</span>
          <span style={{ color: "var(--dim)" }}>{fontSize}</span>
          <span onClick={() => setFont(fontSize + 1)}>A+</span>
        </span>
        {onDetach && (
          <>
            <span className="sep">·</span>
            <span className="term-font-ctl">
              <span
                title={t("Открыть в отдельном окне")}
                style={detaching ? { opacity: 0.4, pointerEvents: "none" } : undefined}
                onClick={detach}
              >
                ⧉
              </span>
            </span>
          </>
        )}
        <span className="sep">·</span>
        <span>{t("сессия")} {elapsed}</span>
        <span className="sep">·</span>
        <span>UTF-8</span>
      </div>
    </div>
  );
}
