const KEY_IDENT = String.raw`[A-Za-z0-9_.-]*(?:key|token|secret|passw|pwd|pass|auth|cred)[A-Za-z0-9_.-]*`;
const H = "[0-9a-f]{1,4}";

const PEM = /-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g;
const JWT = /\beyJ[\w-]+\.[\w-]+\.[\w-]*/g;
const SSH_KEY = /\b(?:ssh-(?:ed25519|rsa|dss)|ecdsa-[\w-]+)\s+\S+/g;
const AWS = /\bAKIA[0-9A-Z]{16}\b/g;
const AUTH_HEADER = /\bAuthorization["']?\s*[:=]\s*(?:(?:Basic|Bearer|Digest)\s+)?[^\s,;"']+(?:\s+[^\s,;"']+)?/gi;
const URL_SCHEME = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"')]+/gi;
const URL_BARE = /(?<![\p{L}\p{N}_.@/-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?:\p{L}{2,}|xn--[a-z0-9-]+)(?::\d{1,5})?\/[^\s"')]*/giu;
const PATHS = /\S*\.ssh[/\\]\S*|(?<![\w])~[/\\]\S*|\/home\/[^\s/]+\S*|(?<![\w])\/root(?:\/\S*)?|[A-Za-z]:\\Users\\[^\\\s]+\S*/gi;
const KV_QUOTED = new RegExp(String.raw`${KEY_IDENT}["']?\s*[:=]\s*(?:"[^"]*"|'[^']*')`, "gi");
const KV_PLAIN = new RegExp(String.raw`${KEY_IDENT}["']?\s*[:=]\s*[^\s,;&"')]+`, "gi");
const IPV4 = /(?:::ffff:)?(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?(?!\.?\d)/gi;
const IPV6 = new RegExp(
  String.raw`(?<![\w:.])(?:(?:${H}:){7}${H}|(?:${H}:){1,7}:(?:${H}(?::${H}){0,6})?|:(?::${H}){1,7}|::)(?:%[\w.-]+)?(?![\w:])`,
  "gi"
);
const BEARER = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g;
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*/gu;
const FQDN = /(?<![\p{L}\p{N}_.@/-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+(?:\p{L}{2,}|xn--[a-z0-9-]+)(?::\d{1,5})?(?![\p{L}\p{N}_])/giu;
const LONG = /[A-Za-z0-9+/_-]{32,}={0,2}/g;

const FILE_EXT = new Set([
  "txt", "json", "go", "py", "js", "jsx", "ts", "tsx", "md", "log", "yml", "yaml",
  "conf", "cfg", "sh", "rs", "toml", "lock", "ini", "xml", "html", "css",
]);

export const REDACTED_RU = "[скрыто]";

export function sanitize(text: string, marker: string = REDACTED_RU): string {
  return text
    .replace(PEM, marker)
    .replace(JWT, marker)
    .replace(SSH_KEY, marker)
    .replace(AWS, marker)
    .replace(AUTH_HEADER, marker)
    .replace(URL_SCHEME, marker)
    .replace(URL_BARE, marker)
    .replace(PATHS, "[path]")
    .replace(KV_QUOTED, marker)
    .replace(KV_PLAIN, marker)
    .replace(IPV4, marker)
    .replace(IPV6, marker)
    .replace(BEARER, marker)
    .replace(EMAIL, marker)
    .replace(FQDN, (m) => {
      const host = m.replace(/:\d{1,5}$/, "");
      const tld = host.slice(host.lastIndexOf(".") + 1).toLowerCase();
      return FILE_EXT.has(tld) ? m : marker;
    })
    .replace(LONG, marker);
}
