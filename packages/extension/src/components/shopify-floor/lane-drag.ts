import { flushSync } from "react-dom";

/** Moves past this many px before a press on a header or product becomes a drag. */
export const REORDER_THRESHOLD = 4;
/** Distance from the lanes' edge where a drag auto-scrolls them. */
export const AUTOSCROLL_EDGE = 72;

export type LaneDrag = {
  lanes: HTMLElement;
  /** The fixture header that was pressed. */
  header: HTMLElement;
  unitId: string;
  pointerId: number;
  startX: number;
  startY: number;
  /** The saved lane order when the drag starts. */
  currentOrder: () => string[];
  setPreviewOrder: (order: string[] | null) => void;
  setReorderingId: (id: string | null) => void;
  saveOrder: (order: readonly string[]) => void;
  /** Ends the drag in progress; only one runs at a time. */
  gestureRef: { current: ((commit: boolean) => void) | null };
};

// Lane move: press anywhere on a fixture's header and drag, like rearranging
// apps on a phone. The fixture lifts and follows the pointer, leaving an
// outlined slot; once it covers the middle of another fixture they trade
// places and every fixture glides to its new spot (short ones re-stack
// around the new order). The lanes auto-scroll near their edges. Saved once
// on release (the grid view's reading order follows); Escape puts it all back.
export function startLaneDrag({ lanes, header, unitId, pointerId, startX, startY, currentOrder, setPreviewOrder, setReorderingId, saveOrder, gestureRef }: LaneDrag) {
      let x = startX;
  let y = startY;
  let started = false;
  let frame = 0;
  /** Where the pointer holds the lifted fixture, from its top-left corner. */
  let grabX = 0;
  let grabY = 0;
  let original: string[] = [];
  let order: string[] = [];
  /**
   * The fixture it last traded places with. They don't trade back until the
   * lifted one moves off it, so fixtures of different sizes can't flip-flop.
   */
  let lastSwap: string | null = null;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const easing = "cubic-bezier(0.22, 1, 0.36, 1)";

  // A fixture that changes columns is re-mounted, so elements are looked up fresh each time.
  const sectionOf = (id: string) => lanes.querySelector<HTMLElement>(`.floor-unit[data-unit="${CSS.escape(id)}"]`);
  const innerOf = (id: string) => sectionOf(id)?.querySelector<HTMLElement>(":scope > .floor-unit-inner") ?? null;
  const inners = () => Array.from(lanes.querySelectorAll<HTMLElement>(".floor-unit[data-unit] > .floor-unit-inner"));
  const idOf = (inner: HTMLElement) => (inner.parentElement as HTMLElement).dataset.unit ?? "";

  /** Keeps the lifted fixture under the pointer, wherever its slot is now. */
  const follow = () => {
    const section = sectionOf(unitId);
    const inner = innerOf(unitId);
    if (!section || !inner) return;
    const slot = section.getBoundingClientRect();
    inner.style.transform = `translate3d(${x - grabX - slot.left}px, ${y - grabY - slot.top}px, 0) scale(1.01)`;
  };
  /** Lays the lanes out in `next` order; the other fixtures glide over from where they were. */
  const reorder = (next: string[]) => {
    const before = new Map<string, DOMRect>();
    for (const inner of inners()) if (idOf(inner) !== unitId) before.set(idOf(inner), inner.getBoundingClientRect());
    order = next;
    flushSync(() => setPreviewOrder(next));
    follow();
    if (reduceMotion) return;
    for (const inner of inners()) {
      const was = before.get(idOf(inner));
      if (!was || typeof inner.animate !== "function") continue;
      // Mid-glide fixtures start again from where they are on screen.
      for (const running of inner.getAnimations()) running.cancel();
      const now = inner.getBoundingClientRect();
      const dx = was.left - now.left;
      const dy = was.top - now.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      inner.animate([{ transform: `translate3d(${dx}px, ${dy}px, 0)` }, { transform: "none" }], { duration: 240, easing });
    }
  };
  /** Puts the lifted fixture just before or after another one. */
  const placeBy = (targetId: string, after: boolean) => {
    const others = order.filter((id) => id !== unitId);
    const at = others.indexOf(targetId) + (after ? 1 : 0);
    const next = [...others.slice(0, at), unitId, ...others.slice(at)];
    if (next.join() !== order.join()) reorder(next);
  };
  /** Trades places once the lifted fixture's middle is over another fixture. */
  const place = () => {
    const lifted = innerOf(unitId)?.getBoundingClientRect();
    if (!lifted) return;
    const cx = lifted.left + lifted.width / 2;
    const cy = lifted.top + lifted.height / 2;
    // Other fixtures in visual order; their slots (not mid-glide positions) decide.
    const others = Array.from(lanes.querySelectorAll<HTMLElement>(".floor-unit[data-unit]"))
      .filter((el) => el.dataset.unit !== unitId)
      .map((el) => ({ id: el.dataset.unit ?? "", box: el.getBoundingClientRect() }));
    if (!others.length) return;
    const hit = others.find(({ box }) => cx >= box.left && cx <= box.right && cy >= box.top && cy <= box.bottom);
    if (hit?.id !== lastSwap) lastSwap = null;
    if (hit) {
      if (hit.id === lastSwap) return;
      lastSwap = hit.id;
      placeBy(hit.id, order.indexOf(hit.id) > order.indexOf(unitId));
      return;
    }
    // Past either end of the floor: first or last.
    if (cx > Math.max(...others.map(({ box }) => box.right))) placeBy(others[others.length - 1].id, true);
    else if (cx < Math.min(...others.map(({ box }) => box.left))) placeBy(others[0].id, false);
  };
  const tick = () => {
    const box = lanes.getBoundingClientRect();
    const scroll = x < box.left + AUTOSCROLL_EDGE
      ? -Math.ceil((box.left + AUTOSCROLL_EDGE - x) / 4)
      : x > box.right - AUTOSCROLL_EDGE ? Math.ceil((x - (box.right - AUTOSCROLL_EDGE)) / 4) : 0;
    if (scroll) lanes.scrollLeft += scroll;
    follow();
    place();
    frame = requestAnimationFrame(tick);
  };
  const begin = () => {
    const inner = innerOf(unitId);
    if (!inner) return;
    started = true;
    const box = inner.getBoundingClientRect();
    grabX = startX - box.left;
    grabY = startY - box.top;
    original = currentOrder();
    order = original;
    try { header.setPointerCapture(pointerId); } catch { /* pointer already gone */ }
    flushSync(() => {
      setReorderingId(unitId);
      setPreviewOrder(original);
    });
    frame = requestAnimationFrame(tick);
  };
  const onMove = (moveEvent: PointerEvent) => {
    if (moveEvent.pointerId !== pointerId) return;
    x = moveEvent.clientX;
    y = moveEvent.clientY;
    if (!started && Math.hypot(x - startX, y - startY) > REORDER_THRESHOLD) begin();
  };
  const finish = (commit: boolean) => {
    if (gestureRef.current !== finish) return;
    gestureRef.current = null;
    if (frame) cancelAnimationFrame(frame);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onKey, true);
    if (!started) return;
    try { header.releasePointerCapture(pointerId); } catch { /* already released */ }
    const changed = order.join() !== original.join();
    // Canceled: everything glides back first.
    if (!commit && changed) reorder(original);
    const lifted = innerOf(unitId);
    const from = lifted?.getBoundingClientRect();
    if (lifted) lifted.style.transform = "";
    flushSync(() => {
      setReorderingId(null);
      if (commit && changed) saveOrder(order);
      setPreviewOrder(null);
    });
    // The fixture settles from under the pointer into its slot.
    const placed = innerOf(unitId);
    if (!placed || !from || reduceMotion || typeof placed.animate !== "function") return;
    const now = placed.getBoundingClientRect();
    placed.animate(
      [{ transform: `translate3d(${from.left - now.left}px, ${from.top - now.top}px, 0) scale(1.01)` }, { transform: "none" }],
      { duration: 240, easing },
    );
  };
  const onUp = (upEvent: PointerEvent) => {
    if (upEvent.pointerId === pointerId) finish(true);
  };
  const onCancel = (cancelEvent: PointerEvent) => {
    if (cancelEvent.pointerId === pointerId) finish(false);
  };
  const onKey = (keyEvent: KeyboardEvent) => {
    if (keyEvent.key !== "Escape" || !started) return;
    keyEvent.preventDefault();
    keyEvent.stopPropagation();
    finish(false);
  };
  const onSelectStart = (selectEvent: Event) => selectEvent.preventDefault();
  const onRelease = (releaseEvent: PointerEvent) => {
    if (releaseEvent.pointerId !== pointerId) return;
    document.removeEventListener("selectstart", onSelectStart, true);
    window.removeEventListener("pointerup", onRelease, true);
    window.removeEventListener("pointercancel", onRelease, true);
  };
  document.addEventListener("selectstart", onSelectStart, true);
  window.addEventListener("pointerup", onRelease, true);
  window.addEventListener("pointercancel", onRelease, true);

  gestureRef.current = finish;
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("keydown", onKey, true);
}
