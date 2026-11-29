import { useCallback, useEffect, useRef, useState } from "react";
import {
  EMPTY_FLOOR_LAYOUT,
  isFloorLayoutCustomized,
  parseFloorLayoutState,
  SHOPIFY_FLOOR_LAYOUT_KEY,
  type FloorLayout,
} from "../domain/front-of-store";

type Layouts = Record<string, FloorLayout>;

/**
 * Per-store visual layout (lane order and each shelf's item order), saved in
 * chrome.storage.local and synced per store by the background (pref-sync-controller).
 * Never touches Shopify. Callers save finished gestures
 * only (a drop, a key press), so storage is never written mid-drag.
 */
export function useFloorLayout(shop: string | null) {
  const [layouts, setLayouts] = useState<Layouts>({});
  const layoutsRef = useRef<Layouts>(layouts);
  const lastWrittenRef = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    chrome.storage?.local?.get(SHOPIFY_FLOOR_LAYOUT_KEY)
      .then((stored) => {
        if (!active) return;
        layoutsRef.current = parseFloorLayoutState(stored[SHOPIFY_FLOOR_LAYOUT_KEY]);
        setLayouts(layoutsRef.current);
      })
      .catch(() => undefined);

    const onChanged = (changes: Record<string, { newValue?: unknown }>, area: string) => {
      if (area !== "local" || !changes || !(SHOPIFY_FLOOR_LAYOUT_KEY in changes)) return;
      const raw = changes[SHOPIFY_FLOOR_LAYOUT_KEY].newValue;
      // Our own write echoing back: state already has it, so skip the extra render.
      if (lastWrittenRef.current !== null && JSON.stringify(raw ?? {}) === lastWrittenRef.current) return;
      layoutsRef.current = parseFloorLayoutState(raw);
      setLayouts(layoutsRef.current);
    };
    chrome.storage?.onChanged?.addListener(onChanged);
    return () => {
      active = false;
      chrome.storage?.onChanged?.removeListener(onChanged);
    };
  }, []);

  const layout = (shop && layouts[shop]) || EMPTY_FLOOR_LAYOUT;
  const isCustomized = isFloorLayoutCustomized(layout);

  const write = useCallback((next: Layouts) => {
    layoutsRef.current = next;
    lastWrittenRef.current = JSON.stringify(next);
    setLayouts(next);
    void chrome.storage?.local?.set({ [SHOPIFY_FLOOR_LAYOUT_KEY]: next }).catch(() => undefined);
  }, []);

  /** Saves the store's lane order; a no-op when nothing changed. */
  const save = useCallback((order: readonly string[]) => {
    if (!shop) return;
    const current = layoutsRef.current[shop] ?? EMPTY_FLOOR_LAYOUT;
    if (current.order.join() === order.join()) return;
    write({ ...layoutsRef.current, [shop]: { ...current, order: [...order] } });
  }, [shop, write]);

  /**
   * Saves the left-to-right item order (variant ids) of one shelf, or clears it
   * with `null`; a no-op when nothing changed.
   */
  const saveShelf = useCallback((code: string, variantIds: readonly string[] | null) => {
    if (!shop) return;
    const current = layoutsRef.current[shop] ?? EMPTY_FLOOR_LAYOUT;
    if (variantIds === null) {
      if (!(code in current.shelves)) return;
      const shelves = { ...current.shelves };
      delete shelves[code];
      write({ ...layoutsRef.current, [shop]: { ...current, shelves } });
      return;
    }
    if ((current.shelves[code] ?? []).join() === variantIds.join()) return;
    write({ ...layoutsRef.current, [shop]: { ...current, shelves: { ...current.shelves, [code]: [...variantIds] } } });
  }, [shop, write]);

  const reset = useCallback(() => {
    if (!shop || !(shop in layoutsRef.current)) return;
    const next = { ...layoutsRef.current };
    delete next[shop];
    write(next);
  }, [shop, write]);

  return { layout, isCustomized, save, saveShelf, reset };
}
