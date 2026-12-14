import { useMemo, useState } from "react";
import { useLang, useT } from "../i18n";
import demo from "../health/demo.json";
import { normalizeInput } from "../health/normalize";
import { buildReport } from "../health/report";
import { buildTimeline, cyclesOf, evaluate, fmtAge, fmtUtc, isFresh, latest, makeTr, sourceViews, worstSource } from "../health/rules";
import type { DemoData, Incident, NodeInfo, Observation, ProbeStats, Snapshot, SourceKind, SourceState, SourceView } from "../health/types";
import type { ToastFn } from "./Toasts";

const DATA: DemoData = normalizeInput(demo);
const EMPTY_SNAPSHOT: Snapshot = { id: "empty", label: "", now: "1970-01-01T00:00:00Z", observations: [], probeStats: [] };
const EMPTY_NODE: NodeInfo = DATA.nodes[0] ?? { id: "", name: "—", role: "", site: "", address: "", ids: {} };
const DEFAULT_NODE = "node-d";

const STATE_COLOR: Record<SourceState, string> = {
  ok: "var(--green)",
  fail: "var(--red)",
  partial: "var(--yellow)",
  stale: "var(--yellow)",
  unknown: "var(--dimmer)",
};

const STATE_LABEL: Record<SourceState, string> = {
  ok: "в норме",
  fail: "сбой",
  partial: "частично",
  stale: "устарело",
  unknown: "нет данных",
};

const SOURCE_LABEL: Record<SourceKind, string> = { ssh: "SSH", panel: "Панель", probe: "Пробы", ops: "Ops" };

const CHECK_LABEL: Record<string, string> = {
  ssh_login: "Вход по SSH",
  cpu: "CPU",
  ram: "RAM",
  disk: "Диск",
  node_online: "Нода online",
  xray: "xray",
  connected_address: "Адрес в панели",
  traffic_delta: "Трафик",
  report: "Отчёт узла",
  collector: "Сбор отчётов",
  inventory_address: "Адрес в инвентаре",
  vpn_tunnel: "VPN-проба",
  vpn_latency_max: "Самый долгий запрос",
};

const PT_COLOR = { ok: "var(--green)", fail: "var(--red)", partial: "var(--yellow)", unknown: "var(--dimmer)" } as const;

const HIDDEN = new Set(["tcp443", "container_id", "container_image", "container_created", "report_gap"]);

const INC_COLOR = { open: "var(--red)", "stale-data": "var(--yellow)", resolved: "var(--green)" } as const;
const INC_LABEL = { open: "открыт", "stale-data": "данные устарели", resolved: "закрыт" } as const;
const TONE_COLOR = { red: "var(--red)", yellow: "var(--yellow)", green: "var(--green)", muted: "var(--dim)" } as const;

function latestByKey(obs: Observation[]): Observation[] {
  const m = new Map<string, Observation>();
  for (const o of obs) {
    if (HIDDEN.has(o.check)) continue;
    const k = `${o.check}|${o.point}`;
    const cur = m.get(k);
    if (!cur || cur.measuredAt < o.measuredAt) m.set(k, o);
  }
  return [...m.values()];
}

function fmtValue(o: Observation, t: (s: string) => string): string {
  if (o.value === null) return "—";
  if (typeof o.value === "boolean") return o.value ? t("да") : t("нет");
  if (o.check === "vpn_tunnel") return `${o.value}/${o.total ?? "?"}`;
  const v = typeof o.value === "number" ? String(o.value).replace(".", ",") : o.value;
  return `${v}${o.unit ? ` ${o.unit}` : ""}`;
}

function Pill({ color, children }: { color: string; children: React.ReactNode }) {
  return (
    <span className="mono" style={{ fontSize: 10, padding: "2px 7px", borderRadius: 10, border: `1px solid ${color}`, color, whiteSpace: "nowrap" }}>
      {children}
    </span>
  );
}

function AgeText({ view }: { view: SourceView }) {
  const t = useT();
  if (view.ageSec === null) return <>{t("нет данных")}</>;
  return <>{fmtAge(view.ageSec, makeTr(t))}{view.state === "stale" ? ` — ${t("устарело")}` : ""}</>;
}

function ProbeBlock({ obs, stats, nodeId, now }: { obs: Observation[]; stats: ProbeStats[]; nodeId: string; now: string }) {
  const t = useT();
  const sets = stats.filter((s) => s.nodeId === nodeId);
  const cycles = cyclesOf(obs, nodeId, now);
  return (
    <>
      {sets.map((s) => {
        const head = cycles.find((c) => c.probeSet === s.probeSet);
        const last = head?.at ?? "";
        const rows = head?.rows ?? [];
        const changed = s.points.length !== s.baselinePoints.length || s.points.some((p) => !s.baselinePoints.includes(p));
        return (
          <div key={s.probeSet} style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>{s.probeSet}</span>
              {last && (
                <span className="mono" style={{ fontSize: 10, color: "var(--dim)" }}>
                  {t("последний цикл")} · {fmtAge(Math.round((Date.parse(now) - Date.parse(last)) / 1000), makeTr(t))}
                </span>
              )}
            </div>
            {rows.map((o, i) => (
              <div key={`${o.point}-${i}`} style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 11.5 }}>
                <span className="dot" style={{ background: PT_COLOR[o.status] }} />
                <span style={{ flex: 1, color: "var(--body)" }}>{o.point}</span>
                <span className="mono" style={{ fontSize: 10.5, color: PT_COLOR[o.status] }}>
                  {o.status === "ok" ? "ok" : o.status === "fail" ? "fail" : o.status === "partial" ? "partial" : t("нет данных")}
                </span>
              </div>
            ))}
            {rows.length === 0 && <div style={{ fontSize: 11.5, color: "var(--dim)" }}>{t("нет данных")}</div>}
            <div className="mono" style={{ fontSize: 10.5, color: "var(--muted)" }}>
              {t("циклов")}: {s.full} {t("полных")} · {s.partial} {t("частичных")} · {s.fail} fail
              {s.skipped ? ` · ${s.skipped} ${t("пропуск")}` : ""}
            </div>
            {changed && (
              <div style={{ fontSize: 11, color: "var(--yellow)" }}>
                {t("Набор точек изменился")}: {s.baselinePoints.length} → {s.points.length}. {t("Сравнение неполное.")}
              </div>
            )}
          </div>
        );
      })}
      {sets.length === 0 && <div style={{ fontSize: 11.5, color: "var(--dim)" }}>{t("Внешние пробы для этого узла не настроены.")}</div>}
    </>
  );
}

function SourceCard({ view, obs, stats, nodeId, now }: { view: SourceView; obs: Observation[]; stats: ProbeStats[]; nodeId: string; now: string }) {
  const t = useT();
  const rows = latestByKey(view.observations);
  return (
    <div className="card" style={{ gap: 9 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span className="dot" style={{ background: STATE_COLOR[view.state] }} />
        <span className="card-label" style={{ flex: 1 }}>{t(SOURCE_LABEL[view.source])}</span>
        <Pill color={STATE_COLOR[view.state]}>{t(STATE_LABEL[view.state])}</Pill>
      </div>
      <div className="mono" style={{ fontSize: 10.5, color: view.state === "stale" ? "var(--yellow)" : "var(--dim)" }}>
        {t("данные")}: <AgeText view={view} />
      </div>
      {view.source === "probe" && <ProbeBlock obs={obs} stats={stats} nodeId={nodeId} now={now} />}
      {rows
        .filter((o) => view.source !== "probe" || o.check !== "tcp443")
        .map((o) => {
          const stale = !isFresh(o, now);
          return (
            <div key={`${o.check}|${o.point}`} style={{ display: "flex", flexDirection: "column", gap: 1, fontSize: 11.5 }}>
              <div style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
                <span style={{ color: "var(--muted)", flex: 1 }}>{t(CHECK_LABEL[o.check] ?? o.check)}</span>
                <span className="mono" style={{ color: o.status === "fail" ? "var(--red)" : "var(--text)" }}>{fmtValue(o, t)}</span>
              </div>
              <div className="mono" style={{ fontSize: 10, color: "var(--dim)" }}>
                {t(o.point)} · {fmtAge(Math.round((Date.parse(now) - Date.parse(o.measuredAt)) / 1000), makeTr(t))}
                {stale ? ` — ${t("устарело")}` : ""}
                {o.error ? ` · ${t(o.error)}` : ""}
                {o.note ? ` · ${t(o.note)}` : ""}
              </div>
            </div>
          );
        })}
    </div>
  );
}

function Mini({ view, now }: { view: SourceView; now: string }) {
  const t = useT();
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }} title={t(STATE_LABEL[view.state])}>
      <span className="dot" style={{ width: 6, height: 6, background: STATE_COLOR[view.state] }} />
      <span style={{ fontSize: 10, color: "var(--muted)" }}>{t(SOURCE_LABEL[view.source])}</span>
      <span className="mono" style={{ fontSize: 9.5, color: view.state === "stale" ? "var(--yellow)" : "var(--dim)", whiteSpace: "nowrap" }}>
        {view.ageSec === null ? "—" : fmtAge(view.ageSec, makeTr(t))}
        {view.state === "stale" ? ` ${t("устарело")}` : ""}
      </span>
    </div>
  );
}

function IncidentCard({ inc }: { inc: Incident }) {
  const t = useT();
  return (
    <div className="card" style={{ gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>{inc.title}</span>
        <span className="mono" style={{ fontSize: 10, color: "var(--dim)" }}>{inc.rule} · {inc.kind === "event" ? t("событие") : t("инцидент")}</span>
        <Pill color={INC_COLOR[inc.state]}>{t(INC_LABEL[inc.state])}</Pill>
      </div>
      <div style={{ fontSize: 12.5, color: "var(--body)" }}>{inc.summary}</div>
      <div className="mono" style={{ fontSize: 10.5, color: "var(--dim)" }}>
        {fmtUtc(inc.openedAt)}{inc.closedAt ? ` → ${fmtUtc(inc.closedAt)}` : ""}
      </div>
      <ul style={{ margin: 0, paddingLeft: 17, display: "flex", flexDirection: "column", gap: 3, fontSize: 12, color: "var(--body)" }}>
        {inc.facts.map((f, i) => <li key={i}>{f}</li>)}
      </ul>
      {inc.openQuestion && (
        <div style={{ fontSize: 12, color: "var(--yellow)" }}>
          <b>{t("Открытый вопрос")}:</b> {inc.openQuestion}
        </div>
      )}
      <div style={{ fontSize: 12, color: "var(--accent)" }}>
        <b>{t("Следующий шаг")}:</b> {inc.nextStep}
      </div>
    </div>
  );
}

function ReportModal({ text, onClose, toast }: { text: string; onClose: () => void; toast: ToastFn }) {
  const t = useT();
  const copy = () => {
    navigator.clipboard.writeText(text).then(
      () => toast(t("Отчёт скопирован")),
      () => toast(t("Не удалось скопировать"))
    );
  };
  return (
    <div className="overlay" onClick={onClose}>
      <div className="modal" style={{ width: 720, maxWidth: "92vw" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          {t("Отчёт")}
          <span className="modal-x" onClick={onClose}>×</span>
        </div>
        <pre
          className="mono"
          style={{ margin: 0, padding: 18, fontSize: 11.5, lineHeight: 1.55, maxHeight: "62vh", overflow: "auto", whiteSpace: "pre-wrap", color: "var(--body)", background: "var(--term)" }}
        >
          {text}
        </pre>
        <div className="modal-foot">
          <span style={{ fontSize: 11, color: "var(--dim)", flex: 1 }}>{t("Адреса, токены и ссылки с параметрами в отчёт не попадают.")}</span>
          <div className="btn-text" onClick={onClose}>{t("Закрыть")}</div>
          <div className="btn-accent" onClick={copy}>{t("Скопировать")}</div>
        </div>
      </div>
    </div>
  );
}

export function HealthView({ toast }: { toast: ToastFn }) {
  const t = useT();
  const { lang } = useLang();
  const trl = useMemo(() => makeTr(t), [lang]);
  const [snapIdx, setSnapIdx] = useState(0);
  const [selected, setSelected] = useState(DEFAULT_NODE);
  const [reportOpen, setReportOpen] = useState(false);
  const snap = DATA.snapshots[snapIdx] ?? EMPTY_SNAPSHOT;

  const incidents = useMemo(
    () => evaluate({ nodes: DATA.nodes, observations: snap.observations, probeStats: snap.probeStats, now: snap.now }, trl),
    [snap, trl]
  );
  const views = useMemo(
    () => Object.fromEntries(DATA.nodes.map((n) => [n.id, sourceViews(snap.observations, n.id, snap.now)])) as Record<string, SourceView[]>,
    [snap]
  );
  const attention = new Set(incidents.filter((i) => i.kind === "incident" && i.state !== "resolved").map((i) => i.nodeId));
  const node: NodeInfo = DATA.nodes.find((n) => n.id === selected) ?? EMPTY_NODE;
  const nodeIncidents = incidents.filter((i) => i.nodeId === node.id);
  const timeline = buildTimeline(node.id, incidents, trl);
  const report = useMemo(
    () => (reportOpen ? buildReport({ node, incidents, observations: snap.observations, now: snap.now }, trl) : ""),
    [reportOpen, node, incidents, snap, trl]
  );

  const panelAddr = latest(snap.observations, node.id, "panel", "connected_address");
  const opsAddr = latest(snap.observations, node.id, "ops", "inventory_address");
  const mismatch = !!panelAddr && !!opsAddr && panelAddr.value !== opsAddr.value;

  if (!DATA.nodes.length || !DATA.snapshots.length) {
    return <div className="overview"><div style={{ padding: 40, color: "var(--dim)" }}>{t("Нет данных для демо")}</div></div>;
  }

  return (
    <div className="overview">
      <div className="ov-head">
        <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>{t("Здоровье")}</h2>
        <span className="mono" style={{ fontSize: 12, color: "var(--dim)" }}>
          {t("Демо-проект")} · {DATA.nodes.length} {t("узлов")} · {attention.size} {t("требует внимания")}
        </span>
        <Pill color="var(--yellow)">{t("демо-данные")}</Pill>
        <span style={{ flex: 1 }} />
        <span className="mono" style={{ fontSize: 11, color: "var(--dim)" }}>{t("Сейчас")}: {fmtUtc(snap.now)}</span>
        {snapIdx < DATA.snapshots.length - 1 && (
          <div className="btn-ghost" style={{ padding: "6px 12px" }} onClick={() => setSnapIdx(snapIdx + 1)}>
            {t("Следующий набор измерений")}
          </div>
        )}
        {snapIdx > 0 && (
          <div className="btn-ghost" style={{ padding: "6px 12px" }} onClick={() => setSnapIdx(0)}>
            {t("Сбросить")}
          </div>
        )}
      </div>

      <div style={{ display: "flex", gap: 16, alignItems: "flex-start" }}>
        <div style={{ width: 300, flex: "none", display: "flex", flexDirection: "column", gap: 8 }}>
          {DATA.nodes.map((n) => {
            const vs = views[n.id];
            const warn = attention.has(n.id);
            const worst = worstSource(vs);
            const color = warn ? "var(--red)" : worst === "ok" ? "var(--green)" : worst === "unknown" ? "var(--dimmer)" : "var(--yellow)";
            return (
              <div
                key={n.id}
                className="card"
                style={{ cursor: "pointer", gap: 8, borderColor: n.id === node.id ? "var(--accent)" : undefined }}
                onClick={() => setSelected(n.id)}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="dot" style={{ background: color }} />
                  <span style={{ fontSize: 13.5, fontWeight: 600, flex: 1 }}>{t(n.name)}</span>
                  <span className="mono" style={{ fontSize: 10, color: "var(--dim)" }}>{n.id}</span>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "5px 10px" }}>
                  {vs.map((v) => <Mini key={v.source} view={v} now={snap.now} />)}
                </div>
              </div>
            );
          })}
        </div>

        <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ fontSize: 15, fontWeight: 600 }}>{t(node.name)}</span>
            <span className="mono" style={{ fontSize: 11, color: "var(--dim)" }}>{t(node.role)} · {node.site}</span>
            <span style={{ flex: 1 }} />
            <div className="btn-accent" style={{ padding: "6px 14px" }} onClick={() => setReportOpen(true)}>{t("Отчёт")}</div>
          </div>
          <div className="mono" style={{ fontSize: 10.5, color: mismatch ? "var(--yellow)" : "var(--dim)" }}>
            {t("Адрес")}: {node.address}
            {mismatch && ` · ${t("в инвентаре Ops")}: ${String(opsAddr?.value)} (${t("не совпадает")})`}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(250px, 1fr))", gap: 12 }}>
            {views[node.id].map((v) => (
              <SourceCard key={v.source} view={v} obs={snap.observations} stats={snap.probeStats} nodeId={node.id} now={snap.now} />
            ))}
          </div>

          <div>
            <div className="sec-label" style={{ marginBottom: 8 }}>{t("Шкала событий")}</div>
            {timeline.length === 0 && <div style={{ fontSize: 12, color: "var(--dim)" }}>{t("Событий нет.")}</div>}
            <div style={{ display: "flex", flexDirection: "column", paddingLeft: 4 }}>
              {timeline.map((e, i) => (
                <div key={i} style={{ display: "flex", gap: 12, alignItems: "stretch" }}>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: 10 }}>
                    <span className="dot" style={{ background: TONE_COLOR[e.tone], marginTop: 4 }} />
                    {i < timeline.length - 1 && <span style={{ flex: 1, width: 1, background: "var(--border)" }} />}
                  </div>
                  <div style={{ paddingBottom: 12 }}>
                    <div className="mono" style={{ fontSize: 10.5, color: "var(--dim)" }}>{fmtUtc(e.at)}</div>
                    <div style={{ fontSize: 12.5, color: "var(--body)" }}>{e.label}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div>
            <div className="sec-label" style={{ marginBottom: 8 }}>{t("Инциденты по правилам")}</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {nodeIncidents.map((i) => <IncidentCard key={i.id} inc={i} />)}
              {nodeIncidents.length === 0 && <div style={{ fontSize: 12, color: "var(--dim)" }}>{t("Отклонений не найдено.")}</div>}
            </div>
          </div>
        </div>
      </div>

      {reportOpen && <ReportModal text={report} onClose={() => setReportOpen(false)} toast={toast} />}
    </div>
  );
}
