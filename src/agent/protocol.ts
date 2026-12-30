import { b64encode } from "../ipc";

export const AGENT_VERSION = 1;
export const AGENT_DIR = "$HOME/.local/share/nimbus-agent";
export const AGENT_DIR_SHOWN = "~/.local/share/nimbus-agent";
export const RETENTION_DAYS = 31;
export const DAY_FILE_LIMIT = 600_000;
export const FETCH_LIMIT = 5000;
export const MARK = "@NA@";

const DAY_FILE = "[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9].tsv";
const MAX_FILES = RETENTION_DAYS + 9;

export const COLLECTOR = `#!/bin/sh
# nimbus-agent ${AGENT_VERSION}
set -f
umask 077
LC_ALL=C; export LC_ALL
PATH=/usr/local/bin:/usr/bin:/bin:$PATH
D=$(dirname "$0")
[ -d "$D/data" ] && [ ! -L "$D/data" ] && [ ! -L "$D" ] || exit 0
if ! mkdir "$D/.lock" 2>/dev/null; then
  [ -n "$(find "$D/.lock" -prune -mmin +5 2>/dev/null)" ] || exit 0
  rmdir "$D/.lock" 2>/dev/null
  mkdir "$D/.lock" 2>/dev/null || exit 0
fi
trap 'rmdir "$D/.lock" 2>/dev/null' EXIT
trap 'exit 1' HUP INT TERM
[ -f "$D/VERSION" ] && [ -d "$D/data" ] || exit 0
ts=$(date +%s)
f="$D/data/$(date -u +%Y%m%d).tsv"
[ -L "$f" ] || [ -L "$D/state.tmp" ] || [ -L "$D/state" ] && exit 0
sz=0
[ -f "$f" ] && sz=$(wc -c < "$f")
if [ "$sz" -ge ${DAY_FILE_LIMIT} ]; then
  printf 'full %s\\n' "$ts" > "$D/state.tmp" && mv -f "$D/state.tmp" "$D/state"
  exit 0
fi
cpu=$(awk '/^cpu /{t=0; for(i=2;i<=9&&i<=NF;i++) t+=$i; printf "%.0f %.0f\\n", t, $5+$6; exit}' /proc/stat 2>/dev/null)
mem=$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{if(t=="")t="-"; if(a=="")a="-"; print t, a}' /proc/meminfo 2>/dev/null)
dsk=$(df -P -k / 2>/dev/null | awk 'NR==2{print $2, $3}')
ifc=$(awk '$2=="00000000"{print $1; exit}' /proc/net/route 2>/dev/null)
net=$(awk -v i="$ifc" 'i!=""{l=$0; sub(/^[ \\t]+/,"",l); n=index(l,":"); if(substr(l,1,n-1)==i){split(substr(l,n+1),a," "); print a[1], a[9]; exit}}' /proc/net/dev 2>/dev/null)
lav=$(awk '{print $1, $2, $3}' /proc/loadavg 2>/dev/null)
upt=$(awk '{print $1}' /proc/uptime 2>/dev/null)
bid=$(cut -c1-8 /proc/sys/kernel/random/boot_id 2>/dev/null)
ncp=$(getconf _NPROCESSORS_ONLN 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null)
set -- $cpu; ct=\${1:--}; ci=\${2:--}
set -- $mem; mt=\${1:--}; ma=\${2:--}
set -- $dsk; dt=\${1:--}; du=\${2:--}
set -- $net; rx=\${1:--}; tx=\${2:--}
set -- $lav; l1=\${1:--}; l5=\${2:--}; l15=\${3:--}
printf 'v1\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' \\
  "$ts" "$ct" "$ci" "$mt" "$ma" "$dt" "$du" "$rx" "$tx" "$l1" "$l5" "$l15" "\${upt:--}" "\${bid:--}" "\${ncp:--}" >> "$f"
case $(date +%M) in
  00|30)
    find "$D/data" -type f -name '${DAY_FILE}' -mtime +${RETENTION_DAYS} -exec rm -f {} + 2>/dev/null
    n=$(find "$D/data" -type f -name '${DAY_FILE}' | wc -l)
    if [ "$n" -gt ${MAX_FILES} ]; then
      find "$D/data" -type f -name '${DAY_FILE}' | sort | head -n $((n - ${MAX_FILES})) | while read -r x; do rm -f "$x"; done
    fi
    ;;
esac
printf 'ok %s\\n' "$ts" > "$D/state.tmp" && mv -f "$D/state.tmp" "$D/state"
`;

const PRELUDE = `set -f
umask 077
LC_ALL=C; export LC_ALL
say() { printf '${MARK} %s\\n' "$*"; }
case "$HOME" in /*) ;; *) say err home; exit 0 ;; esac
case "$HOME" in *[!A-Za-z0-9._/-]*) say err home-chars; exit 0 ;; esac
D="${AGENT_DIR}"
L="* * * * * $D/collect.sh >/dev/null 2>&1 # nimbus-agent"
W=$(mktemp -d 2>/dev/null) || { say err tmp; exit 0; }
[ -n "$W" ] && [ -d "$W" ] || { say err tmp; exit 0; }
trap 'rm -rf "$W"' EXIT
trap 'exit 1' HUP INT TERM
links() {
  for p in "$HOME/.local" "$HOME/.local/share" "$D" "$D/data" "$D/collect.sh" "$D/VERSION" "$D/state" "$D/.created" "$D/.collect.tmp" "$D/VERSION.tmp" "$D/state.tmp" "$D/.lock"; do
    [ -L "$p" ] && return 0
  done
  return 1
}
ours() { [ -f "$D/VERSION" ] && [ ! -L "$D/VERSION" ] && grep -qx 'nimbus-agent [0-9][0-9]*' "$D/VERSION"; }
lock() {
  i=0
  while ! mkdir "$D/.lock" 2>/dev/null; do
    i=$((i + 1))
    [ "$i" -gt 10 ] && return 1
    if [ -n "$(find "$D/.lock" -prune -mmin +5 2>/dev/null)" ]; then rmdir "$D/.lock" 2>/dev/null && continue; fi
    sleep 1
  done
  trap 'rmdir "$D/.lock" 2>/dev/null; rm -rf "$W"' EXIT
}
readcron() {
  if crontab -l > "$1" 2> "$W/cron.err"; then return 0; fi
  if grep -qE '^no crontab for [^ ]+$' "$W/cron.err"; then : > "$1"; return 0; fi
  return 1
}
modified() { grep -vxF -- "$L" "$1" | grep -qF -- "$D/collect.sh"; }
replace() {
  readcron "$W/again" || { say err cron-read; exit 0; }
  cmp -s "$1" "$W/again" || { say err cron-changed; exit 0; }
  crontab "$2" || { say err cron-write; exit 0; }
}
`;

export const INSTALL = `${PRELUDE}
[ "$(uname -s)" = Linux ] || { say err not-linux; exit 0; }
[ -r /proc/stat ] && [ -r /proc/meminfo ] || { say err no-proc; exit 0; }
command -v crontab >/dev/null 2>&1 || { say err no-crontab; exit 0; }
links && { say err symlink; exit 0; }
if [ -e "$D" ]; then ours || { say err foreign-dir; exit 0; }; fi
O="$W/old"; N="$W/new"
readcron "$O" || { say err cron-read; exit 0; }
modified "$O" && { say err cron-modified; exit 0; }
C=""
[ -d "$HOME/.local" ] || C="$C local"
[ -d "$HOME/.local/share" ] || C="$C share"
mkdir -p "$D/data" || { say err mkdir; exit 0; }
links && { say err symlink; exit 0; }
[ -f "$D/.created" ] || printf '%s\\n' "$C" > "$D/.created"
rm -f "$D/.collect.tmp"
cat > "$D/.collect.tmp" <<'NIMBUS_AGENT_EOF'
${COLLECTOR}NIMBUS_AGENT_EOF
chmod 700 "$D/.collect.tmp" && mv -f "$D/.collect.tmp" "$D/collect.sh" || { say err write; exit 0; }
rm -f "$D/VERSION.tmp"
printf 'nimbus-agent %s\\n' ${AGENT_VERSION} > "$D/VERSION.tmp" && mv -f "$D/VERSION.tmp" "$D/VERSION" || { say err write; exit 0; }
if grep -qxF -- "$L" "$O"; then
  cp "$O" "$N"
else
  { awk 1 "$O"; printf '%s\\n' "$L"; } > "$N"
fi
grep -vxF -- "$L" "$O" > "$W/old.a"; grep -vxF -- "$L" "$N" > "$W/new.a"
cmp -s "$W/old.a" "$W/new.a" && [ "$(grep -cxF -- "$L" "$N")" = 1 ] || { say err cron-verify; exit 0; }
cmp -s "$O" "$N" || replace "$O" "$N"
crontab -l 2>/dev/null | grep -qxF -- "$L" || { say err cron-check; exit 0; }
start=$(date +%s)
probe() {
  Z=$(find "$D/data" -type f -name '${DAY_FILE}' | sort | tail -1)
  [ -n "$Z" ] && tail -1 "$Z" | awk -F '\\t' -v s="$start" 'NF==16 && $1=="v1" && $2+0>=s {ok=1} END{exit !ok}'
}
"$D/collect.sh" >/dev/null 2>&1
probe || { sleep 3; "$D/collect.sh" >/dev/null 2>&1; probe; } || { say err probe; exit 0; }
say ok installed
`;

export function uninstallScript(cursorSec: number | null, nowMs = Date.now()): string {
  if (cursorSec !== null && !Number.isFinite(cursorSec)) throw new Error("bad-cursor");
  const guard =
    cursorSec === null
      ? ""
      : `if [ -d "$D/data" ]; then
  [ -r "$D/data" ] && [ -x "$D/data" ] || { say err read; exit 0; }
  set +f
  for f in "$D"/data/${DAY_FILE}; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    { [ -f "$f" ] && [ ! -L "$f" ] && [ -r "$f" ] && awk -F '\\t' -v c=${Math.max(0, Math.floor(cursorSec))} -v m=${Math.floor(nowMs / 1000) + 600} '$1=="v1" && NF>=3 && $2 ~ /^[0-9]+$/ && length($2)<=12 && $2+0>c && $2+0<=m {n++} END{print n+0}' "$f" > "$W/newer"; } 2>/dev/null || { say err read; exit 0; }
    [ "$(cat "$W/newer")" = 0 ] || { say err unsynced; exit 0; }
  done
  set -f
fi
`;
  return `${PRELUDE}
links && { say err symlink; exit 0; }
if [ -e "$D" ]; then ours || { say err foreign-dir; exit 0; }; fi
if command -v crontab >/dev/null 2>&1; then
  O="$W/old"; N="$W/new"
  readcron "$O" || { say err cron-read; exit 0; }
  modified "$O" && { say err cron-modified; exit 0; }
  if grep -qxF -- "$L" "$O"; then
    grep -vxF -- "$L" "$O" > "$N"
    replace "$O" "$N"
    if crontab -l 2>/dev/null | grep -qxF -- "$L"; then say err cron-check; exit 0; fi
    say cron removed
  else
    say cron absent
  fi
else
  say cron unavailable
fi
[ -d "$D" ] || { say ok absent; exit 0; }
lock || { say err busy; exit 0; }
${guard}P=" $(cat "$D/.created" 2>/dev/null) "
rm -f "$D/collect.sh" "$D/.collect.tmp"
find "$D/data" -type f -name '${DAY_FILE}' -exec rm -f {} + 2>/dev/null
rm -f "$D/state" "$D/state.tmp" "$D/VERSION.tmp" "$D/.created"
rmdir "$D/data" 2>/dev/null
rm -f "$D/VERSION"
rmdir "$D/.lock" 2>/dev/null
n=0
while ! rmdir "$D" 2>/dev/null; do
  n=$((n + 1))
  [ "$n" -gt 3 ] && break
  sleep 1
  rmdir "$D/.lock" 2>/dev/null
done
if [ -d "$D" ]; then say warn left; exit 0; fi
case "$P" in *" share "*) [ -L "$HOME/.local/share" ] || rmdir "$HOME/.local/share" 2>/dev/null ;; esac
case "$P" in *" local "*) [ -L "$HOME/.local" ] || rmdir "$HOME/.local" 2>/dev/null ;; esac
say ok removed
`;
}

export const UNINSTALL = uninstallScript(null);

export const STATUS = `${PRELUDE}
say platform "$(uname -s 2>/dev/null)"
[ -r /proc/stat ] && say proc yes || say proc no
links && say links yes
if ours; then say version "$(head -1 "$D/VERSION")"; else say version none; fi
if ! command -v crontab >/dev/null 2>&1; then
  say cron unavailable
elif readcron "$W/st"; then
  if grep -qxF -- "$L" "$W/st"; then say cron exact
  elif grep -qF -- "$D/collect.sh" "$W/st"; then say cron modified
  else say cron absent; fi
else
  say cron unreadable
fi
if command -v pgrep >/dev/null 2>&1; then
  if pgrep -x cron >/dev/null 2>&1 || pgrep -x crond >/dev/null 2>&1 || pgrep -f 'busybox crond' >/dev/null 2>&1; then say crond running; else say crond notfound; fi
else
  say crond unknown
fi
[ -f "$D/state" ] && [ ! -L "$D/state" ] && say state "$(head -1 "$D/state")"
if [ -d "$D/data" ] && [ ! -L "$D/data" ]; then
  say files "$(find "$D/data" -type f -name '${DAY_FILE}' | wc -l)"
  say bytes "$(find "$D/data" -type f -name '${DAY_FILE}' -exec cat {} + 2>/dev/null | wc -c)"
  F=$(find "$D/data" -type f -name '${DAY_FILE}' | sort | head -1)
  Z=$(find "$D/data" -type f -name '${DAY_FILE}' | sort | tail -1)
  [ -n "$F" ] && say first "$(head -1 "$F" | cut -f2)"
  [ -n "$Z" ] && say last "$(tail -1 "$Z" | cut -f2)"
fi
say end
`;

export function dayNames(sinceSec: number, nowMs: number): string[] {
  const day = 86400_000;
  const from = Math.max(sinceSec * 1000, nowMs - RETENTION_DAYS * day) - day;
  const out: string[] = [];
  for (let t = Math.floor(from / day) * day; t <= nowMs + day; t += day)
    out.push(new Date(t).toISOString().slice(0, 10).replace(/-/g, ""));
  return out;
}

export function fetchScript(sinceSec: number, limit: number, nowMs: number): string {
  const since = Math.max(0, Math.floor(sinceSec));
  const lim = Math.max(1, Math.min(FETCH_LIMIT + 1, Math.floor(limit)));
  return `${PRELUDE}
{ [ -L "$D" ] || [ -L "$D/data" ]; } && { say err symlink; exit 0; }
[ -d "$D/data" ] || { say none; exit 0; }
[ -r "$D/data" ] && [ -x "$D/data" ] || { say err read; exit 0; }
: > "$W/rows" || { say err tmp; exit 0; }
for d in ${dayNames(since, nowMs).join(" ")}; do
  f="$D/data/$d.tsv"
  [ -e "$f" ] || [ -L "$f" ] || continue
  { [ -f "$f" ] && [ ! -L "$f" ] && [ -r "$f" ] && awk -F '\\t' -v s=${since} '$1=="v1" && NF>=3 && $2 ~ /^[0-9]+$/ && length($2)<=12 && $2+0>s' "$f" >> "$W/rows"; } 2>/dev/null || { say err read "$d"; exit 0; }
done
sort -t "$(printf '\\t')" -k2,2n "$W/rows" > "$W/sorted" 2>/dev/null || { say err read; exit 0; }
say begin
head -n ${lim} "$W/sorted" || { say err read; exit 0; }
say end
`;
}

export function wrap(script: string): string {
  return `echo ${b64encode(script)} | base64 -d | sh -c 'f=$(mktemp) || exit 97; cat >"$f"; sh "$f" </dev/null; r=$?; rm -f "$f"; exit $r'`;
}

export type CronState = "exact" | "modified" | "absent" | "unavailable" | "unreadable";

export interface AgentStatus {
  supported: boolean;
  links: boolean;
  installed: boolean;
  version: number | null;
  cron: CronState;
  crond: "running" | "notfound" | "unknown";
  state: { kind: "ok" | "full" | "none"; ts: number | null };
  files: number;
  bytes: number;
  first: number | null;
  last: number | null;
}

function marks(out: string): [string, string][] {
  return out
    .split("\n")
    .filter((l) => l.startsWith(MARK + " "))
    .map((l) => {
      const rest = l.slice(MARK.length + 1);
      const i = rest.indexOf(" ");
      return i < 0 ? [rest, ""] : [rest.slice(0, i), rest.slice(i + 1).trim()];
    });
}

const int = (s: string | undefined): number | null => (s !== undefined && /^\d{1,15}$/.test(s) ? Number(s) : null);

export function parseStatus(out: string): AgentStatus | null {
  const m = new Map(marks(out));
  if (!m.has("end") || !m.has("platform")) return null;
  const ver = /^nimbus-agent (\d+)$/.exec(m.get("version") ?? "");
  const cron = m.get("cron") as CronState | undefined;
  const crond = m.get("crond");
  const st = (m.get("state") ?? "").split(" ");
  return {
    supported: m.get("platform") === "Linux" && m.get("proc") === "yes",
    links: m.get("links") === "yes",
    installed: !!ver,
    version: ver ? Number(ver[1]) : null,
    cron: cron && ["exact", "modified", "absent", "unavailable", "unreadable"].includes(cron) ? cron : "unreadable",
    crond: crond === "running" || crond === "notfound" ? crond : "unknown",
    state: { kind: st[0] === "ok" || st[0] === "full" ? st[0] : "none", ts: int(st[1]) },
    files: int(m.get("files")) ?? 0,
    bytes: int(m.get("bytes")) ?? 0,
    first: int(m.get("first")),
    last: int(m.get("last")),
  };
}

export type ActionResult = { ok: true; detail: string[] } | { ok: false; error: string; detail: string[] };

export function parseAction(out: string, okWord: string): ActionResult {
  const ms = marks(out);
  const detail = ms.filter(([k]) => k === "cron" || k === "warn").map(([k, v]) => `${k} ${v}`);
  const err = ms.find(([k]) => k === "err");
  if (err) return { ok: false, error: err[1], detail };
  if (ms.some(([k, v]) => k === "warn" && v === "left")) return { ok: false, error: "left", detail };
  if (ms.some(([k, v]) => k === "ok" && (v === okWord || v === "absent"))) return { ok: true, detail };
  return { ok: false, error: "no-answer", detail };
}

export interface RawSample {
  ts: number;
  cpuTotal: number | null;
  cpuIdle: number | null;
  memTotal: number | null;
  memAvail: number | null;
  diskTotal: number | null;
  diskUsed: number | null;
  rx: number | null;
  tx: number | null;
  load1: number | null;
  load5: number | null;
  load15: number | null;
  uptime: number | null;
  boot: string | null;
  cpus: number | null;
}

export type Reject = "format" | "time" | "range";

const counter = (s: string): number | null | undefined =>
  s === "-" ? null : /^\d{1,20}$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : undefined;
const decimal = (s: string, max: number): number | null | undefined => {
  if (s === "-") return null;
  if (!/^\d{1,9}(\.\d{1,4})?$/.test(s)) return undefined;
  const v = Number(s);
  return v <= max ? v : undefined;
};

export function parseSample(line: string, nowMs: number): RawSample | Reject {
  const f = line.split("\t");
  if (f.length !== 16 || f[0] !== "v1") return "format";
  const ts = counter(f[1]);
  if (ts === null || ts === undefined) return "format";
  if (ts * 1000 < nowMs - (RETENTION_DAYS + 1) * 86400_000 || ts * 1000 > nowMs + 600_000) return "time";
  const nums = [2, 3, 4, 5, 6, 7, 8, 9].map((i) => counter(f[i]));
  const loads = [10, 11, 12].map((i) => decimal(f[i], 100_000));
  const uptime = decimal(f[13], 1e9);
  const cpus = f[15] === "-" ? null : /^\d{1,5}$/.test(f[15]) ? Number(f[15]) : undefined;
  if ([...nums, ...loads, uptime, cpus].some((v) => v === undefined)) return "format";
  if (!/^([0-9a-f]{1,8}|-)$/.test(f[14])) return "format";
  const [cpuTotal, cpuIdle, memTotal, memAvail, diskTotal, diskUsed, rx, tx] = nums as (number | null)[];
  if (cpuTotal !== null && cpuIdle !== null && cpuIdle > cpuTotal) return "range";
  if (memTotal !== null && memAvail !== null && memAvail > memTotal) return "range";
  if (diskTotal !== null && diskUsed !== null && diskUsed > diskTotal) return "range";
  if (cpus === 0 || (cpus !== null && cpus !== undefined && cpus > 4096)) return "range";
  return {
    ts,
    cpuTotal,
    cpuIdle,
    memTotal,
    memAvail,
    diskTotal,
    diskUsed,
    rx,
    tx,
    load1: loads[0] as number | null,
    load5: loads[1] as number | null,
    load15: loads[2] as number | null,
    uptime: uptime as number | null,
    boot: f[14] === "-" ? null : f[14],
    cpus: cpus as number | null,
  };
}

export interface FetchBatch {
  ok: boolean;
  samples: RawSample[];
  rejected: Record<Reject, number>;
  lines: number;
  next: number;
}

export function parseFetch(out: string, sinceSec: number, nowMs: number): FetchBatch {
  const lines = out.split("\n");
  const b = lines.indexOf(`${MARK} begin`);
  const e = lines.lastIndexOf(`${MARK} end`);
  const rejected: Record<Reject, number> = { format: 0, time: 0, range: 0 };
  if (lines.some((l) => l.startsWith(`${MARK} err`))) return { ok: false, samples: [], rejected, lines: 0, next: sinceSec };
  if (lines.includes(`${MARK} none`)) return { ok: true, samples: [], rejected, lines: 0, next: sinceSec };
  if (b < 0 || e < b) return { ok: false, samples: [], rejected, lines: 0, next: sinceSec };
  const body = lines.slice(b + 1, e).filter((l) => l !== "");
  const seen = new Set<number>();
  const samples: RawSample[] = [];
  let next = sinceSec;
  for (const l of body) {
    const raw = /^v1\t(\d{1,12})\t/.exec(l);
    if (raw && Number(raw[1]) * 1000 <= nowMs + 600_000) next = Math.max(next, Number(raw[1]));
    const s = parseSample(l, nowMs);
    if (typeof s === "string") rejected[s]++;
    else if (s.ts > sinceSec && !seen.has(s.ts)) {
      seen.add(s.ts);
      samples.push(s);
    }
  }
  samples.sort((x, y) => x.ts - y.ts);
  return { ok: true, samples, rejected, lines: body.length, next };
}
