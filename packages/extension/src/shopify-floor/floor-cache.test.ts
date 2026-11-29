import { describe, expect, test } from "vitest";
import { FLOOR_CACHE_MAX_AGE_MS, parseCachedFloor } from "./floor-cache";

const shop = "example-store.myshopify.com";
const item = { id: "gid://shopify/Product/1", variantId: "gid://shopify/ProductVariant/1", title: "Phone", status: "ACTIVE", totalInventory: 1, url: "https://admin.shopify.com/store/example-store/products/1", imageUrl: null, price: "10.00", currencyCode: "USD", condition: null, sku: "A-S1R1", locationCode: "S1R1", updatedAt: "" };
const inventory = { shop, items: [item], truncated: false, scannedProducts: 1, canWrite: true };
const now = 1_800_000_000_000;

describe("Retail floor cache", () => {
  test("returns a recent scan for the same store", () => {
    expect(parseCachedFloor({ inventory, loadedAt: now - 1000, account: "user_a" }, shop, "user_a", now)).toEqual({ inventory, loadedAt: now - 1000, account: "user_a" });
    expect(parseCachedFloor({ inventory, loadedAt: now - 1000, account: "user_a" }, shop, "user_b", now)).toBeNull();
    expect(parseCachedFloor({ inventory, loadedAt: now - 1000 }, shop, "user_a", now)).toBeNull();
  });
  test("ignores another store's, old, or malformed scans", () => {
    expect(parseCachedFloor({ inventory, loadedAt: now, account: "user_a" }, "other.myshopify.com", "user_a", now)).toBeNull();
    expect(parseCachedFloor({ inventory, loadedAt: now - FLOOR_CACHE_MAX_AGE_MS - 1, account: "user_a" }, shop, "user_a", now)).toBeNull();
    expect(parseCachedFloor({ inventory: { ...inventory, items: [{ ...item, sku: 5 }] }, loadedAt: now, account: "user_a" }, shop, "user_a", now)).toBeNull();
    expect(parseCachedFloor({ inventory: { ...inventory, items: "x" }, loadedAt: now, account: "user_a" }, shop, "user_a", now)).toBeNull();
    expect(parseCachedFloor(null, shop, "user_a", now)).toBeNull();
    expect(parseCachedFloor({ inventory, account: "user_a" }, shop, "user_a", now)).toBeNull();
  });
});
