import { useCallback, useRef, useState } from "react";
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
  initial: string
) {
  const [state, setState] = useState<PaneState>({ path: initial, files: [], sel: null, ready: false });
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const listRef = useRef(list);
  listRef.current = list;
  const errRef = useRef(onError);
  errRef.current = onError;
  const stateRef = useRef(state);
  stateRef.current = state;
  const loadingRef = useRef(false);

  const go = useCallback(async (path: string): Promise<boolean> => {
    const mine = ++seq.current;
    loadingRef.current = true;
    setLoading(true);
    try {
      const files = sortEntries(await listRef.current(path));
      if (mine !== seq.current) return false;
      loadingRef.current = false;
      setState({ path, files, sel: null, ready: true });
      setLoading(false);
      return true;
    } catch (e) {
      if (mine !== seq.current) return false;
      loadingRef.current = false;
      setLoading(false);
      errRef.current(e);
      return false;
    }
  }, []);

  const select = useCallback((name: string | null) => setState((s) => ({ ...s, sel: name })), []);

  return { ...state, loading, go, select, stateRef, loadingRef };
}
