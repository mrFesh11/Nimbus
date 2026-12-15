import { useCallback, useEffect, useRef, useState } from "react";
import type { FileEntry } from "../types";

export function sortEntries(list: FileEntry[]): FileEntry[] {
  return [...list].sort((a, b) => {
    if (a.ftype === "dir" && b.ftype !== "dir") return -1;
    if (b.ftype === "dir" && a.ftype !== "dir") return 1;
    return a.name.localeCompare(b.name);
  });
}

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

  useEffect(
    () => () => {
      seq.current++;
    },
    []
  );

  const load = useCallback(async (path: string, keepOnError: boolean): Promise<boolean> => {
    const mine = ++seq.current;
    loadingRef.current = true;
    setLoading(true);
    try {
      const files = sortEntries(await listRef.current(path));
      if (mine !== seq.current) return false;
      loadingRef.current = false;
      const next = { path, files, sel: null, ready: true };
      stateRef.current = next;
      setState(next);
      setFailed(null);
      setLoading(false);
      commitRef.current?.(path);
      return true;
    } catch (e) {
      if (mine !== seq.current) return false;
      loadingRef.current = false;
      setLoading(false);
      if (keepOnError) errRef.current(e);
      else {
        const next = { path, files: [], sel: null, ready: false };
        stateRef.current = next;
        setState(next);
        setFailed({ error: e });
      }
      return false;
    }
  }, []);

  const go = useCallback((path: string) => load(path, true), [load]);
  const restore = useCallback((path: string) => load(path, false), [load]);

  const select = useCallback((name: string | null) => setState((s) => ({ ...s, sel: name })), []);

  return { ...state, failed, loading, go, restore, select, stateRef, loadingRef };
}
