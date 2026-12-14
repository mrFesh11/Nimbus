import type {
  Incident,
  NodeInfo,
  ObsStatus,
  Observation,
  ProbeStats,
  RuleInput,
  SourceKind,
  SourceState,
  SourceView,
  TimelineEntry,
} from "./types";
import { IMAGE_RE } from "./normalize";

export type Tr = (template: string, vars?: Record<string, string | number>) => string;

export const fill: Tr = (template, vars) =>
  vars ? template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : template;

export const makeTr =
  (t: (s: string) => string): Tr =>
  (template, vars) =>
    fill(t(template), vars);

const ms = (iso: string) => Date.parse(iso);
const CYCLE_WINDOW_MS = 120_000;

export function isFresh(o: Observation, now: string): boolean {
  return ms(o.measuredAt) + o.ttlSec * 1000 >= ms(now);
}

export function ageSec(o: Observation, now: string): number {
  return Math.max(0, Math.round((ms(now) - ms(o.measuredAt)) / 1000));
}

export function fmtAge(sec: number, tr: Tr = fill): string {
  if (sec < 60) return `${sec} ${tr("с")}`;
  if (sec < 3600) return `${Math.round(sec / 60)} ${tr("мин")}`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} ${tr("ч")} ${Math.round((sec % 3600) / 60)} ${tr("мин")}`;
  return `${Math.floor(sec / 86400)} ${tr("д")} ${Math.round((sec % 86400) / 3600)} ${tr("ч")}`;
}

export function fmtUtc(iso: string): string {
  if (Number.isNaN(ms(iso))) return "—";
  return new Date(ms(iso)).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

function isoOf(v: unknown): string | undefined {
  return typeof v === "string" && !Number.isNaN(ms(v)) ? v : undefined;
}

export type ErrorClass = "stale" | "timeout" | "refused" | "tls" | "dns" | "auth" | "unreachable" | "other";

export function classifyError(raw: string | undefined): ErrorClass {
  const e = (raw ?? "").toLowerCase();
  if (/stale/.test(e)) return "stale";
  if (/time(?:d)?[\s-]?out|etimedout|deadline/.test(e)) return "timeout";
  if (/refused|econnrefused/.test(e)) return "refused";
  if (/tls|ssl|certificate|handshake/.test(e)) return "tls";
  if (/dns|resolve|enotfound|name or service/.test(e)) return "dns";
  if (/auth|permission denied|denied|publickey|password|forbidden|unauthori|\b40[13]\b/.test(e)) return "auth";
  if (/unreachable|no route|ehostunreach|enetunreach/.test(e)) return "unreachable";
  return "other";
}

const ERROR_PHRASE: Record<ErrorClass, string> = {
  stale: "отчёт устарел",
  timeout: "тайм-аут",
  refused: "соединение отклонено",
  tls: "ошибка TLS",
  dns: "ошибка DNS",
  auth: "ошибка аутентификации",
  unreachable: "узел недостижим",
  other: "прочая ошибка",
};

export function errorPhrase(raw: string | undefined, tr: Tr = fill): string {
  return tr(ERROR_PHRASE[classifyError(raw)]);
}


function safeImage(v: unknown, tr: Tr): string | undefined {
  return typeof v === "string" ? (IMAGE_RE.test(v) ? v : tr("образ не стандартного вида")) : undefined;
}

const byTimeDesc = (a: Observation, b: Observation) => ms(b.measuredAt) - ms(a.measuredAt);

export function latest(obs: Observation[], nodeId: string, source: SourceKind, check: string): Observation | undefined {
  return obs.filter((o) => o.nodeId === nodeId && o.source === source && o.check === check).sort(byTimeDesc)[0];
}

function allOf(obs: Observation[], nodeId: string, source: SourceKind, check: string): Observation[] {
  return obs.filter((o) => o.nodeId === nodeId && o.source === source && o.check === check).sort(byTimeDesc);
}

type CycleKind = "full" | "partial" | "fail" | "incomplete";

export interface Cycle {
  probeSet: string;
  rows: { point: string; status: ObsStatus }[];
  at: string;
  lastAt: string;
  ttlSec: number;
  points: string[];
  failed: string[];
  unknown: string[];
  kind: CycleKind;
  fresh: boolean;
}

function toCycle(raw: Observation[], now: string): Cycle {
  const byPoint = new Map<string, Observation>();
  for (const o of raw) {
    const cur = byPoint.get(o.point);
    if (!cur || ms(o.measuredAt) >= ms(cur.measuredAt)) byPoint.set(o.point, o);
  }
  const g = [...byPoint.values()];
  const failed = g.filter((o) => o.status === "fail" || o.status === "partial").map((o) => o.point);
  const unknown = g.filter((o) => o.status === "unknown").map((o) => o.point);
  const okCount = g.filter((o) => o.status === "ok").length;
  const kind: CycleKind =
    failed.length === 0 && unknown.length === 0
      ? "full"
      : failed.length > 0 && okCount === 0
        ? "fail"
        : failed.length > 0
          ? "partial"
          : "incomplete";
  const times = g.map((o) => o.measuredAt).sort();
  return {
    probeSet: g[0].probeSet ?? "",
    rows: g.map((o) => ({ point: o.point, status: o.status })),
    at: times[0],
    lastAt: times[times.length - 1],
    ttlSec: Math.min(...g.map((o) => o.ttlSec)),
    points: g.map((o) => o.point).sort(),
    failed,
    unknown,
    kind,
    fresh: g.every((o) => isFresh(o, now)),
  };
}

export function cyclesOf(obs: Observation[], nodeId: string, now: string): Cycle[] {
  const bySet = new Map<string, Observation[]>();
  for (const o of obs) {
    if (o.nodeId !== nodeId || o.source !== "probe" || o.check !== "tcp443") continue;
    const k = o.probeSet ?? "";
    bySet.set(k, [...(bySet.get(k) ?? []), o]);
  }
  const out: Cycle[] = [];
  for (const list of bySet.values()) {
    const groups: Observation[][] = [];
    const ids = new Map<string, Observation[]>();
    const sorted = [...list].sort((a, b) => ms(a.measuredAt) - ms(b.measuredAt));
    let start = 0;
    let cur: Observation[] = [];
    for (const o of sorted) {
      if (o.cycleId) {
        const g = ids.get(o.cycleId);
        if (g) g.push(o);
        else {
          const ng = [o];
          ids.set(o.cycleId, ng);
          groups.push(ng);
        }
        continue;
      }
      if (cur.length === 0 || ms(o.measuredAt) - start > CYCLE_WINDOW_MS) {
        cur = [o];
        start = ms(o.measuredAt);
        groups.push(cur);
      } else cur.push(o);
    }
    for (const g of groups) out.push(toCycle(g, now));
  }
  return out.sort((a, b) => ms(b.at) - ms(a.at));
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");

const PRIMARY: Record<SourceKind, string[]> = {
  ssh: ["ssh_login"],
  panel: ["node_online"],
  probe: ["tcp443"],
  ops: ["report"],
};

export function sourceView(obs: Observation[], nodeId: string, source: SourceKind, now: string): SourceView {
  const mine = obs.filter((o) => o.nodeId === nodeId && o.source === source);
  const primary = mine.filter((o) => PRIMARY[source].includes(o.check)).sort(byTimeDesc);
  if (primary.length === 0) return { source, state: "unknown", ageSec: null, observations: mine };
  if (source === "probe") {
    const cycles = cyclesOf(obs, nodeId, now);
    const latestBySet = new Map<string, Cycle>();
    for (const c of cycles) if (!latestBySet.has(c.probeSet)) latestBySet.set(c.probeSet, c);
    const list = [...latestBySet.values()];
    const age = ageSec(primary[0], now);
    if (list.every((c) => !c.fresh)) return { source, state: "stale", ageSec: age, observations: mine };
    const fresh = list.filter((c) => c.fresh);
    const state: SourceState = fresh.some((c) => c.kind === "fail")
      ? "fail"
      : fresh.some((c) => c.kind === "partial")
        ? "partial"
        : fresh.some((c) => c.kind === "incomplete")
          ? "unknown"
          : "ok";
    return { source, state, ageSec: age, observations: mine };
  }
  const head = primary[0];
  const age = ageSec(head, now);
  if (!isFresh(head, now)) return { source, state: "stale", ageSec: age, observations: mine };
  const state: SourceState = head.status === "ok" ? "ok" : head.status === "fail" ? "fail" : head.status === "partial" ? "partial" : "unknown";
  return { source, state, ageSec: age, observations: mine };
}

export function sourceViews(obs: Observation[], nodeId: string, now: string): SourceView[] {
  return (["ssh", "panel", "probe", "ops"] as SourceKind[]).map((s) => sourceView(obs, nodeId, s, now));
}

const isFreshOk = (o: Observation | undefined, now: string) => !!o && isFresh(o, now) && o.status === "ok";

function metricsHealthy(obs: Observation[], nodeId: string, now: string): boolean {
  const vals = ["cpu", "ram", "disk"].map((c) => latest(obs, nodeId, "ssh", c));
  return vals.every((o) => !!o && isFresh(o, now) && typeof o.value === "number" && o.value < 90);
}

function ruleR1(node: NodeInfo, obs: Observation[], now: string, tr: Tr): Incident[] {
  const ssh = latest(obs, node.id, "ssh", "ssh_login");
  const report = latest(obs, node.id, "ops", "report");
  const gap = latest(obs, node.id, "ops", "report_gap");
  const collector = latest(obs, node.id, "ops", "collector");
  const opsAddr = latest(obs, node.id, "ops", "inventory_address");
  const gapStart = isoOf(gap?.value) ?? isoOf(gap?.since) ?? report?.measuredAt;
  const base = {
    id: `R1:${node.id}`,
    nodeId: node.id,
    rule: "R1" as const,
    kind: "incident" as const,
    title: tr("Потеря телеметрии Ops"),
  };
  const addrDiffers = !!opsAddr && typeof opsAddr.value === "string" && opsAddr.value !== node.address;

  if (report && isFresh(report, now) && report.status === "ok") {
    if (!gap) return [];
    return [
      {
        ...base,
        summary: tr("Отчёты Ops снова приходят."),
        facts: [
          tr("Свежий корректный отчёт получен {at}.", { at: fmtUtc(report.measuredAt) }),
          ...(gapStart ? [tr("Перерыв начался {at}.", { at: fmtUtc(gapStart) })] : []),
          ...(opsAddr && typeof opsAddr.value === "string" && !addrDiffers ? [tr("Адрес узла в инвентаре Ops совпадает с адресом, по которому доступен SSH.")] : []),
        ],
        nextStep: tr("Наблюдать: убедиться, что следующие отчёты приходят в срок."),
        openedAt: gapStart ?? report.measuredAt,
        closedAt: report.measuredAt,
        state: "resolved",
      },
    ];
  }
  const openedAt = gapStart ?? report?.measuredAt ?? now;
  if (!ssh) return [];
  if (!isFresh(ssh, now)) {
    if (!gap) return [];
    return [
      {
        ...base,
        summary: tr("Нет свежих данных, чтобы подтвердить или закрыть потерю телеметрии."),
        facts: [tr("SSH-проверка устарела; данные источников неполные.")],
        nextStep: tr("Повторить SSH-проверку с ноутбука оператора."),
        openedAt,
        state: "stale-data",
      },
    ];
  }
  if (ssh.status !== "ok") return [];

  const facts: string[] = [];
  const reportFailed = !!report && isFresh(report, now) && report.status !== "ok";
  if (report && !reportFailed)
    facts.push(tr("Последний принятый отчёт Ops: {at} ({age} назад).", { at: fmtUtc(report.measuredAt), age: fmtAge(ageSec(report, now), tr) }));
  else if (reportFailed) facts.push(tr("Свежий отчёт Ops пришёл со статусом сбоя."));
  else facts.push(tr("Отчётов Ops от узла нет."));
  facts.push(tr("SSH с ноутбука оператора успешен ({age} назад).", { age: fmtAge(ageSec(ssh, now), tr) }));
  if (metricsHealthy(obs, node.id, now)) facts.push(tr("Метрики узла в норме."));
  if (collector && collector.status !== "ok") facts.push(tr("Сборщик Ops: {error}.", { error: errorPhrase(collector.error, tr) }));
  if (addrDiffers) facts.push(tr("Адрес узла в инвентаре Ops не совпадает с адресом, по которому доступен SSH."));
  return [
    {
      ...base,
      summary: reportFailed ? tr("Отчёт Ops пришёл с ошибкой, хотя узел доступен по SSH.") : tr("Узел доступен по SSH, но отчёты Ops от него не приходят."),
      facts,
      openQuestion: addrDiffers ? undefined : tr("Почему Ops не получает отчёты, если SSH с другой точки работает?"),
      nextStep: addrDiffers ? tr("Проверить адрес узла в инвентаре Ops.") : tr("Проверить доступ Ops к узлу."),
      openedAt,
      state: "open",
    },
  ];
}


function trafficSign(v: number, tr: Tr): string {
  return `${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(1).replace(".", tr(","))}%`;
}

function ruleR2(node: NodeInfo, obs: Observation[], stats: ProbeStats[], now: string, tr: Tr): Incident[] {
  const cycles = cyclesOf(obs, node.id, now);
  const myStats = stats.filter((s) => s.nodeId === node.id);
  if (cycles.length === 0) {
    if (!myStats.some((s) => s.partial + s.fail > 0)) return [];
    const from = myStats.map((s) => s.firstFailAt ?? s.windowFrom).sort()[0];
    return [
      {
        id: `R2:${node.id}`,
        nodeId: node.id,
        rule: "R2",
        kind: "incident",
        title: tr("Частичная доступность снаружи"),
        summary: tr("Свежих внешних проб нет — закрыть или подтвердить инцидент нельзя."),
        facts: [
          ...myStats.map((s) =>
            tr("{set}, TCP 443 из РФ: циклов {total} — {full} полных, {partial} частичных, {fail} без доступа{skipped}.", {
              set: s.probeSet,
              total: s.full + s.partial + s.fail + s.skipped,
              full: s.full,
              partial: s.partial,
              fail: s.fail,
              skipped: s.skipped ? tr(", пропущено {n}", { n: s.skipped }) : "",
            })
          ),
          tr("Потеря данных не считается восстановлением."),
        ],
        nextStep: tr("Дождаться нового цикла проб."),
        openedAt: from,
        state: "stale-data",
      },
    ];
  }
  const sets = [...new Set(cycles.map((c) => c.probeSet))];
  const hadProblem = cycles.some((c) => c.kind === "partial" || c.kind === "fail") || myStats.some((s) => s.partial + s.fail > 0);
  if (!hadProblem) return [];

  const panel = latest(obs, node.id, "panel", "node_online");
  const panelFresh = !!panel && isFresh(panel, now);
  const panelOnline = panelFresh && panel.status === "ok" && panel.value === true;

  const perSet = sets.map((set) => {
    const list = cycles.filter((c) => c.probeSet === set);
    const head = list[0];
    const prev = list[1];
    const setChanged = !!prev && !sameSet(head.points, prev.points);
    const closing =
      !!prev &&
      head.kind === "full" &&
      prev.kind === "full" &&
      head.fresh &&
      ms(prev.lastAt) + 2 * prev.ttlSec * 1000 >= ms(now) &&
      !setChanged;
    return { set, list, st: myStats.find((s) => s.probeSet === set), setChanged, closing, head, prev };
  });

  const freshProblem = perSet.some((s) => s.head.fresh && (s.head.kind === "partial" || s.head.kind === "fail"));
  const anyStale = perSet.some((s) => !s.head.fresh);
  const anyUnknownHead = perSet.some((s) => s.head.fresh && s.head.kind === "incomplete");
  const allClosing = perSet.every((s) => s.closing);

  const firstFails = myStats.map((s) => s.firstFailAt).filter((x): x is string => !!x).sort();
  const failCycles = cycles.filter((c) => c.kind === "partial" || c.kind === "fail").sort((a, b) => ms(a.at) - ms(b.at));
  const windowFrom = myStats.map((s) => s.windowFrom).sort()[0];
  let openedAt: string;
  let startNote: string | undefined;
  if (firstFails.length) openedAt = firstFails[0];
  else if (myStats.length === 0 && failCycles.length) openedAt = failCycles[0].at;
  else if (windowFrom) {
    openedAt = windowFrom;
    startNote = tr("Начало не раньше {at}.", { at: fmtUtc(windowFrom) });
  } else openedAt = failCycles[0]?.at ?? cycles[cycles.length - 1].at;

  const facts: string[] = [];
  if (!panel) facts.push(tr("Данных панели нет."));
  else if (!panelFresh) facts.push(tr("Данные панели устарели ({age} назад).", { age: fmtAge(ageSec(panel, now), tr) }));
  else if (!panelOnline) facts.push(tr("Панель не видит узел."));
  else facts.push(tr("Панель: узел online, данные свежие ({age} назад).", { age: fmtAge(ageSec(panel, now), tr) }));
  const s0 = [...myStats].sort((a, b) => a.windowFrom.localeCompare(b.windowFrom))[0];
  if (s0) facts.push(tr("Интервал наблюдения: {from} — {to}.", { from: fmtUtc(s0.windowFrom), to: fmtUtc(s0.windowTo) }));
  if (startNote) facts.push(startNote);
  for (const s of perSet) {
    if (s.st) {
      const total = s.st.full + s.st.partial + s.st.fail + s.st.skipped;
      facts.push(
        tr("{set}, TCP 443 из РФ: циклов {total} — {full} полных, {partial} частичных, {fail} без доступа{skipped}.", {
          set: s.set,
          total,
          full: s.st.full,
          partial: s.st.partial,
          fail: s.st.fail,
          skipped: s.st.skipped ? tr(", пропущено {n}", { n: s.st.skipped }) : "",
        })
      );
    }
    const h = s.head;
    const okN = h.points.length - h.failed.length - h.unknown.length;
    facts.push(
      tr("{set}, последний цикл ({at}): доступно {ok} из {all}{failed}{unknown}.", {
        set: s.set,
        at: fmtUtc(h.at),
        ok: okN,
        all: h.points.length,
        failed: h.failed.length ? tr("; недоступны: {list}", { list: h.failed.join(", ") }) : "",
        unknown: h.unknown.length ? tr("; нет данных: {list}", { list: h.unknown.join(", ") }) : "",
      })
    );
    if (s.setChanged && s.prev)
      facts.push(tr("{set}: набор точек изменился ({a} → {b}), сравнение неполное.", { set: s.set, a: s.prev.points.length, b: s.head.points.length }));
  }
  const tunnels = obs.filter((o) => o.nodeId === node.id && o.source === "probe" && o.check === "vpn_tunnel" && isFresh(o, now));
  if (tunnels.length) {
    const okSum = tunnels.reduce((a, o) => a + (typeof o.value === "number" ? o.value : 0), 0);
    const totalSum = tunnels.reduce((a, o) => a + (o.total ?? 0), 0);
    facts.push(tr("VPN-пробы с контрольных точек: {ok} из {total} успешны.", { ok: okSum, total: totalSum }));
  }
  const lat = latest(obs, node.id, "probe", "vpn_latency_max");
  if (lat && isFresh(lat, now) && typeof lat.value === "number")
    facts.push(
      lat.baseline !== undefined
        ? tr("Самый долгий запрос занял {v} мс (обычно около {b} мс).", { v: lat.value, b: lat.baseline })
        : tr("Самый долгий запрос занял {v} мс.", { v: lat.value })
    );
  const traffic = latest(obs, node.id, "panel", "traffic_delta");
  if (traffic && isFresh(traffic, now) && typeof traffic.value === "number" && Math.abs(traffic.value) >= 20) {
    facts.push(tr("Трафик узла {v} за сопоставимые часы.", { v: trafficSign(traffic.value, tr) }));
    const up: string[] = [];
    for (const other of new Set(obs.filter((o) => o.check === "traffic_delta" && o.nodeId !== node.id).map((o) => o.nodeId))) {
      const o = latest(obs, other, "panel", "traffic_delta");
      if (o && isFresh(o, now) && typeof o.value === "number" && o.value >= 20) up.push(`${other} ${trafficSign(o.value, tr)}`);
    }
    if (up.length) facts.push(tr("Рост у других узлов: {list} — перераспределение возможно, но не доказано.", { list: up.join(", ") }));
  }

  const base = {
    id: `R2:${node.id}`,
    nodeId: node.id,
    rule: "R2" as const,
    kind: "incident" as const,
    title: tr("Частичная доступность снаружи"),
    openedAt,
  };

  if (panelFresh && !panelOnline) {
    return [
      {
        ...base,
        summary: anyStale
          ? tr("Панель не видит узел, свежих внешних проб нет.")
          : freshProblem
            ? tr("Панель не видит узел, внешние пробы частичны.")
            : tr("Панель не видит узел, внешние пробы сейчас без отказов."),
        facts: anyStale ? [...facts, tr("Потеря данных не считается восстановлением.")] : facts,
        openQuestion:
          freshProblem || anyStale
            ? tr("Узел недоступен и для панели, и для части внешних точек: общая причина или две разные проблемы?")
            : tr("Почему панель не видит узел, если внешние пробы сейчас доступны?"),
        nextStep: tr("Проверить связь панели с узлом и состояние ноды."),
        state: anyStale ? "stale-data" : "open",
      },
    ];
  }
  if (!panelFresh) {
    return [
      {
        ...base,
        summary: panel
          ? tr("Данные панели устарели — подтвердить или закрыть инцидент нельзя.")
          : tr("Данных панели нет — подтвердить или закрыть инцидент нельзя."),
        facts: [...facts, tr("Потеря данных не считается восстановлением.")],
        nextStep: tr("Дождаться свежих данных панели."),
        state: "stale-data",
      },
    ];
  }
  if (freshProblem) {
    return [
      {
        ...base,
        summary: tr("Панель видит узел, но часть внешних точек не достучалась до TCP 443."),
        facts,
        openQuestion: tr("Причина не установлена: ограничение у отдельных провайдеров, проблема маршрута или нестабильность самих проб? Имеющихся данных не хватает, чтобы различить."),
        nextStep: tr("Повторить проверку с тех же точек, сравнить с узлами без проблемы и при необходимости запросить трассировку у оператора связи."),
        state: "open",
      },
    ];
  }
  if (anyStale) {
    return [
      {
        ...base,
        summary: tr("Свежих внешних проб нет — закрыть или подтвердить инцидент нельзя."),
        facts: [...facts, tr("Потеря данных не считается восстановлением.")],
        nextStep: tr("Дождаться нового цикла проб."),
        state: "stale-data",
      },
    ];
  }
  if (allClosing && !anyUnknownHead) {
    return [
      {
        ...base,
        summary: tr("Два подряд полных цикла с тем же набором точек — доступность восстановилась."),
        facts,
        nextStep: tr("Продолжить наблюдение ещё несколько циклов."),
        closedAt: perSet.map((s) => s.head.at).sort()[0],
        state: "resolved",
      },
    ];
  }
  return [
    {
      ...base,
      summary: tr("Циклы без отказов есть, но закрывать рано: нужно 2 подряд полных цикла с тем же набором точек."),
      facts,
      openQuestion: perSet.some((s) => s.setChanged) ? tr("Сравнение неполное: набор точек изменился.") : undefined,
      nextStep: tr("Дождаться двух подряд полных циклов с прежним набором точек."),
      state: "open",
    },
  ];
}

function ruleR3(node: NodeInfo, obs: Observation[], now: string, tr: Tr): Incident[] {
  const ids = allOf(obs, node.id, "panel", "container_id");
  if (ids.length < 2) return [];
  const [cur, prev] = ids;
  if (cur.value === prev.value) return [];
  const created = latest(obs, node.id, "panel", "container_created");
  const openedAt = isoOf(created?.value) ?? cur.measuredAt;
  const images = allOf(obs, node.id, "panel", "container_image");
  const rawNow = images[0]?.value;
  const rawPrev = images[1]?.value;
  const imageNow = safeImage(rawNow, tr);
  const imagePrev = safeImage(rawPrev, tr);
  const known = imageNow !== undefined && imagePrev !== undefined;
  const same = known && rawNow === rawPrev;
  const facts = [
    tr("Контейнер remnanode пересоздан {at}: идентификатор контейнера сменился.", { at: fmtUtc(openedAt) }),
    same
      ? tr("Образ тот же: {image}.", { image: imageNow })
      : known
        ? tr("Образ изменился: {a} → {b}.", { a: imagePrev, b: imageNow })
        : tr("Образ не известен: данных об образе нет в одном из наблюдений."),
    tr("Смена идентификатора сама по себе не доказывает изменение конфигурации."),
  ];
  const recent = ms(now) - ms(openedAt) < 72 * 3600 * 1000;
  return [
    {
      id: `R3:${node.id}`,
      nodeId: node.id,
      rule: "R3",
      kind: "event",
      title: tr("Контейнер пересоздан"),
      summary: same
        ? tr("Событие, не авария: контейнер пересоздан на том же образе.")
        : known
          ? tr("Событие: контейнер пересоздан, версия образа другая.")
          : tr("Событие: контейнер пересоздан, образ не известен."),
      facts,
      nextStep: tr("Сверить версию образа и конфигурацию с плановым обновлением."),
      openedAt,
      state: recent ? "open" : "resolved",
    },
  ];
}

export function evaluate(input: RuleInput, tr: Tr = fill): Incident[] {
  const out: Incident[] = [];
  for (const n of input.nodes) {
    out.push(...ruleR1(n, input.observations, input.now, tr));
    out.push(...ruleR2(n, input.observations, input.probeStats, input.now, tr));
    out.push(...ruleR3(n, input.observations, input.now, tr));
  }
  return out;
}

export function buildTimeline(nodeId: string, incidents: Incident[], tr: Tr = fill): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  for (const i of incidents.filter((x) => x.nodeId === nodeId)) {
    if (i.rule === "R1") {
      entries.push({ at: i.openedAt, nodeId, label: tr("report_stale: отчёты Ops перестали приходить"), tone: "red" });
      if (i.closedAt) entries.push({ at: i.closedAt, nodeId, label: tr("Отчёты Ops снова приходят"), tone: "green" });
    } else if (i.rule === "R2") {
      entries.push({ at: i.openedAt, nodeId, label: tr("Началась частичная недоступность TCP 443 из РФ"), tone: "yellow" });
      if (i.closedAt) entries.push({ at: i.closedAt, nodeId, label: tr("Доступность восстановилась"), tone: "green" });
    } else {
      entries.push({ at: i.openedAt, nodeId, label: tr("Контейнер remnanode пересоздан"), tone: "muted" });
    }
  }
  return entries.filter((e) => !Number.isNaN(ms(e.at))).sort((a, b) => ms(a.at) - ms(b.at));
}

export function worstSource(views: SourceView[]): SourceState {
  const order: SourceState[] = ["fail", "partial", "stale", "unknown", "ok"];
  const active = views.filter((v) => v.ageSec !== null);
  const pool = active.length ? active : views;
  return order.find((s) => pool.some((v) => v.state === s)) ?? "unknown";
}
