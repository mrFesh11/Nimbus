import {INSTALL as V1} from "./old41";
import {INSTALL as OLD_INSTALL} from "./pre-update";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile, execFileSync, spawn } from "node:child_process";
import { lstatSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_VERSION, UPDATE, INSTALL, RESTORE, STATUS, UNINSTALL, fetchScript, uninstallScript, parseAction, parseFetch, parseStatus, wrap } from "./protocol";

const linux = process.platform === "linux";
const root0 = process.getuid?.() === 0;
const E = { id: "", files: {} };

const FAKE_CRONTAB = `#!/bin/sh
F="$FAKE_CRON"
if [ -n "$FAKE_CRON_FAIL" ]; then echo "crontab: can't open 'x': Permission denied" >&2; exit 1; fi
case "$1" in
  -l)
    n=$(cat "$F.count" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$F.count"
    if [ -n "$FAKE_CRON_MUTATE" ] && [ "$n" = "$FAKE_CRON_MUTATE" ] && [ -f "$F" ]; then echo "0 3 * * * /usr/bin/other-job" >> "$F"; fi
    [ -f "$F" ] && cat "$F" || { echo "no crontab for tester" >&2; exit 1; } ;;
  -r) rm -f "$F" ;;
  *) cat "$1" > "$F" ;;
esac
`;

describe.skipIf(!linux)("agent shell scripts", () => {
  let root;
  let home;
  let cron;
  let env;
  const D = () => join(home, ".local/share/nimbus-agent");
  const LINE = () => `* * * * * ${D()}/collect.sh >/dev/null 2>&1 # nimbus-agent`;
  const run = (script, extra = {}) =>
    execFileSync("sh", ["-c", wrap(script)], { env: { ...env, ...extra }, encoding: "utf8" });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nimbus-agent-test-"));
    home = join(root, "home");
    mkdirSync(home);
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "crontab"), FAKE_CRONTAB);
    chmodSync(join(bin, "crontab"), 0o755);
    cron = join(root, "crontab.txt");
    env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, FAKE_CRON: cron, TMPDIR: root };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("installs, keeps foreign cron lines, collects a valid sample and reports status", () => {
    writeFileSync(cron, "MAILTO=\"\"\n15 * * * * /usr/bin/backup --quiet");
    const res = parseAction(run(INSTALL), "installed");
    expect(res).toEqual({ ok: true, detail: [] });
    const lines = readFileSync(cron, "utf8").trim().split("\n");
    expect(lines).toEqual(['MAILTO=""', "15 * * * * /usr/bin/backup --quiet", LINE()]);
    expect(statSync(join(D(), "collect.sh")).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(D(), ".created"), "utf8").trim()).toBe("local share");

    const st = parseStatus(run(STATUS));
    expect(st).toMatchObject({ supported: true, links: false, installed: true, version: AGENT_VERSION, cron: "exact", files: 1 });
    expect(st.state.kind).toBe("ok");
    expect(st.last).not.toBeNull();

    const now = Date.now();
    const batch = parseFetch(run(fetchScript(0, 100, now)), 0, now);
    expect(batch.ok).toBe(true);
    expect(batch.rejected).toEqual({ format: 0, time: 0, range: 0 });
    expect(batch.samples.length).toBeGreaterThanOrEqual(1);
    const s = batch.samples[0];
    expect(s.cpuTotal).toBeGreaterThan(0);
    expect(s.memTotal).toBeGreaterThan(0);
    expect(s.diskTotal).toBeGreaterThan(0);
    expect(s.cpus).toBeGreaterThan(0);

    const again = parseFetch(run(fetchScript(batch.next, 100, now)), batch.next, now);
    expect(again.samples).toHaveLength(0);
  });

  it("is idempotent and writes exactly one cron line", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    expect(readFileSync(cron, "utf8").split("\n").filter((l) => l === LINE())).toHaveLength(1);
  });

  it("refuses to install or remove next to a hand-edited agent cron line", () => {
    writeFileSync(cron, `*/5 * * * * ${D()}/collect.sh # nimbus-agent\n`);
    expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "cron-modified" });
    expect(existsSync(D())).toBe(false);
    expect(parseAction(run(UNINSTALL), "removed")).toMatchObject({ ok: false, error: "cron-modified" });
    expect(readFileSync(cron, "utf8")).toContain("*/5");
  });

  it("treats only 'no crontab for USER' as empty and aborts on other read errors", () => {
    writeFileSync(cron, "1 1 * * * /bin/true\n");
    expect(parseAction(run(INSTALL, { FAKE_CRON_FAIL: "1" }), "installed")).toMatchObject({ ok: false, error: "cron-read" });
    expect(readFileSync(cron, "utf8")).toBe("1 1 * * * /bin/true\n");
    expect(existsSync(D())).toBe(false);
  });

  it("aborts when crontab changes between read and replace", () => {
    writeFileSync(cron, "1 1 * * * /bin/true\n");
    expect(parseAction(run(INSTALL, { FAKE_CRON_MUTATE: "2" }), "installed")).toMatchObject({ ok: false, error: "cron-changed" });
    expect(readFileSync(cron, "utf8")).not.toContain("nimbus-agent");
  });

  it("refuses a foreign directory and symlinks", () => {
    mkdirSync(D(), { recursive: true });
    writeFileSync(join(D(), "notes.txt"), "mine");
    expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "foreign-dir" });
    expect(parseAction(run(UNINSTALL), "removed")).toMatchObject({ ok: false, error: "foreign-dir" });
    expect(readFileSync(join(D(), "notes.txt"), "utf8")).toBe("mine");
    rmSync(join(home, ".local"), { recursive: true });
    mkdirSync(join(root, "elsewhere"));
    mkdirSync(join(home, ".local/share"), { recursive: true });
    symlinkSync(join(root, "elsewhere"), D());
    expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "symlink" });
    expect(parseAction(run(UNINSTALL), "removed")).toMatchObject({ ok: false, error: "symlink" });
  });

  it("uninstalls only its own cron line and files, keeps pre-existing dirs and foreign files", () => {
    mkdirSync(join(home, ".local"));
    writeFileSync(cron, "15 * * * * /usr/bin/backup\n");
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    expect(readFileSync(join(D(), ".created"), "utf8").trim()).toBe("share");
    const res = parseAction(run(UNINSTALL), "removed");
    expect(res).toEqual({ ok: true, detail: ["cron removed"] });
    expect(readFileSync(cron, "utf8")).toBe("15 * * * * /usr/bin/backup\n");
    expect(existsSync(join(home, ".local/share"))).toBe(false);
    expect(existsSync(join(home, ".local"))).toBe(true);
    expect(parseAction(run(UNINSTALL), "removed")).toEqual({ ok: true, detail: ["cron absent"] });
  });

  it("leaves the directory when someone put a foreign file inside", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    writeFileSync(join(D(), "keep.me"), "x");
    expect(parseAction(run(UNINSTALL), "removed")).toMatchObject({ ok: false, error: "left" });
    expect(readFileSync(join(D(), "keep.me"), "utf8")).toBe("x");
    expect(existsSync(join(D(), "collect.sh"))).toBe(false);
    expect(readFileSync(cron, "utf8")).not.toContain("nimbus-agent");
  });

  it("on a server without crontab does not claim the cron job was removed", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const bare = join(root, "bare");
    mkdirSync(bare);
    for (const dir of ["/usr/local/bin", "/usr/bin", "/bin"]) {
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        if (name === "crontab" || existsSync(join(bare, name))) continue;
        symlinkSync(join(dir, name), join(bare, name));
      }
    }
    const res = parseAction(run(UNINSTALL, { PATH: bare }), "removed");
    expect(res).toEqual({ ok: true, detail: ["cron unavailable"] });
    expect(res.detail).not.toContain("cron removed");
    expect(readFileSync(cron, "utf8")).toContain("nimbus-agent");
  });

  it("collector does not write through a symlinked state.tmp", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const victim = join(root, "victim.txt");
    writeFileSync(victim, "keep");
    rmSync(join(D(), "state.tmp"), { force: true });
    symlinkSync(victim, join(D(), "state.tmp"));
    execFileSync("sh", [join(D(), "collect.sh")], { env });
    expect(readFileSync(victim, "utf8")).toBe("keep");
    expect(parseStatus(run(STATUS)).links).toBe(true);
    expect(parseAction(run(UNINSTALL), "removed")).toMatchObject({ ok: false, error: "symlink" });
  });

  it("uninstall waits for the collector lock, gives up with busy and keeps everything", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const fast = join(root, "fast");
    mkdirSync(fast);
    writeFileSync(join(fast, "sleep"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(fast, "sleep"), 0o755);
    mkdirSync(join(D(), ".lock"));
    const res = parseAction(run(UNINSTALL, { PATH: `${fast}:${env.PATH}` }), "removed");
    expect(res).toMatchObject({ ok: false, error: "busy" });
    expect(readFileSync(cron, "utf8")).toContain(LINE());
    expect(existsSync(join(D(), "VERSION"))).toBe(true);
    expect(existsSync(join(D(), "collect.sh"))).toBe(true);
    expect(existsSync(join(D(), ".lock"))).toBe(true);
    const old = Date.now() / 1000 - 600;
    utimesSync(join(D(), ".lock"), old, old);
    expect(parseAction(run(UNINSTALL, { PATH: `${fast}:${env.PATH}` }), "removed").ok).toBe(true);
    expect(existsSync(D())).toBe(false);
  });

  it("collector writes nothing once VERSION is gone", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    rmSync(join(D(), "VERSION"));
    rmSync(join(D(), "state"));
    const day = readdirSync(join(D(), "data"))[0];
    const before = readFileSync(join(D(), "data", day), "utf8");
    execFileSync("sh", [join(D(), "collect.sh")], { env });
    expect(readFileSync(join(D(), "data", day), "utf8")).toBe(before);
    expect(existsSync(join(D(), "state"))).toBe(false);
  });

  it("keeps treating a directory without VERSION as foreign even if names look like the agent", () => {
    mkdirSync(join(D(), "data"), { recursive: true });
    writeFileSync(join(D(), "state"), "ok 1");
    expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "foreign-dir" });
    expect(parseAction(run(UNINSTALL), "removed")).toMatchObject({ ok: false, error: "foreign-dir" });
    expect(readFileSync(join(D(), "state"), "utf8")).toBe("ok 1");
  });
  const dayFile = () => join(D(), "data", readdirSync(join(D(), "data")).find((n) => n.endsWith(".tsv")));

  it.skipIf(root0)("fails the fetch and keeps all data when a day file cannot be read", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const f = dayFile();
    const before = readFileSync(f, "utf8");
    chmodSync(f, 0);
    try {
      const now = Date.now();
      const out = run(fetchScript(0, 100, now));
      expect(out).not.toContain("@NA@ end");
      expect(parseFetch(out, 0, now).ok).toBe(false);
      expect(parseAction(run(uninstallScript(0)), "removed")).toMatchObject({ ok: false, error: "read" });
    } finally {
      chmodSync(f, 0o600);
    }
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(existsSync(join(D(), "VERSION"))).toBe(true);
  });

  const row = (ts) => ["v1", ts, 1000, 500, 2048, 1024, 100, 50, 1, 2, "0.1", "0.2", "0.3", 99, "abcd1234", 2].join("\t");

  it.skipIf(root0)("fails the fetch when the data directory is unreadable and ignores entries that are not own day files", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const now = Date.now();
    const own = dayFile();
    const stamp = new Date(now - 86400_000).toISOString().slice(0, 10).replace(/-/g, "");
    mkdirSync(join(D(), "data", stamp + ".tsv"));
    writeFileSync(join(root, "outside.tsv"), row(Math.floor(now / 1000)) + "\n");
    const other = new Date(now - 2 * 86400_000).toISOString().slice(0, 10).replace(/-/g, "");
    symlinkSync(join(root, "outside.tsv"), join(D(), "data", other + ".tsv"));
    const batch = parseFetch(run(fetchScript(0, 100, now)), 0, now);
    expect(batch.ok).toBe(true);
    expect(Object.keys(batch.next.files)).toEqual([own.split("/").pop()]);
    chmodSync(join(D(), "data"), 0o300);
    try {
      expect(parseFetch(run(fetchScript(0, 100, now)), 0, now).ok).toBe(false);
      expect(parseAction(run(uninstallScript(batch.next, now)), "removed")).toMatchObject({ ok: false, error: "read" });
      expect(readFileSync(cron, "utf8")).toContain(LINE());
    } finally {
      chmodSync(join(D(), "data"), 0o700);
    }
    expect(parseAction(run(uninstallScript(batch.next, now)), "removed")).toMatchObject({ ok: false, error: "left" });
    expect(statSync(join(D(), "data", stamp + ".tsv")).isDirectory()).toBe(true);
    expect(readFileSync(join(root, "outside.tsv"), "utf8")).toContain("v1");
    expect(existsSync(own)).toBe(false);
    expect(lstatSync(join(D(), "data", other + ".tsv")).isSymbolicLink()).toBe(true);
  });

  it("pages in file order by the line limit and loads rows written out of time order", () => {
    mkdirSync(join(D(), "data"), { recursive: true });
    const now = Date.now();
    const t = Math.floor(now / 1000) - 3600;
    const stamp = new Date(now).toISOString().slice(0, 10).replace(/-/g, "");
    writeFileSync(join(D(), "data", stamp + ".tsv"), [row(t + 300), row(t + 100), row(t + 200)].join("\n") + "\n");
    const first = parseFetch(run(fetchScript(0, 2, now)), 0, now);
    expect(first).toMatchObject({ ok: true, more: true });
    expect(first.samples.map((x) => x.ts)).toEqual([t + 100, t + 300]);
    const second = parseFetch(run(fetchScript(first.next, 2, now)), first.next, now);
    expect(second).toMatchObject({ ok: true, more: false });
    expect(second.samples.map((x) => x.ts)).toEqual([t + 200]);
  });

  it("refuses removal while a sample written after the confirmed read is unloaded, keeps cron, then loads it and removes", () => {
    writeFileSync(cron, "15 * * * * /usr/bin/backup\n");
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const now = Date.now();
    const batch = parseFetch(run(fetchScript(E, 100, now)), E, now);
    expect(batch.ok).toBe(true);
    execFileSync("sh", [join(D(), "collect.sh")], { env });
    const f = dayFile();
    const before = readFileSync(f, "utf8");
    expect(parseAction(run(uninstallScript(batch.next, now)), "removed")).toMatchObject({ ok: false, error: "unsynced" });
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(readFileSync(cron, "utf8")).toBe("15 * * * * /usr/bin/backup\n" + LINE() + "\n");
    const again = parseFetch(run(fetchScript(batch.next, 100, now)), batch.next, now);
    expect(again.ok).toBe(true);
    expect(again.samples.length).toBeGreaterThanOrEqual(1);
    expect(parseAction(run(uninstallScript(again.next, now)), "removed")).toEqual({ ok: true, detail: ["cron removed"] });
    expect(readFileSync(cron, "utf8")).toBe("15 * * * * /usr/bin/backup\n");
    expect(existsSync(D())).toBe(false);
  });

  it("treats malformed time fields the same in fetch, cursor and removal check", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const now = Date.now();
    const t = Math.floor(now / 1000);
    const f = dayFile();
    writeFileSync(f, readFileSync(f, "utf8") + ["v1\t" + (t + 5), "v1\t" + (t + 6) + ".5\tx", "v1\t " + (t + 7) + "\tx", "v1\t0x" + (t + 8).toString(16) + "\tx"].join("\n") + "\n");
    const batch = parseFetch(run(fetchScript(0, 100, now)), 0, now);
    expect(batch.ok).toBe(true);
    expect(parseAction(run(uninstallScript(batch.next)), "removed")).toEqual({ ok: true, detail: ["cron removed"] });
  });

  it("rejects a non-numeric cursor instead of skipping the check", () => {
    expect(() => uninstallScript(NaN)).toThrow();
  });
  function seed() {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const now = Date.now(), t = Math.floor(now/1000);
    const f = dayFile();
    const row = (ts) => ["v1", ts, 1000, 500, 2048, 1024, 100, 50, 1, 2, "0.1", "0.2", "0.3", 99, "abcd1234", 2].join("\t");
    const page = (cursor=0) => parseFetch(run(fetchScript(cursor, 5001, now)), cursor, now);
    const remove = (cursor) => parseAction(run(uninstallScript(cursor, now)), "removed");
    return {f,t,row,page,remove};
  }
  it("QA protects a new reading after clock correction",()=>{
    const {f,t,row,page,remove}=seed();
    writeFileSync(f,row(t+300)+"\n");
    const first=page();
    expect(first.samples).toHaveLength(1);
    writeFileSync(f,row(t+300)+"\n"+row(t)+"\n");
    const next=page(first.next);
    const done=remove(next.next);
    expect({saved:next.samples.length,removed:done.ok,file:existsSync(f)}).not.toEqual({saved:0,removed:true,file:false});
  });
  it("QA keeps an unrelated nested TSV file",()=>{
    const {f,t,row,page,remove}=seed();
    const folder=join(D(),"data","manual");
    mkdirSync(folder);
    const foreign=join(folder,"20260101.tsv");
    writeFileSync(foreign,"foreign file");
    remove(page().next);
    expect(existsSync(foreign)).toBe(true);
  });
  it("QA leaves cron active after a failed final read",()=>{
    const {f,page,remove}=seed();
    const first=page();
    chmodSync(f,0);
    try {
      expect(remove(first.next)).toMatchObject({ok:false,error:"read"});
      expect(readFileSync(cron,"utf8")).toContain(LINE());
    } finally { chmodSync(f,0o600); }
  });
  it("QA does not discard a valid record completed between polls",()=>{
    const {f,t,row,page,remove}=seed();
    writeFileSync(f,row(t).slice(0,-3));
    const first=page();
    expect(first.rejected.format).toBe(1);
    writeFileSync(f,row(t)+"\n");
    const next=page(first.next);
    const done=remove(next.next);
    expect({saved:next.samples.length,removed:done.ok,file:existsSync(f)}).not.toEqual({saved:0,removed:true,file:false});
  });
it("loads a sample written with an earlier time after clock correction, then removes", () => {
    const { f, t, page, remove } = seed();
    writeFileSync(f, row(t + 300) + "\n");
    const first = page(E);
    writeFileSync(f, row(t + 300) + "\n" + row(t) + "\n");
    const next = page(first.next);
    expect(next.samples.map((x) => x.ts)).toEqual([t]);
    expect(remove(first.next)).toMatchObject({ ok: false, error: "unsynced" });
    expect(existsSync(f)).toBe(true);
    expect(remove(next.next)).toEqual({ ok: true, detail: ["cron removed"] });
  });

  it("re-reads an incomplete tail and lets an explicitly confirmed removal skip one that never completes", () => {
    const { f, t } = seed();
    const now = Date.now();
    writeFileSync(f, row(t - 60) + "\n" + row(t).slice(0, 20));
    const first = parseFetch(run(fetchScript(E, 100, now)), E, now);
    expect(first).toMatchObject({ ok: true, pending: 1, skipped: 0 });
    expect(first.samples.map((x) => x.ts)).toEqual([t - 60]);
    const name = f.split("/").pop();
    expect(first.next.files[name].seen).toBeGreaterThan(first.next.files[name].off);
    writeFileSync(f, row(t - 60) + "\n" + row(t) + "\n");
    const done = parseFetch(run(fetchScript(first.next, 100, now)), first.next, now);
    expect(done.samples.map((x) => x.ts)).toEqual([t]);
    expect(done.pending).toBe(0);
    writeFileSync(f, row(t - 60) + "\n" + row(t) + "\n" + "v1\tbroken");
    const stuck = parseFetch(run(fetchScript(done.next, 100, now)), done.next, now);
    expect(stuck.pending).toBe(1);
    expect(parseAction(run(uninstallScript(stuck.next, now)), "removed")).toMatchObject({ ok: false, error: "unsynced" });
    expect(readFileSync(cron, "utf8")).toContain(LINE());
    expect(parseAction(run(uninstallScript(stuck.next, now, true)), "removed")).toEqual({ ok: true, detail: ["cron removed"] });
  });

  it("counts complete broken lines once and does not block removal with them", () => {
    const { f, t } = seed();
    const now = Date.now();
    writeFileSync(f, row(t - 60) + "\nv1\tgarbage\n" + row(t + 7200) + "\n" + row(t) + "\n" + row(t) + "\n");
    const first = parseFetch(run(fetchScript(E, 100, now)), E, now);
    expect(first).toMatchObject({ ok: true, skipped: 2, pending: 0, rejected: { format: 1, time: 1, range: 0 } });
    expect(first.samples.map((x) => x.ts)).toEqual([t - 60, t]);
    expect(parseFetch(run(fetchScript(first.next, 100, now)), first.next, now)).toMatchObject({ samples: [], skipped: 0 });
    expect(parseAction(run(uninstallScript(first.next, now)), "removed").ok).toBe(true);
  });

  it("reinstalling on the same day reads the new files from the start even with the old cursor", () => {
    const { f, t, page } = seed();
    writeFileSync(f, row(t - 120) + "\n" + row(t - 60) + "\n" + row(t - 30) + "\n");
    const old = page(E);
    expect(old.next.id).toMatch(/^[A-Za-z0-9-]+$/);
    expect(parseAction(run(uninstallScript(old.next)), "removed").ok).toBe(true);
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const fresh = page(old.next);
    expect(fresh.next.id).not.toBe(old.next.id);
    expect(fresh.skipped).toBe(0);
    expect(fresh.samples.length).toBe(readFileSync(f, "utf8").trim().split("\n").length);
    expect(parseAction(run(uninstallScript(old.next)), "removed")).toMatchObject({ ok: false, error: "unsynced" });
    expect(parseAction(run(uninstallScript(fresh.next)), "removed").ok).toBe(true);
  });

  it("restores the cron job after a partial removal without losing history", () => {
    writeFileSync(cron, "15 * * * * /usr/bin/backup\n");
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const f = dayFile();
    const before = readFileSync(f, "utf8");
    writeFileSync(cron, "15 * * * * /usr/bin/backup\n");
    expect(parseStatus(run(STATUS))).toMatchObject({ installed: true, cron: "absent" });
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    expect(readFileSync(cron, "utf8")).toBe("15 * * * * /usr/bin/backup\n" + LINE() + "\n");
    expect(readFileSync(f, "utf8").startsWith(before)).toBe(true);
    const now = Date.now();
    const batch = parseFetch(run(fetchScript(E, 100, now)), E, now);
    expect(batch.ok).toBe(true);
    expect(batch.lines).toBe(readFileSync(f, "utf8").trim().split("\n").length);
    expect(batch.lines).toBeGreaterThanOrEqual(2);
  });

  it("repeats a removal after the collector held the lock and keeps the foreign schedule", () => {
    writeFileSync(cron, "15 * * * * /usr/bin/backup\n");
    const { page } = seed();
    const fast = join(root, "fast");
    mkdirSync(fast);
    writeFileSync(join(fast, "sleep"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(fast, "sleep"), 0o755);
    const batch = page(E);
    mkdirSync(join(D(), ".lock"));
    execFileSync("sh", [join(D(), "collect.sh")], { env });
    expect(parseAction(run(uninstallScript(batch.next), { PATH: `${fast}:${env.PATH}` }), "removed")).toMatchObject({ ok: false, error: "busy" });
    expect(readFileSync(cron, "utf8")).toBe("15 * * * * /usr/bin/backup\n" + LINE() + "\n");
    rmSync(join(D(), ".lock"), { recursive: true });
    execFileSync("sh", [join(D(), "collect.sh")], { env });
    expect(parseAction(run(uninstallScript(batch.next)), "removed")).toMatchObject({ ok: false, error: "unsynced" });
    const again = page(batch.next);
    expect(again.samples.length).toBe(1);
    expect(parseAction(run(uninstallScript(again.next)), "removed")).toEqual({ ok: true, detail: ["cron removed"] });
    expect(readFileSync(cron, "utf8")).toBe("15 * * * * /usr/bin/backup\n");
  });

  it("background cleanup removes only old own day files directly in data", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const data = join(D(), "data");
    const old = Date.now() / 1000 - 40 * 86400;
    writeFileSync(join(data, "20200101.tsv"), "x\n");
    mkdirSync(join(data, "manual"));
    writeFileSync(join(data, "manual", "20200102.tsv"), "keep\n");
    writeFileSync(join(root, "target.tsv"), "keep\n");
    symlinkSync(join(root, "target.tsv"), join(data, "20200103.tsv"));
    for (const p of [join(data, "20200101.tsv"), join(data, "manual", "20200102.tsv"), join(root, "target.tsv")]) utimesSync(p, old, old);
    const script = readFileSync(join(D(), "collect.sh"), "utf8");
    expect(script).toContain("case $(date +%M) in");
    writeFileSync(join(D(), "cleanup-now.sh"), script.replace("case $(date +%M) in", "case 00 in"));
    execFileSync("sh", [join(D(), "cleanup-now.sh")], { env });
    rmSync(join(D(), "cleanup-now.sh"));
    expect(existsSync(join(data, "20200101.tsv"))).toBe(false);
    expect(readFileSync(join(data, "manual", "20200102.tsv"), "utf8")).toBe("keep\n");
    expect(lstatSync(join(data, "20200103.tsv")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(root, "target.tsv"), "utf8")).toBe("keep\n");
    expect(existsSync(dayFile())).toBe(true);
  });
  it("QA41 reads an old installation with numeric cursor", () => {
    expect(parseAction(run(OLD_INSTALL), "installed").ok).toBe(true);
    const now = Date.now();
    const old = Math.floor(now/1000);
    const batch = parseFetch(run(fetchScript(old, 100, now)), old, now);
    expect(batch.samples.length).toBeGreaterThan(0);
    expect(parseFetch(run(fetchScript(batch.next, 100, now)), batch.next, now).samples).toHaveLength(0);
  });

  it("QA41 keeps the next real sample after an interrupted write", () => {
    run(INSTALL);
    writeFileSync(dayFile(), "v1\t1700");
    const now = Date.now();
    const batch = parseFetch(run(fetchScript(0, 100, now)), 0, now);
    execFileSync("sh", [join(D(), "collect.sh")], { env });
    const after = parseFetch(run(fetchScript(batch.next, 100, now)), batch.next, now);
    expect(readFileSync(dayFile(), "utf8")).toContain("v1\t");
    expect(after.samples).toHaveLength(1);
  });

  it("QA41 old collector after client upgrade preserves nested files", () => {
    run(OLD_INSTALL);
    const status = parseStatus(run(STATUS));
    expect(status).toMatchObject({installed:true, version:1, cron:"exact"});
    const day = dayFile();
    const history = readFileSync(day, "utf8");
    const cronBefore = readFileSync(cron, "utf8");
    expect(parseAction(run(UPDATE), "updated")).toEqual({ ok: true, detail: [] });
    expect(parseStatus(run(STATUS))).toMatchObject({ installed: true, version: AGENT_VERSION, cron: "exact" });
    expect(readFileSync(day, "utf8")).toBe(history);
    expect(readFileSync(cron, "utf8")).toBe(cronBefore);
    const dir = join(D(), "data", "manual");
    mkdirSync(dir);
    const file = join(dir, "20200102.tsv");
    writeFileSync(file, "manual");
    utimesSync(file, 1000000000, 1000000000);
    const script = readFileSync(join(D(), "collect.sh"), "utf8");
    execFileSync("sh", ["-c", script.replace("case $(date +%M) in", "case 00 in"), join(D(), "collect.sh")], {env});
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(day, "utf8").startsWith(history)).toBe(true);
  });

  it("leaves an old collector untouched when the update is refused or not confirmed", () => {
    writeFileSync(cron, "15 * * * * /usr/bin/backup\n");
    expect(parseAction(run(OLD_INSTALL), "installed").ok).toBe(true);
    const old = readFileSync(join(D(), "collect.sh"), "utf8");
    const cronBefore = readFileSync(cron, "utf8");
    const snap = () => readdirSync(D()).sort().map((n) => n + ":" + (statSync(join(D(), n)).isFile() ? readFileSync(join(D(), n), "utf8") : "dir")).join("|");
    const before = snap();
    expect(parseStatus(run(STATUS))).toMatchObject({ version: 1 });
    expect(snap()).toBe(before);
    const now = Date.now();
    expect(parseFetch(run(fetchScript(E, 100, now)), E, now).ok).toBe(true);
    expect(snap()).toBe(before);
    const fast = join(root, "fast");
    mkdirSync(fast);
    writeFileSync(join(fast, "sleep"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(fast, "sleep"), 0o755);
    mkdirSync(join(D(), ".lock"));
    expect(parseAction(run(UPDATE, { PATH: `${fast}:${env.PATH}` }), "updated")).toMatchObject({ ok: false, error: "busy" });
    rmSync(join(D(), ".lock"), { recursive: true });
    expect(readFileSync(join(D(), "collect.sh"), "utf8")).toBe(old);
    expect(readFileSync(join(D(), "VERSION"), "utf8")).toBe("nimbus-agent 1\n");
    expect(readFileSync(cron, "utf8")).toBe(cronBefore);
  });

  it("never installs a truncated collector and refuses a VERSION.tmp that is not a file", () => {
    expect(parseAction(run(OLD_INSTALL), "installed").ok).toBe(true);
    const old = readFileSync(join(D(), "collect.sh"), "utf8");
    const bin = join(root, "cutcat");
    mkdirSync(bin);
    writeFileSync(join(bin, "cat"), `#!/bin/sh\nif [ $# -eq 0 ]; then n=$(/bin/cat "$CUT_COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$CUT_COUNT"; if [ "$n" = 2 ]; then head -c 300; exit 1; fi; fi\nexec /bin/cat "$@"\n`);
    chmodSync(join(bin, "cat"), 0o755);
    const cut = { PATH: `${bin}:${env.PATH}`, CUT_COUNT: join(root, "cut.count") };
    expect(parseAction(run(UPDATE, cut), "updated")).toMatchObject({ ok: false, error: "write" });
    expect(readFileSync(join(D(), "collect.sh"), "utf8")).toBe(old);
    expect(readFileSync(join(D(), "VERSION"), "utf8")).toBe("nimbus-agent 1\n");
    expect(existsSync(join(D(), ".collect.tmp"))).toBe(false);
    mkdirSync(join(D(), "VERSION.tmp"));
    expect(parseAction(run(UPDATE), "updated")).toMatchObject({ ok: false, error: "not-file VERSION.tmp" });
    expect(readFileSync(join(D(), "collect.sh"), "utf8")).toBe(old);
    rmSync(join(D(), "VERSION.tmp"), { recursive: true });
    writeFileSync(join(D(), "VERSION"), "nimbus-agent 1\nnimbus-agent 1\n");
    expect(parseAction(run(UPDATE), "updated").ok).toBe(true);
    expect(readFileSync(join(D(), "VERSION"), "utf8")).toBe(`nimbus-agent ${AGENT_VERSION}\n`);
    execFileSync("sh", [join(D(), "collect.sh")], { env });
  });

  it("refuses to update a foreign or newer directory and never creates one", () => {
    expect(parseAction(run(UPDATE), "updated")).toMatchObject({ ok: false, error: "not-installed" });
    expect(existsSync(D())).toBe(false);
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    writeFileSync(join(D(), "VERSION"), "nimbus-agent 99\n");
    const collector = readFileSync(join(D(), "collect.sh"), "utf8");
    expect(parseAction(run(UPDATE), "updated")).toMatchObject({ ok: false, error: "newer" });
    expect(readFileSync(join(D(), "collect.sh"), "utf8")).toBe(collector);
  });

  it("separates the next sample from an interrupted line and still respects the day limit", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const f = dayFile();
    writeFileSync(f, readFileSync(f, "utf8") + "v1\t17");
    execFileSync("sh", [join(D(), "collect.sh")], { env });
    const lines = readFileSync(f, "utf8").split("\n");
    expect(lines.at(-1)).toBe("");
    expect(lines.at(-3)).toBe("v1\t17\tcut");
    expect(lines.at(-2).split("\t")).toHaveLength(16);
    execFileSync("sh", [join(D(), "collect.sh")], { env });
    expect(readFileSync(f, "utf8").split("\n").filter((l) => l === "")).toHaveLength(1);
    const full = ("x".repeat(99) + "\n").repeat(6000);
    writeFileSync(f, full);
    execFileSync("sh", [join(D(), "collect.sh")], { env });
    expect(readFileSync(f, "utf8")).toBe(full);
    expect(parseStatus(run(STATUS)).state.kind).toBe("full");
  });

  it.skipIf(root0)("reports a failed write in state and keeps the file", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const f = dayFile();
    const before = readFileSync(f, "utf8");
    chmodSync(f, 0o400);
    try {
      expect(() => execFileSync("sh", [join(D(), "collect.sh")], { env, stdio: "ignore" })).toThrow();
    } finally {
      chmodSync(f, 0o600);
    }
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(parseStatus(run(STATUS)).state.kind).toBe("err");
  });

  it("Extra4 migration keeps offset, id and first new sample", () => {
    run(V1);
    const f=dayFile(), id=readFileSync(join(D(),".id"),"utf8"), now=Date.now();
    writeFileSync(f,"v1\t17",{flag:"a"});
    const a=parseFetch(run(fetchScript(0,100,now)),0,now);
    expect(a.samples.length).toBe(1);
    expect(parseAction(run(UPDATE),"updated").ok).toBe(true);
    expect(readFileSync(join(D(),".id"),"utf8")).toBe(id);
    execFileSync("sh",[join(D(),"collect.sh")],{env});
    const b=parseFetch(run(fetchScript(a.next,100,now)),a.next,now);
    expect(b.samples.length).toBe(1);
    expect(parseFetch(run(fetchScript(b.next,100,now)),b.next,now).samples.length).toBe(0);
  });
  it("Extra4 respects documented 600000 bytes",()=>{
    run(INSTALL);
    const f=dayFile();
    writeFileSync(f,"x".repeat(599998)+"\n");
    execFileSync("sh",[join(D(),"collect.sh")],{env});
    expect(statSync(f).size).toBeLessThanOrEqual(600000);
  });
  it("Extra4 reports failure when collect.sh is a directory",()=>{
    run(V1);
    const p=join(D(),"collect.sh");
    rmSync(p); mkdirSync(p);
    expect(parseAction(run(UPDATE),"updated").ok).toBe(false);
  });
  const snap = () => ({
    cron: existsSync(cron) ? readFileSync(cron, "utf8") : null,
    version: readFileSync(join(D(), "VERSION"), "utf8"),
    id: readFileSync(join(D(), ".id"), "utf8"),
    created: readFileSync(join(D(), ".created"), "utf8"),
    day: readFileSync(dayFile(), "utf8"),
  });
  const notFileKept = (p) => {
    expect(lstatSync(p).isDirectory()).toBe(true);
    expect(readFileSync(join(p, "keep.txt"), "utf8")).toBe("keep\n");
    expect(existsSync(join(D(), ".collect.tmp"))).toBe(false);
    expect(existsSync(join(D(), "VERSION.tmp"))).toBe(false);
    expect(existsSync(join(D(), ".lock"))).toBe(false);
  };
  const makeDir = (name) => {
    const p = join(D(), name);
    rmSync(p, { force: true });
    mkdirSync(p);
    writeFileSync(join(p, "keep.txt"), "keep\n");
    return p;
  };

  it("UPDATE refuses collect.sh, .collect.tmp or VERSION.tmp of a wrong type and changes nothing", () => {
    run(V1);
    writeFileSync(dayFile(), "old history\n", { flag: "a" });
    for (const name of ["collect.sh", ".collect.tmp", "VERSION.tmp"]) {
      const saved = existsSync(join(D(), "collect.sh")) && lstatSync(join(D(), "collect.sh")).isFile() ? readFileSync(join(D(), "collect.sh"), "utf8") : null;
      const p = makeDir(name);
      const before = snap();
      expect(parseAction(run(UPDATE), "updated")).toMatchObject({ ok: false, error: `not-file ${name}` });
      expect(snap()).toEqual(before);
      expect(before.version).toBe("nimbus-agent 1\n");
      expect(parseStatus(run(STATUS)).version).toBe(1);
      expect(lstatSync(p).isDirectory()).toBe(true);
      expect(readFileSync(join(p, "keep.txt"), "utf8")).toBe("keep\n");
      expect(existsSync(join(D(), ".lock"))).toBe(false);
      if (name !== "collect.sh") expect(readFileSync(join(D(), "collect.sh"), "utf8")).toBe(saved);
      if (name === ".collect.tmp") expect(existsSync(join(D(), "VERSION.tmp"))).toBe(false);
      rmSync(p, { recursive: true });
      if (name === "collect.sh") run(V1);
    }
    const hist = readFileSync(dayFile(), "utf8");
    expect(parseAction(run(UPDATE), "updated").ok).toBe(true);
    expect(readFileSync(dayFile(), "utf8")).toBe(hist);
    expect(readFileSync(join(D(), "VERSION"), "utf8")).toBe(`nimbus-agent ${AGENT_VERSION}\n`);
  });

  it("INSTALL refuses a directory in place of collect.sh before touching cron, VERSION or history", () => {
    run(INSTALL);
    for (const keepCron of [true, false]) {
      if (!keepCron) writeFileSync(cron, "0 3 * * * /usr/bin/other-job\n");
      const p = makeDir("collect.sh");
      const before = snap();
      expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "not-file collect.sh" });
      expect(snap()).toEqual(before);
      notFileKept(p);
      rmSync(p, { recursive: true });
    }
    writeFileSync(join(D(), "collect.sh"), "#!/bin/sh\n");
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    expect(readFileSync(cron, "utf8")).toBe(`0 3 * * * /usr/bin/other-job\n${LINE()}\n`);
  });

  const recLen = () => {
    const t = readFileSync(dayFile(), "utf8").trimEnd().split("\n");
    return Buffer.byteLength(t[t.length - 1]) + 1;
  };
  const collect = () => execFileSync("sh", [join(D(), "collect.sh")], { env });
  const state = () => readFileSync(join(D(), "state"), "utf8").split(" ")[0];

  for (const cut of [false, true]) {
    it(`keeps the day file within 600000 bytes, fits a record exactly and reports full${cut ? " after a cut line" : ""}`, () => {
      run(INSTALL);
      const f = dayFile();
      let exact = false;
      for (let i = 0; i < 8 && !exact; i++) {
        collect();
        const need = recLen() + (cut ? 5 : 0);
        const fill = 600000 - need;
        const head = cut ? "y".repeat(fill) : "x".repeat(fill - 1) + "\n";
        writeFileSync(f, head);
        rmSync(join(D(), "state"), { force: true });
        collect();
        const size = statSync(f).size;
        expect(size).toBeLessThanOrEqual(600000);
        if (size === 600000) {
          exact = true;
          expect(state()).toBe("ok");
          const body = readFileSync(f, "utf8").slice(head.length);
          expect(body.startsWith(cut ? "\tcut\nv1\t" : "v1\t")).toBe(true);
          expect(body.endsWith("\n")).toBe(true);
        } else {
          expect(size).toBe(fill);
          expect(state()).toBe("full");
        }
      }
      expect(exact).toBe(true);
      const full = readFileSync(f, "utf8");
      collect();
      expect(readFileSync(f, "utf8")).toBe(full);
      expect(state()).toBe("full");
      expect(parseStatus(run(STATUS)).state.kind).toBe("full");
    });
  }

  const filler = (n) => ("x".repeat(99) + "\n").repeat(Math.floor((n - 1) / 100)) + "x".repeat(((n - 1) % 100)) + "\n";
  it("does not write a record that would cross the limit by a single byte", () => {
    run(INSTALL);
    const f = dayFile();
    for (const fill of [599999, 600000 - 120, 600000 - 60]) {
      writeFileSync(f, filler(fill));
      rmSync(join(D(), "state"), { force: true });
      expect(statSync(f).size).toBe(fill);
      collect();
      const size = statSync(f).size;
      expect(size).toBeLessThanOrEqual(600000);
      if (size === fill) expect(state()).toBe("full");
      else expect(state()).toBe("ok");
    }
    writeFileSync(f, filler(599999));
    rmSync(join(D(), "state"), { force: true });
    collect();
    expect(statSync(f).size).toBe(599999);
    expect(parseStatus(run(STATUS)).state.kind).toBe("full");
  });

  it("migrates a v1 file that already overshot the limit: history is read, v2 adds nothing and reports full", () => {
    run(V1);
    const f = dayFile();
    writeFileSync(f, "x".repeat(599998) + "\n");
    execFileSync("sh", [join(D(), "collect.sh")], { env });
    const over = readFileSync(f, "utf8");
    expect(over.length).toBeGreaterThan(600000);
    const now = Date.now();
    const a = parseFetch(run(fetchScript(E, 5000, now)), E, now);
    expect(a.samples.length).toBe(1);
    expect(parseAction(run(UPDATE), "updated").ok).toBe(true);
    collect();
    expect(readFileSync(f, "utf8")).toBe(over);
    expect(state()).toBe("full");
    expect(parseFetch(run(fetchScript(a.next, 5000, now)), a.next, now).samples.length).toBe(0);
  });


  it("stays full until the end of the UTC day and does not skip the cleanup", () => {
    run(INSTALL);
    const f = dayFile();
    const day = f.slice(-12, -4);
    writeFileSync(f, filler(599999));
    collect();
    expect(readFileSync(join(D(), "state"), "utf8")).toMatch(new RegExp(`^full \\d+ ${day}\n$`));
    writeFileSync(f, "short\n");
    collect();
    expect(readFileSync(f, "utf8")).toBe("short\n");
    expect(parseStatus(run(STATUS)).state.kind).toBe("full");
    writeFileSync(join(D(), "state"), "full 1 19990101\n");
    collect();
    expect(readFileSync(f, "utf8").split("\n").length).toBe(3);
    expect(state()).toBe("ok");
    writeFileSync(f, filler(599999));
    const stale = join(D(), "data", "20000101.tsv");
    writeFileSync(stale, "old\n");
    const t = Date.now() / 1000 - 40 * 86400;
    utimesSync(stale, t, t);
    const script = readFileSync(join(D(), "collect.sh"), "utf8");
    expect(script).toContain("case $(date +%M) in");
    execFileSync("sh", ["-c", script.replace("case $(date +%M) in", "case 30 in"), join(D(), "collect.sh")], { env });
    expect(statSync(f).size).toBe(599999);
    expect(state()).toBe("full");
    expect(existsSync(stale)).toBe(false);
  });

  it("reports write and changes nothing when VERSION.tmp cannot be written correctly", () => {
    run(V1);
    const before = snap();
    const old = readFileSync(join(D(), "collect.sh"), "utf8");
    const bin = join(root, "badcat");
    mkdirSync(bin);
    writeFileSync(join(bin, "cat"), `#!/bin/sh\ncase "$1" in *VERSION.tmp) echo garbage; exit 0 ;; esac\nexec /bin/cat "$@"\n`);
    chmodSync(join(bin, "cat"), 0o755);
    expect(parseAction(run(UPDATE, { PATH: `${bin}:${env.PATH}` }), "updated")).toMatchObject({ ok: false, error: "write" });
    expect(snap()).toEqual(before);
    expect(readFileSync(join(D(), "collect.sh"), "utf8")).toBe(old);
    expect(existsSync(join(D(), ".collect.tmp"))).toBe(false);
    expect(existsSync(join(D(), "VERSION.tmp"))).toBe(false);
  });


  const runT = (script, extra = {}) =>
    execFileSync("sh", ["-c", wrap(script)], { env: { ...env, ...extra }, encoding: "utf8", timeout: 8000 });
  const runA = (script, extra = {}) =>
    new Promise((ok, no) => execFile("sh", ["-c", wrap(script)], { env: { ...env, ...extra }, encoding: "utf8", timeout: 30000 }, (e, out) => (e ? no(e) : ok(out))));
  const fastSleep = () => {
    const bin = join(root, "fast");
    if (!existsSync(bin)) {
      mkdirSync(bin);
      writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(bin, "sleep"), 0o755);
    }
    return { PATH: `${bin}:${env.PATH}` };
  };
  const tree = (dir) => {
    const out = {};
    const walk = (d, pre) => {
      for (const n of readdirSync(d).sort()) {
        const f = join(d, n), st = lstatSync(f), k = pre + n;
        if (st.isDirectory()) { out[k] = "dir"; walk(f, k + "/"); }
        else if (st.isFIFO()) out[k] = "fifo";
        else out[k] = readFileSync(f, "utf8");
      }
    };
    if (existsSync(dir)) walk(dir, "");
    return out;
  };
  const world = () => ({ home: tree(home), cron: existsSync(cron) ? readFileSync(cron, "utf8") : null });

  it("INSTALL takes the shared lock, waits for it, and releases it before the probe", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    expect(existsSync(join(D(), ".lock"))).toBe(false);
    mkdirSync(join(D(), ".lock"));
    const before = world();
    expect(parseAction(run(INSTALL, fastSleep()), "installed")).toMatchObject({ ok: false, error: "busy" });
    expect(world()).toEqual(before);
    rmSync(join(D(), ".lock"), { recursive: true });
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    expect(existsSync(join(D(), ".lock"))).toBe(false);
    expect(readFileSync(cron, "utf8")).toBe(`${LINE()}\n`);
  });

  it("two parallel fresh installs leave exactly one installation and one cron line", async () => {
    writeFileSync(cron, "0 3 * * * /usr/bin/other-job\n");
    const res = await Promise.all([runA(INSTALL), runA(INSTALL), runA(INSTALL)]);
    const parsed = res.map((o) => parseAction(o, "installed"));
    expect(parsed.filter((r) => r.ok).length).toBeGreaterThanOrEqual(1);
    for (const r of parsed) if (!r.ok) expect(r.error).toMatch(/^(busy|cron-changed)$/);
    expect(readFileSync(cron, "utf8")).toBe(`0 3 * * * /usr/bin/other-job\n${LINE()}\n`);
    expect(readFileSync(join(D(), "VERSION"), "utf8")).toBe(`nimbus-agent ${AGENT_VERSION}\n`);
    expect(readFileSync(join(D(), ".id"), "utf8")).toMatch(/^[A-Za-z0-9-]+\n$/);
    expect(existsSync(join(D(), ".lock"))).toBe(false);
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
  });

  it("INSTALL in parallel with UPDATE and RESTORE keeps one valid collector and cron line", async () => {
    run(INSTALL);
    writeFileSync(cron, "0 3 * * * /usr/bin/other-job\n");
    const id = readFileSync(join(D(), ".id"), "utf8");
    const res = await Promise.all([runA(INSTALL), runA(UPDATE), runA(RESTORE), runA(INSTALL)]);
    for (const o of res) expect(o).toMatch(/@NA@ (ok|err (busy|cron-changed))/);
    const c = readFileSync(cron, "utf8").split("\n").filter(Boolean);
    expect(c.filter((l) => l === LINE()).length).toBeLessThanOrEqual(1);
    expect(c).toContain("0 3 * * * /usr/bin/other-job");
    expect(readFileSync(join(D(), ".id"), "utf8")).toBe(id);
    expect(readFileSync(join(D(), "VERSION"), "utf8")).toBe(`nimbus-agent ${AGENT_VERSION}\n`);
    expect(existsSync(join(D(), ".collect.tmp"))).toBe(false);
    expect(existsSync(join(D(), "VERSION.tmp"))).toBe(false);
    expect(existsSync(join(D(), ".lock"))).toBe(false);
    execFileSync("sh", ["-n", join(D(), "collect.sh")]);
    expect(parseAction(run(RESTORE), "restored").ok).toBe(true);
    expect(readFileSync(cron, "utf8").split("\n").filter((l) => l === LINE()).length).toBe(1);
  });

  it("a refused fresh install leaves no directory and the crontab as it was", () => {
    writeFileSync(cron, "0 3 * * * /usr/bin/other-job\n");
    const before = world();
    expect(parseAction(run(INSTALL, { FAKE_CRON_FAIL: "1" }), "installed")).toMatchObject({ ok: false, error: "cron-read" });
    expect(world()).toEqual(before);
    expect(parseAction(run(INSTALL, { FAKE_CRON_MUTATE: "2" }), "installed")).toMatchObject({ ok: false, error: "cron-changed" });
    expect(existsSync(join(home, ".local"))).toBe(false);
    expect(readFileSync(cron, "utf8")).toBe("0 3 * * * /usr/bin/other-job\n0 3 * * * /usr/bin/other-job\n");
    mkdirSync(join(home, ".local/share"), { recursive: true });
    writeFileSync(join(home, ".local/share/mine.txt"), "x\n");
    writeFileSync(cron, `0 3 * * * /usr/bin/other-job\n# ${D()}/collect.sh edited\n`);
    const kept = world();
    expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "cron-modified" });
    expect(world()).toEqual(kept);
  });

  it("INSTALL does not silently replace an old or newer collector", () => {
    run(V1);
    writeFileSync(dayFile(), "old history\n", { flag: "a" });
    rmSync(cron);
    const before = world();
    expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "old-version" });
    expect(world()).toEqual(before);
    writeFileSync(join(D(), "VERSION"), "nimbus-agent 9\n");
    const newer = world();
    expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "newer" });
    expect(world()).toEqual(newer);
  });

  for (const fixture of ["v1", "pre-update"]) {
    it(`RESTORE adds only the cron job to a ${fixture} installation and keeps collector, VERSION, history and ID`, () => {
      run(fixture === "v1" ? V1 : OLD_INSTALL);
      writeFileSync(dayFile(), "old history\n", { flag: "a" });
      writeFileSync(cron, "0 3 * * * /usr/bin/other-job\n");
      const before = tree(D());
      expect(parseAction(run(RESTORE), "restored")).toEqual({ ok: true, detail: ["cron added"] });
      expect(tree(D())).toEqual(before);
      expect(readFileSync(cron, "utf8")).toBe(`0 3 * * * /usr/bin/other-job\n${LINE()}\n`);
      expect(parseStatus(run(STATUS))).toMatchObject({ version: 1, cron: "exact" });
      expect(parseAction(run(RESTORE), "restored")).toEqual({ ok: true, detail: ["cron present"] });
      expect(tree(D())).toEqual(before);
      expect(readFileSync(cron, "utf8")).toBe(`0 3 * * * /usr/bin/other-job\n${LINE()}\n`);
    });
  }

  it("RESTORE refuses without touching anything", () => {
    expect(parseAction(run(RESTORE), "restored")).toMatchObject({ ok: false, error: "not-installed" });
    expect(existsSync(D())).toBe(false);
    expect(existsSync(cron)).toBe(false);
    run(V1);
    writeFileSync(cron, "0 3 * * * /usr/bin/other-job\n");
    const cases = [
      ["no-collector", () => rmSync(join(D(), "collect.sh")), () => run(V1)],
      ["no-collector", () => chmodSync(join(D(), "collect.sh"), 0o600), () => chmodSync(join(D(), "collect.sh"), 0o700)],
      ["not-file collect.sh", () => { rmSync(join(D(), "collect.sh")); mkdirSync(join(D(), "collect.sh")); }, () => { rmSync(join(D(), "collect.sh"), { recursive: true }); run(V1); }],
      ["busy", () => mkdirSync(join(D(), ".lock")), () => rmSync(join(D(), ".lock"), { recursive: true })],
      ["cron-modified", () => writeFileSync(cron, `0 3 * * * /usr/bin/other-job\n# ${D()}/collect.sh\n`), () => writeFileSync(cron, "0 3 * * * /usr/bin/other-job\n")],
      ["cron-read", () => {}, () => {}, { FAKE_CRON_FAIL: "1" }],
    ];
    for (const [error, set, reset, extra] of cases) {
      writeFileSync(cron, "0 3 * * * /usr/bin/other-job\n");
      set();
      const before = world();
      expect(parseAction(run(RESTORE, { ...fastSleep(), ...(extra ?? {}) }), "restored")).toMatchObject({ ok: false, error });
      expect(world()).toEqual(before);
      reset();
    }
  });

  for (const name of [".id", ".created", "state", "state.tmp"]) {
    for (const kind of ["fifo", "dir"]) {
      it(`refuses quickly when ${name} is a ${kind}, without writing into it`, () => {
        run(INSTALL);
        writeFileSync(cron, `0 3 * * * /usr/bin/other-job\n${LINE()}\n`);
        const p = join(D(), name);
        rmSync(p, { force: true });
        if (kind === "fifo") execFileSync("mkfifo", [p]);
        else { mkdirSync(p); writeFileSync(join(p, "keep.txt"), "keep\n"); }
        const before = world();
        const err = `not-file ${name}`;
        expect(parseAction(runT(INSTALL), "installed")).toMatchObject({ ok: false, error: err });
        expect(parseAction(runT(UPDATE), "updated")).toMatchObject({ ok: false, error: err });
        writeFileSync(cron, "0 3 * * * /usr/bin/other-job\n");
        const noCron = world();
        expect(parseAction(runT(RESTORE), "restored")).toMatchObject({ ok: false, error: err });
        expect(world()).toEqual(noCron);
        writeFileSync(cron, `0 3 * * * /usr/bin/other-job\n${LINE()}\n`);
        expect(world()).toEqual(before);
        expect(parseStatus(runT(STATUS)).odd).toBe(err);
        const now = Date.now();
        expect(parseFetch(runT(fetchScript(E, 100, now)), E, now).ok).toBe(true);
        execFileSync("sh", [join(D(), "collect.sh")], { env, timeout: 8000 });
        if (name.startsWith("state")) expect(readFileSync(dayFile(), "utf8")).toBe(before.home[`.local/share/nimbus-agent/data/${dayFile().slice(-12)}`]);
        expect(lstatSync(p).isFIFO() || lstatSync(p).isDirectory()).toBe(true);
        if (kind === "dir") expect(readdirSync(p)).toEqual(["keep.txt"]);
        const res = parseAction(runT(UNINSTALL), "removed");
        if (kind === "dir") expect(res).toMatchObject({ ok: false, error: "left" });
        else {
          expect(res.ok).toBe(true);
          expect(existsSync(D())).toBe(false);
        }
      });
    }
  }

  it("refuses when data or .lock has the wrong type and never hangs on a FIFO day file", () => {
    run(INSTALL);
    const f = dayFile();
    rmSync(f);
    execFileSync("mkfifo", [f]);
    expect(() => execFileSync("sh", [join(D(), "collect.sh")], { env, timeout: 8000 })).toThrow(/Command failed/);
    expect(lstatSync(f).isFIFO()).toBe(true);
    expect(parseStatus(runT(STATUS)).state.kind).toBe("err");
    expect(parseStatus(runT(STATUS)).installed).toBe(true);
    const now = Date.now();
    expect(parseFetch(runT(fetchScript(E, 100, now)), E, now).ok).toBe(true);
    rmSync(f);
    const lockFile = join(D(), ".lock");
    writeFileSync(lockFile, "x\n");
    const before = world();
    for (const [s, w] of [[INSTALL, "installed"], [UPDATE, "updated"], [RESTORE, "restored"]]) {
      expect(parseAction(runT(s), w)).toMatchObject({ ok: false, error: "not-dir .lock" });
    }
    expect(world()).toEqual(before);
    rmSync(lockFile);
    const data = join(D(), "data");
    rmSync(data, { recursive: true });
    writeFileSync(data, "x\n");
    const before2 = world();
    for (const [s, w] of [[INSTALL, "installed"], [UPDATE, "updated"], [RESTORE, "restored"]]) {
      expect(parseAction(runT(s), w)).toMatchObject({ ok: false, error: "not-dir data" });
    }
    expect(world()).toEqual(before2);
    expect(parseStatus(runT(STATUS)).odd).toBe("not-dir data");
  });


  const slowCron = () => {
    const bin = join(root, "slowcron");
    mkdirSync(bin, { recursive: true });
    rmSync(join(root, "cron.waiting"), { force: true });
    writeFileSync(join(bin, "crontab"), `#!/bin/sh\n[ "$1" = -l ] && : > "${root}/cron.waiting" && sleep 20\nexec "${root}/bin/crontab" "$@"\n`);
    chmodSync(join(bin, "crontab"), 0o755);
    return `${bin}:${env.PATH}`;
  };
  const interrupted = async (signal) => {
    const c = spawn("sh", ["-c", wrap(INSTALL)], { env: { ...env, PATH: slowCron() }, detached: true, stdio: "ignore" });
    const gone = new Promise((ok) => c.on("exit", ok));
    for (let i = 0; i < 100 && !existsSync(join(root, "cron.waiting")); i++) await new Promise((ok) => setTimeout(ok, 50));
    expect(existsSync(join(D(), ".lock"))).toBe(true);
    process.kill(-c.pid, signal);
    await gone;
    await new Promise((ok) => setTimeout(ok, 200));
  };

  for (const signal of ["SIGTERM", "SIGHUP"]) {
    it(`an install interrupted by ${signal} cleans up after itself and a new install works`, async () => {
      writeFileSync(cron, "0 3 * * * /usr/bin/other-job\n");
      await interrupted(signal);
      expect(existsSync(join(home, ".local"))).toBe(false);
      expect(readFileSync(cron, "utf8")).toBe("0 3 * * * /usr/bin/other-job\n");
      expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    });
  }

  it("an install killed outright leaves a recognised leftover that install or removal can finish", async () => {
    writeFileSync(cron, "0 3 * * * /usr/bin/other-job\n");
    await interrupted("SIGKILL");
    expect(existsSync(join(D(), ".lock"))).toBe(true);
    expect(existsSync(join(D(), "VERSION"))).toBe(false);
    expect(parseStatus(run(STATUS)).installed).toBe(false);
    expect(parseAction(run(INSTALL, fastSleep()), "installed")).toMatchObject({ ok: false, error: "busy" });
    expect(existsSync(join(D(), ".lock"))).toBe(true);
    const old = Date.now() / 1000 - 600;
    utimesSync(join(D(), ".lock"), old, old);
    const left = tree(home);
    expect(parseAction(run(UNINSTALL), "removed")).toMatchObject({ ok: true });
    expect(existsSync(join(home, ".local"))).toBe(false);
    expect(Object.keys(left).length).toBeGreaterThan(0);
    await interrupted("SIGKILL");
    utimesSync(join(D(), ".lock"), old, old);
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    expect(readFileSync(cron, "utf8")).toBe(`0 3 * * * /usr/bin/other-job\n${LINE()}\n`);
  });

  it("does not treat a directory with foreign files or history as a leftover", () => {
    mkdirSync(join(D(), "data"), { recursive: true });
    writeFileSync(join(D(), ".id"), "x\n");
    writeFileSync(join(D(), "data", "20261230.tsv"), "history\n");
    const before = world();
    expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "foreign-dir" });
    expect(parseAction(run(UNINSTALL), "removed")).toMatchObject({ ok: false, error: "foreign-dir" });
    expect(world()).toEqual(before);
    rmSync(join(D(), "data", "20261230.tsv"));
    writeFileSync(join(D(), "notes.txt"), "mine\n");
    const before2 = world();
    expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "foreign-dir" });
    expect(world()).toEqual(before2);
  });

  it("a failed fresh install removes its files even when the exact cron line was already there", () => {
    writeFileSync(cron, `0 3 * * * /usr/bin/other-job\n${LINE()}\n`);
    const bin = join(root, "failcat");
    mkdirSync(bin);
    writeFileSync(join(bin, "cat"), `#!/bin/sh\nif [ $# -eq 0 ]; then n=$(/bin/cat "$CUT_COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$CUT_COUNT"; if [ "$n" = 2 ]; then head -c 300; exit 1; fi; fi\nexec /bin/cat "$@"\n`);
    chmodSync(join(bin, "cat"), 0o755);
    const before = world();
    expect(parseAction(run(INSTALL, { PATH: `${bin}:${env.PATH}`, CUT_COUNT: join(root, "cut.count") }), "installed")).toMatchObject({ ok: false, error: "write" });
    expect(world()).toEqual(before);
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    expect(readFileSync(cron, "utf8")).toBe(`0 3 * * * /usr/bin/other-job\n${LINE()}\n`);
  });

  it("RESTORE recreates a missing data directory without touching the old collector", () => {
    run(V1);
    writeFileSync(cron, "");
    rmSync(join(D(), "data"), { recursive: true });
    const sh = readFileSync(join(D(), "collect.sh"), "utf8");
    const id = readFileSync(join(D(), ".id"), "utf8");
    expect(parseAction(run(RESTORE), "restored")).toEqual({ ok: true, detail: ["cron added"] });
    expect(lstatSync(join(D(), "data")).isDirectory()).toBe(true);
    expect(readFileSync(join(D(), "collect.sh"), "utf8")).toBe(sh);
    expect(readFileSync(join(D(), "VERSION"), "utf8")).toBe("nimbus-agent 1\n");
    expect(readFileSync(join(D(), ".id"), "utf8")).toBe(id);
    expect(parseAction(run(UPDATE), "updated").ok).toBe(true);
  });


  it("does not adopt a leftover with a wrong-typed entry and never deletes it", () => {
    mkdirSync(join(D(), "data"), { recursive: true });
    writeFileSync(join(D(), ".created"), " local share\n");
    execFileSync("mkfifo", [join(D(), ".id")]);
    const before = world();
    expect(parseAction(runT(INSTALL), "installed")).toMatchObject({ ok: false, error: "not-file .id" });
    expect(world()).toEqual(before);
    rmSync(join(D(), ".id"));
    writeFileSync(join(D(), ".lock"), "x\n");
    const before2 = world();
    expect(parseAction(runT(INSTALL), "installed")).toMatchObject({ ok: false, error: "not-dir .lock" });
    expect(world()).toEqual(before2);
  });

  it("treats a directory without .created as foreign unless it is empty", () => {
    mkdirSync(join(D(), "data"), { recursive: true });
    writeFileSync(join(D(), "collect.sh"), "#!/bin/sh\necho mine\n");
    const before = world();
    expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "foreign-dir" });
    expect(parseAction(run(UNINSTALL), "removed")).toMatchObject({ ok: false, error: "foreign-dir" });
    expect(world()).toEqual(before);
    rmSync(D(), { recursive: true });
    mkdirSync(D());
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
  });

  it("a failed resume of a leftover cleans the parent directories it recorded", () => {
    mkdirSync(join(D(), "data"), { recursive: true });
    writeFileSync(join(D(), ".created"), " local share\n");
    writeFileSync(cron, `# ${D()}/collect.sh edited\n`);
    expect(parseAction(run(INSTALL), "installed")).toMatchObject({ ok: false, error: "cron-modified" });
    expect(existsSync(join(home, ".local"))).toBe(false);
    expect(readFileSync(cron, "utf8")).toBe(`# ${D()}/collect.sh edited\n`);
  });

  it("an uninstall that started before the directory existed does not touch a parallel fresh install", async () => {
    const bin = join(root, "holdcron");
    mkdirSync(bin);
    const hold = join(root, "hold");
    writeFileSync(hold, "");
    writeFileSync(join(bin, "crontab"), `#!/bin/sh\nif [ "$1" = -l ] && [ ! -e "${root}/held" ]; then : > "${root}/held"; i=0; while [ -e "${hold}" ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done; fi\nexec "${root}/bin/crontab" "$@"\n`);
    chmodSync(join(bin, "crontab"), 0o755);
    const un = runA(UNINSTALL, { PATH: `${bin}:${env.PATH}` });
    for (let i = 0; i < 100 && !existsSync(join(root, "held")); i++) await new Promise((ok) => setTimeout(ok, 50));
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const files = tree(D());
    rmSync(hold);
    const res = parseAction(await un, "removed");
    expect(res).toMatchObject({ ok: false, error: "busy" });
    expect(readFileSync(cron, "utf8")).toBe(`${LINE()}\n`);
    expect(tree(D())).toEqual(files);
    expect(files.VERSION).toBe(`nimbus-agent ${AGENT_VERSION}\n`);
    expect(files.data).toBe("dir");
    expect(existsSync(join(D(), ".lock"))).toBe(false);
    expect(parseStatus(run(STATUS))).toMatchObject({ installed: true, cron: "exact" });
  });

  it("never removes a lock taken by someone else while leaving", () => {
    const bin = join(root, "racermdir");
    mkdirSync(bin);
    writeFileSync(join(bin, "rmdir"), `#!/bin/sh\nif [ "$1" = "${D()}" ] && [ ! -e "${root}/raced" ]; then : > "${root}/raced"; mkdir "${D()}/.lock"; fi\nexec /bin/rmdir "$@"\n`);
    chmodSync(join(bin, "rmdir"), 0o755);
    const race = { PATH: `${bin}:${env.PATH}`, ...{} };
    writeFileSync(cron, `# ${D()}/collect.sh edited\n`);
    expect(parseAction(run(INSTALL, race), "installed")).toMatchObject({ ok: false, error: "cron-modified" });
    expect(lstatSync(join(D(), ".lock")).isDirectory()).toBe(true);
    rmSync(D(), { recursive: true });
    rmSync(join(root, "raced"));
    writeFileSync(cron, "");
    run(INSTALL);
    const res = parseAction(run(UNINSTALL, { ...race, ...fastSleep(), PATH: `${bin}:${fastSleep().PATH}` }), "removed");
    expect(res).toMatchObject({ ok: false, error: "left" });
    expect(lstatSync(join(D(), ".lock")).isDirectory()).toBe(true);
  });

  it("refuses quickly to remove a leftover whose .lock is not a directory", () => {
    mkdirSync(D(), { recursive: true });
    writeFileSync(join(D(), ".created"), "\n");
    writeFileSync(join(D(), ".lock"), "x\n");
    const before = world();
    expect(parseAction(runT(UNINSTALL), "removed")).toMatchObject({ ok: false, error: "not-dir .lock" });
    expect(world()).toEqual(before);
  });

});
