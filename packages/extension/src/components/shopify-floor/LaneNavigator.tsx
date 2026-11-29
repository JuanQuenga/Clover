import { useCallback, useLayoutEffect, useRef, useState } from "react";

type Geometry = { total: number; view: number; scroll: number };

const EMPTY: Geometry = { total: 1, view: 1, scroll: 0 };

/** Column start positions (lane-content px), in order. */
function laneStarts(lanes: HTMLElement): number[] {
  return Array.from(lanes.querySelectorAll<HTMLElement>(":scope > .floor-stack"), (column) => column.offsetLeft);
}

/**
 * A small floating scrollbar island over the bottom of the floor. It takes no
 * room in the layout and only shows when the lanes overflow. Drag the thumb to
 * scroll, click the track to jump there, wheel over it to scroll sideways, or
 * focus it and use the arrow keys (one location at a time), Page Up/Down,
 * Home, and End. Gives mouse users (and trackpads with hidden scrollbars) an
 * obvious way to move sideways.
 */
export function LaneNavigator({
  lanesRef,
  controls,
  watch,
}: {
  lanesRef: React.RefObject<HTMLElement | null>;
  /** id of the scrolling lanes element. */
  controls: string;
  /** Re-measure when this changes (the lanes' contents). */
  watch: unknown;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState<Geometry>(EMPTY);

  const measure = useCallback(() => {
    const el = lanesRef.current;
    if (!el) return;
    setGeometry((prev) => {
      const next = { total: Math.max(1, el.scrollWidth), view: el.clientWidth, scroll: el.scrollLeft };
      return prev.total === next.total && prev.view === next.view && prev.scroll === next.scroll ? prev : next;
    });
  }, [lanesRef]);

  useLayoutEffect(() => {
    const el = lanesRef.current;
    if (!el) return;
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    for (const child of el.children) observer?.observe(child);
    return () => {
      el.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [lanesRef, measure, watch]);

  const goToLane = (direction: 1 | -1) => {
    const el = lanesRef.current;
    if (!el) return;
    const padding = parseFloat(getComputedStyle(el).scrollPaddingLeft) || 0;
    const here = el.scrollLeft + padding;
    const starts = laneStarts(el);
    const target = direction > 0 ? starts.find((start) => start > here + 2) : [...starts].reverse().find((start) => start < here - 2);
    el.scrollTo({ left: target === undefined ? (direction > 0 ? el.scrollWidth : 0) : target - padding, behavior: "smooth" });
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const el = lanesRef.current;
    const track = trackRef.current;
    if (event.button !== 0 || !el || !track) return;
    const box = track.getBoundingClientRect();
    const ratio = el.scrollWidth / box.width;
    if (!(event.target as Element).closest(".floor-nav-thumb")) {
      // Click the track: center the view there.
      el.scrollTo({ left: (event.clientX - box.left) * ratio - el.clientWidth / 2, behavior: "smooth" });
      return;
    }
    // Drag the thumb.
    event.preventDefault();
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const start = el.scrollLeft;
    try { track.setPointerCapture(pointerId); } catch { /* pointer already gone */ }
    track.classList.add("is-dragging");
    const onMove = (move: PointerEvent) => {
      if (move.pointerId === pointerId) el.scrollLeft = start + (move.clientX - startX) * ratio;
    };
    const onUp = (up: PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      track.classList.remove("is-dragging");
      track.removeEventListener("pointermove", onMove);
      track.removeEventListener("pointerup", onUp);
      track.removeEventListener("pointercancel", onUp);
    };
    track.addEventListener("pointermove", onMove);
    track.addEventListener("pointerup", onUp);
    track.addEventListener("pointercancel", onUp);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const el = lanesRef.current;
    if (!el) return;
    const keys: Record<string, () => void> = {
      ArrowRight: () => goToLane(1),
      ArrowLeft: () => goToLane(-1),
      PageDown: () => el.scrollBy({ left: el.clientWidth * 0.9, behavior: "smooth" }),
      PageUp: () => el.scrollBy({ left: -el.clientWidth * 0.9, behavior: "smooth" }),
      Home: () => el.scrollTo({ left: 0, behavior: "smooth" }),
      End: () => el.scrollTo({ left: el.scrollWidth, behavior: "smooth" }),
    };
    const action = keys[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  };

  const { total, view, scroll } = geometry;
  const scrollable = total > view + 1;
  const percent = scrollable ? Math.round((scroll / (total - view)) * 100) : 0;

  return (
    <div className="floor-nav-dock" data-hidden={scrollable ? undefined : true}>
      <div
        aria-controls={controls}
        aria-hidden={scrollable ? undefined : true}
        aria-label="Scroll through locations"
        aria-orientation="horizontal"
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent}
        className="floor-nav"
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onWheel={(event) => {
          // Any wheel over the island scrolls the lanes sideways.
          const el = lanesRef.current;
          if (!el) return;
          const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
          el.scrollLeft += event.deltaMode === 1 ? delta * 32 : delta;
        }}
        ref={trackRef}
        role="scrollbar"
        tabIndex={scrollable ? 0 : -1}
        title="Drag to scroll"
      >
        <span
          aria-hidden="true"
          className="floor-nav-thumb"
          style={{ left: `${(scroll / total) * 100}%`, width: `${(view / total) * 100}%` }}
        />
      </div>
    </div>
  );
}
