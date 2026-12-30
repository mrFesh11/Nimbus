import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INSTALL, STATUS, UNINSTALL, fetchScript, uninstallScript, parseAction, parseFetch, parseStatus, wrap } from "./protocol";

const linux = process.platform === "linux";
const root0 = process.getuid?.() === 0;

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
    expect(st).toMatchObject({ supported: true, links: false, installed: true, version: 1, cron: "exact", files: 1 });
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

  it.skipIf(root0)("fails the fetch when the data directory or a day entry is not a readable file", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const now = Date.now();
    const stamp = new Date(now - 86400_000).toISOString().slice(0, 10).replace(/-/g, "");
    mkdirSync(join(D(), "data", stamp + ".tsv"));
    expect(parseFetch(run(fetchScript(0, 100, now)), 0, now).ok).toBe(false);
    rmSync(join(D(), "data", stamp + ".tsv"), { recursive: true });
    chmodSync(join(D(), "data"), 0o300);
    try {
      expect(parseFetch(run(fetchScript(0, 100, now)), 0, now).ok).toBe(false);
    } finally {
      chmodSync(join(D(), "data"), 0o700);
    }
    expect(parseFetch(run(fetchScript(0, 100, now)), 0, now).ok).toBe(true);
  });

  it("returns the oldest rows first across unsorted lines", () => {
    mkdirSync(join(D(), "data"), { recursive: true });
    const now = Date.now();
    const t = Math.floor(now / 1000) - 3600;
    const stamp = new Date(now).toISOString().slice(0, 10).replace(/-/g, "");
    const row = (ts) => ["v1", ts, 1000, 500, 2048, 1024, 100, 50, 1, 2, "0.1", "0.2", "0.3", 99, "abcd1234", 2].join("\t");
    writeFileSync(join(D(), "data", stamp + ".tsv"), [row(t + 300), row(t + 100), row(t + 200)].join("\n") + "\n");
    const batch = parseFetch(run(fetchScript(0, 2, now)), 0, now);
    expect(batch.ok).toBe(true);
    expect(batch.samples.map((x) => x.ts)).toEqual([t + 100, t + 200]);
    expect(batch.next).toBe(t + 200);
  });

  it("refuses to delete samples newer than the synced cursor", () => {
    expect(parseAction(run(INSTALL), "installed").ok).toBe(true);
    const now = Date.now();
    const batch = parseFetch(run(fetchScript(0, 100, now)), 0, now);
    expect(batch.ok).toBe(true);
    const f = dayFile();
    const before = readFileSync(f, "utf8");
    expect(parseAction(run(uninstallScript(batch.next - 1)), "removed")).toMatchObject({ ok: false, error: "unsynced" });
    expect(readFileSync(f, "utf8")).toBe(before);
    expect(readFileSync(cron, "utf8")).not.toContain("nimbus-agent");
    expect(parseAction(run(uninstallScript(batch.next)), "removed")).toEqual({ ok: true, detail: ["cron absent"] });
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
});

