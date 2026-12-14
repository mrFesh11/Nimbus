import { errorPhrase, fill, fmtAge, fmtUtc, sourceViews, type Tr } from "./rules";
import { REDACTED_RU, sanitize } from "./sanitize";
import type { Incident, NodeInfo, Observation, SourceKind, SourceState } from "./types";

export { sanitize };

const SOURCE_LABEL: Record<SourceKind, string> = { ssh: "SSH", panel: "Панель", probe: "Внешние пробы", ops: "Ops" };
const STATE_LABEL: Record<SourceState, string> = {
  ok: "в норме",
  fail: "сбой",
  partial: "частично",
  unknown: "нет данных",
  stale: "устарело",
};

export interface ReportInput {
  node: NodeInfo;
  incidents: Incident[];
  observations: Observation[];
  now: string;
  intervalFrom?: string;
}

export function buildReport(input: ReportInput, tr: Tr = fill): string {
  const { node, incidents, observations, now } = input;
  const mine = incidents.filter((i) => i.nodeId === node.id);
  const active = mine.filter((i) => i.kind === "incident");
  const from = input.intervalFrom ?? mine.map((i) => i.openedAt).sort()[0] ?? now;
  const lines: string[] = [];
  lines.push(`# ${tr("Разбор инцидента: {name}", { name: tr(node.name) })}`);
  lines.push("");
  lines.push(`**${tr("Интервал")}:** ${fmtUtc(from)} — ${fmtUtc(now)}`);
  lines.push(`**${tr("Узел")}:** ${tr(node.name)} (\`${node.id}\`), ${tr(node.role)}, ${node.site}`);
  lines.push("");
  lines.push(`## ${tr("Факты по источникам")}`);
  lines.push("");
  for (const v of sourceViews(observations, node.id, now)) {
    const age = v.ageSec === null ? "" : `, ${tr("возраст данных")} ${fmtAge(v.ageSec, tr)}`;
    lines.push(`- **${tr(SOURCE_LABEL[v.source])}:** ${tr(STATE_LABEL[v.state])}${age}`);
    const errs = new Set<string>();
    for (const o of v.observations) {
      if (o.error && o.status !== "ok") errs.add(errorPhrase(o.error, tr));
    }
    for (const e of errs) lines.push(`  - ${e}`);
  }
  lines.push("");
  lines.push(`## ${tr("Что нашли правила")}`);
  lines.push("");
  if (mine.length === 0) {
    lines.push(tr("Отклонений не обнаружено."));
    lines.push("");
  }
  for (const i of mine) {
    const state = i.state === "open" ? "открыт" : i.state === "resolved" ? "закрыт" : "данные устарели";
    lines.push(`### ${i.title} (${tr(state)})`);
    lines.push("");
    lines.push(i.summary);
    lines.push("");
    lines.push(`${tr("Начало")}: ${fmtUtc(i.openedAt)}${i.closedAt ? `, ${tr("конец")}: ${fmtUtc(i.closedAt)}` : ""}`);
    lines.push("");
    for (const f of i.facts) lines.push(`- ${f}`);
    lines.push("");
  }
  lines.push(`## ${tr("Гипотезы и открытые вопросы")}`);
  lines.push("");
  const questions = mine.filter((i) => i.openQuestion);
  if (questions.length === 0) lines.push(tr("Открытых вопросов нет."));
  for (const i of questions) lines.push(`- ${i.openQuestion}`);
  lines.push("");
  lines.push(`## ${tr("Повторная проверка")}`);
  lines.push("");
  lines.push(tr("Повторить внешние пробы с тех же точек и сравнить с предыдущим набором; инцидент закрывать после 2 подряд полных циклов при неизменном наборе точек. Устаревшие данные закрытием не считаются."));
  lines.push("");
  lines.push(`## ${tr("Следующий шаг")}`);
  lines.push("");
  const steps = (active.length ? active : mine).map((i) => i.nextStep);
  if (steps.length === 0) lines.push(tr("Действий не требуется."));
  for (const s of steps) lines.push(`- ${s}`);
  lines.push("");
  return sanitize(lines.join("\n"), tr(REDACTED_RU));
}
