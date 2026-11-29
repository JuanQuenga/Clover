import { normalizeShopifyShopInput, validShopifyAdminProductUrl, MAX_COMPARE_PRODUCTS, MAX_FRONT_ITEMS, SHOPIFY_ACTIVE_SHOP_KEY, type ShopifyAuditDays, type ShopifyAuditResult, type ShopifyProductDetails } from "../domain/shopify-audit";
import { parseFrontLocation, type FrontInventory, type FrontItem } from "../domain/front-of-store";

export type { ShopifyProductDetails, FrontInventory, FrontItem };

export type ShopifySearchProduct = {
  id: string;
  title: string;
  status: string;
  totalInventory: number;
  url: string;
  imageUrl: string | null;
  price: string | null;
  currencyCode: string | null;
  condition: string | null;
  sku: string | null;
};

export type ShopifySearchResult = { shop: string; products: ShopifySearchProduct[] };

async function send(action: string, extra: Record<string, unknown> = {}): Promise<unknown> {
  const response: unknown = await chrome.runtime.sendMessage({ action, ...extra });
  if (!response || typeof response !== "object") throw new Error("Shopify audit did not respond.");
  const result = response as { success?: unknown; value?: unknown; error?: unknown };
  if (result.success !== true) throw new Error(typeof result.error === "string" ? result.error : "Shopify audit failed.");
  return result.value;
}

/** Without a shop, the background uses the active store. */
const forShop = (shop: string | undefined) => (shop ? { shop } : {});

/** `shop` is the active store; `shops` is every store connected to the account. */
export type ShopifyConnection = { shop: string; shops: string[] };

export async function getShopifyAuditConnection(): Promise<ShopifyConnection | null> {
  const value = await send("shopifyAuditStatus");
  if (value === null) return null;
  if (!value || typeof value !== "object") throw new Error("Shopify connection status was invalid.");
  const { shop, shops } = value as { shop?: unknown; shops?: unknown };
  const valid = (item: unknown): item is string => typeof item === "string" && normalizeShopifyShopInput(item) === item;
  if (!valid(shop) || !Array.isArray(shops) || !shops.every(valid) || !shops.includes(shop)) throw new Error("Shopify connection status was invalid.");
  return { shop, shops };
}

/** Picks which connected store search, audits, and hidden products use on this computer. */
export async function setActiveShopifyStore(shop: string): Promise<void> {
  await chrome.storage.local.set({ [SHOPIFY_ACTIVE_SHOP_KEY]: shop });
}

export async function connectShopifyAudit(shop: string): Promise<void> {
  await send("shopifyAuditConnect", { shop });
}

export async function disconnectShopifyAudit(shop: string): Promise<void> {
  await send("shopifyAuditDisconnect", { shop });
}

export type ShopifyAuditTabsResult = { shop: string; date: string; count: number; opened: number; resumed: boolean };

export async function openShopifyAudit(): Promise<ShopifyAuditTabsResult> {
  const value = await send("shopifyAuditOpenYesterday");
  if (!value || typeof value !== "object") throw new Error("Shopify audit result was invalid.");
  const result = value as Partial<ShopifyAuditTabsResult>;
  if (typeof result.shop !== "string" || typeof result.date !== "string" || typeof result.count !== "number"
    || typeof result.opened !== "number" || typeof result.resumed !== "boolean") {
    throw new Error("Shopify audit result was invalid.");
  }
  return { shop: result.shop, date: result.date, count: result.count, opened: result.opened, resumed: result.resumed };
}

export async function listShopifyAuditYesterday(days: ShopifyAuditDays = 1, requestedShop?: string): Promise<ShopifyAuditResult> {
  const value = await send("shopifyAuditListYesterday", { days, ...forShop(requestedShop) });
  if (!value || typeof value !== "object") throw new Error("Shopify audit result was invalid.");
  const result = value as Partial<ShopifyAuditResult>;
  const shop = result.shop;
  if (typeof shop !== "string" || normalizeShopifyShopInput(shop) !== shop || typeof result.date !== "string"
    || !Array.isArray(result.products) || !result.products.every((product) => product && typeof product.id === "string"
      && typeof product.title === "string" && typeof product.status === "string" && validShopifyAdminProductUrl(product.url, shop))) {
    throw new Error("Shopify audit result was invalid.");
  }
  return { shop, date: result.date, products: result.products.map(({ id, title, status, url }) => ({ id, title, status, url })) };
}

const optionalText = (value: unknown, max: number) => value === null || (typeof value === "string" && value.length <= max);
const optionalAmount = (value: unknown) => value === null || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value));

export async function getShopifyProductDetails(productIds: string[], requestedShop?: string): Promise<{ shop: string; products: ShopifyProductDetails[] }> {
  const value = await send("shopifyAuditProductDetails", { productIds, ...forShop(requestedShop) });
  if (!value || typeof value !== "object") throw new Error("Shopify returned invalid product details.");
  const result = value as { shop?: unknown; products?: unknown };
  if (typeof result.shop !== "string" || normalizeShopifyShopInput(result.shop) !== result.shop
    || !Array.isArray(result.products) || result.products.length > MAX_COMPARE_PRODUCTS) {
    throw new Error("Shopify returned invalid product details.");
  }
  const shop = result.shop;
  const products = result.products.map((item: unknown): ShopifyProductDetails => {
    const product = (item && typeof item === "object" ? item : {}) as Partial<ShopifyProductDetails>;
    if (typeof product.id !== "string" || !productIds.includes(product.id) || typeof product.title !== "string"
      || typeof product.status !== "string" || typeof product.totalInventory !== "number" || !Number.isInteger(product.totalInventory)
      || typeof product.url !== "string" || !validShopifyAdminProductUrl(product.url, shop)
      || !Array.isArray(product.images) || !product.images.every((url) => typeof url === "string" && validImageUrl(url))
      || (product.currencyCode !== null && (typeof product.currencyCode !== "string" || !/^[A-Z]{3}$/.test(product.currencyCode)))
      || !optionalAmount(product.minPrice) || !optionalAmount(product.maxPrice)
      || !optionalText(product.condition, 200) || !optionalText(product.vendor, 255) || !optionalText(product.productType, 255)
      || typeof product.descriptionHtml !== "string" || !Array.isArray(product.variants)
      || !product.variants.every((variant) => variant && typeof variant.id === "string" && typeof variant.title === "string"
        && optionalText(variant.sku, 255) && optionalAmount(variant.price)
        && (variant.inventoryQuantity === undefined || variant.inventoryQuantity === null || Number.isSafeInteger(variant.inventoryQuantity)))) {
      throw new Error("Shopify returned an invalid product.");
    }
    return product as ShopifyProductDetails;
  });
  return { shop, products };
}

/** In-stock products shelved in the front of the store, by the location code ending their SKU. */
export async function listShopifyFrontInventory(requestedShop?: string): Promise<FrontInventory> {
  const value = await send("shopifyAuditFrontInventory", forShop(requestedShop));
  if (!value || typeof value !== "object") throw new Error("Shopify returned an invalid floor inventory.");
  const result = value as { shop?: unknown; items?: unknown; truncated?: unknown; scannedProducts?: unknown; canWrite?: unknown };
  const shop = result.shop;
  if (typeof shop !== "string" || normalizeShopifyShopInput(shop) !== shop || (requestedShop && shop !== requestedShop)
    || typeof result.truncated !== "boolean" || typeof result.scannedProducts !== "number" || !Number.isInteger(result.scannedProducts)
    || (result.canWrite !== undefined && typeof result.canWrite !== "boolean")
    || !Array.isArray(result.items) || result.items.length > MAX_FRONT_ITEMS) {
    throw new Error("Shopify returned an invalid floor inventory.");
  }
  const items = result.items.map((value: unknown): FrontItem => {
    const item = (value && typeof value === "object" ? value : {}) as Partial<FrontItem>;
    if (typeof item.id !== "string" || !/^gid:\/\/shopify\/Product\/\d+$/.test(item.id)
      || typeof item.variantId !== "string" || !item.variantId || item.variantId.length > 100
      || typeof item.title !== "string" || typeof item.status !== "string"
      || typeof item.totalInventory !== "number" || !Number.isInteger(item.totalInventory)
      || typeof item.url !== "string" || !validShopifyAdminProductUrl(item.url, shop)
      || (item.imageUrl !== null && (typeof item.imageUrl !== "string" || !validImageUrl(item.imageUrl)))
      || !optionalAmount(item.price)
      || (item.currencyCode !== null && (typeof item.currencyCode !== "string" || !/^[A-Z]{3}$/.test(item.currencyCode)))
      || !optionalText(item.condition, 200)
      || typeof item.sku !== "string" || item.sku.length > 255
      || typeof item.locationCode !== "string" || parseFrontLocation(item.sku)?.code !== item.locationCode
      || typeof item.updatedAt !== "string") {
      throw new Error("Shopify returned an invalid floor item.");
    }
    return {
      id: item.id, variantId: item.variantId, title: item.title, status: item.status, totalInventory: item.totalInventory, url: item.url,
      imageUrl: item.imageUrl, price: item.price ?? null, currencyCode: item.currencyCode, condition: item.condition ?? null,
      sku: item.sku, locationCode: item.locationCode, updatedAt: item.updatedAt,
    };
  });
  // Servers from before scope detection don't send canWrite; let Shopify decide on save as before.
  return { shop, items, truncated: result.truncated, scannedProducts: result.scannedProducts, canWrite: result.canWrite ?? true };
}

export type UpdatedFrontLocation = {
  shop: string;
  productId: string;
  variantId: string;
  sku: string;
  locationCode: string;
};

/** Moves or places a product variant on a front-of-house shelf by updating its SKU in Shopify. */
export async function setShopifyFrontLocation(
  input: { productId: string; variantId: string; locationCode: string },
  requestedShop?: string,
): Promise<UpdatedFrontLocation> {
  const value = await send("shopifyAuditSetFrontLocation", { ...input, ...forShop(requestedShop) });
  if (!value || typeof value !== "object") throw new Error("Shopify returned an invalid shelf update.");
  const result = value as Partial<UpdatedFrontLocation>;
  if (typeof result.shop !== "string" || normalizeShopifyShopInput(result.shop) !== result.shop
    || (requestedShop && result.shop !== requestedShop)
    || result.productId !== input.productId
    || result.variantId !== input.variantId
    || typeof result.sku !== "string" || result.sku.length > 255
    || typeof result.locationCode !== "string" || parseFrontLocation(result.sku)?.code !== result.locationCode) {
    throw new Error("Shopify returned an invalid shelf update.");
  }
  return {
    shop: result.shop,
    productId: result.productId,
    variantId: result.variantId,
    sku: result.sku,
    locationCode: result.locationCode,
  };
}

export async function searchShopifyProducts(query: string, shop?: string): Promise<ShopifySearchResult> {
  const value = await send("shopifyAuditSearchProducts", { query, ...forShop(shop) });
  if (!value || typeof value !== "object") throw new Error("Shopify returned an invalid search result.");
  const result = value as { shop?: unknown; products?: unknown };
  if (typeof result.shop !== "string" || normalizeShopifyShopInput(result.shop) !== result.shop
    || !Array.isArray(result.products) || result.products.length > 30) {
    throw new Error("Shopify returned an invalid search result.");
  }
  const products: ShopifySearchProduct[] = [];
  for (const value of result.products) {
    if (!value || typeof value !== "object") throw new Error("Shopify returned an invalid product.");
    const product = value as Partial<ShopifySearchProduct>;
    if (typeof product.id !== "string" || typeof product.title !== "string"
      || typeof product.status !== "string" || typeof product.totalInventory !== "number"
      || !Number.isInteger(product.totalInventory) || typeof product.url !== "string"
      || !validShopifyAdminProductUrl(product.url, result.shop)
      || (product.imageUrl !== null && (typeof product.imageUrl !== "string" || !validImageUrl(product.imageUrl)))
      || (product.price !== null && (typeof product.price !== "string" || !/^\d+(?:\.\d+)?$/.test(product.price)))
      || (product.currencyCode !== null && (typeof product.currencyCode !== "string" || !/^[A-Z]{3}$/.test(product.currencyCode)))
      || (product.condition !== null && (typeof product.condition !== "string" || product.condition.length > 200))
      || (product.sku !== null && (typeof product.sku !== "string" || product.sku.length > 255))) {
      throw new Error("Shopify returned an invalid product.");
    }
    products.push({ id: product.id, title: product.title, status: product.status, totalInventory: product.totalInventory, url: product.url, imageUrl: product.imageUrl, price: product.price, currencyCode: product.currencyCode, condition: product.condition, sku: product.sku });
  }
  return { shop: result.shop, products };
}

function validImageUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

export type ShopifyHiddenProduct = { id: string; title: string };

export async function listHiddenShopifyProducts(shop?: string): Promise<ShopifyHiddenProduct[]> {
  const value = await send("shopifyAuditHiddenProducts", forShop(shop));
  if (!Array.isArray(value)) throw new Error("Shopify returned an invalid hidden product list.");
  return value.map((item: unknown) => {
    const product = (item ?? {}) as Partial<ShopifyHiddenProduct>;
    if (typeof product.id !== "string" || typeof product.title !== "string") throw new Error("Shopify returned an invalid hidden product.");
    return { id: product.id, title: product.title };
  });
}

export async function setShopifyProductHidden(product: ShopifyHiddenProduct, hidden: boolean, shop?: string): Promise<void> {
  await send("shopifyAuditSetProductHidden", { productId: product.id, title: product.title, hidden, ...forShop(shop) });
}
