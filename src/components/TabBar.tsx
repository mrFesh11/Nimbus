import { useEffect, useRef } from "react";
import { useT } from "../i18n";
import type { Runtime, ServerCfg, Tab } from "../types";
import { MODE_LABEL } from "../types";
import { statusColor } from "./Sidebar";
import { tabTitle } from "../tabState";

interface Props {
  tabs: Tab[];
  servers: ServerCfg[];
  runtimes: Record<string, Runtime>;
  activeTabId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onPlus: () => void;
  onNewTerminal: (serverId: string) => void;
}

export function TabBar(p: Props) {
  const t = useT();
  const activeRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ inline: "nearest", block: "nearest" });
  }, [p.activeTabId, p.tabs.length]);
  const activeServerId = p.tabs.find((x) => x.id === p.activeTabId)?.serverId ?? null;
  return (
    <div className="tabbar">
      {p.tabs.map((tab) => {
        const srv = p.servers.find((s) => s.id === tab.serverId);
        const dot = srv ? statusColor(p.runtimes[srv.id]?.status ?? "unknown") : "var(--accent)";
        return (
          <div
            key={tab.id}
            ref={tab.id === p.activeTabId ? activeRef : undefined}
            className={"tab" + (tab.id === p.activeTabId ? " active" : "")}
            onClick={() => p.onSelect(tab.id)}
          >
            <span style={{ width: 7, height: 7, borderRadius: "50%", background: dot, flex: "none" }} />
            <span className="tab-label">{srv ? tabTitle(tab, srv.name) : t(tab.mode === "dashboard" ? "Все серверы" : tab.mode === "metrics" ? "Метрики" : tab.mode === "health" ? "Демо" : "Сниппеты")}</span>
            <span className="tab-type">{t(MODE_LABEL[tab.mode])}</span>
            <span
              className="tab-close"
              onClick={(e) => {
                e.stopPropagation();
                p.onClose(tab.id);
              }}
            >
              ×
            </span>
          </div>
        );
      })}
      <div className="tab-plus" onClick={p.onPlus}>+</div>
      {activeServerId && (
        <div className="tab-plus" title={t("Новый терминал")} aria-label={t("Новый терминал")} onClick={() => p.onNewTerminal(activeServerId)}>
          &gt;_
        </div>
      )}
    </div>
  );
}
