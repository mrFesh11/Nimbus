import { useEffect } from "react";

export interface MenuItem {
  id: string;
  label: string;
  hint?: string;
  icon?: string;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  divider?: boolean;
  onSelect: () => void;
}

interface Props {
  x: number;
  y: number;
  title?: string;
  items: MenuItem[];
  onClose: () => void;
}

export function FileMenu({ x, y, title, items, onClose }: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const maxX = (window.innerWidth || 1200) - 230;
  const maxY = (window.innerHeight || 800) - (items.length * 32 + 50);
  return (
    <>
      <div
        className="menu-backdrop"
        style={{ position: "fixed", inset: 0, zIndex: 65 }}
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div className="ctx-menu" role="menu" style={{ left: Math.max(4, Math.min(x, maxX)), top: Math.max(4, Math.min(y, maxY)) }}>
        {title && (
          <div className="mono ctx-title">{title}</div>
        )}
        {items.map((it) => (
          <div
            key={it.id}
            role="menuitem"
            aria-disabled={it.disabled || undefined}
            className={"ctx-item" + (it.danger ? " danger" : "") + (it.disabled ? " disabled" : "")}
            style={it.divider ? { borderTop: "1px solid var(--border)", marginTop: 4, paddingTop: 9 } : undefined}
            onClick={() => {
              if (it.disabled) return;
              onClose();
              it.onSelect();
            }}
          >
            <span style={{ width: 16, textAlign: "center", color: "var(--muted)" }}>{it.checked ? "✓" : it.icon ?? ""}</span>
            <span>{it.label}</span>
            {it.hint && <span className="ctx-hint">{it.hint}</span>}
          </div>
        ))}
      </div>
    </>
  );
}
