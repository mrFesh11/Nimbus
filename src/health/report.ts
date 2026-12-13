import { fmtAge, fmtUtc, sourceViews } from "./rules";
import type { Incident, NodeInfo, Observation, SourceKind, SourceState } from "./types";

const REDACTED = "[скрыто]";

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?\b/g;
const IPV6 = /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4})?|::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)(?![\w:])/gi;
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)]+/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const KEYVAL = /\b(?:[\w-]*(?:key|token|secret|passw(?:or)?d|auth|sig)[\w-]*)\s*[=:]\s*\S+/gi;
const LONG = /[A-Za-z0-9+/_-]{32,}={0,2}/g;

export function sanitize(text: string): string {
  return text
    .replace(URL_RE, REDACTED)
    .replace(BEARER, REDACTED)
    .replace(KEYVAL, REDACTED)
    .replace(IPV6, REDACTED)
    .replace(IPV4, REDACTED)
    .replace(LONG, REDACTED);
}

function safeLine(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const one = s.replace(/\s+/g, " ").trim();
  if (!one || one.length > 160) return undefined;
  return sanitize(one);
}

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

export function buildReport(input: ReportInput): string {
  const { node, incidents, observations, now } = input;
  const mine = incidents.filter((i) => i.nodeId === node.id);
  const active = mine.filter((i) => i.kind === "incident");
  const from =
    input.intervalFrom ?? mine.find((i) => i.rule === "R2")?.openedAt ?? mine.map((i) => i.openedAt).sort()[0] ?? now;
  const lines: string[] = [];
  lines.push(`# Разбор инцидента: ${node.name}`);
  lines.push("");
  lines.push(`**Интервал:** ${fmtUtc(from)} — ${fmtUtc(now)} (время UTC, UTC+0)`);
  lines.push(`**Узел:** ${node.name} (\`${node.id}\`), ${node.role}, ${node.site}`);
  lines.push("");
  lines.push("## Факты по источникам");
  lines.push("");
  for (const v of sourceViews(observations, node.id, now)) {
    const age = v.ageSec === null ? "" : `, возраст данных ${fmtAge(v.ageSec)}`;
    lines.push(`- **${SOURCE_LABEL[v.source]}:** ${STATE_LABEL[v.state]}${age}`);
    const errs = new Set<string>();
    for (const o of v.observations) {
      const e = safeLine(o.error);
      if (e && o.status !== "ok") errs.add(e);
    }
    for (const e of errs) lines.push(`  - ${e}`);
  }
  lines.push("");
  lines.push("## Что нашли правила");
  lines.push("");
  if (mine.length === 0) lines.push("Отклонений не обнаружено.");
  for (const i of mine) {
    const state = i.state === "open" ? "открыт" : i.state === "resolved" ? "закрыт" : "данные устарели";
    lines.push(`### ${i.title} (${state})`);
    lines.push("");
    lines.push(`${i.summary}`);
    lines.push("");
    lines.push(`Начало: ${fmtUtc(i.openedAt)}${i.closedAt ? `, конец: ${fmtUtc(i.closedAt)}` : ""}`);
    lines.push("");
    for (const f of i.facts) lines.push(`- ${f}`);
    lines.push("");
  }
  lines.push("## Гипотезы и открытые вопросы");
  lines.push("");
  const questions = mine.filter((i) => i.openQuestion);
  if (questions.length === 0) lines.push("Открытых вопросов нет.");
  for (const i of questions) lines.push(`- ${i.openQuestion}`);
  lines.push("");
  lines.push("## Повторная проверка");
  lines.push("");
  lines.push("Повторить внешние пробы с тех же точек и сравнить с предыдущим набором; инцидент закрывать после 2 подряд полных циклов при неизменном наборе точек. Устаревшие данные закрытием не считаются.");
  lines.push("");
  lines.push("## Следующий шаг");
  lines.push("");
  const steps = (active.length ? active : mine).map((i) => i.nextStep);
  if (steps.length === 0) lines.push("Действий не требуется.");
  for (const s of steps) lines.push(`- ${s}`);
  lines.push("");
  return sanitize(lines.join("\n"));
}
