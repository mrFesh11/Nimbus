export interface PathOps {
  join(base: string, name: string): string;
  parent(path: string): string;
  isRoot(path: string): boolean;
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

export const remotePaths: PathOps = {
  join: (base, name) => (base.replace(/\/+$/, "") || "") + "/" + name,
  parent(path) {
    return build({ root: "/", parts: fold(path.split("/")).slice(0, -1), sep: "/" });
  },
  isRoot: (path) => fold(path.split("/")).length === 0,
  normalize: (path) => build({ root: "/", parts: fold(path.split("/")), sep: "/" }),
  resolve(base, input) {
    const raw = input.trim();
    if (!raw) return remotePaths.normalize(base);
    return remotePaths.normalize(raw.startsWith("/") ? raw : base.replace(/\/+$/, "") + "/" + raw);
  },
};

const parseLocal = (path: string): Parsed | null => {
  const unc = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)(?:[\\/]+(.*))?$/.exec(path);
  if (unc) return { root: `\\\\${unc[1]}\\${unc[2]}\\`, parts: fold((unc[3] ?? "").split(/[\\/]/)), sep: "\\" };
  const drive = /^([A-Za-z]):(?:[\\/]+(.*))?$/.exec(path);
  if (drive) return { root: `${drive[1].toUpperCase()}:\\`, parts: fold((drive[2] ?? "").split(/[\\/]/)), sep: "\\" };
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
  normalize(path) {
    const p = parseLocal(path);
    return p ? build(p) : path;
  },
  resolve(base, input, home) {
    const raw = input.trim();
    const b = parseLocal(base);
    if (!raw) return localPaths.normalize(base);
    if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
      if (!home) return localPaths.normalize(base);
      return localPaths.normalize(`${home.replace(/[\\/]+$/, "")}/${raw.slice(2)}`);
    }
    const abs = parseLocal(raw);
    if (abs) return build(abs);
    if (!b) return raw;
    if (b.sep === "\\" && /^[\\/]/.test(raw)) {
      return build({ ...b, parts: fold(raw.split(/[\\/]/)) });
    }
    return build({ ...b, parts: fold([...b.parts, ...raw.split(b.sep === "\\" ? /[\\/]/ : "/")]) });
  },
};
