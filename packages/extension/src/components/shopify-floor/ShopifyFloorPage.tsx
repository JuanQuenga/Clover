import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowUpRight, Lock, PackagePlus, RefreshCw, RotateCcw, Search, Settings2, Store, Undo2, X } from "lucide-react";
import {
  listShopifyFrontInventory,
  setShopifyFrontLocation,
  type FrontInventory,
  type FrontItem,
  type ShopifySearchProduct,
} from "../../shopify-audit/client";
import { useShopifyStores } from "../../shopify-audit/use-shopify-stores";
import { useFloorLayout } from "../../shopify-floor/use-floor-layout";
import { useFloorLocations } from "../../shopify-floor/use-floor-locations";
import {
  applyFloorLocationChange,
  applyShelfOrders,
  buildFloor,
  FIXTURE_TYPES,
  floorValue,
  listFloorShelfCodes,
  moveInOrder,
  orderFloorLanes,
  orderShelfItems,
  parseFrontLocation,
  rewriteSkuForFrontLocation,
  selectFloor,
  stackFloorLanes,
  type FixtureNudge,
  type FloorUnit,
  type FrontFixtureType,
} from "../../domain/front-of-store";
import { shopifyShopLabel } from "../../domain/shopify-audit";
import { applyDocumentBrand } from "../../domain/extension-brand";
import { useExtensionBrand } from "../../hooks/useExtensionBrand";
import { formatMoney } from "../shopify-compare/CompareColumn";
import { AddFromInventoryDrawer } from "./AddFromInventoryDrawer";
import { LaneNavigator } from "./LaneNavigator";
import { FloorFixture } from "./FloorFixture";
import "./shopify-floor.css";

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; inventory: FrontInventory; loadedAt: number }
  | { kind: "error"; message: string };

type MoveToast = {
  id: number;
  message: string;
  /** The SKU after a move; absent on a notice, like a move blocked by missing write access. */
  sku?: string;
  /** A notice that the store must be reconnected to grant write access. */
  reconnect?: boolean;
  undo?: {
    productId: string;
    variantId: string;
    previousLocationCode: string;
    previousSku: string;
  };
};

/** Moves past this many px before a press on a header or product becomes a drag. */
const REORDER_THRESHOLD = 4;
/** Distance from the lanes' edge where a lane drag auto-scrolls them. */
const AUTOSCROLL_EDGE = 72;
/** Lane photo height bounds (px). Between them, photos (and so cards) grow until the tallest lane fills the window. */
const LANE_PHOTO_MIN = 60;
const LANE_PHOTO_MAX = 168;
/** Space kept under the lanes (px): the scrollbar island floats over this and the fixtures' bottom padding, never over product text. */
const LANE_BOTTOM_GAP = 12;

/**
 * Lanes scroll sideways. A plain vertical wheel scrolls them too, but only when
 * the page itself has nothing to scroll vertically, so page scrolling is never
 * taken over.
 */
function scrollLanesWithWheel(event: React.WheelEvent<HTMLElement>) {
  if (event.shiftKey || event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
  const page = document.scrollingElement ?? document.documentElement;
  if (page.scrollHeight > page.clientHeight + 1) return;
  const lanes = event.currentTarget;
  if (lanes.scrollWidth <= lanes.clientWidth) return;
  lanes.scrollLeft += event.deltaMode === 1 ? event.deltaY * 32 : event.deltaY;
}

export function ShopifyFloorPage() {
  const { brand } = useExtensionBrand();
  const stores = useShopifyStores();
  const shop = stores.connection?.shop ?? null;
  const { layout, isCustomized, save: saveLayout, saveShelf, reset: resetLayout } = useFloorLayout(shop);
  const { locations } = useFloorLocations(shop);
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState("");
  const [fixture, setFixture] = useState<FrontFixtureType | "all">("all");
  /** The product being dragged (its card holds its slot, invisible, while a copy follows the pointer). */
  const [draggingVariantId, setDraggingVariantId] = useState<string | null>(null);
  const [dropTargetCode, setDropTargetCode] = useState<string | null>(null);
  /** Another shelf under the dragged product that it can't move to without write access. */
  const [blockedTargetCode, setBlockedTargetCode] = useState<string | null>(null);
  const [reorderingId, setReorderingId] = useState<string | null>(null);
  /** The lane order while a fixture is being dragged (not saved until it's dropped). */
  const [previewOrder, setPreviewOrder] = useState<string[] | null>(null);
  const [savingVariantIds, setSavingVariantIds] = useState<Set<string>>(() => new Set());
  const [moveError, setMoveError] = useState<string | null>(null);
  const [toast, setToast] = useState<MoveToast | null>(null);
  const [drawerShelf, setDrawerShelf] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  /** Ends the lane drag in progress; only one runs at a time. */
  const gestureRef = useRef<((commit: boolean) => void) | null>(null);
  const lanesRef = useRef<HTMLElement>(null);
  /**
   * Whether products may move between shelves (rewriting SKUs in Shopify). A
   * read-only connection still reorders lanes and products within a shelf:
   * those are saved in this browser only.
   */
  const canWrite = state.kind === "ready" && state.inventory.canWrite;
  const canWriteRef = useRef(canWrite);
  canWriteRef.current = canWrite;
  const readyRef = useRef(state.kind === "ready");
  readyRef.current = state.kind === "ready";
  const shopRef = useRef(shop);
  shopRef.current = shop;
  /**
   * SKU changes Shopify confirmed, numbered in order. A scan that started
   * before one was confirmed may have read the old SKU, so the change is
   * applied again on top of that scan's result.
   */
  const confirmedRef = useRef<{ seq: number; changes: { seq: number; shop: string; change: Parameters<typeof applyFloorLocationChange>[1] }[] }>({ seq: 0, changes: [] });
  /** Room the lanes had when short locations last stopped stacking; they re-stack only once there's clearly more. */
  const unstackRoomRef = useRef<number | null>(null);

  useEffect(() => {
    applyDocumentBrand(brand, `Retail · ${brand.name}`);
  }, [brand]);

  useEffect(() => {
    if (!shop) return;
    let canceled = false;
    const startedAt = confirmedRef.current.seq;
    setState({ kind: "loading" });
    setMoveError(null);
    listShopifyFrontInventory(shop)
      .then((inventory) => {
        if (canceled) return;
        const confirmed = confirmedRef.current;
        let items = inventory.items;
        for (const entry of confirmed.changes) {
          if (entry.seq > startedAt && entry.shop === inventory.shop) items = applyFloorLocationChange(items, entry.change);
        }
        confirmed.changes = confirmed.changes.filter((entry) => entry.seq > startedAt);
        setState({ kind: "ready", inventory: { ...inventory, items }, loadedAt: Date.now() });
      })
      .catch((cause: unknown) => {
        if (!canceled) {
          setState({
            kind: "error",
            message: cause instanceof Error ? cause.message : "Could not load Retail.",
          });
        }
      });
    return () => { canceled = true; };
  }, [shop, retry]);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
  }, []);

  const showToast = useCallback((next: Omit<MoveToast, "id">) => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    const id = Date.now();
    setToast({ ...next, id });
    toastTimerRef.current = window.setTimeout(() => {
      setToast((current) => (current?.id === id ? null : current));
    }, 6000);
  }, []);
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const items = useMemo(() => (state.kind === "ready" ? state.inventory.items : []), [state]);
  const view = useMemo(() => selectFloor(items, { fixture, query }, locations), [items, fixture, query, locations]);
  /** Every fixture on the floor (filters ignored), so hidden fixtures keep their place in the order. */
  const allUnits = useMemo(() => buildFloor(items, items, locations).flatMap((group) => group.units), [items, locations]);
  /** Shown units, with each shelf's items in the store's saved visual order. */
  const orderedUnits = useMemo(() => applyShelfOrders(view.units, layout.shelves), [view.units, layout.shelves]);
  const visibleUnits = useMemo(() => new Map(orderedUnits.map((unit) => [unit.id, unit])), [orderedUnits]);
  /** Lane order, left to right: the saved order, with any other fixture where it falls naturally (S, F, D, C, then number). */
  const savedLaneOrder = useMemo(
    () => orderFloorLanes(allUnits.map((unit) => unit.id), layout.order),
    [allUnits, layout.order],
  );
  const laneOrder = previewOrder ?? savedLaneOrder;
  /** The lanes on screen, in order (filters applied). */
  const laneUnits = useMemo(
    () => laneOrder.flatMap((id) => visibleUnits.get(id) ?? []),
    [laneOrder, visibleUnits],
  );
  /** Lanes grouped into columns: short neighbours stack one above the other (unless the window is too short). */
  const [stackLanes, setStackLanes] = useState(true);
  const laneStacks = useMemo(() => {
    if (!stackLanes) return laneUnits.map((unit) => [unit]);
    const byId = new Map(laneUnits.map((unit) => [unit.id, unit]));
    return stackFloorLanes(laneUnits.map((unit) => ({ id: unit.id, shelves: unit.rows.length })))
      .map((ids) => ids.map((id) => byId.get(id) as FloorUnit));
  }, [laneUnits, stackLanes]);
  const latest = useRef({ visibleUnits, laneOrder: savedLaneOrder });
  latest.current = { visibleUnits, laneOrder: savedLaneOrder };
  const value = useMemo(() => floorValue(items), [items]);
  const shelfCodes = useMemo(() => listFloorShelfCodes(items, locations), [items, locations]);
  const typeCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const item of items) {
      const type = parseFrontLocation(item.locationCode)?.type;
      if (type) counts[type] = (counts[type] ?? 0) + 1;
    }
    return counts;
  }, [items]);

  // Lanes: pick the largest photo height at which every lane still fits between
  // the lanes' top and the bottom of the window. A lane's height grows by
  // exactly its stocked-shelf count per px of photo (empty shelves stay put),
  // so one measurement gives the answer without trial and error.
  useLayoutEffect(() => {
    const lanes = lanesRef.current;
    if (!lanes) return;
    const fit = () => {
      const current = parseFloat(getComputedStyle(lanes).getPropertyValue("--lane-photo-h")) || LANE_PHOTO_MAX;
      const lanesBox = lanes.getBoundingClientRect();
      const scrollbar = lanes.offsetHeight - lanes.clientHeight;
      const paddingBottom = parseFloat(getComputedStyle(lanes).paddingBottom) || 0;
      // The scrollbar island floats over the bottom edge and takes no room.
      const room = window.innerHeight - (lanesBox.top + window.scrollY) - scrollbar - paddingBottom - LANE_BOTTOM_GAP;
      let photo = LANE_PHOTO_MAX;
      for (const lane of lanes.querySelectorAll<HTMLElement>(":scope > .floor-stack")) {
        const stocked = lane.querySelectorAll(".floor-tier:not(.is-empty)").length;
        if (stocked) photo = Math.min(photo, current + (room - lane.offsetHeight) / stocked);
      }
      // A stack costs one extra fixture header. On short windows, where that
      // would push photos below their minimum, short locations stand alone
      // again; they re-stack once there's room (with a little slack, so it
      // never flips back and forth).
      const stacked = lanes.querySelector(".floor-stack > .floor-unit + .floor-unit") !== null;
      if (stacked && photo < LANE_PHOTO_MIN) {
        unstackRoomRef.current = room;
        setStackLanes(false);
      } else if (!stacked && !stackLanes && room > (unstackRoomRef.current ?? -Infinity) + 24) {
        const header = lanes.querySelector<HTMLElement>(".floor-unit")?.querySelector<HTMLElement>(".floor-unit-header")?.offsetHeight ?? 40;
        const gap = parseFloat(getComputedStyle(lanes).columnGap) || 0;
        const tallest = Math.max(1, ...laneUnits.map((unit) => unit.rows.length));
        if (photo - (header + gap) / tallest >= LANE_PHOTO_MIN + 4) setStackLanes(true);
      }
      photo = Math.floor(Math.min(LANE_PHOTO_MAX, Math.max(LANE_PHOTO_MIN, photo)));
      if (photo !== current) lanes.style.setProperty("--lane-photo-h", `${photo}px`);
    };
    fit();
    window.addEventListener("resize", fit);
    // The toolbar wraps onto more lines on narrower windows, pushing the lanes down.
    const bar = document.querySelector(".floor-bar");
    const observer = bar && typeof ResizeObserver !== "undefined" ? new ResizeObserver(fit) : null;
    if (bar) observer?.observe(bar);
    return () => {
      window.removeEventListener("resize", fit);
      observer?.disconnect();
    };
  }, [view.units, state.kind, moveError, stackLanes, laneUnits]);

  const setSaving = useCallback((variantId: string, active: boolean) => {
    setSavingVariantIds((prev) => {
      const next = new Set(prev);
      if (active) next.add(variantId);
      else next.delete(variantId);
      return next;
    });
  }, []);

  /** Applies a SKU change to the floor, only if it's still showing the store the change was made in. */
  const patchFloor = useCallback((requestShop: string, change: Parameters<typeof applyFloorLocationChange>[1]) => {
    setState((current) => (current.kind !== "ready" || current.inventory.shop !== requestShop
      ? current
      : { ...current, inventory: { ...current.inventory, items: applyFloorLocationChange(current.inventory.items, change) } }));
  }, []);

  /** Records a change Shopify confirmed (so a scan already running keeps it) and shows it. */
  const confirmChange = useCallback((requestShop: string, change: Parameters<typeof applyFloorLocationChange>[1]) => {
    const confirmed = confirmedRef.current;
    confirmed.seq += 1;
    confirmed.changes.push({ seq: confirmed.seq, shop: requestShop, change });
    patchFloor(requestShop, change);
  }, [patchFloor]);

  /** Moves a product to another shelf in Shopify; resolves whether Shopify saved it. */
  const moveItemToShelf = useCallback(async (
    item: FrontItem,
    targetCode: string,
    allowUndo = true,
  ): Promise<boolean> => {
    if (!shop) return false;
    const requestShop = shop;
    const normalizedTarget = parseFrontLocation(targetCode)?.code;
    if (!normalizedTarget || normalizedTarget === item.locationCode) return false;

    const previousSku = item.sku;
    const previousLocation = item.locationCode;
    const optimisticSku = rewriteSkuForFrontLocation(previousSku, normalizedTarget);

    setMoveError(null);
    setSaving(item.variantId, true);
    patchFloor(requestShop, { variantId: item.variantId, sku: optimisticSku, locationCode: normalizedTarget });

    try {
      const updated = await setShopifyFrontLocation(
        { productId: item.id, variantId: item.variantId, locationCode: normalizedTarget },
        requestShop,
      );
      confirmChange(requestShop, { variantId: updated.variantId, sku: updated.sku, locationCode: updated.locationCode });
      if (shopRef.current !== requestShop) return true;
      showToast({
        message: `Moved to ${updated.locationCode}`,
        sku: updated.sku,
        undo: allowUndo
          ? {
              productId: item.id,
              variantId: item.variantId,
              previousLocationCode: previousLocation,
              previousSku,
            }
          : undefined,
      });
      return true;
    } catch (cause: unknown) {
      patchFloor(requestShop, { variantId: item.variantId, sku: previousSku, locationCode: previousLocation });
      if (shopRef.current === requestShop) setMoveError(cause instanceof Error ? cause.message : "Could not update SKU in Shopify.");
      return false;
    } finally {
      setSaving(item.variantId, false);
    }
  }, [shop, setSaving, showToast, patchFloor, confirmChange]);

  const handlePlaceFromInventory = useCallback(async (input: {
    product: ShopifySearchProduct;
    variantId: string;
    currentSku: string;
    targetCode: string;
  }) => {
    if (!shop) return;
    const requestShop = shop;
    const updated = await setShopifyFrontLocation(
      { productId: input.product.id, variantId: input.variantId, locationCode: input.targetCode },
      requestShop,
    );
    const addedItem: FrontItem = {
      id: input.product.id,
      variantId: updated.variantId,
      title: input.product.title,
      status: input.product.status,
      totalInventory: input.product.totalInventory,
      url: input.product.url,
      imageUrl: input.product.imageUrl,
      price: input.product.price,
      currencyCode: input.product.currencyCode,
      condition: input.product.condition,
      sku: updated.sku,
      locationCode: updated.locationCode,
      updatedAt: new Date().toISOString(),
    };
    confirmChange(requestShop, { variantId: updated.variantId, sku: updated.sku, locationCode: updated.locationCode, addedItem });
    if (shopRef.current !== requestShop) return;
    setMoveError(null);
    showToast({
      message: `Placed on ${updated.locationCode}`,
      sku: updated.sku,
    });
  }, [shop, showToast, confirmChange]);

  // Item drag-and-drop across shelves
  /** A shelf's items in their current visual order (all of them, ignoring filters). */
  const shelfOrder = useCallback((code: string, exceptVariantId?: string) => {
    const row = allUnits.flatMap((unit) => unit.rows).find((entry) => entry.code === code);
    return orderShelfItems(row?.items ?? [], layout.shelves[code])
      .map((item) => item.variantId)
      .filter((id) => id !== exceptVariantId);
  }, [allUnits, layout.shelves]);

  /** The variant ids shown on a shelf right now (a search can hide some). */
  const shownOnShelf = useCallback((code: string) => new Set(
    [...visibleUnits.values()].flatMap((unit) => unit.rows).find((row) => row.code === code)?.items.map((item) => item.variantId) ?? [],
  ), [visibleUnits]);

  /**
   * Lands a dragged product on `code` before the `index`-th of the shelf's
   * other shown cards. The position is visual only (saved in this browser,
   * never sent to Shopify); a different shelf also moves it there, rewriting
   * its SKU (with Undo).
   */
  const placeItem = useCallback((item: FrontItem, code: string, index: number) => {
    const shown = shownOnShelf(code);
    shown.add(item.variantId);
    const others = shelfOrder(code, item.variantId);
    const next = moveInOrder([...others, item.variantId], item.variantId, index, (id) => shown.has(id));
    const before = item.locationCode === code ? shelfOrder(code) : null;
    const savedBefore = layout.shelves[code] ?? null;
    // Nothing is saved when the order doesn't change (or the shelf has nothing else on it).
    const reordered = others.length > 0 && next.join() !== before?.join();
    if (reordered) saveShelf(code, next);
    if (item.locationCode !== code) {
      // Shopify refused the move: the card goes home, and so does the shelf's saved order.
      void moveItemToShelf(item, code).then((saved) => { if (!saved && reordered) saveShelf(code, savedBefore); });
    }
  }, [layout.shelves, moveItemToShelf, saveShelf, shelfOrder, shownOnShelf]);
  const placeItemRef = useRef(placeItem);
  placeItemRef.current = placeItem;

  // Product drag: press a card and move. A copy of the card follows the
  // pointer while the card itself holds its slot, invisible. Cards glide aside
  // to open a gap where it will land (it takes a neighbour's slot once it
  // covers half of it):
  // within its own shelf that reorders it (visual only); on another shelf the
  // source closes up, the target opens a gap, and dropping moves it there
  // (rewriting its SKU). The lanes auto-scroll near their edges. On release it
  // glides into the gap; Escape, or letting go outside the floor, glides it home.
  const handleItemPointerDown = useCallback((item: FrontItem, event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !event.isPrimary || gestureRef.current) return;
    if ((event.target as Element).closest("a, button, input, select, textarea")) return;
    const card = event.currentTarget;
    const lanes = lanesRef.current;
    const root = card.closest<HTMLElement>(".floor-root");
    if (!lanes || !root) return;

    const source = item.locationCode;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    let x = startX;
    let y = startY;
    let started = false;
    let frame = 0;
    let ghost: HTMLElement | null = null;
    let home: DOMRect | null = null;
    let step = 0;
    let target: { code: string; index: number } | null = null;
    const shifted = new Set<HTMLElement>();
    /** Another shelf, when the store hasn't granted write access: nothing opens there and dropping cancels. */
    const blocked = (spot: { code: string } | null) => spot !== null && spot.code !== source && !canWriteRef.current;
    /** The blocked shelf under the pointer; its notice sits on the side away from the dragged card. */
    let blockedShelf: HTMLElement | null = null;
    const markBlocked = (shelf: HTMLElement | null) => {
      if (blockedShelf && blockedShelf !== shelf) delete blockedShelf.dataset.blockedSide;
      blockedShelf = shelf;
      (ghost as HTMLElement).classList.toggle("is-blocked", shelf !== null);
      if (!shelf) return;
      const box = shelf.getBoundingClientRect();
      const side = x < box.left + box.width / 2 ? "end" : "start";
      if (shelf.dataset.blockedSide !== side) shelf.dataset.blockedSide = side;
    };

    const shelfOf = (code: string) => lanes.querySelector<HTMLElement>(`.floor-tier[data-shelf="${code}"]`);
    const othersIn = (shelf: HTMLElement) => Array.from(shelf.querySelectorAll<HTMLElement>(".floor-item[data-variant]")).filter((el) => el !== card);
    const locate = (): { code: string; index: number } | null => {
      const shelf = document.elementFromPoint(x, y)?.closest<HTMLElement>(".floor-tier[data-shelf]");
      if (!shelf || !lanes.contains(shelf)) {
        // Between lanes (or over a header) keep the last spot; outside the floor, nowhere.
        const box = lanes.getBoundingClientRect();
        return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom ? target : null;
      }
      // Cards sit on a fixed pitch (card width + gap), so the slot under the
      // dragged card is its left edge over the pitch, rounded: it swaps with a
      // neighbour once it covers half of it, like reordering icons on a phone.
      const others = othersIn(shelf);
      const strip = shelf.querySelector<HTMLElement>(".floor-tier-strip");
      if (!strip) return { code: shelf.dataset.shelf as string, index: 0 };
      const left = (home as DOMRect).left + (x - startX) - strip.getBoundingClientRect().left;
      return { code: shelf.dataset.shelf as string, index: Math.max(0, Math.min(others.length, Math.round(left / step))) };
    };
    /** Slides cards aside (by one card + gap) to open the gap at `next` and close it at home. */
    const arrange = (next: { code: string; index: number } | null) => {
      const plan = new Map<HTMLElement, number>();
      const sourceShelf = shelfOf(source);
      if (sourceShelf) {
        const origin = Array.from(sourceShelf.querySelectorAll<HTMLElement>(".floor-item[data-variant]")).indexOf(card);
        othersIn(sourceShelf).forEach((el, j) => {
          const from = j < origin ? j : j + 1;
          const to = !next ? from : next.code === source ? (j < next.index ? j : j + 1) : j;
          if (to !== from) plan.set(el, to - from);
        });
      }
      if (next && next.code !== source) {
        const shelf = shelfOf(next.code);
        if (shelf) othersIn(shelf).forEach((el, j) => { if (j >= next.index) plan.set(el, 1); });
      }
      for (const el of shifted) {
        if (plan.has(el)) continue;
        el.style.transform = "";
        shifted.delete(el);
      }
      for (const [el, delta] of plan) {
        el.style.transform = `translate3d(${delta * step}px, 0, 0)`;
        shifted.add(el);
      }
    };
    const tick = () => {
      const box = lanes.getBoundingClientRect();
      const scroll = x < box.left + AUTOSCROLL_EDGE
        ? -Math.ceil((box.left + AUTOSCROLL_EDGE - x) / 4)
        : x > box.right - AUTOSCROLL_EDGE ? Math.ceil((x - (box.right - AUTOSCROLL_EDGE)) / 4) : 0;
      if (scroll) lanes.scrollLeft += scroll;
      (ghost as HTMLElement).style.transform = `translate3d(${x - startX}px, ${y - startY}px, 0) rotate(1.2deg) scale(1.04)`;
      const next = locate();
      if (next?.code !== target?.code || next?.index !== target?.index) {
        target = next;
        const isBlocked = blocked(next);
        // A blocked shelf stays closed; the source keeps the card's slot open, ready for it to glide home.
        arrange(isBlocked ? null : next);
        const moveTo = next && next.code !== source && !isBlocked ? next.code : null;
        const blockedAt = isBlocked && next ? next.code : null;
        setDropTargetCode((current) => (current === moveTo ? current : moveTo));
        setBlockedTargetCode((current) => (current === blockedAt ? current : blockedAt));
      }
      markBlocked(blocked(target) && target ? shelfOf(target.code) : null);
      frame = requestAnimationFrame(tick);
    };
    const begin = () => {
      const sourceShelf = shelfOf(source);
      if (!sourceShelf) return;
      started = true;
      home = card.getBoundingClientRect();
      step = card.offsetWidth + (parseFloat(getComputedStyle(card.parentElement as HTMLElement).columnGap) || 8);
      target = { code: source, index: Array.from(sourceShelf.querySelectorAll(".floor-item[data-variant]")).indexOf(card) };
      ghost = card.cloneNode(true) as HTMLElement;
      ghost.classList.add("floor-item-ghost");
      ghost.removeAttribute("data-variant");
      ghost.setAttribute("aria-hidden", "true");
      ghost.style.setProperty("--lane-photo-h", getComputedStyle(lanes).getPropertyValue("--lane-photo-h"));
      Object.assign(ghost.style, { left: `${home.left}px`, top: `${home.top}px`, width: `${home.width}px`, height: `${home.height}px` });
      root.appendChild(ghost);
      try { card.setPointerCapture(pointerId); } catch { /* pointer already gone */ }
      flushSync(() => setDraggingVariantId(item.variantId));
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
      if (!started || !ghost) return;
      try { card.releasePointerCapture(pointerId); } catch { /* already released */ }
      const from = ghost.getBoundingClientRect();
      // While the floor reloads, a drop can't be placed or checked: it glides home.
      const ready = readyRef.current;
      const refused = commit && ready && blocked(target);
      markBlocked(null);
      const drop = commit && ready && !refused ? target : null;
      // Commit first (cards stop animating as the drag class goes), then drop
      // the slide transforms: the new layout already matches where they slid.
      flushSync(() => {
        setDraggingVariantId(null);
        setDropTargetCode(null);
        setBlockedTargetCode(null);
        if (drop) placeItemRef.current(item, drop.code, drop.index);
      });
      if (refused) showToastRef.current({ message: "Write access required to move items between shelves", reconnect: true });
      for (const el of shifted) el.style.transform = "";
      shifted.clear();
      ghost.remove();
      const placed = lanes.querySelector<HTMLElement>(`.floor-item[data-variant="${CSS.escape(item.variantId)}"]`);
      if (placed && typeof placed.animate === "function" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const now = placed.getBoundingClientRect();
        placed.animate(
          [{ transform: `translate3d(${from.left - now.left}px, ${from.top - now.top}px, 0) scale(1.04)` }, { transform: "none" }],
          { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      }
    };
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      // Drop where the pointer is let go, not where the last frame saw it:
      // a quick release outside the floor cancels.
      x = upEvent.clientX;
      y = upEvent.clientY;
      if (started) target = locate();
      finish(true);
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
  }, []);

  // Lane move: press anywhere on a fixture's header and drag, like rearranging
  // apps on a phone. The fixture lifts and follows the pointer, leaving an
  // outlined slot; once it covers the middle of another fixture they trade
  // places and every fixture glides to its new spot (short ones re-stack
  // around the new order). The lanes auto-scroll near their edges. Saved once
  // on release (the grid view's reading order follows); Escape puts it all back.
  const handleLanePointerDown = useCallback((unitId: string, event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !event.isPrimary || gestureRef.current) return;
    if ((event.target as Element).closest("a, input, select, textarea")) return;
    const header = event.currentTarget;
    const lanes = lanesRef.current;
    if (!lanes || !header.closest(".floor-unit")) return;

    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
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
      original = latest.current.laneOrder;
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
        if (commit && changed) saveLayout(order);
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
  }, [saveLayout]);

  /** Keyboard lane move: left/up one place earlier, right/down one place later. */
  const handleMoveLane = useCallback((unitId: string, direction: FixtureNudge) => {
    if (gestureRef.current) return;
    const { laneOrder: current, visibleUnits: visible } = latest.current;
    const order = current.filter((id) => visible.has(id));
    const index = order.indexOf(unitId);
    const to = index + (direction === "left" || direction === "up" ? -1 : 1);
    if (index < 0 || to < 0 || to >= order.length) return;
    flushSync(() => saveLayout(moveInOrder(current, unitId, to, (id) => visible.has(id))));
    const lane = lanesRef.current?.querySelector<HTMLElement>(`.floor-unit[data-unit="${unitId}"]`);
    lane?.querySelector<HTMLElement>(".floor-unit-move")?.focus({ preventScroll: true });
    lane?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }, [saveLayout]);

  // A gesture still running when the page unmounts is dropped, not saved.
  useEffect(() => () => gestureRef.current?.(false), []);

  const handleUndo = useCallback(() => {
    if (!toast?.undo) return;
    const target = items.find((entry) => entry.variantId === toast.undo?.variantId);
    const prevCode = toast.undo.previousLocationCode;
    setToast(null);
    if (!target) return;
    void moveItemToShelf(target, prevCode, false);
  }, [toast, items, moveItemToShelf]);

  const connected = stores.loaded && stores.connection !== null;
  const ready = state.kind === "ready";
  const needsWritePermission = moveError !== null && /write_products|write access|reconnect/i.test(moveError);

  return (
    <div className={`floor-root${draggingVariantId ? " is-dragging-active" : ""}${reorderingId ? " is-reordering-active" : ""}`}>
      <header className="floor-bar">
        <div className="floor-bar-left">
          <img alt="" className="floor-brand-icon" src={brand.iconUrl} />
          <div className="floor-bar-title">
            <h1>Retail</h1>
            {shop && (
              <span className="floor-bar-sub">
                {shopifyShopLabel(shop)}
                {ready && ` · ${new Date(state.loadedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`}
              </span>
            )}
          </div>
        </div>

        {connected && (
          <div className="floor-bar-center">
            <label className="floor-search">
              <Search aria-hidden="true" size={15} />
              <span className="floor-visually-hidden">Filter Retail</span>
              <input
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search title, SKU, or shelf (S1R1, D1)…"
                spellCheck={false}
                type="search"
                value={query}
              />
              {query && (
                <button aria-label="Clear filter" onClick={() => setQuery("")} type="button">
                  <X aria-hidden="true" size={14} />
                </button>
              )}
            </label>

            <div aria-label="Fixture filter" className="floor-pills" role="group">
              <button aria-pressed={fixture === "all"} onClick={() => setFixture("all")} type="button">
                All <span>{items.length}</span>
              </button>
              {FIXTURE_TYPES.map((type) => (
                <button aria-pressed={fixture === type} key={type} onClick={() => setFixture(type)} type="button">
                  {type} <span>{typeCounts[type] ?? 0}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {connected && (
          <div className="floor-bar-right">
            <div className="floor-value-chip" aria-busy={!ready}>
              <span className="floor-value-label">Retail value</span>
              <strong className="floor-value-amount">
                {ready ? formatMoney(value.amount.toFixed(2), value.currencyCode) : "—"}
              </strong>
            </div>

            <button
              className="floor-btn is-primary"
              disabled={!ready}
              onClick={() => setDrawerShelf(shelfCodes[0] ?? "S1R1")}
              type="button"
            >
              <PackagePlus aria-hidden="true" size={15} /> Add item
            </button>

            <a
              aria-label="Location settings"
              className="floor-icon-btn"
              href="/options.html#front-of-house"
              rel="noreferrer"
              target="_blank"
              title="Location settings: add, label, or remove locations"
            >
              <Settings2 aria-hidden="true" size={15} />
            </a>

            {isCustomized && (
              <button
                aria-label="Reset layout"
                className="floor-icon-btn"
                onClick={resetLayout}
                title="Reset layout: location order and product order on shelves"
                type="button"
              >
                <RotateCcw aria-hidden="true" size={15} />
              </button>
            )}

            {stores.connection && stores.connection.shops.length > 1 && (
              <label className="floor-store">
                <Store aria-hidden="true" size={14} />
                <span className="floor-visually-hidden">Shopify store</span>
                <select onChange={(event) => void stores.select(event.target.value)} value={stores.connection.shop}>
                  {stores.connection.shops.map((entry) => (
                    <option key={entry} value={entry}>{shopifyShopLabel(entry)}</option>
                  ))}
                </select>
              </label>
            )}

            <button
              aria-label="Refresh Retail"
              className="floor-icon-btn"
              disabled={state.kind === "loading"}
              onClick={() => setRetry((count) => count + 1)}
              title="Refresh from Shopify"
              type="button"
            >
              <RefreshCw aria-hidden="true" className={state.kind === "loading" ? "is-spinning" : ""} size={15} />
            </button>
          </div>
        )}
      </header>

      <div className="floor-canvas">
        {!stores.loaded ? (
          <div className="floor-message" aria-busy="true"><span>Checking your Shopify connection…</span></div>
        ) : !connected ? (
          <div className="floor-message" role="alert">
            <Store aria-hidden="true" size={28} />
            <strong>{stores.error ? "Couldn’t check Shopify" : "Connect Shopify first"}</strong>
            <span>{stores.error ?? "Retail maps in-stock products by the location code at the end of their SKU, after a dash, like MI01-9028B-S1R1."}</span>
            <div className="floor-message-actions">
              {stores.error && (
                <button className="floor-btn" onClick={() => void stores.refresh().catch(() => undefined)} type="button">
                  <RefreshCw aria-hidden="true" size={14} /> Try again
                </button>
              )}
              <a className="floor-btn is-primary" href="/options.html#shopify-audit">
                Shopify settings <ArrowUpRight aria-hidden="true" size={14} />
              </a>
            </div>
          </div>
        ) : state.kind === "error" ? (
          <div className="floor-message" role="alert">
            <strong>Couldn’t load Retail</strong>
            <span>{state.message}</span>
            <div className="floor-message-actions">
              <button className="floor-btn" onClick={() => setRetry((count) => count + 1)} type="button">
                <RefreshCw aria-hidden="true" size={14} /> Try again
              </button>
              <a className="floor-btn" href="/options.html#shopify-audit">
                Shopify settings <ArrowUpRight aria-hidden="true" size={14} />
              </a>
            </div>
          </div>
        ) : (
          <>
            {moveError && (
              <div className="floor-banner is-error" role="alert">
                <span>{moveError}</span>
                <div className="floor-banner-actions">
                  {needsWritePermission && (
                    <a className="floor-btn is-sm is-primary" href="/options.html#shopify-audit">
                      Reconnect Shopify <ArrowUpRight aria-hidden="true" size={13} />
                    </a>
                  )}
                  <button aria-label="Dismiss error" className="floor-icon-btn" onClick={() => setMoveError(null)} type="button">
                    <X aria-hidden="true" size={15} />
                  </button>
                </div>
              </div>
            )}

            {ready && state.inventory.truncated && (
              <p className="floor-banner" role="status">
                Showing items from the {state.inventory.scannedProducts.toLocaleString()} most recently updated in-stock products.
              </p>
            )}

            {!ready ? (
              <main aria-busy="true" className="floor-lanes">
                {[0, 1, 2].map((index) => (
                  <div aria-hidden="true" className="floor-unit-skeleton" key={index}>
                    <span /><span /><span />
                  </div>
                ))}
              </main>
            ) : view.units.length === 0 ? (
              <div className="floor-message">
                <strong>No matching shelves</strong>
                <span>Try another title, SKU, or shelf code like S1 or D1R2.</span>
              </div>
            ) : (
              <>
                <main aria-label="Floor fixtures" className="floor-lanes" id="floor-lanes" onWheel={scrollLanesWithWheel} ref={lanesRef}>
                  {laneStacks.map((stack, column) => (
                    // Keyed by column, so a fixture that stays in its column keeps its DOM while others move around it.
                    <div className="floor-stack" data-stack={stack.map((unit) => unit.id).join(" ")} key={column}>
                      {stack.map((unit) => (
                        <FloorFixture
                          complete={view.complete}
                          draggingVariantId={draggingVariantId}
                          dropTargetCode={dropTargetCode}
                          blockedTargetCode={blockedTargetCode}
                          key={unit.id}
                          onAddToShelf={(code) => setDrawerShelf(code)}
                          onItemPointerDown={handleItemPointerDown}
                          onMoveFixture={handleMoveLane}
                          onReorderPointerDown={handleLanePointerDown}
                          reordering={reorderingId === unit.id}
                          savingVariantIds={savingVariantIds}
                          unit={unit}
                        />
                      ))}
                    </div>
                  ))}
                </main>
                <LaneNavigator controls="floor-lanes" lanesRef={lanesRef} watch={laneStacks} />
              </>
            )}
          </>
        )}
      </div>

      {shop && (
        <AddFromInventoryDrawer
          canWrite={canWrite}
          floorItems={items}
          initialShelf={drawerShelf ?? shelfCodes[0] ?? "S1R1"}
          onClose={() => setDrawerShelf(null)}
          onPlaceItem={handlePlaceFromInventory}
          open={drawerShelf !== null}
          shelfCodes={shelfCodes}
          shop={shop}
        />
      )}

      {toast && (
        <div className={`floor-toast${toast.reconnect ? " is-blocked" : ""}`} key={toast.id} role="status">
          <span>
            {toast.reconnect && <Lock aria-hidden="true" className="floor-toast-icon" size={14} strokeWidth={2.4} />}
            <strong>{toast.message}</strong>
            {toast.sku && <code>{toast.sku}</code>}
          </span>
          {toast.reconnect && (
            <a className="floor-toast-undo" href="/options.html#shopify-audit" rel="noreferrer" target="_blank">
              Reconnect <ArrowUpRight aria-hidden="true" size={13} />
            </a>
          )}
          {toast.undo && (
            <button className="floor-toast-undo" onClick={handleUndo} type="button">
              <Undo2 aria-hidden="true" size={14} /> Undo
            </button>
          )}
          <button aria-label="Dismiss" className="floor-toast-close" onClick={() => setToast(null)} type="button">
            <X aria-hidden="true" size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
