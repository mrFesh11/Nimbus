import { b64encode } from "../ipc";

export const AGENT_VERSION = 2;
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
day=$(date -u +%Y%m%d)
f="$D/data/$day.tsv"
[ -L "$f" ] || [ -L "$D/state.tmp" ] || [ -L "$D/state" ] && exit 0
for x in "$D/state" "$D/state.tmp"; do [ ! -e "$x" ] || [ -f "$x" ] || exit 0; done
[ ! -e "$f" ] || [ -f "$f" ] || { printf 'err %s\\n' "$ts" > "$D/state.tmp" && mv -f "$D/state.tmp" "$D/state"; exit 1; }
sz=0
[ -f "$f" ] && sz=$(wc -c < "$f")
full=""
[ "$sz" -ge ${DAY_FILE_LIMIT} ] && full=1
[ -f "$D/state" ] && case $(head -n 1 "$D/state" 2>/dev/null) in "full "*" $day") full=1 ;; esac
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
rec=$(printf 'v1\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s' \\
  "$ts" "$ct" "$ci" "$mt" "$ma" "$dt" "$du" "$rx" "$tx" "$l1" "$l5" "$l15" "\${upt:--}" "\${bid:--}" "\${ncp:--}")
cut=""
[ "$sz" -gt 0 ] && [ "$(tail -c 1 "$f" 2>/dev/null | wc -l)" -eq 0 ] && cut=1
need=$((\${#rec} + 1))
[ -n "$cut" ] && need=$((need + 5))
[ $((sz + need)) -gt ${DAY_FILE_LIMIT} ] && full=1
[ -n "$full" ] || {
  [ -n "$cut" ] && printf '\\tcut\\n'
  printf '%s\\n' "$rec"
} >> "$f" || {
  printf 'err %s\\n' "$ts" > "$D/state.tmp" && mv -f "$D/state.tmp" "$D/state"
  exit 1
}
case $(date +%M) in
  00|30)
    set +f
    n=0
    for x in "$D"/data/${DAY_FILE}; do
      [ -f "$x" ] && [ ! -L "$x" ] || continue
      if [ -n "$(find "$x" -prune -mtime +${RETENTION_DAYS} 2>/dev/null)" ]; then rm -f "$x"; else n=$((n + 1)); fi
    done
    k=$((n - ${MAX_FILES}))
    for x in "$D"/data/${DAY_FILE}; do
      [ "$k" -gt 0 ] || break
      [ -f "$x" ] && [ ! -L "$x" ] || continue
      rm -f "$x"; k=$((k - 1))
    done
    set -f
    ;;
esac
if [ -n "$full" ]; then st="full $ts $day"; else st="ok $ts"; fi
printf '%s\\n' "$st" > "$D/state.tmp" && mv -f "$D/state.tmp" "$D/state"
`;

const PUT_FILES = `kinds
rm -f "$D/.collect.tmp" "$D/VERSION.tmp"
cat > "$D/.collect.tmp" <<'NIMBUS_AGENT_EOF'
${COLLECTOR}NIMBUS_AGENT_EOF
n=$(wc -c < "$D/.collect.tmp" 2>/dev/null) && [ "$((n + 0))" -eq ${new TextEncoder().encode(COLLECTOR).length} ] && sh -n "$D/.collect.tmp" 2>/dev/null && chmod 700 "$D/.collect.tmp" || { rm -f "$D/.collect.tmp"; fail write; }
printf 'nimbus-agent %s\\n' ${AGENT_VERSION} > "$D/VERSION.tmp" && [ "$(cat "$D/VERSION.tmp" 2>/dev/null)" = "nimbus-agent ${AGENT_VERSION}" ] || { rm -f "$D/.collect.tmp" "$D/VERSION.tmp"; fail write; }
mv -f "$D/.collect.tmp" "$D/collect.sh" || { rm -f "$D/.collect.tmp" "$D/VERSION.tmp"; fail write; }
mv -f "$D/VERSION.tmp" "$D/VERSION" || fail partial
`;

const PRELUDE = `set -f
umask 077
LC_ALL=C; export LC_ALL
say() { printf '${MARK} %s\\n' "$*"; }
undo() { :; }
fail() { say err "$@"; undo; exit 0; }
case "$HOME" in /*) ;; *) say err home; exit 0 ;; esac
case "$HOME" in *[!A-Za-z0-9._/-]*) say err home-chars; exit 0 ;; esac
D="${AGENT_DIR}"
L="* * * * * $D/collect.sh >/dev/null 2>&1 # nimbus-agent"
W=$(mktemp -d 2>/dev/null) || { say err tmp; exit 0; }
[ -n "$W" ] && [ -d "$W" ] || { say err tmp; exit 0; }
trap 'rm -rf "$W"' EXIT
trap 'undo; exit 1' HUP INT TERM
links() {
  for p in "$HOME/.local" "$HOME/.local/share" "$D" "$D/data" "$D/collect.sh" "$D/VERSION" "$D/state" "$D/.created" "$D/.id" "$D/.collect.tmp" "$D/VERSION.tmp" "$D/state.tmp" "$D/.lock"; do
    [ -L "$p" ] && return 0
  done
  return 1
}
days() {
  [ -d "$D/data" ] && [ ! -L "$D/data" ] || return 0
  set +f
  for x in "$D"/data/${DAY_FILE}; do
    [ -f "$x" ] && [ ! -L "$x" ] && printf '%s\n' "$x"
  done
  set -f
  return 0
}
ours() { [ -f "$D/VERSION" ] && [ ! -L "$D/VERSION" ] && head -n 1 "$D/VERSION" | grep -qx 'nimbus-agent [0-9][0-9]*'; }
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
unlock() { rmdir "$D/.lock" 2>/dev/null; trap 'rm -rf "$W"' EXIT; }
odd() {
  for p in collect.sh VERSION .collect.tmp VERSION.tmp .id .created state state.tmp; do
    [ ! -e "$D/$p" ] || { [ -f "$D/$p" ] && [ ! -L "$D/$p" ]; } || { echo "not-file $p"; return 0; }
  done
  for p in data .lock; do
    [ ! -e "$D/$p" ] || { [ -d "$D/$p" ] && [ ! -L "$D/$p" ]; } || { echo "not-dir $p"; return 0; }
  done
  return 1
}
kinds() { k=$(odd) && fail $k; return 0; }
leftover() {
  [ -d "$D" ] && [ ! -L "$D" ] && [ ! -e "$D/VERSION" ] && [ ! -L "$D/VERSION" ] || return 1
  [ -r "$D" ] && [ -x "$D" ] || return 1
  set +f
  set -- "$D"/* "$D"/.[!.]* "$D"/..?*
  set -f
  e=""
  for x in "$@"; do
    [ -e "$x" ] || [ -L "$x" ] || continue
    case "\${x#"$D"/}" in
      .lock) continue ;;
      .created|.id|.collect.tmp|VERSION.tmp|collect.sh) ;;
      data) [ -d "$D/data" ] && [ ! -L "$D/data" ] && [ -z "$(ls -A "$D/data" 2>/dev/null)" ] || return 1 ;;
      *) return 1 ;;
    esac
    e=1
  done
  [ -z "$e" ] || { [ -f "$D/.created" ] && [ ! -L "$D/.created" ]; }
}
vers() { head -n 1 "$D/VERSION" 2>/dev/null | sed -n 's/^nimbus-agent 0*\\([0-9]\\{1,6\\}\\)$/\\1/p'; }
getcron() {
  O="$W/old"; N="$W/new"
  readcron "$O" || fail cron-read
  modified "$O" && fail cron-modified
}
putcron() {
  if grep -qxF -- "$L" "$O"; then cp "$O" "$N"; else { awk 1 "$O"; printf '%s\\n' "$L"; } > "$N"; fi
  grep -vxF -- "$L" "$O" > "$W/old.a"; grep -vxF -- "$L" "$N" > "$W/new.a"
  cmp -s "$W/old.a" "$W/new.a" && [ "$(grep -cxF -- "$L" "$N")" = 1 ] || fail cron-verify
  if cmp -s "$O" "$N"; then added=""; else replace "$O" "$N"; added=1; fi
  crontab -l 2>/dev/null | grep -qxF -- "$L" || fail cron-check
}
readcron() {
  if crontab -l > "$1" 2> "$W/cron.err"; then return 0; fi
  if grep -qE '^no crontab for [^ ]+$' "$W/cron.err"; then : > "$1"; return 0; fi
  return 1
}
modified() { grep -vxF -- "$L" "$1" | grep -qF -- "$D/collect.sh"; }
replace() {
  readcron "$W/again" || fail cron-read
  cmp -s "$1" "$W/again" || fail cron-changed
  wrote=1
  crontab "$2" || fail cron-write
}
`;

export const INSTALL = `${PRELUDE}
[ "$(uname -s)" = Linux ] || fail not-linux
[ -r /proc/stat ] && [ -r /proc/meminfo ] || fail no-proc
command -v crontab >/dev/null 2>&1 || fail no-crontab
links && fail symlink
fresh=""; made=""; mine=""; wrote=""
if [ ! -e "$D" ]; then fresh=1; made=1
elif ours; then kinds
elif leftover; then fresh=1; kinds
else fail foreign-dir; fi
C=""
[ -d "$HOME/.local" ] || C="$C local"
[ -d "$HOME/.local/share" ] || C="$C share"
[ -z "$made" ] && [ -f "$D/.created" ] && [ ! -L "$D/.created" ] && C=$(head -c 64 "$D/.created" 2>/dev/null | tr -cd 'a-z ')
undo() {
  [ -z "$wrote" ] || return 0
  if [ -n "$mine" ]; then
    for x in VERSION collect.sh .collect.tmp VERSION.tmp .created .id state state.tmp; do
      [ -f "$D/$x" ] && [ ! -L "$D/$x" ] && rm -f "$D/$x"
    done
    rmdir "$D/data" 2>/dev/null
    unlock
    rmdir "$D" 2>/dev/null || return 0
  fi
  [ -e "$D" ] && return 0
  case "$C " in *" share "*) rmdir "$HOME/.local/share" 2>/dev/null ;; esac
  case "$C " in *" local "*) rmdir "$HOME/.local" 2>/dev/null ;; esac
  return 0
}
if [ -n "$made" ]; then
  mkdir -p "$HOME/.local/share" 2>/dev/null && [ -d "$HOME/.local/share" ] || fail mkdir
  links && fail symlink
  mkdir "$D" 2>/dev/null || fail busy
  printf '%s\\n' "$C" > "$D/.created"
fi
lock || fail busy
links && fail symlink
if [ -n "$fresh" ]; then
  leftover || fail busy
  mine=1
else
  ours || fail foreign-dir
  v=$(vers)
  [ -n "$v" ] && [ "$v" -le ${AGENT_VERSION} ] || fail newer
  [ "$v" -eq ${AGENT_VERSION} ] || fail old-version
fi
kinds
getcron
[ -d "$D/data" ] || mkdir "$D/data" || fail mkdir
[ -f "$D/.created" ] || printf '%s\\n' "$C" > "$D/.created" || fail write
if [ ! -f "$D/.id" ]; then
  I=$(cat /proc/sys/kernel/random/uuid 2>/dev/null) || I=""
  case "$I" in ""|*[!A-Za-z0-9-]*) I="$(date +%s)-$$" ;; esac
  printf '%s\\n' "$I" > "$D/.id" || fail write
fi
${PUT_FILES}putcron
undo() { :; }
unlock
start=$(date +%s)
probe() {
  Z=$(days | tail -1)
  [ -n "$Z" ] && tail -1 "$Z" | awk -F '\\t' -v s="$start" 'NF==16 && $1=="v1" && $2+0>=s {ok=1} END{exit !ok}'
}
"$D/collect.sh" >/dev/null 2>&1
probe || { sleep 3; "$D/collect.sh" >/dev/null 2>&1; probe; } || fail probe
say ok installed
`;

export const RESTORE = `${PRELUDE}
command -v crontab >/dev/null 2>&1 || fail no-crontab
links && fail symlink
ours || fail not-installed
kinds
lock || fail busy
links && fail symlink
ours || fail not-installed
kinds
[ -f "$D/collect.sh" ] && [ -x "$D/collect.sh" ] || fail no-collector
[ -d "$D/data" ] || mkdir "$D/data" || fail mkdir
getcron
putcron
[ -n "$added" ] && say cron added || say cron present
say ok restored
`;

export const UPDATE = `${PRELUDE}
links && { say err symlink; exit 0; }
ours || { say err not-installed; exit 0; }
kinds
[ -d "$D/data" ] || fail no-data
lock || fail busy
links && fail symlink
ours || fail not-installed
v=$(vers)
[ -n "$v" ] && [ "$v" -le ${AGENT_VERSION} ] || fail newer
${PUT_FILES}say ok updated
`;

export function uninstallScript(cursor: Cursor | number | null, nowMs = Date.now(), skipPending = false): string {
  const guard =
    cursor === null
      ? ""
      : `for f in $F; do
  n=\${f##*/}
  want=$(mark "$n" ${skipPending ? 2 : 1})
  sz=$(wc -c 2>/dev/null < "$f") || { say err read; exit 0; }
  [ "$((sz))" -eq "$want" ] || { say err unsynced; exit 0; }
done
`;
  return `${PRELUDE}${cursor === null ? "" : markFn(cursor)}
links && { say err symlink; exit 0; }
if [ -e "$D" ]; then ours || leftover || { say err foreign-dir; exit 0; }; fi
F=""
here=""
if [ -d "$D" ]; then
  here=1
  [ ! -e "$D/.lock" ] || [ -d "$D/.lock" ] || { say err not-dir .lock; exit 0; }
  lock || { say err busy; exit 0; }
  links && { say err symlink; exit 0; }
  ours || leftover || { say err foreign-dir; exit 0; }
  [ ! -d "$D/data" ] || { [ -r "$D/data" ] && [ -x "$D/data" ]; } || { say err read; exit 0; }
  F=$(days)
${guard}fi
if command -v crontab >/dev/null 2>&1; then
  O="$W/old"; N="$W/new"
  readcron "$O" || { say err cron-read; exit 0; }
  modified "$O" && { say err cron-modified; exit 0; }
  if grep -qxF -- "$L" "$O"; then
    grep -vxF -- "$L" "$O" > "$N"
    [ -n "$here" ] || [ ! -e "$D" ] || { say err busy; exit 0; }
    replace "$O" "$N"
    if crontab -l 2>/dev/null | grep -qxF -- "$L"; then say err cron-check; exit 0; fi
    say cron removed
  else
    say cron absent
  fi
else
  say cron unavailable
fi
[ -n "$here" ] || { say ok absent; exit 0; }
P=""
[ -f "$D/.created" ] && [ ! -L "$D/.created" ] && P=$(head -c 64 "$D/.created" 2>/dev/null)
P=" $P "
rm -f "$D/collect.sh" "$D/.collect.tmp"
for f in $F; do rm -f "$f"; done
rm -f "$D/state" "$D/state.tmp" "$D/VERSION.tmp" "$D/.created" "$D/.id"
rmdir "$D/data" 2>/dev/null
rm -f "$D/VERSION"
unlock
n=0
while ! rmdir "$D" 2>/dev/null; do
  n=$((n + 1))
  [ "$n" -gt 3 ] && break
  sleep 1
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
if ours; then say version "$(head -n 1 "$D/VERSION")"; else say version none; fi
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
[ -d "$D" ] && k=$(odd) && say odd $k
if [ -d "$D/data" ] && [ ! -L "$D/data" ]; then
  say files "$(days | wc -l)"
  say bytes "$(days | while read -r x; do cat "$x"; done 2>/dev/null | wc -c)"
  F=$(days | head -1)
  Z=$(days | tail -1)
  [ -n "$F" ] && say first "$(head -1 "$F" | cut -f2)"
  [ -n "$Z" ] && say last "$(tail -1 "$Z" | cut -f2)"
fi
say end
`;

export interface FileMark {
  off: number;
  seen: number;
  bad: number;
}

export interface Cursor {
  id: string;
  files: Record<string, FileMark>;
}

export const emptyCursor = (): Cursor => ({ id: "", files: {} });

const FILE_NAME = /^\d{8}\.tsv$/;
const offset = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

const INSTALL_ID = /^[A-Za-z0-9-]{0,64}$/;

export function toCursor(c: unknown): Cursor {
  if (typeof c === "number") {
    if (!Number.isFinite(c)) throw new Error("bad-cursor");
    return emptyCursor();
  }
  if (!c || typeof c !== "object") throw new Error("bad-cursor");
  const { id, files } = c as Partial<Cursor>;
  if (typeof id !== "string" || !INSTALL_ID.test(id) || !files || typeof files !== "object") throw new Error("bad-cursor");
  const out: Cursor = { id, files: {} };
  for (const [name, m] of Object.entries(files)) {
    if (!FILE_NAME.test(name) || !m || !offset(m.off) || !offset(m.seen) || !offset(m.bad) || m.seen < m.off) throw new Error("bad-cursor");
    out.files[name] = { off: m.off, seen: m.seen, bad: m.bad };
  }
  return out;
}

export const pendingFiles = (c: Cursor): string[] => Object.keys(c.files).filter((n) => c.files[n].seen > c.files[n].off);
export const skippedLines = (c: Cursor): number => Object.values(c.files).reduce((n, m) => n + m.bad, 0);

function markFn(cursor: Cursor | number): string {
  const c = toCursor(cursor);
  const arms = Object.keys(c.files)
    .sort()
    .map((n) => `  ${n}) [ "$2" = 2 ] && echo ${c.files[n].seen} || echo ${c.files[n].off} ;;\n`)
    .join("");
  return `ID=""
[ -f "$D/.id" ] && [ ! -L "$D/.id" ] && ID=$(head -n 1 "$D/.id" 2>/dev/null)
case "$ID" in *[!A-Za-z0-9-]*) ID=invalid ;; esac
mark() {
  [ "$ID" = "${c.id}" ] || { echo 0; return 0; }
  case "$1" in
${arms}  *) echo 0 ;;
  esac
}
`;
}

export function fetchScript(cursor: Cursor | number, limit: number, nowMs: number): string {
  const lim = Math.max(1, Math.min(FETCH_LIMIT, Math.floor(limit)));
  return `${PRELUDE}${markFn(cursor)}
{ [ -L "$D" ] || [ -L "$D/data" ]; } && { say err symlink; exit 0; }
[ -d "$D/data" ] || { say none; exit 0; }
[ -r "$D/data" ] && [ -x "$D/data" ] || { say err read; exit 0; }
left=${lim}; more=0
F=$(days)
say begin
say id "$ID"
for f in $F; do
  n=\${f##*/}
  off=$(mark "$n" 1)
  sz=$(wc -c 2>/dev/null < "$f") || { say err read "$n"; exit 0; }
  sz=$((sz))
  [ "$off" -le "$sz" ] || off=0
  if [ "$off" -eq "$sz" ] || [ "$left" -le 0 ]; then
    [ "$off" -lt "$sz" ] && more=1
    say file "$n" "$off" "$off" "$sz" 0
    continue
  fi
  tail -c +$((off + 1)) 2>/dev/null "$f" > "$W/c" || { say err read "$n"; exit 0; }
  nl=$(tr -cd '\\n' < "$W/c" | wc -c); nl=$((nl))
  take=$nl
  [ "$take" -gt "$left" ] && { take=$left; more=1; }
  head -n "$take" "$W/c" > "$W/t" || { say err read "$n"; exit 0; }
  tb=$(wc -c < "$W/t"); tb=$((tb))
  cs=$(wc -c < "$W/c"); cs=$((cs))
  say file "$n" "$off" $((off + tb)) $((off + cs)) "$take"
  sed 's/^/|/' "$W/t" || { say err read "$n"; exit 0; }
  if [ "$take" -eq "$nl" ] && [ "$cs" -gt "$tb" ]; then
    say tail
    tail -c +$((tb + 1)) "$W/c" | dd bs=512 count=1 2>/dev/null | tr -d '\\n' | sed 's/^/|/'
    echo
  fi
  left=$((left - take))
done
[ "$more" = 1 ] && say more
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
  state: { kind: "ok" | "full" | "err" | "none"; ts: number | null };
  files: number;
  bytes: number;
  first: number | null;
  last: number | null;
  odd: string | null;
}

export const ODD = /^(not-file (collect\.sh|VERSION|\.collect\.tmp|VERSION\.tmp|\.id|\.created|state|state\.tmp)|not-dir (data|\.lock))$/;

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
    state: { kind: st[0] === "ok" || st[0] === "full" || st[0] === "err" ? st[0] : "none", ts: int(st[1]) },
    files: int(m.get("files")) ?? 0,
    bytes: int(m.get("bytes")) ?? 0,
    first: int(m.get("first")),
    last: int(m.get("last")),
    odd: ODD.test(m.get("odd") ?? "") ? m.get("odd")! : null,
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
  skipped: number;
  pending: number;
  lines: number;
  more: boolean;
  next: Cursor;
}

export function parseFetch(out: string, cursor: Cursor | number, nowMs: number): FetchBatch {
  const prev = toCursor(cursor);
  const rejected: Record<Reject, number> = { format: 0, time: 0, range: 0 };
  const fail: FetchBatch = { ok: false, samples: [], rejected, skipped: 0, pending: 0, lines: 0, more: false, next: prev };
  const lines = out.split("\n");
  if (lines.some((l) => l.startsWith(`${MARK} err`))) return fail;
  if (lines.includes(`${MARK} none`)) return { ...fail, ok: true, next: emptyCursor() };
  const b = lines.indexOf(`${MARK} begin`);
  const e = lines.lastIndexOf(`${MARK} end`);
  if (b < 0 || e < b) return fail;
  const next: Cursor = { id: "", files: {} };
  let idSeen = false;
  const seen = new Set<number>();
  const samples: RawSample[] = [];
  let skipped = 0;
  let pending = 0;
  let count = 0;
  let more = false;
  let file: { name: string; want: number; got: number; mark: FileMark } | null = null;
  let tail = false;
  const closed = () => !file || file.got === file.want;
  for (const l of lines.slice(b + 1, e)) {
    if (l.startsWith(MARK + " ")) {
      if (!closed() || tail) return fail;
      const id = /^@NA@ id ([A-Za-z0-9-]{0,64})$/.exec(l);
      if (id) {
        if (idSeen || file) return fail;
        idSeen = true;
        next.id = id[1];
        continue;
      }
      const m = /^@NA@ file (\d{8}\.tsv) (\d{1,15}) (\d{1,15}) (\d{1,15}) (\d{1,9})$/.exec(l);
      if (m) {
        const [from, to, size, n] = [m[2], m[3], m[4], m[5]].map(Number);
        if (!idSeen) return fail;
        const was = next.id === prev.id ? prev.files[m[1]] : undefined;
        const old = was?.off ?? 0;
        if ((from !== old && from !== 0) || to < from || size < to || next.files[m[1]]) return fail;
        const mark = { off: to, seen: size, bad: from === old && from > 0 ? was?.bad ?? 0 : 0 };
        next.files[m[1]] = mark;
        file = { name: m[1], want: n, got: 0, mark };
      } else if (l === `${MARK} tail`) {
        if (!file) return fail;
        tail = true;
      } else if (l === `${MARK} more`) more = true;
      else return fail;
      continue;
    }
    if (tail) {
      if (!l.startsWith("|") && l !== "") return fail;
      tail = false;
      pending++;
      rejected.format++;
      continue;
    }
    if (!l.startsWith("|") || !file || file.got >= file.want) {
      if (l === "") continue;
      return fail;
    }
    file.got++;
    count++;
    const s = parseSample(l.slice(1), nowMs);
    if (typeof s === "string") {
      rejected[s]++;
      skipped++;
      file.mark.bad++;
    } else if (!seen.has(s.ts)) {
      seen.add(s.ts);
      samples.push(s);
    }
  }
  if (!closed() || tail) return fail;
  samples.sort((x, y) => x.ts - y.ts);
  return { ok: true, samples, rejected, skipped, pending, lines: count, more, next };
}
