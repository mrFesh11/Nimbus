import type { DemoData, NodeInfo, ObsStatus, ObsValue, Observation, ProbeStats, SourceKind, Snapshot } from "./types";

export type HealthInput = DemoData;

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/;
export const IMAGE_RE = /^[a-z0-9]+([._-][a-z0-9]+)*(\/[a-z0-9]+([._-][a-z0-9]+)*)*:(latest|\d+(\.\d+){0,3}(-[a-z0-9]+)?)$/;
const CHECK_RE = /^[a-z0-9_]{1,40}$/;
const SOURCES: SourceKind[] = ["ssh", "panel", "probe", "ops"];
const STATUSES: ObsStatus[] = ["ok", "fail", "partial", "unknown"];
const NUMERIC_CHECKS = new Set(["cpu", "ram", "disk", "traffic_delta", "vpn_tunnel", "vpn_latency_max"]);
const DATE_VALUE_CHECKS = new Set(["report_gap", "container_created"]);
const MAX_STR = 200;

type Rec = Record<string, unknown>;

const isRec = (x: unknown): x is Rec => typeof x === "object" && x !== null && !Array.isArray(x);
const str = (x: unknown, max = MAX_STR): string | undefined => (typeof x === "string" && x.length <= max ? x : undefined);
const fin = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) ? x : undefined);
const count = (x: unknown): number | undefined => {
  const n = fin(x);
  return n !== undefined && n >= 0 && n <= 1_000_000 && Number.isInteger(n) ? n : undefined;
};

export function isIso(x: unknown): x is string {
  return typeof x === "string" && ISO_RE.test(x) && !Number.isNaN(Date.parse(x));
}

function strings(x: unknown): string[] {
  return Array.isArray(x) ? x.filter((s): s is string => typeof s === "string" && s.length <= 80) : [];
}

function normNode(x: unknown): NodeInfo | undefined {
  if (!isRec(x)) return undefined;
  const id = str(x.id, 40);
  const name = str(x.name, 80);
  if (!id || !name) return undefined;
  const ids = isRec(x.ids) ? x.ids : {};
  return {
    id,
    name,
    role: str(x.role, 80) ?? "",
    site: str(x.site, 80) ?? "",
    address: str(x.address, 64) ?? "",
    ids: { panel: str(ids.panel, 80), ops: str(ids.ops, 80), probe: str(ids.probe, 80) },
  };
}

function normValue(check: string, v: unknown): { value: ObsValue; downgrade: boolean } {
  if (NUMERIC_CHECKS.has(check)) {
    const n = fin(v);
    return n === undefined ? { value: null, downgrade: true } : { value: n, downgrade: false };
  }
  if (DATE_VALUE_CHECKS.has(check)) return isIso(v) ? { value: v, downgrade: false } : { value: null, downgrade: false };
  if (check === "container_image") return typeof v === "string" && IMAGE_RE.test(v) ? { value: v, downgrade: false } : { value: null, downgrade: false };
  if (typeof v === "boolean") return { value: v, downgrade: false };
  if (typeof v === "number") return fin(v) === undefined ? { value: null, downgrade: true } : { value: v, downgrade: false };
  const s = str(v);
  return { value: s ?? null, downgrade: false };
}

function normObs(x: unknown, nodeIds: Set<string>, setIds: Set<string>): Observation | undefined {
  if (!isRec(x)) return undefined;
  if (!SOURCES.includes(x.source as SourceKind) || !STATUSES.includes(x.status as ObsStatus)) return undefined;
  const nodeId = str(x.nodeId, 40);
  if (!nodeId || !nodeIds.has(nodeId)) return undefined;
  const check = str(x.check, 40);
  if (!check || !CHECK_RE.test(check)) return undefined;
  if (!isIso(x.measuredAt) || !isIso(x.receivedAt)) return undefined;
  const ttl = fin(x.ttlSec);
  if (ttl === undefined || ttl <= 0) return undefined;
  const point = str(x.point, 80);
  if (point === undefined) return undefined;
  let probeSet: string | undefined;
  if (x.probeSet !== undefined) {
    probeSet = str(x.probeSet, 40);
    if (!probeSet || !setIds.has(probeSet)) return undefined;
  } else if (check === "tcp443") return undefined;
  const { value, downgrade } = normValue(check, x.value);
  const o: Observation = {
    source: x.source as SourceKind,
    nodeId,
    check,
    point,
    measuredAt: x.measuredAt,
    receivedAt: x.receivedAt,
    ttlSec: ttl,
    value,
    status: downgrade ? "unknown" : (x.status as ObsStatus),
  };
  const unit = str(x.unit, 20);
  if (unit !== undefined) o.unit = unit;
  const error = str(x.error);
  if (error !== undefined) o.error = error;
  const note = str(x.note);
  if (note !== undefined) o.note = note;
  if (probeSet) o.probeSet = probeSet;
  if (isIso(x.since)) o.since = x.since;
  const total = count(x.total);
  if (total !== undefined) o.total = total;
  const baseline = fin(x.baseline);
  if (baseline !== undefined) o.baseline = baseline;
  const cycleId = str(x.cycleId, 60);
  if (cycleId !== undefined) o.cycleId = cycleId;
  return o;
}

function normStats(x: unknown, nodeIds: Set<string>, setIds: Set<string>): ProbeStats | undefined {
  if (!isRec(x)) return undefined;
  const nodeId = str(x.nodeId, 40);
  const probeSet = str(x.probeSet, 40);
  if (!nodeId || !nodeIds.has(nodeId) || !probeSet || !setIds.has(probeSet)) return undefined;
  const full = count(x.full);
  const partial = count(x.partial);
  const fail = count(x.fail);
  const skipped = count(x.skipped);
  if (full === undefined || partial === undefined || fail === undefined || skipped === undefined) return undefined;
  if (!isIso(x.windowFrom) || !isIso(x.windowTo)) return undefined;
  const s: ProbeStats = {
    nodeId,
    probeSet,
    windowFrom: x.windowFrom,
    windowTo: x.windowTo,
    full,
    partial,
    fail,
    skipped,
    points: strings(x.points),
    baselinePoints: strings(x.baselinePoints),
  };
  if (isIso(x.firstFailAt)) s.firstFailAt = x.firstFailAt;
  return s;
}

function normSnapshot(x: unknown, nodeIds: Set<string>, setIds: Set<string>): Snapshot | undefined {
  if (!isRec(x) || !isIso(x.now)) return undefined;
  const id = str(x.id, 40);
  if (!id) return undefined;
  const list = Array.isArray(x.observations) ? x.observations : [];
  const stats = Array.isArray(x.probeStats) ? x.probeStats : [];
  return {
    id,
    label: str(x.label, 80) ?? id,
    now: x.now,
    observations: list.map((o) => normObs(o, nodeIds, setIds)).filter((o): o is Observation => !!o),
    probeStats: stats.map((s) => normStats(s, nodeIds, setIds)).filter((s): s is ProbeStats => !!s),
  };
}

export function normalizeInput(raw: unknown): HealthInput {
  const r = isRec(raw) ? raw : {};
  const nodes = (Array.isArray(r.nodes) ? r.nodes : []).map(normNode).filter((n): n is NodeInfo => !!n);
  const nodeIds = new Set(nodes.map((n) => n.id));
  const probeSets = (Array.isArray(r.probeSets) ? r.probeSets : [])
    .map((p) => (isRec(p) && str(p.id, 40) && str(p.label, 80) ? { id: p.id as string, label: p.label as string } : undefined))
    .filter((p): p is { id: string; label: string } => !!p);
  const setIds = new Set(probeSets.map((p) => p.id));
  const snapshots = (Array.isArray(r.snapshots) ? r.snapshots : [])
    .map((s) => normSnapshot(s, nodeIds, setIds))
    .filter((s): s is Snapshot => !!s);
  return {
    project: str(r.project, 80) ?? "",
    timezoneNote: str(r.timezoneNote, 80) ?? "",
    nodes,
    probeSets,
    snapshots,
  };
}
