import type {
  Incident,
  NodeInfo,
  Observation,
  ProbeStats,
  RuleInput,
  SourceKind,
  SourceState,
  SourceView,
  TimelineEntry,
} from "./types";

const ms = (iso: string) => Date.parse(iso);

export function isFresh(o: Observation, now: string): boolean {
  return ms(o.measuredAt) + o.ttlSec * 1000 >= ms(now);
}

export function ageSec(o: Observation, now: string): number {
  return Math.max(0, Math.round((ms(now) - ms(o.measuredAt)) / 1000));
}

export function fmtAge(sec: number): string {
  if (sec < 60) return `${sec} с`;
  if (sec < 3600) return `${Math.round(sec / 60)} мин`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} ч ${Math.round((sec % 3600) / 60)} мин`;
  return `${Math.floor(sec / 86400)} д ${Math.round((sec % 86400) / 3600)} ч`;
}

export function fmtUtc(iso: string): string {
  return iso.slice(0, 16).replace("T", " ") + " UTC";
}

const byTimeDesc = (a: Observation, b: Observation) => ms(b.measuredAt) - ms(a.measuredAt);

export function latest(obs: Observation[], nodeId: string, source: SourceKind, check: string): Observation | undefined {
  return obs.filter((o) => o.nodeId === nodeId && o.source === source && o.check === check).sort(byTimeDesc)[0];
}

function allOf(obs: Observation[], nodeId: string, source: SourceKind, check: string): Observation[] {
  return obs.filter((o) => o.nodeId === nodeId && o.source === source && o.check === check).sort(byTimeDesc);
}

type CycleKind = "full" | "partial" | "fail" | "incomplete";

interface Cycle {
  probeSet: string;
  at: string;
  points: string[];
  failed: string[];
  unknown: string[];
  kind: CycleKind;
  fresh: boolean;
}

function cyclesOf(obs: Observation[], nodeId: string, now: string): Cycle[] {
  const groups = new Map<string, Observation[]>();
  for (const o of obs) {
    if (o.nodeId !== nodeId || o.source !== "probe" || o.check !== "tcp443") continue;
    const key = `${o.probeSet ?? ""}|${o.measuredAt}`;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  const out: Cycle[] = [];
  for (const g of groups.values()) {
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
    out.push({
      probeSet: g[0].probeSet ?? "",
      at: g[0].measuredAt,
      points: g.map((o) => o.point).sort(),
      failed,
      unknown,
      kind,
      fresh: g.every((o) => isFresh(o, now)),
    });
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

function freshOk(o: Observation | undefined, now: string): boolean {
  return !!o && isFresh(o, now) && o.status === "ok";
}

function ruleR1(node: NodeInfo, obs: Observation[], now: string): Incident[] {
  const ssh = latest(obs, node.id, "ssh", "ssh_login");
  const report = latest(obs, node.id, "ops", "report");
  const gap = latest(obs, node.id, "ops", "report_gap");
  const collector = latest(obs, node.id, "ops", "collector");
  const reportFresh = freshOk(report, now);
  const gapStart = typeof gap?.value === "string" ? gap.value : (gap?.since ?? report?.measuredAt);
  const base = {
    id: `R1:${node.id}`,
    nodeId: node.id,
    rule: "R1" as const,
    kind: "incident" as const,
    title: "Потеря телеметрии Ops",
  };
  const panelAddr = latest(obs, node.id, "panel", "connected_address");
  const opsAddr = latest(obs, node.id, "ops", "inventory_address");
  const addrDiffers =
    !!panelAddr && !!opsAddr && typeof panelAddr.value === "string" && typeof opsAddr.value === "string" && panelAddr.value !== opsAddr.value;

  if (reportFresh && report) {
    if (!gap) return [];
    return [
      {
        ...base,
        summary: "Отчёты Ops снова приходят.",
        facts: [
          `Свежий корректный отчёт получен ${fmtUtc(report.measuredAt)}.`,
          ...(gapStart ? [`Перерыв начался ${fmtUtc(gapStart)}.`] : []),
          ...(opsAddr?.note ? [`Адрес в инвентаре Ops: ${opsAddr.note}.`] : []),
        ],
        nextStep: "Наблюдать: убедиться, что следующие отчёты приходят в срок.",
        openedAt: gapStart ?? report.measuredAt,
        closedAt: report.measuredAt,
        state: "resolved",
      },
    ];
  }
  if (!ssh && !gap) return [];
  const openedAt = gapStart ?? report?.measuredAt ?? now;
  if (!ssh || !freshOk(ssh, now)) {
    if (!gap) return [];
    return [
      {
        ...base,
        summary: "Нет свежих данных, чтобы подтвердить или закрыть потерю телеметрии.",
        facts: ["SSH-проверка устарела или не выполнена; данные источников неполные."],
        nextStep: "Повторить SSH-проверку с ноутбука оператора.",
        openedAt,
        state: "stale-data",
      },
    ];
  }
  const facts = [
    report ? `Последний принятый отчёт Ops: ${fmtUtc(report.measuredAt)} (${fmtAge(ageSec(report, now))} назад).` : "Отчётов Ops от узла нет.",
    `SSH с ноутбука оператора успешен (${fmtAge(ageSec(ssh, now))} назад), метрики в норме.`,
  ];
  if (collector?.error) facts.push(`Сборщик Ops: ${collector.error}.`);
  if (addrDiffers) facts.push("Адрес узла в инвентаре Ops не совпадает с адресом, по которому его видит панель.");
  return [
    {
      ...base,
      summary: "Узел доступен по SSH, но отчёты Ops от него не приходят.",
      facts,
      openQuestion: addrDiffers ? undefined : "Почему сборщик не получает отчёты, если SSH с другой точки работает?",
      nextStep: "Проверить адрес узла в инвентаре Ops.",
      openedAt,
      state: "open",
    },
  ];
}


function ruleR2(node: NodeInfo, obs: Observation[], stats: ProbeStats[], now: string): Incident[] {
  const panelOnline = latest(obs, node.id, "panel", "node_online");
  if (!panelOnline || !freshOk(panelOnline, now) || panelOnline.value !== true) return [];
  const cycles = cyclesOf(obs, node.id, now);
  if (cycles.length === 0) return [];
  const myStats = stats.filter((s) => s.nodeId === node.id);
  const sets = [...new Set(cycles.map((c) => c.probeSet))];
  const hadProblem =
    cycles.some((c) => c.kind === "partial" || c.kind === "fail") || myStats.some((s) => s.partial + s.fail > 0);
  if (!hadProblem) return [];

  const perSet = sets.map((set) => {
    const list = cycles.filter((c) => c.probeSet === set);
    const st = myStats.find((s) => s.probeSet === set);
    const baseline = st?.baselinePoints ?? list[list.length - 1].points;
    const last2 = list.slice(0, 2);
    const setChanged = list.some((c) => !sameSet(c.points, baseline));
    const closing = last2.length === 2 && last2.every((c) => c.kind === "full" && c.fresh) && !setChanged;
    return { set, list, st, baseline, setChanged, closing, head: list[0] };
  });

  const freshProblem = perSet.some((s) => s.head.fresh && (s.head.kind === "partial" || s.head.kind === "fail"));
  const anyStale = perSet.some((s) => !s.head.fresh);
  const anyUnknownHead = perSet.some((s) => s.head.fresh && s.head.kind === "incomplete");
  const allClosing = perSet.every((s) => s.closing);

  const windowFrom = myStats.map((s) => s.windowFrom).sort()[0];
  const earliestObs = cycles[cycles.length - 1].at;
  const openedAt = windowFrom ?? earliestObs;

  const facts: string[] = [];
  facts.push(`Панель: узел online, данные свежие (${fmtAge(ageSec(panelOnline, now))} назад).`);
  if (windowFrom) facts.push(`Интервал наблюдения: ${fmtUtc(windowFrom)} — ${fmtUtc(myStats[0].windowTo)}.`);
  for (const s of perSet) {
    if (s.st) {
      const total = s.st.full + s.st.partial + s.st.fail + s.st.skipped;
      facts.push(
        `${s.set}, TCP 443 из РФ: циклов ${total} — ${s.st.full} полных, ${s.st.partial} частичных, ${s.st.fail} без доступа${s.st.skipped ? `, пропущено ${s.st.skipped}` : ""}.`
      );
    }
    const h = s.head;
    const okN = h.points.length - h.failed.length - h.unknown.length;
    facts.push(
      `${s.set}, последний цикл (${fmtUtc(h.at)}): доступно ${okN} из ${h.points.length}${h.failed.length ? `; недоступны: ${h.failed.join(", ")}` : ""}${h.unknown.length ? `; нет данных: ${h.unknown.join(", ")}` : ""}.`
    );
    if (s.setChanged) {
      facts.push(`${s.set}: набор точек изменился (${s.baseline.length} → ${s.head.points.length}), сравнение неполное.`);
    }
  }
  const tunnels = obs.filter((o) => o.nodeId === node.id && o.source === "probe" && o.check === "vpn_tunnel" && isFresh(o, now));
  if (tunnels.length) {
    const okSum = tunnels.reduce((a, o) => a + (typeof o.value === "number" ? o.value : 0), 0);
    const totalSum = tunnels.reduce((a, o) => a + (o.total ?? 0), 0);
    facts.push(`VPN-пробы через туннель с релеев: ${okSum} из ${totalSum} успешны.`);
  }
  const lat = latest(obs, node.id, "probe", "vpn_latency_max");
  if (lat && typeof lat.value === "number") facts.push(`Один запрос занял ${lat.value} ${lat.unit ?? ""}${lat.note ? ` (${lat.note})` : ""}.`.replace(" .", "."));
  const traffic = latest(obs, node.id, "panel", "traffic_delta");
  if (traffic && typeof traffic.value === "number" && Math.abs(traffic.value) >= 20) {
    const sign = (v: number) => `${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(1).replace(".", ",")}%`;
    facts.push(`Трафик узла ${sign(traffic.value)} за сопоставимые часы.`);
    const up = obs
      .filter((o) => o.check === "traffic_delta" && o.nodeId !== node.id && typeof o.value === "number" && o.value >= 20)
      .map((o) => `${o.nodeId} ${sign(o.value as number)}`);
    if (up.length) facts.push(`Рост у других узлов: ${up.join(", ")} — перераспределение возможно, но не доказано.`);
  }

  const base = {
    id: `R2:${node.id}`,
    nodeId: node.id,
    rule: "R2" as const,
    kind: "incident" as const,
    title: "Частичная доступность снаружи",
    openedAt,
  };

  if (freshProblem) {
    return [
      {
        ...base,
        summary: "Панель видит узел, но часть внешних точек не достучалась до TCP 443.",
        facts,
        openQuestion:
          "Причина не установлена: ограничение у отдельных провайдеров, проблема маршрута или нестабильность самих проб? Имеющихся данных не хватает, чтобы различить.",
        nextStep: "Повторить проверку с тех же точек, сравнить с узлами без проблемы и при необходимости запросить трассировку у оператора связи.",
        state: "open",
      },
    ];
  }
  if (anyStale) {
    return [
      {
        ...base,
        summary: "Свежих внешних проб нет — закрыть или подтвердить инцидент нельзя.",
        facts: [...facts, "Потеря данных не считается восстановлением."],
        nextStep: "Дождаться нового цикла проб.",
        state: "stale-data",
      },
    ];
  }
  if (allClosing && !anyUnknownHead) {
    return [
      {
        ...base,
        summary: "Два подряд полных цикла с тем же набором точек — доступность восстановилась.",
        facts,
        nextStep: "Продолжить наблюдение ещё несколько циклов.",
        closedAt: perSet.map((s) => s.head.at).sort()[0],
        state: "resolved",
      },
    ];
  }
  return [
    {
      ...base,
      summary: "Циклы без отказов есть, но закрывать рано: нужно 2 подряд полных цикла с тем же набором точек.",
      facts,
      openQuestion: perSet.some((s) => s.setChanged) ? "Сравнение неполное: набор точек изменился." : undefined,
      nextStep: "Дождаться двух подряд полных циклов с прежним набором точек.",
      state: "open",
    },
  ];
}

function ruleR3(node: NodeInfo, obs: Observation[], now: string): Incident[] {
  const ids = allOf(obs, node.id, "panel", "container_id");
  if (ids.length < 2) return [];
  const [cur, prev] = ids;
  if (cur.value === prev.value) return [];
  const created = latest(obs, node.id, "panel", "container_created");
  const openedAt = typeof created?.value === "string" ? created.value : cur.measuredAt;
  const images = allOf(obs, node.id, "panel", "container_image");
  const imageNow = images[0]?.value;
  const imagePrev = images[1]?.value ?? images[0]?.value;
  const sameImage = imageNow !== undefined && imageNow === imagePrev;
  const facts = [
    `Контейнер remnanode пересоздан ${fmtUtc(openedAt)}: идентификатор контейнера сменился.`,
    sameImage ? `Образ тот же: ${String(imageNow)}.` : `Образ изменился: ${String(imagePrev)} → ${String(imageNow)}.`,
    "Смена идентификатора сама по себе не доказывает изменение конфигурации.",
  ];
  const recent = ms(now) - ms(openedAt) < 72 * 3600 * 1000;
  return [
    {
      id: `R3:${node.id}`,
      nodeId: node.id,
      rule: "R3",
      kind: "event",
      title: "Контейнер пересоздан",
      summary: sameImage ? "Событие, не авария: контейнер пересоздан на том же образе." : "Событие: контейнер пересоздан, версия образа другая.",
      facts,
      nextStep: "Сверить версию образа и конфигурацию с плановым обновлением.",
      openedAt,
      state: recent ? "open" : "resolved",
    },
  ];
}

export function evaluate(input: RuleInput): Incident[] {
  const out: Incident[] = [];
  for (const n of input.nodes) {
    out.push(...ruleR1(n, input.observations, input.now));
    out.push(...ruleR2(n, input.observations, input.probeStats, input.now));
    out.push(...ruleR3(n, input.observations, input.now));
  }
  return out;
}

export function buildTimeline(nodeId: string, incidents: Incident[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  for (const i of incidents.filter((x) => x.nodeId === nodeId)) {
    if (i.rule === "R1") {
      entries.push({ at: i.openedAt, nodeId, label: "report_stale: отчёты Ops перестали приходить", tone: "red" });
      if (i.closedAt) entries.push({ at: i.closedAt, nodeId, label: "Отчёты Ops снова приходят", tone: "green" });
    } else if (i.rule === "R2") {
      entries.push({ at: i.openedAt, nodeId, label: "Началась частичная недоступность TCP 443 из РФ", tone: "yellow" });
      if (i.closedAt) entries.push({ at: i.closedAt, nodeId, label: "Доступность восстановилась", tone: "green" });
    } else {
      entries.push({ at: i.openedAt, nodeId, label: "Контейнер remnanode пересоздан", tone: "muted" });
    }
  }
  return entries.sort((a, b) => ms(a.at) - ms(b.at));
}

export function worstSource(views: SourceView[]): SourceState {
  const order: SourceState[] = ["fail", "partial", "stale", "unknown", "ok"];
  return order.find((s) => views.some((v) => v.state === s)) ?? "unknown";
}

