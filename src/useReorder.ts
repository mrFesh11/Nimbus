import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { dropIndex, moveTo, stepMove, type Box } from "./serverOrder";

const THRESHOLD = 5;
const EDGE = 28;

type Axis = "list" | "grid";

interface Session {
  id: string;
  x0: number;
  y0: number;
  active: boolean;
  index: number | null;
}

const scrollerOf = (el: HTMLElement | null): HTMLElement | null => {
  for (let cur = el; cur; cur = cur.parentElement) {
    const oy = typeof getComputedStyle === "function" ? getComputedStyle(cur).overflowY : "";
    if ((oy === "auto" || oy === "scroll") && cur.scrollHeight > cur.clientHeight) return cur;
  }
  return null;
};

export function useReorder(ids: readonly string[], axis: Axis, onCommit: (ids: string[]) => void) {
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  const items = useRef(new Map<string, HTMLElement>());
  const root = useRef<HTMLElement | null>(null);
  const session = useRef<Session | null>(null);
  const suppress = useRef(false);
  const stop = useRef<(() => void) | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<number | null>(null);

  useEffect(() => () => stop.current?.(), []);

  const boxes = (): Box[] =>
    idsRef.current.flatMap((id) => {
      const el = items.current.get(id);
      if (!el) return [];
      const r = el.getBoundingClientRect();
      return [{ id, left: r.left, top: r.top, width: r.width, height: r.height }];
    });

  const begin = (id: string, x0: number, y0: number) => {
    stop.current?.();
    session.current = { id, x0, y0, active: false, index: null };
    let timer: ReturnType<typeof setInterval> | null = null;
    let dir = 0;
    let scroller: HTMLElement | null = null;

    const finish = (commit: boolean) => {
      const s = session.current;
      if (s?.active) {
        suppress.current = true;
        setTimeout(() => (suppress.current = false), 0);
        if (commit && s.index !== null) commitRef.current(moveTo(idsRef.current, s.id, s.index));
      }
      session.current = null;
      setDragId(null);
      setOver(null);
      if (timer) clearInterval(timer);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
      stop.current = null;
    };
    const onMove = (e: globalThis.PointerEvent) => {
      const s = session.current;
      if (!s) return;
      if (!s.active) {
        if (Math.hypot(e.clientX - s.x0, e.clientY - s.y0) < THRESHOLD) return;
        s.active = true;
        setDragId(s.id);
        scroller = scrollerOf(root.current);
      }
      const rr = root.current?.getBoundingClientRect();
      const inside = !rr || (e.clientX >= rr.left && e.clientX <= rr.right && e.clientY >= rr.top && e.clientY <= rr.bottom);
      s.index = inside ? dropIndex(boxes(), e.clientX, e.clientY, axis) : null;
      setOver(s.index);
      dir = 0;
      if (scroller && rr) {
        const top = Math.max(rr.top, scroller.getBoundingClientRect().top);
        const bottom = Math.min(rr.bottom, scroller.getBoundingClientRect().bottom);
        if (e.clientY < top + EDGE) dir = -1;
        else if (e.clientY > bottom - EDGE) dir = 1;
      }
      if (dir !== 0 && !timer)
        timer = setInterval(() => {
          if (dir && scroller) scroller.scrollTop += dir * 14;
        }, 30);
      else if (dir === 0 && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") finish(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    stop.current = () => finish(false);
  };

  const rootRef = useCallback((el: HTMLElement | null) => {
    root.current = el;
  }, []);

  const itemProps = (id: string) => ({
    ref: (el: HTMLElement | null) => {
      if (el) items.current.set(id, el);
      else items.current.delete(id);
    },
    "data-rid": id,
    "data-reorder": axis,
    onPointerDown: (e: PointerEvent) => {
      if ((e.button ?? 0) !== 0) return;
      begin(id, e.clientX, e.clientY);
    },
    onClickCapture: (e: MouseEvent) => {
      if (!suppress.current) return;
      e.stopPropagation();
      e.preventDefault();
    },
    onKeyDown: (e: KeyboardEvent) => {
      if (!e.altKey || e.target !== e.currentTarget) return;
      const back = e.key === "ArrowUp" || (axis === "grid" && e.key === "ArrowLeft");
      const fwd = e.key === "ArrowDown" || (axis === "grid" && e.key === "ArrowRight");
      if (!back && !fwd) return;
      e.preventDefault();
      commitRef.current(stepMove(idsRef.current, id, back ? -1 : 1));
    },
  });

  const mark = (id: string): "before" | "after" | null => {
    if (dragId === null || over === null) return null;
    const i = idsRef.current.indexOf(id);
    if (i === over) return "before";
    if (over === idsRef.current.length && i === over - 1) return "after";
    return null;
  };

  const cls = (id: string): string => {
    const m = mark(id);
    return (dragId === id ? " dragging" : "") + (m ? ` drop-${m}` : "");
  };

  return { rootRef, itemProps, cls, dragId };
}
