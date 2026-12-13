import { fill, fmtAge, fmtUtc, sourceViews, type Tr } from "./rules";
import type { Incident, NodeInfo, Observation, SourceKind, SourceState } from "./types";

const REDACTED = "[скрыто]";

const KEY_NAME = String.raw`(?<![A-Za-z])(?:[A-Za-z0-9]+[_.-])*(?:key|token|secret|passw(?:or)?d|pwd|auth|credentials?|signature)(?:[_.-][A-Za-z0-9]+)*`;

const AUTH_HEADER = /\bAuthorization["']?\s*[:=]\s*(?:(?:Basic|Bearer|Digest)\s+)?[^\s,;"']+(?:\s+[^\s,;"']+)?/gi;
const BEARER = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g;
const KV_QUOTED = new RegExp(String.raw`${KEY_NAME}["']?\s*[:=]\s*(?:"[^"]*"|'[^']*')`, "gi");
const KV_PLAIN = new RegExp(String.raw`${KEY_NAME}["']?\s*[:=]\s*[^\s,;&"')]+`, "gi");
const URL_SCHEME = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"')]+/gi;
const URL_BARE = /\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/[^\s"')]*/gi;
const IPV4 = /(?:::ffff:)?(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?(?![\d.])/gi;
const IPV6 =
  /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4})?|::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)(?![\w:])/gi;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*/g;
const FQDN = /\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b(?::\d+)?/gi;
const LONG = /[A-Za-z0-9+/_-]{32,}={0,2}/g;

export function sanitize(text: string): string {
  return text
    .replace(AUTH_HEADER, REDACTED)
    .replace(URL_SCHEME, REDACTED)
    .replace(URL_BARE, REDACTED)
    .replace(IPV4, REDACTED)
    .replace(IPV6, REDACTED)
    .replace(BEARER, REDACTED)
    .replace(KV_QUOTED, REDACTED)
    .replace(KV_PLAIN, REDACTED)
    .replace(EMAIL, REDACTED)
    .replace(FQDN, REDACTED)
    .replace(LONG, REDACTED);
}

function safeLine(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const one = s.replace(/\s+/g, " ").trim();
  if (!one || one.length > 160 || s.includes("\n")) return undefined;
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

export function buildReport(input: ReportInput, tr: Tr = fill): string {
  const { node, incidents, observations, now } = input;
  const mine = incidents.filter((i) => i.nodeId === node.id);
  const active = mine.filter((i) => i.kind === "incident");
  const from =
    input.intervalFrom ?? mine.find((i) => i.rule === "R2")?.openedAt ?? mine.map((i) => i.openedAt).sort()[0] ?? now;
  const lines: string[] = [];
  lines.push(`# ${tr("Разбор инцидента: {name}", { name: node.name })}`);
  lines.push("");
  lines.push(`**${tr("Интервал")}:** ${fmtUtc(from)} — ${fmtUtc(now)} (UTC)`);
  lines.push(`**${tr("Узел")}:** ${node.name} (\`${node.id}\`), ${tr(node.role)}, ${node.site}`);
  lines.push("");
  lines.push(`## ${tr("Факты по источникам")}`);
  lines.push("");
  for (const v of sourceViews(observations, node.id, now)) {
    const age = v.ageSec === null ? "" : `, ${tr("возраст данных")} ${fmtAge(v.ageSec, tr)}`;
    lines.push(`- **${tr(SOURCE_LABEL[v.source])}:** ${tr(STATE_LABEL[v.state])}${age}`);
    const errs = new Set<string>();
    for (const o of v.observations) {
      const e = safeLine(o.error);
      if (e && o.status !== "ok") errs.add(e);
    }
    for (const e of errs) lines.push(`  - ${e}`);
  }
  lines.push("");
  lines.push(`## ${tr("Что нашли правила")}`);
  lines.push("");
  if (mine.length === 0) lines.push(tr("Отклонений не обнаружено."));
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
  return sanitize(lines.join("\n"));
}
