import { useRef, useState, type ReactNode } from "react";
import { useT } from "../i18n";
import { errText } from "../execNote";
import type { Side } from "../fileSide";
import type { BusyPaths } from "../busyPaths";
import type { FileEntry } from "../types";
import type { ToastFn } from "./Toasts";
import type { Plan } from "./transfer";
import { writeLoop } from "./transfer";
import { NameDialog } from "./NameDialog";
import { PropsDialog } from "./PropsDialog";
import { TextEditor } from "./TextEditor";

export function validateName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return "Введите имя";
  if (name === "." || name === "..") return "Имя не может быть . или ..";
  if (name.includes("/") || name.includes("\0")) return "Имя не может содержать / и пустые символы";
  return null;
}

let copySeq = 0;

export interface FileOpsOpts {
  side: Side;
  serverId: string;
  registry: BusyPaths;
  toast: ToastFn;
  alive: () => boolean;
  pick: (name: string, entries: FileEntry[], ci: boolean, srcIsDir: boolean | null, allowReplace?: boolean) => Promise<Plan | null>;
  confirmDirect: () => Promise<boolean>;
  onChanged: (dir: string, name: string | null) => void;
}

type Dlg =
  | { kind: "create"; what: "folder" | "file"; dir: string }
  | { kind: "rename"; dir: string; entry: FileEntry }
  | { kind: "props"; path: string }
  | { kind: "edit"; dir: string; name: string };

export function useFileOps(opts: FileOpsOpts) {
  const t = useT();
  const o = useRef(opts);
  o.current = opts;
  const [dlg, setDlg] = useState<Dlg | null>(null);

  const claim = (dir: string, name: string): boolean => {
    const { side, registry, serverId, toast } = o.current;
    if (!registry.claim(side.kind, serverId, side.paths.join(dir, name))) {
      toast(t("Эта передача уже выполняется"), true);
      return false;
    }
    return true;
  };
  const release = (dir: string, name: string) => {
    const { side, registry, serverId } = o.current;
    registry.release(side.kind, serverId, side.paths.join(dir, name));
  };

  const exclusive = <T,>(dir: string, name: string, run: (plan: Plan, allow: boolean) => Promise<T>, self?: string) =>
    writeLoop<T>({
      fresh: () => o.current.side.list(dir),
      pick: (entries) => o.current.pick(name, self ? entries.filter((e) => e.name !== self) : entries, o.current.side.ci, null, false),
      claim: (n) => claim(dir, n),
      release: (n) => release(dir, n),
      confirmDirect: () => o.current.confirmDirect(),
      alive: () => o.current.alive(),
      run,
    });

  const create = async (kind: "folder" | "file", dir: string, raw: string): Promise<string | null> => {
    const bad = validateName(raw);
    if (bad) return t(bad);
    const name = raw.trim();
    try {
      const done = await exclusive<unknown>(dir, name, (plan) =>
        kind === "folder" ? o.current.side.makeDir(dir, plan.name) : o.current.side.createFile(dir, plan.name)
      );
      if (!o.current.alive()) return null;
      if (done) {
        setDlg(null);
        o.current.toast(`${kind === "folder" ? t("Папка создана") : t("Файл создан")}: ${done.plan.name}`);
        o.current.onChanged(dir, done.plan.name);
      }
      return null;
    } catch (e) {
      return errText(e, t);
    }
  };

  const rename = async (dir: string, entry: FileEntry, raw: string): Promise<string | null> => {
    const bad = validateName(raw);
    if (bad) return t(bad);
    const name = raw.trim();
    if (name === entry.name) {
      setDlg(null);
      return null;
    }
    const { side, toast } = o.current;
    const caseOnly = side.ci && name.toLowerCase() === entry.name.toLowerCase();
    const srcHeld = !caseOnly;
    if (srcHeld && !claim(dir, entry.name)) return t("Эта передача уже выполняется");
    try {
      const done = await exclusive(dir, name, (plan) => side.move(dir, entry.name, dir, plan.name), caseOnly ? entry.name : undefined);
      if (!o.current.alive()) return null;
      if (done) {
        setDlg(null);
        toast(`${t("Переименовано")}: ${done.plan.name}`);
        o.current.onChanged(dir, done.plan.name);
      }
      return null;
    } catch (e) {
      return errText(e, t);
    } finally {
      if (srcHeld) release(dir, entry.name);
    }
  };

  const moveInto = async (dir: string, entries: readonly Pick<FileEntry, "name" | "ftype">[], destDir: string): Promise<number> => {
    const { side, registry, serverId, toast } = o.current;
    if (side.paths.normalize(destDir) === side.paths.normalize(dir)) {
      toast(t("Это та же папка"), true);
      return 0;
    }
    let moved = 0;
    let failed = 0;
    for (const e of entries) {
      if (!o.current.alive()) break;
      if (!claim(dir, e.name)) {
        failed++;
        continue;
      }
      try {
        const done = await writeLoop({
          fresh: () => side.list(destDir),
          pick: (list) => o.current.pick(e.name, list, side.ci, null, false),
          claim: (n) => claim(destDir, n),
          release: (n) => release(destDir, n),
          confirmDirect: () => o.current.confirmDirect(),
          alive: () => o.current.alive(),
          run: (plan) => side.move(dir, e.name, destDir, plan.name),
        });
        if (done) moved++;
        else break;
      } catch (err) {
        failed++;
        toast(`${e.name}: ${errText(err, t)}`, true);
      } finally {
        release(dir, e.name);
      }
    }
    if (o.current.alive()) {
      if (moved) toast(`${t("Перемещено в")} ${destDir}: ${moved}`);
      o.current.onChanged(dir, null);
    }
    return moved;
  };

  const copyInto = async (dir: string, entries: readonly Pick<FileEntry, "name" | "ftype">[], destDir: string): Promise<number> => {
    const { side, toast } = o.current;
    const fold = (s: string) => (side.ci ? s.toLowerCase() : s);
    const same = fold(side.paths.normalize(destDir)) === fold(side.paths.normalize(dir));
    let copied = 0;
    const notes: string[] = [];
    for (const e of entries) {
      if (!o.current.alive()) break;
      if (!claim(dir, e.name)) continue;
      const opId = `cp-${Date.now().toString(36)}-${++copySeq}`;
      try {
        const done = await writeLoop({
          fresh: () => side.list(destDir),
          pick: (list) => o.current.pick(e.name, list, side.ci, e.ftype === "dir", !same),
          claim: (n) => claim(destDir, n),
          release: (n) => release(destDir, n),
          confirmDirect: () => o.current.confirmDirect(),
          alive: () => o.current.alive(),
          run: (plan, allow) => side.copy(dir, e.name, destDir, plan.name, opId, plan.replace, allow),
        });
        if (!done) break;
        copied++;
        if (done.value.skipped?.length) notes.push(`${t("Пропущено")}: ${done.value.skipped.join(", ")}`);
        if (done.value.warnings.length) notes.push(`${t("Временный файл не удалён")}: ${done.value.warnings.join(", ")}`);
      } catch (err) {
        toast(`${e.name}: ${errText(err, t)}`, true);
        break;
      } finally {
        release(dir, e.name);
      }
    }
    if (o.current.alive()) {
      if (copied) toast(`${t("Скопировано в")} ${destDir}: ${copied}`);
      for (const n of notes) toast(n);
      o.current.onChanged(destDir, null);
    }
    return copied;
  };

  const dialogs: ReactNode = (() => {
    if (!dlg) return null;
    const { side, serverId, registry, toast } = o.current;
    if (dlg.kind === "create")
      return (
        <NameDialog
          title={dlg.what === "folder" ? t("Новая папка") : t("Новый файл")}
          label={dlg.what === "folder" ? t("Имя папки") : t("Имя файла")}
          initial=""
          submitLabel={t("Создать")}
          onSubmit={(name) => create(dlg.what, dlg.dir, name)}
          onCancel={() => setDlg(null)}
        />
      );
    if (dlg.kind === "rename")
      return (
        <NameDialog
          title={t("Переименовать")}
          label={t("Новое имя")}
          initial={dlg.entry.name}
          onSubmit={(name) => rename(dlg.dir, dlg.entry, name)}
          onCancel={() => setDlg(null)}
        />
      );
    if (dlg.kind === "props") return <PropsDialog side={side} path={dlg.path} toast={toast} onClose={() => setDlg(null)} />;
    return (
      <TextEditor
        path={side.paths.join(dlg.dir, dlg.name)}
        side={side}
        serverId={serverId}
        registry={registry}
        confirmDirect={() => o.current.confirmDirect()}
        toast={toast}
        onClose={() => setDlg(null)}
        onSaved={() => o.current.onChanged(dlg.dir, null)}
      />
    );
  })();

  return {
    open: dlg !== null,
    newFolder: (dir: string) => setDlg({ kind: "create", what: "folder", dir }),
    newFile: (dir: string) => setDlg({ kind: "create", what: "file", dir }),
    rename: (dir: string, entry: FileEntry) => setDlg({ kind: "rename", dir, entry }),
    edit: (dir: string, name: string) => setDlg({ kind: "edit", dir, name }),
    props: (dir: string, name: string) => setDlg({ kind: "props", path: o.current.side.paths.join(dir, name) }),
    moveInto,
    copyInto,
    dialogs,
  };
}
