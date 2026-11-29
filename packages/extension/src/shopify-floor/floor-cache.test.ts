import { describe, expect, test } from "vitest";
import { FLOOR_CACHE_MAX_AGE_MS, parseCachedFloor } from "./floor-cache";

const shop = "example-store.myshopify.com";
const item = { id: "gid://shopify/Product/1", variantId: "gid://shopify/ProductVariant/1", title: "Phone", status: "ACTIVE", totalInventory: 1, url: "https://admin.shopify.com/store/example-store/products/1", imageUrl: null, price: "10.00", currencyCode: "USD", condition: null, sku: "A-S1R1", locationCode: "S1R1", updatedAt: "" };
const inventory = { shop, items: [item], truncated: false, scannedProducts: 1, canWrite: true };
const now = 1_800_000_000_000;

describe("Retail floor cache", () => {
  test("returns a recent scan for the same store", () => {
    expect(parseCachedFloor({ inventory, loadedAt: now - 1000 }, shop, now)).toEqual({ inventory, loadedAt: now - 1000 });
  });
  test("ignores another store's, old, or malformed scans", () => {
    expect(parseCachedFloor({ inventory, loadedAt: now }, "other.myshopify.com", now)).toBeNull();
    expect(parseCachedFloor({ inventory, loadedAt: now - FLOOR_CACHE_MAX_AGE_MS - 1 }, shop, now)).toBeNull();
    expect(parseCachedFloor({ inventory: { ...inventory, items: [{ ...item, sku: 5 }] }, loadedAt: now }, shop, now)).toBeNull();
    expect(parseCachedFloor({ inventory: { ...inventory, items: "x" }, loadedAt: now }, shop, now)).toBeNull();
    expect(parseCachedFloor(null, shop, now)).toBeNull();
    expect(parseCachedFloor({ inventory }, shop, now)).toBeNull();
  });
});
