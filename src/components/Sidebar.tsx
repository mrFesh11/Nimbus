import { useState } from "react";
import { useLang, useT } from "../i18n";
import { fmtPct } from "../metrics";
import type { Runtime, ServerCfg, Snippet, Status, TabMode } from "../types";
import { SERVER_MODES } from "../modes";
import { useReorder } from "../useReorder";

export const statusColor = (s: Status) =>
  s === "online" ? "var(--green)" : s === "offline" ? "var(--red)" : "var(--yellow)";

export const barColor = (v: number | null) =>
  v === null ? "var(--dim)" : v >= 80 ? "var(--red)" : v >= 60 ? "var(--yellow)" : "var(--accent)";

interface SidebarProps {
  servers: ServerCfg[];
  runtimes: Record<string, Runtime>;
  snippets: Snippet[];
  activeServerId: string | null;
  onCollapse: () => void;
  onOpenTab: (serverId: string | null, mode: TabMode) => void;
  onNewTerminal: (serverId: string) => void;
  onReorder: (ids: string[]) => void;
  onAdd: () => void;
  onImport: () => void;
  onEdit: (s: ServerCfg) => void;
  onPalette: () => void;
  onSnippets: () => void;
  onDashboard: () => void;
  onHealth: () => void;
  onSettings: () => void;
}

export function Sidebar(p: SidebarProps) {
  const t = useT();
  const { lang, setLang } = useLang();
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const reorder = useReorder(
    p.servers.map((s) => s.id),
    "list",
    p.onReorder
  );
  const online = p.servers.filter((s) => p.runtimes[s.id]?.status === "online").length;

  return (
    <div className="sidebar">
      <div className="sb-brand">
        <div className="sb-logo">N</div>
        <div className="sb-title">Nimbus</div>
        <div style={{ flex: 1 }} />
        <div className="kbd" title="RU / EN" onClick={() => setLang(lang === "ru" ? "en" : "ru")}>
          {lang.toUpperCase()}
        </div>
        <div className="kbd" title={t("Команды (Ctrl+K)")} onClick={p.onPalette}>⌘K</div>
        <div className="sb-collapse" title={t("Настройки")} onClick={p.onSettings} style={{ fontSize: 14 }}>⚙</div>
        <div className="sb-collapse" title={t("Свернуть")} onClick={p.onCollapse}>‹</div>
      </div>

      <div style={{ padding: "10px 12px 4px" }}>
        <div className="sb-add" onClick={p.onAdd}>{t("+ Добавить сервер")}</div>
      </div>
      <div style={{ display: "flex", gap: 8, padding: "0 12px 8px", justifyContent: "center", flexWrap: "wrap" }}>
        <span style={{ fontSize: 11, color: "var(--accent)", cursor: "pointer" }} onClick={p.onDashboard}>
          {t("Дашборд")}
        </span>
        <span style={{ color: "var(--dimmer)" }}>·</span>
        <button type="button" className="live-link" onClick={() => p.onOpenTab(null, "metrics")}>
          {t("Метрики")}
        </button>
        <span style={{ color: "var(--dimmer)" }}>·</span>
        <span style={{ fontSize: 11, color: "var(--dim)", cursor: "pointer" }} onClick={p.onImport}>
          {t("Импорт ssh-config")}
        </span>
        <span style={{ color: "var(--dimmer)" }}>·</span>
        <span style={{ fontSize: 11, color: "var(--dim)", cursor: "pointer" }} onClick={p.onHealth}>
          {t("Демо: разбор инцидента")}
        </span>
      </div>

      <div className="sb-sec">
        <span className="sec-label">{t("Серверы")}</span>
        <span className="mono" style={{ fontSize: 10, color: "var(--dimmer)" }}>
          {online}/{p.servers.length}
        </span>
      </div>

      <div ref={reorder.rootRef} style={{ flex: 1, overflowY: "auto", padding: "0 8px 8px" }}>
        {p.servers.map((s) => {
          const rt = p.runtimes[s.id];
          const st = rt?.status ?? "unknown";
          const m = rt?.metrics;
          const rp = reorder.itemProps(s.id);
          return (
            <div
              key={s.id}
              className={
                "srv-row" +
                (p.activeServerId === s.id ? " active" : "") +
                (st === "offline" ? " offline" : "") +
                reorder.cls(s.id)
              }
              {...rp}
              tabIndex={0}
              onKeyDown={(e) => {
                rp.onKeyDown(e);
                if (e.key === "Enter" && e.target === e.currentTarget) p.onOpenTab(s.id, "terminal");
              }}
              onClick={() => p.onOpenTab(s.id, "terminal")}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ id: s.id, x: e.clientX, y: e.clientY });
              }}
            >
              <span className="drag-handle" aria-hidden title={t("Перетащите, чтобы изменить порядок")}>⠿</span>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {st === "connecting" ? (
                  <span className="spin" />
                ) : (
                  <span className="dot" style={{ background: statusColor(st) }} />
                )}
                <span className="srv-name" style={{ color: st === "offline" ? "#6a7079" : "var(--text)" }}>
                  {s.name}
                </span>
                {st === "offline" && (
                  <span className="mono" style={{ fontSize: 10, color: "var(--red)" }}>offline</span>
                )}
                <span className="srv-modes">
                  {SERVER_MODES.map((m) => (
                    <span
                      key={m.mode}
                      className="srv-mode"
                      role="button"
                      tabIndex={0}
                      title={t(m.label)}
                      aria-label={`${s.name}: ${t(m.label)}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        p.onOpenTab(s.id, m.mode);
                      }}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter" && e.key !== " ") return;
                        e.preventDefault();
                        e.stopPropagation();
                        p.onOpenTab(s.id, m.mode);
                      }}
                    >
                      {m.icon}
                    </span>
                  ))}
                </span>
                <span
                  className="srv-edit"
                  title={t("Настройки")}
                  onClick={(e) => {
                    e.stopPropagation();
                    p.onEdit(s);
                  }}
                >
                  ✎
                </span>
              </div>
              <div className="srv-host">{s.user}@{s.host}</div>
              {st === "online" && rt?.quality && rt.quality !== "full" && (
                <div className="mono" style={{ paddingLeft: 16, fontSize: 9.5, color: "var(--yellow)" }}>
                  {rt.quality === "none" ? t("нет метрик") : t("метрики неполные")}
                </div>
              )}
              {st === "online" && m && (
                <div style={{ display: "flex", gap: 12, paddingLeft: 16, paddingTop: 1 }}>
                  {(["CPU", "RAM"] as const).map((lbl) => {
                    const v = lbl === "CPU" ? m.cpu : m.ramPct;
                    return (
                      <div key={lbl} style={{ display: "flex", alignItems: "center", gap: 5, flex: 1 }}>
                        <span className="mono" style={{ fontSize: 9, color: "var(--dim)", width: 22 }}>{lbl}</span>
                        <span className="meter">
                          <span style={{ width: `${v === null ? 0 : Math.round(v)}%`, background: barColor(v) }} />
                        </span>
                        <span className="mono" style={{ fontSize: 9, color: "var(--muted)", width: 24, textAlign: "right" }}>
                          {fmtPct(v)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {p.servers.length === 0 && (
          <div style={{ padding: "14px 8px", fontSize: 12, color: "var(--dim)" }}>
            {t("Нет серверов. Добавьте первый.")}
          </div>
        )}
      </div>

      <div className="sb-foot">
        <div
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "2px 7px 7px", cursor: "pointer" }}
          onClick={p.onSnippets}
        >
          <span className="sec-label">{t("Сниппеты")}</span>
          <span style={{ fontSize: 11, color: "var(--accent)" }}>{t("Открыть →")}</span>
        </div>
        {p.snippets.slice(0, 3).map((sn) => (
          <div key={sn.id} className="snip-mini" onClick={p.onSnippets}>
            <span style={{ width: 5, height: 5, borderRadius: 1, background: "var(--dimmer)", flex: "none" }} />
            <span style={{ flex: 1, fontSize: 12, color: "#b6bac2", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {sn.title}
            </span>
            <span className="mono" style={{ fontSize: 9, color: "var(--dim)" }}>{sn.tags[0] ?? ""}</span>
          </div>
        ))}
      </div>

      {menu && (
        <ModeMenu
          servers={p.servers}
          menu={menu}
          onOpenTab={p.onOpenTab}
          onNewTerminal={p.onNewTerminal}
          onEdit={p.onEdit}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

interface MenuProps {
  servers: ServerCfg[];
  menu: { id: string; x: number; y: number };
  onOpenTab: (serverId: string | null, mode: TabMode) => void;
  onNewTerminal: (serverId: string) => void;
  onEdit: (s: ServerCfg) => void;
  onClose: () => void;
}

export function ModeMenu({ servers, menu, onOpenTab, onNewTerminal, onEdit, onClose }: MenuProps) {
  const t = useT();
  return (
    <>
      <div style={{ position: "fixed", inset: 0, zIndex: 65 }} onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div className="ctx-menu" style={{ left: menu.x, top: menu.y }}>
        {SERVER_MODES.map((m) => (
          <div
            key={m.mode}
            className="ctx-item"
            onClick={() => {
              onOpenTab(menu.id, m.mode);
              onClose();
            }}
          >
            <span style={{ width: 16, textAlign: "center", color: "var(--muted)" }}>{m.icon}</span>
            <span>{t(m.label)}</span>
          </div>
        ))}
        <div
          className="ctx-item"
          onClick={() => {
            onNewTerminal(menu.id);
            onClose();
          }}
        >
          <span style={{ width: 16, textAlign: "center", color: "var(--muted)" }}>+</span>
          <span>{t("Новый терминал")}</span>
        </div>
        <div
          className="ctx-item"
          style={{ borderTop: "1px solid var(--border)", marginTop: 4, paddingTop: 9 }}
          onClick={() => {
            const s = servers.find((x) => x.id === menu.id);
            if (s) onEdit(s);
            onClose();
          }}
        >
          <span style={{ width: 16, textAlign: "center", color: "var(--muted)" }}>✎</span>
          <span>{t("Настройки сервера")}</span>
        </div>
      </div>
    </>
  );
}

interface RailProps {
  servers: ServerCfg[];
  runtimes: Record<string, Runtime>;
  onExpand: () => void;
  onServer: (s: ServerCfg) => void;
  onOpenTab: (serverId: string | null, mode: TabMode) => void;
  onNewTerminal: (serverId: string) => void;
  onEdit: (s: ServerCfg) => void;
  onAdd: () => void;
}

export function Rail(p: RailProps) {
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  return (
    <div className="rail">
      <div className="rail-logo" onClick={p.onExpand}>N</div>
      <div style={{ width: 20, height: 1, background: "var(--border)" }} />
      {p.servers.map((s) => (
        <div
          key={s.id}
          className="rail-item"
          title={s.name}
          onClick={() => p.onServer(s)}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ id: s.id, x: e.clientX, y: e.clientY });
          }}
        >
          <span>{s.name.slice(0, 2)}</span>
          <span className="rail-dot" style={{ background: statusColor(p.runtimes[s.id]?.status ?? "unknown") }} />
        </div>
      ))}
      <div style={{ flex: 1 }} />
      <div className="rail-item" style={{ fontSize: 18 }} onClick={p.onAdd}>+</div>
      {menu && <ModeMenu servers={p.servers} menu={menu} onOpenTab={p.onOpenTab} onNewTerminal={p.onNewTerminal} onEdit={p.onEdit} onClose={() => setMenu(null)} />}
    </div>
  );
}
