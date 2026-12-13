import { describe, expect, it } from "vitest";
import { sanitize } from "./sanitize";

const LEAKS: [string, string][] = [
  ["IP перед точкой: host 10.0.0.5.", "10.0.0.5"],
  ["::ffff:10.1.2.3", "10.1.2.3"],
  ["addr 2001:db8:0:0:0:0:0:1 end", "2001:db8"],
  ["addr 2001:db8::1 end", "2001:db8"],
  ["fe80::1%eth0 end", "eth0"],
  ["apiKey=AbCd1234", "AbCd1234"],
  ["accessToken: qwerty99", "qwerty99"],
  ["clientSecret=s3cr3t", "s3cr3t"],
  ["PGPASSWORD=hunter2 psql", "hunter2"],
  ["pass=letmein", "letmein"],
  ['api_key: "abc def"', "abc def"],
  ['{"password": "hunter two"}', "hunter two"],
  ["Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
  ["Authorization: Bearer abc.def.ghi", "abc.def"],
  ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2ln end", "eyJzdWIi"],
  ["key at ~/.ssh/id_ed25519 here", "id_ed25519"],
  ["file /home/alice/.config/x here", "alice"],
  ["file /root/secret.txt here", "secret.txt"],
  ["file C:\\Users\\Bob\\keys.txt here", "Bob"],
  ["-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----", "MIIEvQ"],
  ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc user", "AAAAC3"],
  ["AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
  ["connect node7.real-host.ru:443", "real-host"],
  ["user@host.example", "host.example"],
  ["a.b.example.com/path?token=1", "example.com"],
  ["https://x.example/?k=v", "x.example"],
  ["пример.рф", "пример"],
  ["xn--80ak6aa92e.com", "xn--80ak6aa92e"],
  ["почта иван@пример.рф", "пример"],
];

const KEEP = [
  "file.txt",
  "main.go:42",
  "Node.js",
  "a:b:c:d",
  "12:34:56:78",
  "node-d, remnawave/node:3.4.1, Globalping, Check-Host",
  "2026-03-12 18:00 UTC, TCP 443, 7 д 4 ч",
  "README.md and config.yaml and app.tsx",
  "версия 3.4.1",
];

describe("sanitize", () => {
  it.each(LEAKS)("скрывает: %s", (input, secret) => {
    expect(sanitize(input)).not.toContain(secret);
  });

  it.each(KEEP)("не трогает: %s", (input) => {
    expect(sanitize(input)).toBe(input);
  });

  it("маркер локализуется", () => {
    expect(sanitize("ip 203.0.113.9", "[redacted]")).toBe("ip [redacted]");
  });
});
