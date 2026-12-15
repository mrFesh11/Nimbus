import { useCallback, useEffect, useRef, useState } from "react";
import type { FileEntry } from "../types";

export function sortEntries(list: FileEntry[]): FileEntry[] {
  return [...list].sort((a, b) => {
    if (a.ftype === "dir" && b.ftype !== "dir") return -1;
    if (b.ftype === "dir" && a.ftype !== "dir") return 1;
    return a.name.localeCompare(b.name);
  });
}

export const CANCELLED = "cancelled";

export type OpenResult = { kind: "ok" } | { kind: "error"; error: unknown } | { kind: "stale" };

interface PaneState {
  path: string;
  files: FileEntry[];
  sel: string | null;
  ready: boolean;
}

export function useDirPane(
  list: (path: string) => Promise<FileEntry[]>,
  onError: (e: unknown) => void,
  initial: string,
  onCommit?: (path: string) => void
) {
  const [state, setState] = useState<PaneState>({ path: initial, files: [], sel: null, ready: false });
  const [failed, setFailed] = useState<{ error: unknown } | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const listRef = useRef(list);
  listRef.current = list;
  const errRef = useRef(onError);
  errRef.current = onError;
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  const stateRef = useRef(state);
  stateRef.current = state;
  const loadingRef = useRef(false);
  const late = useRef<{ path: string; files: FileEntry[] } | null>(null);
  const abandoned = useRef(false);

  const accept = useCallback((path: string, files: FileEntry[]) => {
    late.current = null;
    abandoned.current = false;
    loadingRef.current = false;
    const next = { path, files, sel: null, ready: true };
    stateRef.current = next;
    setState(next);
    setFailed(null);
    setLoading(false);
    commitRef.current?.(path);
  }, []);

  useEffect(
    () => () => {
      seq.current++;
    },
    []
  );

  const open = useCallback(async (path: string, failInPlace = false): Promise<OpenResult> => {
    const mine = ++seq.current;
    abandoned.current = false;
    loadingRef.current = true;
    setLoading(true);
    try {
      const files = sortEntries(await listRef.current(path));
      if (mine !== seq.current) {
        if (!stateRef.current.ready) {
          if (abandoned.current) accept(path, files);
          else late.current = { path, files };
        }
        return { kind: "stale" };
      }
      accept(path, files);
      return { kind: "ok" };
    } catch (error) {
      if (mine !== seq.current) return { kind: "stale" };
      loadingRef.current = false;
      setLoading(false);
      if (failInPlace) {
        const next = { path, files: [], sel: null, ready: false };
        stateRef.current = next;
        setState(next);
        setFailed({ error });
      }
      return { kind: "error", error };
    }
  }, []);

  const go = useCallback(
    async (path: string): Promise<boolean> => {
      const r = await open(path);
      if (r.kind === "error") errRef.current(r.error);
      return r.kind === "ok";
    },
    [open]
  );
  const restore = useCallback(async (path: string): Promise<boolean> => (await open(path, true)).kind === "ok", [open]);

  const fail = useCallback((error: unknown) => {
    const next = { ...stateRef.current, ready: false, files: [], sel: null };
    stateRef.current = next;
    setState(next);
    setFailed({ error });
  }, []);

  const cancel = useCallback(() => {
    seq.current++;
    loadingRef.current = false;
    setLoading(false);
    if (stateRef.current.ready) return;
    const l = late.current;
    if (l) {
      accept(l.path, l.files);
      return;
    }
    abandoned.current = true;
    fail(CANCELLED);
  }, [fail, accept]);

  const select = useCallback((name: string | null) => setState((s) => ({ ...s, sel: name })), []);

  return { ...state, failed, loading, go, open, restore, cancel, fail, select, stateRef, loadingRef };
}
