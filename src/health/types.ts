export type SourceKind = "ssh" | "panel" | "probe" | "ops";
export type ObsStatus = "ok" | "fail" | "partial" | "unknown";
export type ObsValue = number | boolean | string | null;

export interface Observation {
  source: SourceKind;
  nodeId: string;
  check: string;
  point: string;
  measuredAt: string;
  receivedAt: string;
  ttlSec: number;
  value: ObsValue;
  unit?: string;
  status: ObsStatus;
  error?: string;
  probeSet?: string;
  since?: string;
  total?: number;
  note?: string;
  cycleId?: string;
  baseline?: number;
}

export interface NodeInfo {
  id: string;
  name: string;
  role: string;
  site: string;
  address: string;
  ids: { panel?: string; ops?: string; probe?: string };
}

export interface ProbeStats {
  nodeId: string;
  probeSet: string;
  windowFrom: string;
  windowTo: string;
  full: number;
  partial: number;
  fail: number;
  skipped: number;
  points: string[];
  baselinePoints: string[];
  firstFailAt?: string;
}

export interface Snapshot {
  id: string;
  label: string;
  now: string;
  observations: Observation[];
  probeStats: ProbeStats[];
}

export interface DemoData {
  project: string;
  timezoneNote: string;
  nodes: NodeInfo[];
  probeSets: { id: string; label: string }[];
  snapshots: Snapshot[];
}

export type IncidentState = "open" | "resolved" | "stale-data";
export type IncidentKind = "incident" | "event";

export interface Incident {
  id: string;
  nodeId: string;
  rule: "R1" | "R2" | "R3";
  kind: IncidentKind;
  title: string;
  summary: string;
  facts: string[];
  openQuestion?: string;
  nextStep: string;
  openedAt: string;
  closedAt?: string;
  state: IncidentState;
}

export type SourceState = "ok" | "fail" | "partial" | "unknown" | "stale";

export interface SourceView {
  source: SourceKind;
  state: SourceState;
  ageSec: number | null;
  observations: Observation[];
}

export interface RuleInput {
  nodes: NodeInfo[];
  observations: Observation[];
  probeStats: ProbeStats[];
  now: string;
}

export interface TimelineEntry {
  at: string;
  nodeId: string;
  label: string;
  tone: "red" | "yellow" | "green" | "muted";
}
