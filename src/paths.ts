export interface PathOps {
  join(base: string, name: string): string;
  parent(path: string): string;
  isRoot(path: string): boolean;
  isAbsolute(path: string): boolean;
  normalize(path: string): string;
  resolve(base: string, input: string, home?: string): string;
}

interface Parsed {
  root: string;
  parts: string[];
  sep: string;
}

const build = (p: Parsed): string => p.root + p.parts.join(p.sep);

const fold = (parts: string[]): string[] => {
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out;
};

export class PathError extends Error {}

const E_RELATIVE = "Нужен абсолютный путь: текущая папка не определена";
const E_DRIVE = "Путь вида C:папка не поддерживается, укажите C:\\папка";
const E_TILDE = "~ не поддерживается на сервере";

export const remotePaths: PathOps = {
  join: (base, name) => (base.replace(/\/+$/, "") || "") + "/" + name,
  parent(path) {
    return build({ root: "/", parts: fold(path.split("/")).slice(0, -1), sep: "/" });
  },
  isRoot: (path) => fold(path.split("/")).length === 0,
  isAbsolute: (path) => path.startsWith("/"),
  normalize: (path) => build({ root: "/", parts: fold(path.split("/")), sep: "/" }),
  resolve(base, input) {
    const raw = input.trim();
    if (raw === "~" || raw.startsWith("~/")) throw new PathError(E_TILDE);
    if (raw.startsWith("/")) return remotePaths.normalize(raw);
    if (!base.startsWith("/")) throw new PathError(E_RELATIVE);
    return remotePaths.normalize(raw ? base.replace(/\/+$/, "") + "/" + raw : base);
  },
};

const isWindowsForm = (path: string): boolean => /^[A-Za-z]:(?:[\\/]|$)/.test(path) || /^\\\\[^\\/]+\\[^\\/]+/.test(path);

const parseLocal = (path: string, allowWindows = true): Parsed | null => {
  if (allowWindows) {
    const unc = /^\\\\([^\\/]+)\\+([^\\/]+)(?:[\\/]+(.*))?$/.exec(path);
    if (unc) return { root: `\\\\${unc[1]}\\${unc[2]}\\`, parts: fold((unc[3] ?? "").split(/[\\/]/)), sep: "\\" };
    const drive = /^([A-Za-z]):(?:[\\/]+(.*))?$/.exec(path);
    if (drive) return { root: `${drive[1].toUpperCase()}:\\`, parts: fold((drive[2] ?? "").split(/[\\/]/)), sep: "\\" };
  }
  if (path.startsWith("/")) return { root: "/", parts: fold(path.split("/")), sep: "/" };
  return null;
};

export const localPaths: PathOps = {
  join(base, name) {
    const p = parseLocal(base);
    if (!p) return base ? `${base}/${name}` : name;
    return build({ ...p, parts: [...p.parts, name] });
  },
  parent(path) {
    const p = parseLocal(path);
    return p ? build({ ...p, parts: p.parts.slice(0, -1) }) : path;
  },
  isRoot(path) {
    const p = parseLocal(path);
    return !!p && p.parts.length === 0;
  },
  isAbsolute: (path) => parseLocal(path) !== null,
  normalize(path) {
    const p = parseLocal(path);
    return p ? build(p) : path;
  },
  resolve(base, input, home) {
    let raw = input.trim();
    const b = parseLocal(base);
    if (!raw) {
      if (!b) throw new PathError(E_RELATIVE);
      return build(b);
    }
    if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
      const h = home ? parseLocal(home) : null;
      if (!h) throw new PathError(E_RELATIVE);
      return build({ ...h, parts: fold([...h.parts, ...raw.slice(2).split(h.sep === "\\" ? /[\\/]/ : "/")]) });
    }
    const windows = b ? b.sep === "\\" : isWindowsForm(raw);
    if ((windows || !b) && /^[A-Za-z]:(?![\\/]|$)/.test(raw)) throw new PathError(E_DRIVE);
    if (b?.sep === "\\" && /^\/\/[^/\\]+\/+[^/\\]/.test(raw)) raw = raw.replace(/\//g, "\\");
    const abs = parseLocal(raw, windows || !b);
    if (abs && (abs.sep === "\\" || !windows)) return build(abs);
    if (!b) throw new PathError(E_RELATIVE);
    if (b.sep === "\\" && /^[\\/]/.test(raw)) return build({ ...b, parts: fold(raw.split(/[\\/]/)) });
    return build({ ...b, parts: fold([...b.parts, ...raw.split(b.sep === "\\" ? /[\\/]/ : "/")]) });
  },
};
