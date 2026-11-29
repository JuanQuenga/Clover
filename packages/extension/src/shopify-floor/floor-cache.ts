import { readActiveAccount } from "../cloud-scanner/active-account";
import type { FrontInventory } from "../domain/front-of-store";
import { SHOPIFY_ACTIVE_SHOP_KEY } from "../domain/shopify-audit";

/**
 * The last Retail scan per store, saved in chrome.storage.local so the page
 * opens with it at once while a fresh scan runs. Each scan belongs to the
 * account that loaded it (hidden products differ per account), so another
 * account, or no account, on the same Chrome profile never sees it.
 */
const CACHE_PREFIX = "retailFloorCache:v1:";
/** The store Retail last showed, for stores that never set an active shop. */
const LAST_SHOP_KEY = "retailFloorCache:v1:lastShop";
/** Older scans are too stale to show, even briefly. */
export const FLOOR_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type CachedFloor = { inventory: FrontInventory; loadedAt: number; account: string };

export function floorCacheKey(shop: string): string {
  return `${CACHE_PREFIX}${shop}`;
}

/** A saved scan for `shop` loaded by `account`, or null when it's missing, malformed, another account's, or too old. */
export function parseCachedFloor(value: unknown, shop: string, account: string, now = Date.now()): CachedFloor | null {
  if (!value || typeof value !== "object") return null;
  const { inventory, loadedAt, account: owner } = value as Partial<CachedFloor>;
  if (owner !== account) return null;
  if (typeof loadedAt !== "number" || !Number.isFinite(loadedAt) || now - loadedAt > FLOOR_CACHE_MAX_AGE_MS || loadedAt > now + 60_000) return null;
  if (!inventory || typeof inventory !== "object" || inventory.shop !== shop || !Array.isArray(inventory.items)
    || typeof inventory.truncated !== "boolean" || typeof inventory.scannedProducts !== "number" || typeof inventory.canWrite !== "boolean") return null;
  const itemsOk = inventory.items.every((item: unknown) => {
    const record = item && typeof item === "object" ? item as Record<string, unknown> : null;
    return record !== null && typeof record.id === "string" && typeof record.variantId === "string" && typeof record.title === "string"
      && typeof record.sku === "string" && typeof record.locationCode === "string" && typeof record.totalInventory === "number";
  });
  return itemsOk ? { inventory, loadedAt, account } : null;
}

export async function readFloorCache(shop: string): Promise<CachedFloor | null> {
  try {
    const account = await readActiveAccount(chrome.storage.local);
    if (!account) return null;
    const key = floorCacheKey(shop);
    const stored = await chrome.storage.local.get(key);
    const cached = parseCachedFloor(stored?.[key], shop, account);
    // Another account's or a stale scan is no use to anyone here.
    if (!cached && stored?.[key] !== undefined) await chrome.storage.local.remove(key);
    return cached;
  } catch {
    return null;
  }
}

export async function writeFloorCache(cached: Omit<CachedFloor, "account">): Promise<void> {
  try {
    const account = await readActiveAccount(chrome.storage.local);
    if (!account) return;
    const shop = cached.inventory.shop;
    // One store's scan is kept (a large one is about 1 MB), so switching stores drops the previous one.
    const previous = (await chrome.storage.local.get(LAST_SHOP_KEY))?.[LAST_SHOP_KEY];
    if (typeof previous === "string" && previous !== shop) await chrome.storage.local.remove(floorCacheKey(previous));
    await chrome.storage.local.set({ [floorCacheKey(shop)]: { ...cached, account }, [LAST_SHOP_KEY]: shop });
  } catch {
    // Storage full or unavailable: the page still works, just without the head start.
  }
}

/** The store to show before the connection check answers: the active store, else the one Retail last showed. */
export async function readStartShop(): Promise<string | null> {
  try {
    const stored = await chrome.storage.local.get([SHOPIFY_ACTIVE_SHOP_KEY, LAST_SHOP_KEY]);
    const shop = stored?.[SHOPIFY_ACTIVE_SHOP_KEY] ?? stored?.[LAST_SHOP_KEY];
    return typeof shop === "string" && shop ? shop : null;
  } catch {
    return null;
  }
}
