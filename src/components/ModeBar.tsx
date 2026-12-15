import { useT } from "../i18n";
import { SERVER_MODES, type ServerMode } from "../modes";
import type { ServerCfg } from "../types";

interface Props {
  server: ServerCfg;
  mode: ServerMode;
  onOpen: (serverId: string, mode: ServerMode) => void;
}

export function ModeBar({ server, mode, onOpen }: Props) {
  const t = useT();
  return (
    <div className="modebar" role="toolbar" aria-label={server.name}>
      <div className="mb-id">
        <span className="mb-name">{server.name}</span>
        <span className="mb-host">{server.user}@{server.host}</span>
      </div>
      <div className="mb-btns">
        {SERVER_MODES.map((m) => {
          const active = m.mode === mode;
          return (
            <button
              key={m.mode}
              type="button"
              className={"mb-btn" + (active ? " active" : "")}
              aria-pressed={active}
              title={t(m.label)}
              onClick={() => onOpen(server.id, m.mode)}
            >
              <span className="mb-ic">{m.icon}</span>
              <span className="mb-lbl">{t(m.label)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
