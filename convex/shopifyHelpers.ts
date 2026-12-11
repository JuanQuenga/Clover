import { ConvexError } from "convex/values";
import { parseFrontLocation, rewriteSkuForFrontLocation } from "./shopifyFrontLocation";

export const SHOPIFY_API_VERSION = "2026-07";
export function shopDomain(input: string): string {
  const shop = input.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shop)) {
    throw new ConvexError("Enter your store's .myshopify.com domain.");
  }
  return shop;
}
export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new ConvexError("Shopify is not configured on the server.");
  return value;
}
const encoder = new TextEncoder();
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function unhex(value: string): Uint8Array<ArrayBuffer> {
  if (!/^(?:[a-f0-9]{2})+$/i.test(value)) throw new Error("Invalid encrypted token");
  return Uint8Array.from(value.match(/../g) ?? [], (part) => parseInt(part, 16));
}
export function nonce(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}
export async function nonceHash(value: string): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new ConvexError("Invalid Shopify browser nonce.");
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}
async function tokenKey() {
  const key = requiredEnv("SHOPIFY_TOKEN_ENCRYPTION_KEY");
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new ConvexError("Shopify encryption key must be 32 bytes encoded as hex.");
  return crypto.subtle.importKey("raw", unhex(key), "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptToken(value: string, ownerAndShop: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(ownerAndShop) }, await tokenKey(), encoder.encode(value));
  return `${hex(iv)}.${hex(new Uint8Array(encrypted))}`;
}
/** Encryption context for a store's shared token. */
export const storeAad = (shop: string) => `store|${shop}`;
export async function decryptToken(value: string, ownerAndShop: string): Promise<string> {
  const [iv, encrypted] = value.split(".");
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unhex(iv), additionalData: encoder.encode(ownerAndShop) }, await tokenKey(), unhex(encrypted));
  return new TextDecoder().decode(plain);
}
export async function verifyCallback(params: URLSearchParams): Promise<{ shop: string; state: string; code: string }> {
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) throw new Error("Duplicate callback parameters");
  const hmac = params.get("hmac") ?? "";
  if (!/^[a-f0-9]{64}$/i.test(hmac)) throw new Error("Invalid callback signature");
  const message = [...params.entries()].filter(([key]) => key !== "hmac").sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => `${key}=${value}`).join("&");
  const key = await crypto.subtle.importKey("raw", encoder.encode(requiredEnv("SHOPIFY_CLIENT_SECRET")), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  // Web Crypto performs the MAC verification without a JavaScript string comparison.
  if (!await crypto.subtle.verify("HMAC", key, unhex(hmac), encoder.encode(message))) throw new Error("Invalid callback signature");
  const shop = shopDomain(params.get("shop") ?? "");
  const state = params.get("state") ?? "";
  const code = params.get("code") ?? "";
  if (!/^[a-f0-9]{64}$/.test(state) || !code || code.length > 4096) throw new Error("Invalid callback parameters");
  return { shop, state, code };
}

export function auditRange(startUtc: string, endUtc: string, date: string) {
  const start = Date.parse(startUtc);
  const end = Date.parse(endUtc);
  const now = Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || new Date(start).toISOString() !== startUtc || new Date(end).toISOString() !== endUtc
    || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))
    || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date
    || Math.abs(start - Date.parse(`${date}T00:00:00Z`)) > 14 * 3600000
    // One to three whole local days: within an hour (daylight saving) of 24, 48, or 72 hours.
    || ![1, 2, 3].some(days => Math.abs(end - start - days * 24 * 3600000) <= 3600000)
    || end < now - 25 * 3600000 || end > now + 60000) {
    throw new ConvexError("Invalid audit date range.");
  }
  return { start: startUtc, end: endUtc, date };
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConvexError("Shopify returned an invalid response.");
  return value as Record<string, unknown>;
}
export function string(value: unknown): string {
  if (typeof value !== "string" || !value) throw new ConvexError("Shopify returned an invalid response.");
  return value;
}
export async function exchangeToken(shop: string, fields: Record<string, string>) {
  const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: requiredEnv("SHOPIFY_CLIENT_ID"), client_secret: requiredEnv("SHOPIFY_CLIENT_SECRET"), ...fields }),
  });
  if (!response.ok) throw new ConvexError("Shopify authorization expired or failed. Reconnect your store.");
  const data = object(await response.json());
  const scope = string(data.scope).split(",");
  if (!scope.includes("read_products") && !scope.includes("write_products")) throw new ConvexError("Shopify did not grant product read access.");
  if (typeof data.expires_in !== "number" || !Number.isFinite(data.expires_in) || data.expires_in <= 0 || typeof data.refresh_token_expires_in !== "number" || !Number.isFinite(data.refresh_token_expires_in) || data.refresh_token_expires_in <= 0) throw new ConvexError("Shopify did not return an expiring offline token.");
  return { access: string(data.access_token), refresh: string(data.refresh_token), expiresAt: Date.now() + data.expires_in * 1000, refreshExpiresAt: Date.now() + data.refresh_token_expires_in * 1000 };
}
export async function graphql(shop: string, access: string, query: string, variables: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return (await graphqlWithCost(shop, access, query, variables)).data;
}
/** Shopify's query cost report, used to pace long scans instead of hitting the throttle. */
export type QueryCost = { requested: number; available: number; restoreRate: number };
function queryCost(extensions: unknown): QueryCost | null {
  if (!extensions || typeof extensions !== "object") return null;
  const cost = (extensions as { cost?: { requestedQueryCost?: unknown; throttleStatus?: { currentlyAvailable?: unknown; restoreRate?: unknown } } }).cost;
  const requested = cost?.requestedQueryCost;
  const available = cost?.throttleStatus?.currentlyAvailable;
  const restoreRate = cost?.throttleStatus?.restoreRate;
  return typeof requested === "number" && typeof available === "number" && typeof restoreRate === "number" && restoreRate > 0
    ? { requested, available, restoreRate } : null;
}
async function graphqlWithCost(shop: string, access: string, query: string, variables: Record<string, unknown> = {}): Promise<{ data: Record<string, unknown>; cost: QueryCost | null }> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(20000),
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": access }, body: JSON.stringify({ query, variables }),
    });
    if (response.status === 429 || response.status >= 500) {
      if (attempt === 3) throw new ConvexError("Shopify is busy. Try again shortly.");
      const seconds = Number(response.headers.get("Retry-After"));
      await new Promise((resolve) => setTimeout(resolve, Math.min(10000, Math.max(1000 * 2 ** attempt, Number.isFinite(seconds) ? seconds * 1000 : 0))));
      continue;
    }
    if (!response.ok) throw new ConvexError(response.status === 401 || response.status === 403 ? "Shopify access is unavailable. Reconnect your store." : "Shopify request failed. Try again.");
    const body = object(await response.json());
    if (Array.isArray(body.errors) && body.errors.length) {
      const throttled = body.errors.every((error: unknown) => object(object(error).extensions).code === "THROTTLED");
      if (throttled && attempt < 3) { await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt)); continue; }
      const accessDenied = body.errors.some((error: unknown) => {
        const record = object(error);
        const code = record.extensions && typeof record.extensions === "object" ? (record.extensions as { code?: unknown }).code : null;
        return code === "ACCESS_DENIED" || (typeof record.message === "string" && /access denied/i.test(record.message));
      });
      if (accessDenied) {
        const isWrite = /^\s*mutation\b/i.test(query);
        throw new ConvexError(isWrite
          ? "Shopify write access is required. Reconnect your store in Clover settings to grant write_products and write_inventory permissions."
          : "Shopify could not read the product catalog. Check app permissions.");
      }
      throw new ConvexError(throttled ? "Shopify is busy. Try again shortly." : "Shopify could not read the product catalog. Check app permissions.");
    }
    return { data: object(body.data), cost: queryCost(body.extensions) };
  }
  throw new ConvexError("Shopify request failed.");
}
export type Product = { id: string; title: string; status: string; url: string };
export type SearchProduct = Product & {
  totalInventory: number;
  imageUrl: string | null;
  price: string | null;
  currencyCode: string | null;
  sku: string | null;
  condition: string | null;
};

export function productSearchQuery(input: string): string {
  const query = input.trim();
  if (query.length < 2 || query.length > 120) throw new ConvexError("Search for 2 to 120 characters.");
  // Keep search terms literal instead of letting input become Shopify search syntax.
  const terms = query.match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu)?.map(term => term.toLowerCase()) ?? [];
  if (!terms.length) throw new ConvexError("Enter a product name, SKU, or barcode.");
  terms[terms.length - 1] += "*";
  return terms.join(" ");
}

function moneyAmount(value: unknown): { amount: string; currencyCode: string } | null {
  if (value === null || value === undefined) return null;
  const money = object(value);
  return typeof money.amount === "string" && /^\d+(?:\.\d+)?$/.test(money.amount)
    && typeof money.currencyCode === "string" && /^[A-Z]{3}$/.test(money.currencyCode)
    ? { amount: money.amount, currencyCode: money.currencyCode } : null;
}

function productCondition(product: Record<string, unknown>): string | null {
  const metafield = product.conditionMetafield === null || product.conditionMetafield === undefined ? null : object(product.conditionMetafield);
  const customCondition = typeof metafield?.value === "string" ? metafield.value.trim() : "";
  const tags = product.tags;
  if (!Array.isArray(tags)) throw new ConvexError("Shopify returned invalid product tags.");
  const conditionTag = tags.find(tag => typeof tag === "string" && /^condition\s*:/i.test(tag));
  const taggedCondition = typeof conditionTag === "string" ? conditionTag.replace(/^condition\s*:/i, "").trim() : "";
  return (customCondition || taggedCondition || null)?.slice(0, 200) ?? null;
}

export async function fetchSearchProducts(shop: string, access: string, input: string, hiddenIds: ReadonlySet<string> = new Set()): Promise<{ shop: string; products: SearchProduct[] }> {
  const search = productSearchQuery(input);
  const data = await graphql(shop, access, `query SearchProducts($inStock: String!, $outOfStock: String!) {
    inStock: products(first: 30, query: $inStock, sortKey: RELEVANCE) {
      nodes { ...SearchProductFields }
    }
    outOfStock: products(first: 30, query: $outOfStock, sortKey: RELEVANCE) {
      nodes { ...SearchProductFields }
    }
  }
  fragment SearchProductFields on Product {
    id legacyResourceId title status totalInventory tags
    featuredMedia { preview { image { url } } }
    priceRangeV2 { minVariantPrice { amount currencyCode } }
    conditionMetafield: metafield(namespace: "custom", key: "condition") { value }
    variants(first: 3) { nodes { sku } }
  }`, {
    inStock: `${search} status:active,archived,draft,unlisted inventory_total:>0`,
    outOfStock: `${search} status:active,archived,draft,unlisted inventory_total:<=0`,
  });
  const products: SearchProduct[] = [];
  const seen = new Set<string>();
  for (const group of [data.inStock, data.outOfStock]) {
    const nodes = object(group).nodes;
    if (!Array.isArray(nodes)) throw new ConvexError("Shopify returned an invalid product page.");
    for (const value of nodes) {
      const product = object(value);
      const id = string(product.id);
      const legacyId = string(product.legacyResourceId);
      if (!/^gid:\/\/shopify\/Product\/(\d+)$/.test(id) || id !== `gid://shopify/Product/${legacyId}`) {
        throw new ConvexError("Shopify returned an invalid product ID.");
      }
      const inventory = product.totalInventory;
      if (typeof inventory !== "number" || !Number.isSafeInteger(inventory)) throw new ConvexError("Shopify returned invalid inventory.");
      if (seen.has(id) || hiddenIds.has(id)) continue;
      const media = product.featuredMedia === null ? null : object(product.featuredMedia);
      const preview = media?.preview === null || media === null ? null : object(media.preview);
      const image = preview?.image === null || preview === null ? null : object(preview.image);
      const url = image?.url;
      const imageUrl = typeof url === "string" && /^https:\/\//i.test(url) ? url : null;
      const priceRange = product.priceRangeV2 === null || product.priceRangeV2 === undefined ? null : object(product.priceRangeV2);
      const money = priceRange?.minVariantPrice === null || priceRange === null ? null : object(priceRange.minVariantPrice);
      let price: string | null = null;
      let currencyCode: string | null = null;
      if (typeof money?.amount === "string" && /^\d+(?:\.\d+)?$/.test(money.amount)
        && typeof money.currencyCode === "string" && /^[A-Z]{3}$/.test(money.currencyCode)) {
        price = money.amount;
        currencyCode = money.currencyCode;
      }
      const variants = object(product.variants).nodes;
      if (!Array.isArray(variants)) throw new ConvexError("Shopify returned invalid variants.");
      const skus = variants.map(variant => object(variant).sku).filter((sku): sku is string => typeof sku === "string" && sku.trim().length > 0);
      const queryLower = input.trim().toLowerCase();
      const sku = (skus.find(value => value.toLowerCase().includes(queryLower)) ?? skus[0] ?? null)?.slice(0, 255) ?? null;
      products.push({
        id, title: string(product.title), status: string(product.status), totalInventory: inventory,
        url: `https://admin.shopify.com/store/${shop.split(".")[0]}/products/${legacyId}`, imageUrl,
        price, currencyCode,
        sku, condition: productCondition(product),
      });
      seen.add(id);
    }
  }
  return { shop, products: products.sort((a, b) => Number(b.totalInventory > 0) - Number(a.totalInventory > 0)).slice(0, 30) };
}

export type ProductDetails = {
  id: string; title: string; status: string; totalInventory: number; url: string;
  images: string[]; currencyCode: string | null; minPrice: string | null; maxPrice: string | null;
  condition: string | null; vendor: string | null; productType: string | null; descriptionHtml: string;
  /** Every variant; `inventoryQuantity` is null when Shopify doesn't report one. */
  variants: { id: string; title: string; sku: string | null; price: string | null; inventoryQuantity: number | null }[];
};
export const MAX_COMPARE_PRODUCTS = 8;
const MAX_DESCRIPTION_HTML = 60000;

export async function fetchProductDetails(shop: string, access: string, ids: string[]): Promise<ProductDetails[]> {
  if (!ids.length || ids.length > MAX_COMPARE_PRODUCTS || new Set(ids).size !== ids.length
    || !ids.every(id => /^gid:\/\/shopify\/Product\/\d+$/.test(id))) {
    throw new ConvexError(`Compare 1 to ${MAX_COMPARE_PRODUCTS} products.`);
  }
  const data = await graphql(shop, access, `query CompareProducts($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product {
        id legacyResourceId title status totalInventory tags vendor productType descriptionHtml
        media(first: 12) { nodes { preview { image { url } } } }
        priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
        conditionMetafield: metafield(namespace: "custom", key: "condition") { value }
        variants(first: 20) { nodes { id title sku price inventoryQuantity } pageInfo { hasNextPage endCursor } }
      }
    }
  }`, { ids });
  if (!Array.isArray(data.nodes)) throw new ConvexError("Shopify returned invalid products.");
  const products: ProductDetails[] = [];
  for (const value of data.nodes) {
    // Deleted products come back as null; skip them instead of failing the whole comparison.
    if (value === null) continue;
    const product = object(value);
    const id = string(product.id);
    const legacyId = string(product.legacyResourceId);
    if (id !== `gid://shopify/Product/${legacyId}` || !ids.includes(id)) throw new ConvexError("Shopify returned an invalid product ID.");
    const inventory = product.totalInventory;
    if (typeof inventory !== "number" || !Number.isSafeInteger(inventory)) throw new ConvexError("Shopify returned invalid inventory.");
    const media = object(product.media).nodes;
    if (!Array.isArray(media)) throw new ConvexError("Shopify returned invalid media.");
    const images = media.flatMap((item) => {
      const preview = object(item).preview;
      const image = preview === null || preview === undefined ? null : object(preview).image;
      const url = image === null || image === undefined ? null : object(image).url;
      return typeof url === "string" && /^https:\/\//i.test(url) ? [url] : [];
    });
    const priceRange = product.priceRangeV2 === null || product.priceRangeV2 === undefined ? null : object(product.priceRangeV2);
    const min = moneyAmount(priceRange?.minVariantPrice);
    const max = moneyAmount(priceRange?.maxVariantPrice);
    const connection = object(product.variants);
    if (!Array.isArray(connection.nodes)) throw new ConvexError("Shopify returned invalid variants.");
    let variants: unknown[] = connection.nodes;
    // Placing an item on a shelf needs every variant, not just the first page.
    const variantPage = connection.pageInfo === null || connection.pageInfo === undefined ? null : object(connection.pageInfo);
    if (variantPage?.hasNextPage === true) {
      variants = [...variants, ...await fetchRemainingVariants(shop, access, id, string(variantPage.endCursor), sleepFor)];
    }
    const description = product.descriptionHtml;
    products.push({
      id, title: string(product.title), status: string(product.status), totalInventory: inventory,
      url: `https://admin.shopify.com/store/${shop.split(".")[0]}/products/${legacyId}`, images,
      currencyCode: min?.currencyCode ?? null, minPrice: min?.amount ?? null,
      maxPrice: max && max.currencyCode === min?.currencyCode ? max.amount : min?.amount ?? null,
      condition: productCondition(product),
      vendor: typeof product.vendor === "string" && product.vendor.trim() ? product.vendor.trim().slice(0, 255) : null,
      productType: typeof product.productType === "string" && product.productType.trim() ? product.productType.trim().slice(0, 255) : null,
      descriptionHtml: typeof description === "string" ? description.slice(0, MAX_DESCRIPTION_HTML) : "",
      variants: variants.map((item) => {
        const variant = object(item);
        const sku = typeof variant.sku === "string" && variant.sku.trim() ? variant.sku.trim().slice(0, 255) : null;
        const price = typeof variant.price === "string" && /^\d+(?:\.\d+)?$/.test(variant.price) ? variant.price : null;
        const inventoryQuantity = typeof variant.inventoryQuantity === "number" && Number.isSafeInteger(variant.inventoryQuantity) ? variant.inventoryQuantity : null;
        return { id: string(variant.id), title: typeof variant.title === "string" ? variant.title.slice(0, 255) : "", sku, price, inventoryQuantity };
      }),
    });
  }
  // Keep the order the user picked.
  return products.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
}

export async function fetchYesterday(shop: string, access: string, range: { date: string; start: string; end: string }) {
  const products: Product[] = [];
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const data = await graphql(shop, access, `query YesterdayProducts($search: String!, $cursor: String) {
      products(first: 250, after: $cursor, query: $search, sortKey: CREATED_AT) {
        nodes { id legacyResourceId title status tags }
        pageInfo { hasNextPage endCursor }
      }
    }`, { search: `created_at:>='${range.start}' created_at:<'${range.end}' status:active,archived,draft,unlisted`, cursor });
    const page = object(data.products);
    if (!Array.isArray(page.nodes)) throw new ConvexError("Shopify returned an invalid product page.");
    for (const value of page.nodes) {
      const product = object(value);
      const id = string(product.id);
      const legacyId = string(product.legacyResourceId);
      if (!/^\d+$/.test(legacyId)) throw new ConvexError("Shopify returned an invalid product ID.");
      const tags = product.tags;
      if (!Array.isArray(tags)) throw new ConvexError("Shopify returned invalid product tags.");
      // Checkout-tagged listings are excluded from the audit.
      const checkout = tags.some(tag => typeof tag === "string" && tag.trim().toLowerCase() === "checkout");
      if (!seen.has(id) && !checkout) products.push({ id, title: typeof product.title === "string" ? product.title : string(product.title), status: string(product.status), url: `https://admin.shopify.com/store/${shop.split(".")[0]}/products/${legacyId}` });
      seen.add(id);
    }
    const info = object(page.pageInfo);
    if (typeof info.hasNextPage !== "boolean") throw new ConvexError("Shopify returned invalid pagination.");
    const next = info.hasNextPage ? string(info.endCursor) : null;
    if (next !== null && next === cursor) throw new ConvexError("Shopify pagination did not advance.");
    cursor = next;
  } while (cursor !== null);
  return { shop, date: range.date, products };
}

export type FrontItem = {
  id: string; variantId: string; title: string; status: string; totalInventory: number; url: string;
  imageUrl: string | null; price: string | null; currencyCode: string | null; condition: string | null;
  sku: string; locationCode: string; updatedAt: string;
};
export type FrontInventory = { shop: string; items: FrontItem[]; truncated: boolean; scannedProducts: number; canWrite: boolean };
/** Scopes needed to move items between shelves (rewriting variant SKUs). */
export const FRONT_WRITE_SCOPES = ["write_products", "write_inventory"] as const;
/** Reads granted scope handles from `currentAppInstallation`; missing data counts as none granted. */
function grantedScopes(installation: unknown): Set<string> {
  if (!installation || typeof installation !== "object") return new Set();
  const scopes = (installation as { accessScopes?: unknown }).accessScopes;
  if (!Array.isArray(scopes)) return new Set();
  return new Set(scopes.flatMap(scope => scope && typeof scope === "object" && typeof (scope as { handle?: unknown }).handle === "string" ? [(scope as { handle: string }).handle] : []));
}
/** Products scanned per page. Five variants each keeps a page under Shopify's 1,000-point query limit. */
export const FRONT_PAGE_SIZE = 100;
const FRONT_VARIANTS = 5;
/** 5,000 in-stock products, newest updates first. */
export const MAX_FRONT_PAGES = 50;
/** More shelf spots than a store floor holds, and keeps the response small. */
export const MAX_FRONT_ITEMS = 2000;
const FRONT_DETAIL_BATCH = 100;
/** Retail cards are under 200px wide; 400px covers 2x screens at a fraction of the original photo's size. */
const FRONT_PHOTO_PX = 400;
const MAX_THROTTLE_WAIT_MS = 10000;
const DETAIL_POINTS_PER_PRODUCT = 3;

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/**
 * Shopify's query budget as last reported, shared by requests that overlap
 * (the scan and its details batches): each reserves its expected cost before
 * it's sent, waiting until the bucket, refilling at its restore rate, covers it.
 */
function createQueryBudget(sleep: (ms: number) => Promise<void>, now: () => number = Date.now) {
  let bucket: { available: number; restoreRate: number; at: number } | null = null;
  return {
    note(cost: QueryCost | null) {
      if (cost) bucket = { available: cost.available, restoreRate: cost.restoreRate, at: now() };
    },
    async reserve(points: number) {
      if (!bucket || points <= 0) return;
      const at = now();
      const available = bucket.available + (at - bucket.at) / 1000 * bucket.restoreRate;
      bucket = { ...bucket, available: available - points, at };
      if (available < points) await sleep(Math.min(MAX_THROTTLE_WAIT_MS, Math.ceil((points - available) / bucket.restoreRate * 1000)));
    },
  };
}
/** Waits until Shopify's bucket can afford another request like the last one. */
async function paceAfter(cost: QueryCost | null, sleep: (ms: number) => Promise<void>) {
  if (!cost || cost.available >= cost.requested) return;
  await sleep(Math.min(MAX_THROTTLE_WAIT_MS, Math.ceil((cost.requested - cost.available) / cost.restoreRate * 1000)));
}
/** A product's variants past the first page of the scan (rare: most listings have one). */
async function fetchRemainingVariants(shop: string, access: string, productId: string, after: string, sleep: (ms: number) => Promise<void>): Promise<unknown[]> {
  const variants: unknown[] = [];
  let cursor: string | null = after;
  while (cursor !== null) {
    const { data, cost } = await graphqlWithCost(shop, access, `query FrontVariants($id: ID!, $cursor: String) {
      product(id: $id) { variants(first: 100, after: $cursor) { nodes { id title sku price inventoryQuantity } pageInfo { hasNextPage endCursor } } }
    }`, { id: productId, cursor });
    if (data.product === null || data.product === undefined) break;
    const connection = object(object(data.product).variants);
    if (!Array.isArray(connection.nodes)) throw new ConvexError("Shopify returned invalid variants.");
    variants.push(...connection.nodes);
    const info = object(connection.pageInfo);
    const next = info.hasNextPage === true ? string(info.endCursor) : null;
    if (next !== null && next === cursor) throw new ConvexError("Shopify pagination did not advance.");
    cursor = next;
    await paceAfter(cost, sleep);
  }
  return variants;
}
function featuredImageUrl(product: Record<string, unknown>): string | null {
  const media = product.featuredMedia === null || product.featuredMedia === undefined ? null : object(product.featuredMedia);
  const preview = media?.preview === null || media?.preview === undefined ? null : object(media.preview);
  const image = preview?.image === null || preview?.image === undefined ? null : object(preview.image);
  const url = image?.url;
  return typeof url === "string" && /^https:\/\//i.test(url) ? url : null;
}

/**
 * In-stock active products whose variant SKUs end in a front-of-store location.
 * Scans cheaply (SKUs only) and loads photos and conditions for the matches in
 * batches alongside the scan, so a large catalog costs a fraction of loading
 * everything and the details add little time after the last page.
 */
export async function fetchFrontInventory(shop: string, access: string, hiddenIds: ReadonlySet<string> = new Set(), sleep: (ms: number) => Promise<void> = sleepFor): Promise<FrontInventory> {
  type Candidate = Omit<FrontItem, "imageUrl" | "currencyCode" | "condition"> & { tags: unknown[] };
  const candidates: Candidate[] = [];
  const admin = `https://admin.shopify.com/store/${shop.split(".")[0]}/products/`;
  let cursor: string | null = null;
  let pages = 0;
  let scannedProducts = 0;
  let truncated = false;
  const seen = new Set<string>();
  let canWrite = false;
  // Photos, conditions, and the store currency for the matches, loaded in batches while the scan goes on.
  const tagsById = new Map<string, unknown[]>();
  const details = new Map<string, { imageUrl: string | null; condition: string | null }>();
  let currencyCode: string | null = null;
  let requestedDetails = 0;
  const budget = createQueryBudget(sleep);
  // One details batch at a time, each paced by the last one's cost; a failure stops the rest and surfaces at the end.
  let detailChain: Promise<void> = Promise.resolve();
  let detailPointsPerItem = DETAIL_POINTS_PER_PRODUCT;
  const loadDetails = async (ids: string[]) => {
    // Scale expected cost by actual batch size so small trailing batches never over-reserve.
    await budget.reserve(Math.ceil(detailPointsPerItem * ids.length));
    const { data, cost } = await graphqlWithCost(shop, access, `query FrontInventoryDetails($ids: [ID!]!) {
      shop { currencyCode }
      nodes(ids: $ids) {
        ... on Product { id featuredMedia { preview { image { url(transform: { maxWidth: ${FRONT_PHOTO_PX}, maxHeight: ${FRONT_PHOTO_PX} }) } } } conditionMetafield: metafield(namespace: "custom", key: "condition") { value } }
      }
    }`, { ids });
    budget.note(cost);
    if (cost && ids.length > 0) detailPointsPerItem = Math.max(1, cost.requested / ids.length);
    const code = data.shop === null || data.shop === undefined ? null : object(data.shop).currencyCode;
    if (typeof code === "string" && /^[A-Z]{3}$/.test(code)) currencyCode = code;
    if (!Array.isArray(data.nodes)) throw new ConvexError("Shopify returned invalid products.");
    for (const value of data.nodes) {
      if (value === null) continue;
      const product = object(value);
      const id = string(product.id);
      details.set(id, { imageUrl: featuredImageUrl(product), condition: productCondition({ ...product, tags: tagsById.get(id) ?? [] }) });
    }
  };
  /** Starts a details request for each full batch of new matches (or the rest, at the end). Failures surface when awaited. */
  const requestDetails = (all: boolean) => {
    const ids = [...tagsById.keys()];
    while (ids.length - requestedDetails >= FRONT_DETAIL_BATCH || (all && ids.length > requestedDetails)) {
      const batch = ids.slice(requestedDetails, requestedDetails + FRONT_DETAIL_BATCH);
      requestedDetails += batch.length;
      detailChain = detailChain.then(() => loadDetails(batch));
      detailChain.catch(() => undefined); // Awaited below; this only keeps an early failure from going unhandled.
    }
  };
  do {
    // The first page also reports granted scopes, so detecting write access costs no extra request.
    const firstPage = pages === 0;
    const { data, cost } = await graphqlWithCost(shop, access, `query FrontInventory($cursor: String) {
      ${firstPage ? "currentAppInstallation { accessScopes { handle } }" : ""}
      products(first: ${FRONT_PAGE_SIZE}, after: $cursor, query: "status:active inventory_total:>0", sortKey: UPDATED_AT, reverse: true) {
        nodes { id legacyResourceId title status totalInventory tags updatedAt variants(first: ${FRONT_VARIANTS}) { nodes { id sku price inventoryQuantity } pageInfo { hasNextPage endCursor } } }
        pageInfo { hasNextPage endCursor }
      }
    }`, { cursor });
    budget.note(cost);
    pages++;
    if (firstPage) {
      const granted = grantedScopes(data.currentAppInstallation);
      canWrite = FRONT_WRITE_SCOPES.every(scope => granted.has(scope));
    }
    const page = object(data.products);
    if (!Array.isArray(page.nodes)) throw new ConvexError("Shopify returned an invalid product page.");
    scan: for (const value of page.nodes) {
      const product = object(value);
      const id = string(product.id);
      const legacyId = string(product.legacyResourceId);
      if (id !== `gid://shopify/Product/${legacyId}` || !/^\d+$/.test(legacyId)) throw new ConvexError("Shopify returned an invalid product ID.");
      const inventory = product.totalInventory;
      if (typeof inventory !== "number" || !Number.isSafeInteger(inventory)) throw new ConvexError("Shopify returned invalid inventory.");
      const tags = product.tags;
      if (!Array.isArray(tags)) throw new ConvexError("Shopify returned invalid product tags.");
      if (seen.has(id)) continue;
      seen.add(id);
      scannedProducts++;
      // Checkout-tagged listings are held for a sale, like in the audit.
      if (hiddenIds.has(id) || tags.some(tag => typeof tag === "string" && tag.trim().toLowerCase() === "checkout")) continue;
      const connection = object(product.variants);
      if (!Array.isArray(connection.nodes)) throw new ConvexError("Shopify returned invalid variants.");
      let variants: unknown[] = connection.nodes;
      const variantPage = connection.pageInfo === null || connection.pageInfo === undefined ? null : object(connection.pageInfo);
      if (variantPage?.hasNextPage === true) {
        variants = [...variants, ...await fetchRemainingVariants(shop, access, id, string(variantPage.endCursor), sleep)];
      }
      for (const item of variants) {
        const variant = object(item);
        const sku = typeof variant.sku === "string" ? variant.sku.trim().slice(0, 255) : "";
        const location = parseFrontLocation(sku);
        if (!location) continue;
        const quantity = typeof variant.inventoryQuantity === "number" && Number.isSafeInteger(variant.inventoryQuantity) ? variant.inventoryQuantity : null;
        // A sold-out variant isn't on the shelf, even when another variant of the product is in stock.
        if (quantity !== null && quantity <= 0) continue;
        if (candidates.length >= MAX_FRONT_ITEMS) { truncated = true; break scan; }
        candidates.push({
          // Each card shows its own variant's stock; without it, only a single-variant product can use the product total.
          id, variantId: string(variant.id), title: string(product.title), status: string(product.status), totalInventory: quantity ?? (variants.length === 1 ? inventory : 1),
          url: `${admin}${legacyId}`, price: typeof variant.price === "string" && /^\d+(?:\.\d+)?$/.test(variant.price) ? variant.price : null,
          sku, locationCode: location.code, updatedAt: typeof product.updatedAt === "string" ? product.updatedAt : "", tags,
        });
        tagsById.set(id, tags);
      }
    }
    requestDetails(false);
    const info = object(page.pageInfo);
    if (typeof info.hasNextPage !== "boolean") throw new ConvexError("Shopify returned invalid pagination.");
    const next = info.hasNextPage ? string(info.endCursor) : null;
    if (next !== null && next === cursor) throw new ConvexError("Shopify pagination did not advance.");
    cursor = next;
    if (cursor !== null && (pages >= MAX_FRONT_PAGES || truncated)) { truncated = true; break; }
    if (cursor !== null && cost) await budget.reserve(cost.requested);
  } while (cursor !== null);

  requestDetails(true);
  await detailChain;
  const items = candidates.map(({ tags, ...item }): FrontItem => {
    const detail = details.get(item.id);
    return { ...item, imageUrl: detail?.imageUrl ?? null, condition: detail?.condition ?? productCondition({ conditionMetafield: null, tags }), currencyCode: item.price === null ? null : currencyCode };
  });
  return { shop, items, truncated, scannedProducts, canWrite };
}

export type FrontInventoryDelta = {
  touchedProductIds: string[];
  items: FrontItem[];
  canWrite: boolean;
  scannedProducts: number;
  truncated: boolean;
};

/**
 * Incremental Retail sync: queries only products updated since `sinceIso`
 * (typically 1 GraphQL page instead of scanning up to 5,000 products).
 * Any product in `touchedProductIds` replaces its previous entries in the cache,
 * so sold-out, archived, or unshelved items are removed accurately.
 */
export async function fetchFrontInventoryDelta(
  shop: string,
  access: string,
  sinceIso: string,
  sleep: (ms: number) => Promise<void> = sleepFor,
): Promise<FrontInventoryDelta> {
  const admin = `https://admin.shopify.com/store/${shop.split(".")[0]}/products/`;
  const touchedProductIds: string[] = [];
  const candidates: Array<Omit<FrontItem, "imageUrl" | "currencyCode" | "condition"> & { tags: unknown[] }> = [];
  const tagsById = new Map<string, unknown[]>();
  const details = new Map<string, { imageUrl: string | null; condition: string | null }>();
  const seen = new Set<string>();
  const budget = createQueryBudget(sleep);
  let cursor: string | null = null;
  let pages = 0;
  let canWrite = false;
  let currencyCode: string | null = null;
  let truncated = false;
  const maxDeltaPages = 5;
  const queryFilter = `updated_at:>='${sinceIso}'`;
  do {
    const firstPage = pages === 0;
    const { data, cost } = await graphqlWithCost(shop, access, `query FrontInventoryDelta($cursor: String, $query: String!) {
      ${firstPage ? "currentAppInstallation { accessScopes { handle } }" : ""}
      products(first: ${FRONT_PAGE_SIZE}, after: $cursor, query: $query, sortKey: UPDATED_AT, reverse: true) {
        nodes { id legacyResourceId title status totalInventory tags updatedAt variants(first: ${FRONT_VARIANTS}) { nodes { id sku price inventoryQuantity } pageInfo { hasNextPage endCursor } } }
        pageInfo { hasNextPage endCursor }
      }
    }`, { cursor, query: queryFilter });
    budget.note(cost);
    pages++;
    if (firstPage) {
      const granted = grantedScopes(data.currentAppInstallation);
      canWrite = FRONT_WRITE_SCOPES.every(scope => granted.has(scope));
    }
    const page = object(data.products);
    if (!Array.isArray(page.nodes)) throw new ConvexError("Shopify returned an invalid product page.");
    for (const value of page.nodes) {
      const product = object(value);
      const id = string(product.id);
      const legacyId = string(product.legacyResourceId);
      if (id !== `gid://shopify/Product/${legacyId}` || !/^\d+$/.test(legacyId)) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      touchedProductIds.push(id);
      const status = string(product.status);
      const inventory = product.totalInventory;
      const tags = Array.isArray(product.tags) ? product.tags : [];
      if (
        status !== "ACTIVE"
        || typeof inventory !== "number"
        || inventory <= 0
        || tags.some(tag => typeof tag === "string" && tag.trim().toLowerCase() === "checkout")
      ) continue;
      const connection = object(product.variants);
      if (!Array.isArray(connection.nodes)) continue;
      let variants: unknown[] = connection.nodes;
      const variantPage = connection.pageInfo === null || connection.pageInfo === undefined ? null : object(connection.pageInfo);
      if (variantPage?.hasNextPage === true) {
        variants = [...variants, ...await fetchRemainingVariants(shop, access, id, string(variantPage.endCursor), sleep)];
      }
      for (const item of variants) {
        const variant = object(item);
        const sku = typeof variant.sku === "string" ? variant.sku.trim().slice(0, 255) : "";
        const location = parseFrontLocation(sku);
        if (!location) continue;
        const quantity = typeof variant.inventoryQuantity === "number" && Number.isSafeInteger(variant.inventoryQuantity) ? variant.inventoryQuantity : null;
        if (quantity !== null && quantity <= 0) continue;
        candidates.push({
          id, variantId: string(variant.id), title: string(product.title), status,
          totalInventory: quantity ?? (variants.length === 1 ? inventory : 1),
          url: `${admin}${legacyId}`,
          price: typeof variant.price === "string" && /^\d+(?:\.\d+)?$/.test(variant.price) ? variant.price : null,
          sku, locationCode: location.code,
          updatedAt: typeof product.updatedAt === "string" ? product.updatedAt : "",
          tags,
        });
        tagsById.set(id, tags);
      }
    }
    const info = object(page.pageInfo);
    const next = info.hasNextPage === true ? string(info.endCursor) : null;
    if (next !== null && next === cursor) break;
    cursor = next;
    if (cursor !== null && pages >= maxDeltaPages) { truncated = true; break; }
    if (cursor !== null && cost) await budget.reserve(cost.requested);
  } while (cursor !== null);

  const ids = [...tagsById.keys()];
  for (let offset = 0; offset < ids.length; offset += FRONT_DETAIL_BATCH) {
    const batch = ids.slice(offset, offset + FRONT_DETAIL_BATCH);
    await budget.reserve(batch.length * DETAIL_POINTS_PER_PRODUCT);
    const { data, cost } = await graphqlWithCost(shop, access, `query FrontInventoryDetails($ids: [ID!]!) {
      shop { currencyCode }
      nodes(ids: $ids) {
        ... on Product { id featuredMedia { preview { image { url(transform: { maxWidth: ${FRONT_PHOTO_PX}, maxHeight: ${FRONT_PHOTO_PX} }) } } } conditionMetafield: metafield(namespace: "custom", key: "condition") { value } }
      }
    }`, { ids: batch });
    budget.note(cost);
    const code = data.shop === null || data.shop === undefined ? null : object(data.shop).currencyCode;
    if (typeof code === "string" && /^[A-Z]{3}$/.test(code)) currencyCode = code;
    if (Array.isArray(data.nodes)) {
      for (const value of data.nodes) {
        if (value === null) continue;
        const product = object(value);
        const id = string(product.id);
        details.set(id, { imageUrl: featuredImageUrl(product), condition: productCondition({ ...product, tags: tagsById.get(id) ?? [] }) });
      }
    }
  }
  const items = candidates.map(({ tags, ...item }): FrontItem => {
    const detail = details.get(item.id);
    return { ...item, imageUrl: detail?.imageUrl ?? null, condition: detail?.condition ?? productCondition({ conditionMetafield: null, tags }), currencyCode: item.price === null ? null : currencyCode };
  });
  return { touchedProductIds, items, canWrite, scannedProducts: seen.size, truncated };
}

export type UpdatedFrontLocation = {
  shop: string;
  productId: string;
  variantId: string;
  sku: string;
  locationCode: string;
};

/**
 * Updates a product variant's SKU in Shopify so its trailing FOH location code
 * matches `locationCode` (replacing an existing code or appending one).
 */
export async function updateVariantFrontLocation(
  shop: string,
  access: string,
  input: { productId: string; variantId: string; locationCode: string },
): Promise<UpdatedFrontLocation> {
  if (!/^gid:\/\/shopify\/Product\/\d+$/.test(input.productId)) {
    throw new ConvexError("Invalid Shopify product.");
  }
  if (!/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(input.variantId)) {
    throw new ConvexError("Invalid Shopify variant.");
  }
  const target = parseFrontLocation(input.locationCode);
  if (!target || target.index !== 0) {
    throw new ConvexError("Invalid shelf location code.");
  }

  const readData = await graphql(shop, access, `query ReadVariantSku($id: ID!) {
    productVariant(id: $id) { id sku product { id } }
  }`, { id: input.variantId });
  const variant = readData.productVariant === null || readData.productVariant === undefined
    ? null
    : object(readData.productVariant);
  if (!variant || variant.id !== input.variantId) {
    throw new ConvexError("Shopify variant was not found.");
  }
  const ownerProduct = variant.product === null || variant.product === undefined ? null : object(variant.product);
  if (ownerProduct?.id !== input.productId) {
    throw new ConvexError("Variant does not belong to that Shopify product.");
  }
  const currentSku = typeof variant.sku === "string" ? variant.sku : "";
  const nextSku = rewriteSkuForFrontLocation(currentSku, target.code);

  const writeData = await graphql(shop, access, `mutation SetVariantFrontSku($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id sku }
      userErrors { field message }
    }
  }`, {
    productId: input.productId,
    variants: [{ id: input.variantId, inventoryItem: { sku: nextSku } }],
  });

  const payload = object(writeData.productVariantsBulkUpdate);
  const userErrors = Array.isArray(payload.userErrors) ? payload.userErrors : [];
  if (userErrors.length > 0) {
    const first = object(userErrors[0]);
    throw new ConvexError(typeof first.message === "string" && first.message.trim()
      ? first.message.trim()
      : "Shopify could not update that SKU.");
  }
  const updatedList = Array.isArray(payload.productVariants) ? payload.productVariants : [];
  const updated = updatedList
    .map((entry) => object(entry))
    .find((entry) => entry.id === input.variantId);
  // Report only what Shopify confirms it saved.
  if (!updated || typeof updated.sku !== "string") {
    throw new ConvexError("Shopify didn't confirm the SKU change. Refresh to check where the item is.");
  }
  const savedSku = updated.sku.trim();
  return {
    shop,
    productId: input.productId,
    variantId: input.variantId,
    sku: savedSku,
    locationCode: target.code,
  };
}
