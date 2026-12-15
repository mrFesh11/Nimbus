import { describe, expect, it } from "vitest";
import { SERVER_MODES } from "./modes";
import { matchesQuery } from "./paletteSearch";

const fields = (name: string, host: string, user: string, mode: (typeof SERVER_MODES)[number]) => [
  name,
  host,
  user,
  `${user}@${host}`,
  ...mode.keywords,
  mode.label,
];
const mode = (m: string) => SERVER_MODES.find((x) => x.mode === m)!;

describe("matchesQuery", () => {
  it("finds a server and a mode by several words", () => {
    expect(matchesQuery(fields("web-1", "10.0.0.1", "ops", mode("overview")), "web-1 обзор")).toBe(true);
    expect(matchesQuery(fields("web-1", "10.0.0.1", "ops", mode("terminal")), "web-1 обзор")).toBe(false);
    expect(matchesQuery(fields("api", "api.example", "root", mode("explorer")), "api explorer")).toBe(true);
    expect(matchesQuery(fields("db", "db.example", "root", mode("files")), "db sftp")).toBe(true);
    expect(matchesQuery(fields("db", "db.example", "root", mode("overview")), "db sftp")).toBe(false);
  });

  it("searches host, user and user@host without case or ё", () => {
    const f = fields("Ёлка", "Srv.Example.com", "Deploy", mode("terminal"));
    expect(matchesQuery(f, "елка")).toBe(true);
    expect(matchesQuery(f, "deploy@srv")).toBe(true);
    expect(matchesQuery(f, "EXAMPLE терминал")).toBe(true);
    expect(matchesQuery(f, "nothing")).toBe(false);
  });

  it("empty query matches everything and order of words is free", () => {
    expect(matchesQuery(["a"], "  ")).toBe(true);
    expect(matchesQuery(fields("db", "h", "u", mode("files")), "sftp db")).toBe(true);
  });

  it("does not cap the number of matches", () => {
    const all = Array.from({ length: 30 }, (_, i) => fields(`srv-${i}`, "h", "u", mode("files")));
    expect(all.filter((f) => matchesQuery(f, "sftp")).length).toBe(30);
  });
});
