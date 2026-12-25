import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { layoutRows, visibleRange, type VirtualRow } from "./virtualRows.ts";

const OVERSCAN_PX = 600;
const SCROLL_STEP_PX = 120;

/**
 * Renders only the rows near the viewport. Attach `scrollRef` to the scroller and `measureRef` to
 * every rendered row (with `data-row-key`); heights are observed, so wrapped text just works.
 */
export function useVirtualRows(
  rows: readonly VirtualRow[],
  estimates: Readonly<Record<string, number>>
) {
  const scrollRef = useRef<HTMLElement | null>(null);
  const heights = useRef(new Map<string, number>());
  const lastWidth = useRef(0);
  const [version, setVersion] = useState(0);
  const [view, setView] = useState({ top: 0, height: 900 });

  const observer = useMemo(() => {
    if (typeof ResizeObserver === "undefined") return null;
    return new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.rowKey;
        const height = (entry.target as HTMLElement).offsetHeight;
        if (!key || height === 0) continue;
        if (Math.abs((heights.current.get(key) ?? -1) - height) > 0.5) {
          heights.current.set(key, height);
          changed = true;
        }
      }
      if (changed) setVersion((v) => v + 1);
    });
  }, []);
  useEffect(() => () => observer?.disconnect(), [observer]);

  const measureRef = useCallback(
    (el: HTMLElement | null) => {
      if (!el || !observer) return;
      observer.observe(el);
      return () => observer.unobserve(el);
    },
    [observer]
  );

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const top = Math.floor(scroller.scrollTop / SCROLL_STEP_PX) * SCROLL_STEP_PX;
      const height = scroller.clientHeight;
      if (lastWidth.current !== scroller.clientWidth) {
        // Text wraps differently now, so remembered heights of off-screen rows are stale.
        if (lastWidth.current !== 0) heights.current.clear();
        lastWidth.current = scroller.clientWidth;
        setVersion((v) => v + 1);
      }
      setView((prev) => (prev.top === top && prev.height === height ? prev : { top, height }));
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(read);
    };
    read();
    scroller.addEventListener("scroll", schedule, { passive: true });
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    resize?.observe(scroller);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", schedule);
      resize?.disconnect();
    };
  }, []);

  const layout = useMemo(
    () => layoutRows(rows, heights.current, estimates),
    // `version` stands for the contents of the mutable height map.
    [rows, estimates, version]
  );
  const { start, end } = visibleRange(layout, view.top, view.height + SCROLL_STEP_PX, OVERSCAN_PX);
  const total = layout.offsets[layout.offsets.length - 1];

  return {
    scrollRef,
    measureRef,
    start,
    end,
    paddingTop: layout.offsets[start],
    paddingBottom: total - layout.offsets[end],
  };
}
