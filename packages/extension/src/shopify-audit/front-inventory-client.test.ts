import { afterEach, expect, test, vi } from "vitest";
import { listShopifyFrontInventory, setShopifyFrontLocation } from "./client";

const shop = "sample.myshopify.com";
const item = {
  id: "gid://shopify/Product/1", variantId: "gid://shopify/ProductVariant/10", title: "iPhone 13", status: "ACTIVE", totalInventory: 1,
  url: "https://admin.shopify.com/store/sample/products/1", imageUrl: "https://cdn.shopify.com/1.jpg", price: "499.00", currencyCode: "USD",
  condition: "Used - Good", sku: "IP13-S1R1", locationCode: "S1R1", updatedAt: "2026-11-20T10:00:00Z",
};
function respond(value: unknown) {
  const sendMessage = vi.fn(async () => ({ success: true, value }));
  vi.stubGlobal("chrome", { runtime: { sendMessage } });
  return sendMessage;
}
afterEach(() => vi.unstubAllGlobals());

test("asks the background for the named store's floor and returns validated items", async () => {
  const sendMessage = respond({ shop, items: [item], truncated: true, scannedProducts: 5000, canWrite: true });
  expect(await listShopifyFrontInventory(shop)).toEqual({ shop, items: [item], truncated: true, scannedProducts: 5000, canWrite: true });
  expect(sendMessage).toHaveBeenCalledWith({ action: "shopifyAuditFrontInventory", shop });
  respond({ shop, items: [], truncated: false, scannedProducts: 0, canWrite: false });
  expect(await listShopifyFrontInventory()).toMatchObject({ items: [], canWrite: false });
});

test("passes write access through, defaulting to writable only when an older server leaves it out", async () => {
  respond({ shop, items: [], truncated: false, scannedProducts: 0 });
  expect((await listShopifyFrontInventory()).canWrite).toBe(true);
  for (const canWrite of ["false", 0, null]) {
    respond({ shop, items: [], truncated: false, scannedProducts: 0, canWrite });
    await expect(listShopifyFrontInventory()).rejects.toThrow("invalid floor inventory");
  }
});

test("rejects other stores, bad links, and locations that don't match the SKU", async () => {
  respond({ shop: "other.myshopify.com", items: [], truncated: false, scannedProducts: 0 });
  await expect(listShopifyFrontInventory(shop)).rejects.toThrow("invalid floor inventory");
  for (const bad of [
    { ...item, url: "https://evil.test/products/1" },
    { ...item, locationCode: "D1R1" },
    { ...item, imageUrl: "http://cdn.shopify.com/1.jpg" },
    { ...item, price: "free" },
    { ...item, id: "gid://shopify/Collection/1" },
  ]) {
    respond({ shop, items: [bad], truncated: false, scannedProducts: 1 });
    await expect(listShopifyFrontInventory(shop)).rejects.toThrow("invalid floor item");
  }
  vi.stubGlobal("chrome", { runtime: { sendMessage: async () => ({ success: false, error: "Connect your Shopify store first." }) } });
  await expect(listShopifyFrontInventory()).rejects.toThrow("Connect your Shopify store first.");
});

test("updates a variant's shelf location and validates the returned SKU", async () => {
  const sendMessage = respond({
    shop,
    productId: item.id,
    variantId: item.variantId,
    sku: "IP13-D1R2",
    locationCode: "D1R2",
  });
  expect(await setShopifyFrontLocation({ productId: item.id, variantId: item.variantId, locationCode: "D1R2" }, shop))
    .toEqual({ shop, productId: item.id, variantId: item.variantId, sku: "IP13-D1R2", locationCode: "D1R2" });
  expect(sendMessage).toHaveBeenCalledWith({
    action: "shopifyAuditSetFrontLocation",
    productId: item.id,
    variantId: item.variantId,
    locationCode: "D1R2",
    shop,
  });
});
