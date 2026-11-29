import { useCallback, useEffect, useRef, useState } from "react";
import { requestPrefSync } from "../pref-sync/request";
import {
  normalizeFloorLocations,
  parseFloorLocationsState,
  SHOPIFY_FLOOR_LOCATIONS_KEY,
  type FloorLocation,
} from "../domain/front-of-store";

type Stored = Record<string, FloorLocation[]>;

/**
 * Per-store Front of House locations from Settings, saved in
 * chrome.storage.local. `locations` is null while the store has none saved
 * (the floor then uses its starter units). Changes made on the settings page
 * reach an open floor page through storage events.
 */
export function useFloorLocations(shop: string | null) {
  const [stored, setStored] = useState<Stored>({});
  const [loaded, setLoaded] = useState(false);
  const storedRef = useRef<Stored>(stored);

  // The store's locations and layout are shared through the account: fetch the latest on open and on return to the tab.
  useEffect(() => {
    if (!shop) return;
    requestPrefSync(shop);
    const onVisible = () => { if (document.visibilityState === "visible") requestPrefSync(shop); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [shop]);

  useEffect(() => {
    let active = true;
    chrome.storage?.local?.get(SHOPIFY_FLOOR_LOCATIONS_KEY)
      .then((value) => {
        if (!active) return;
        storedRef.current = parseFloorLocationsState(value?.[SHOPIFY_FLOOR_LOCATIONS_KEY]);
        setStored(storedRef.current);
      })
      .catch(() => undefined)
      .finally(() => { if (active) setLoaded(true); });

    const onChanged = (changes: Record<string, { newValue?: unknown }>, area: string) => {
      if (area !== "local" || !changes || !(SHOPIFY_FLOOR_LOCATIONS_KEY in changes)) return;
      storedRef.current = parseFloorLocationsState(changes[SHOPIFY_FLOOR_LOCATIONS_KEY].newValue);
      setStored(storedRef.current);
    };
    chrome.storage?.onChanged?.addListener(onChanged);
    return () => {
      active = false;
      chrome.storage?.onChanged?.removeListener(onChanged);
    };
  }, []);

  const write = useCallback((next: Stored) => {
    storedRef.current = next;
    setStored(next);
    void chrome.storage?.local?.set({ [SHOPIFY_FLOOR_LOCATIONS_KEY]: next }).catch(() => undefined);
  }, []);

  const save = useCallback((locations: readonly FloorLocation[]) => {
    if (!shop) return;
    write({ ...storedRef.current, [shop]: normalizeFloorLocations(locations) ?? [] });
  }, [shop, write]);

  /** Back to the starter units. */
  const reset = useCallback(() => {
    if (!shop || !(shop in storedRef.current)) return;
    const next = { ...storedRef.current };
    delete next[shop];
    write(next);
  }, [shop, write]);

  return { locations: (shop && stored[shop]) || null, loaded, save, reset };
}
