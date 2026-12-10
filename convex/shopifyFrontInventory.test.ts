import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "./schema";
import { parseFrontLocation, rewriteSkuForFrontLocation } from "./shopifyFrontLocation";
import { encryptToken, fetchFrontInventory, MAX_FRONT_ITEMS, MAX_FRONT_PAGES, storeAad, updateVariantFrontLocation, type FrontInventory } from "./shopifyHelpers";

const modules = import.meta.glob("./**/*.ts");
const shop = "example-store.myshopify.com";
const owner = "clerk|alice";
const listFront = makeFunctionReference<"action", { shop?: string }, FrontInventory>("shopifyAudit:listFrontInventory");
const setHidden = makeFunctionReference<"mutation", { productId: string; title: string; hidden: boolean }, null>("shopifyAudit:setProductHidden");

type Variant = { id?: string; sku: string | null; price?: string | null };
function node(id: string, variants: Variant[], extra: Record<string, unknown> = {}) {
  return {
    id: `gid://shopify/Product/${id}`, legacyResourceId: id, title: `Product ${id}`, status: "ACTIVE", totalInventory: 1, tags: [], updatedAt: "2026-11-20T10:00:00Z",
    variants: { nodes: variants.map((variant, index) => ({ id: variant.id ?? `gid://shopify/ProductVariant/${id}${index}`, sku: variant.sku, price: variant.price === undefined ? "10.00" : variant.price })) },
    ...extra,
  };
}
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const page = (nodes: unknown[], next: string | null, extensions?: unknown, scopes?: string[]) => json({
  data: {
    ...(scopes ? { currentAppInstallation: { accessScopes: scopes.map(handle => ({ handle })) } } : {}),
    products: { nodes, pageInfo: { hasNextPage: next !== null, endCursor: next } },
  },
  ...(extensions ? { extensions } : {}),
});
const ALL_SCOPES = ["read_products", "write_products", "write_inventory"];
const detail = (id: string, extra: Record<string, unknown> = {}) => ({
  id: `gid://shopify/Product/${id}`, featuredMedia: { preview: { image: { url: `https://cdn.shopify.com/${id}.jpg` } } }, conditionMetafield: null, ...extra,
});
const details = (nodes: unknown[], currencyCode = "USD") => json({ data: { shop: { currencyCode }, nodes } });
const body = (mock: ReturnType<typeof vi.fn<typeof fetch>>, call: number) => JSON.parse(String(mock.mock.calls[call][1]?.body)) as { query: string; variables: Record<string, unknown> };
const noSleep = async () => undefined;

beforeEach(() => {
  vi.stubEnv("SHOPIFY_CLIENT_ID", "client-id");
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", "secret");
  vi.stubEnv("SHOPIFY_TOKEN_ENCRYPTION_KEY", "ab".repeat(32));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("front-of-store SKU locations", () => {
  test("reads the trailing location code after a dash", () => {
    expect(parseFrontLocation("12345-S1R1")).toEqual({ code: "S1R1", type: "S", unit: 1, row: 1, unitId: "S1", index: 6 });
    expect(parseFrontLocation("MI01-9028B-C1R1")).toMatchObject({ code: "C1R1", type: "C", unit: 1, row: 1, index: 11 });
    expect(parseFrontLocation(" ipad-s12r3 ")).toMatchObject({ code: "S12R3", unit: 12, row: 3, index: 5 });
    expect(parseFrontLocation("S1R2")).toMatchObject({ code: "S1R2", index: 0 });
    expect(parseFrontLocation("IP13-s1R1")).toMatchObject({ code: "S1R1", type: "S", unit: 1, row: 1, index: 5 });
    expect(parseFrontLocation("X-D01R04")).toMatchObject({ code: "D1R4", index: 2 });
  });
  test("rewrites or appends trailing shelf codes cleanly", () => {
    expect(rewriteSkuForFrontLocation("IP13-128-s1R1", "D1R2")).toBe("IP13-128-D1R2");
    // No dash: a supplier number that ends like a code is kept, and the location is added after it.
    expect(rewriteSkuForFrontLocation("CAM-12C2R2", "s1r1")).toBe("CAM-12C2R2-S1R1");
    expect(rewriteSkuForFrontLocation("S1R1", "D1R4")).toBe("D1R4");
    expect(rewriteSkuForFrontLocation("PS5-SLIM-001", "S1R2")).toBe("PS5-SLIM-001-S1R2");
    expect(rewriteSkuForFrontLocation("PS5-SLIM-", "S1R2")).toBe("PS5-SLIM-S1R2");
    expect(rewriteSkuForFrontLocation("", "C1R1")).toBe("C1R1");
    expect(() => rewriteSkuForFrontLocation("ABC", "BAD")).toThrow("Invalid front-of-house location code");
  });
  test("ignores codes inside words, missing parts, zeros, and other letters", () => {
    for (const sku of [null, undefined, "", "IPHONE-13", "CLASS1R1", "S1R1-USED", "S1-R1", "SR1", "S1R", "X1R1", "S0R1", "S1R0", "D100R1", "PROCASES1R1", "10042F1R3", "CAM-12C2R2", "PM-99812 D1R4", "ABC_C2R2", "ipad/s12r3"]) {
      expect(parseFrontLocation(sku)).toBeNull();
    }
  });
});

describe("front-of-store inventory scan", () => {
  test("pages through in-stock products, keeps located variants, and skips hidden and checkout listings", async () => {
    const mock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(page([
        node("1", [{ sku: "IP13-S1R1", price: "499.00" }, { sku: "IP13-128" }]),
        node("2", [{ sku: "CASE-77" }]),
        node("3", [{ sku: "WATCH D1R4" }], { tags: ["Checkout"] }),
        node("4", [{ sku: "TV-C2R2" }]),
      ], "cursor-1", undefined, ALL_SCOPES))
      .mockResolvedValueOnce(page([
        node("5", [{ sku: "10042-F1R3", price: null }, { sku: "10042-S2R1", price: "20.00" }], { tags: ["condition: Used - Good"] }),
        node("1", [{ sku: "IP13-S1R1" }]),
      ], null))
      .mockResolvedValueOnce(details([detail("1", { conditionMetafield: { value: "Like New" } }), detail("5", { featuredMedia: null })]));
    vi.stubGlobal("fetch", mock);
    const result = await fetchFrontInventory(shop, "access", new Set(["gid://shopify/Product/4"]), noSleep);
    expect(result).toMatchObject({ shop, truncated: false, scannedProducts: 5, canWrite: true });
    expect(result.items.map(item => [item.id, item.sku, item.locationCode])).toEqual([
      ["gid://shopify/Product/1", "IP13-S1R1", "S1R1"],
      ["gid://shopify/Product/5", "10042-F1R3", "F1R3"],
      ["gid://shopify/Product/5", "10042-S2R1", "S2R1"],
    ]);
    expect(result.items[0]).toEqual({
      id: "gid://shopify/Product/1", variantId: "gid://shopify/ProductVariant/10", title: "Product 1", status: "ACTIVE", totalInventory: 1,
      url: "https://admin.shopify.com/store/example-store/products/1", imageUrl: "https://cdn.shopify.com/1.jpg", price: "499.00", currencyCode: "USD",
      condition: "Like New", sku: "IP13-S1R1", locationCode: "S1R1", updatedAt: "2026-11-20T10:00:00Z",
    });
    // No price, no currency; the condition falls back to the product's tag.
    expect(result.items[1]).toMatchObject({ imageUrl: null, price: null, currencyCode: null, condition: "Used - Good" });
    expect(result.items[2]).toMatchObject({ price: "20.00", currencyCode: "USD" });

    const first = body(mock, 0);
    expect(first.query).toContain('query: "status:active inventory_total:>0", sortKey: UPDATED_AT, reverse: true');
    expect(first.variables).toEqual({ cursor: null });
    // Granted scopes ride along on the first page only.
    expect(first.query).toContain("currentAppInstallation { accessScopes { handle } }");
    expect(body(mock, 1).query).not.toContain("currentAppInstallation");
    expect(body(mock, 1).variables).toEqual({ cursor: "cursor-1" });
    // Photos and conditions are loaded only for the matches.
    expect(body(mock, 2).variables).toEqual({ ids: ["gid://shopify/Product/1", "gid://shopify/Product/5"] });
  });

  test("skips the detail request when nothing is shelved", async () => {
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(page([node("1", [{ sku: "PLAIN" }, { sku: null }])], null));
    vi.stubGlobal("fetch", mock);
    expect(await fetchFrontInventory(shop, "access", new Set(), noSleep)).toEqual({ shop, items: [], truncated: false, scannedProducts: 1, canWrite: false });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  test("reports write access only when both write_products and write_inventory are granted", async () => {
    const scan = async (scopes: string[] | undefined) => {
      const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(page([node("1", [{ sku: "PLAIN" }])], null, undefined, scopes));
      vi.stubGlobal("fetch", mock);
      const result = await fetchFrontInventory(shop, "access", new Set(), noSleep);
      // Detected on the first scan page even when nothing is shelved: no extra request.
      expect(mock).toHaveBeenCalledTimes(1);
      return result.canWrite;
    };
    expect(await scan(ALL_SCOPES)).toBe(true);
    expect(await scan(["write_products", "write_inventory"])).toBe(true);
    expect(await scan(["read_products"])).toBe(false);
    expect(await scan(["read_products", "write_products"])).toBe(false);
    expect(await scan(["read_products", "write_inventory"])).toBe(false);
    expect(await scan([])).toBe(false);
    expect(await scan(undefined)).toBe(false);
  });

  test("stops at the page cap and reports that more products remain", async () => {
    let call = 0;
    const mock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: { ids?: string[] } };
      if (variables.ids) return details(variables.ids.map(id => detail(id.split("/").pop() ?? "")));
      call++;
      return page([node(String(call), [{ sku: `SKU-S1R${(call % 3) + 1}` }])], `cursor-${call}`);
    });
    vi.stubGlobal("fetch", mock);
    const result = await fetchFrontInventory(shop, "access", new Set(), noSleep);
    expect(result.truncated).toBe(true);
    expect(result.scannedProducts).toBe(MAX_FRONT_PAGES);
    expect(result.items).toHaveLength(MAX_FRONT_PAGES);
    expect(call).toBe(MAX_FRONT_PAGES);
  });

  test("caps located items and stops scanning", async () => {
    const nodes = Array.from({ length: 100 }, (_, index) => node(String(index + 1), Array.from({ length: 5 }, (_, row) => ({ sku: `P${index}-S${row + 1}R1` }))));
    let pages = 0;
    const mock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: { ids?: string[] } };
      if (variables.ids) return details([]);
      pages++;
      return page(nodes.map(item => ({ ...item, id: `gid://shopify/Product/${pages}${item.legacyResourceId}`, legacyResourceId: `${pages}${item.legacyResourceId}` })), `cursor-${pages}`);
    });
    vi.stubGlobal("fetch", mock);
    const result = await fetchFrontInventory(shop, "access", new Set(), noSleep);
    expect(result.items).toHaveLength(MAX_FRONT_ITEMS);
    expect(result.truncated).toBe(true);
    // One more page shows there is more than the cap.
    expect(pages).toBe(MAX_FRONT_ITEMS / 500 + 1);
  });

  test("loads details for each full batch while the scan continues, with small photos", async () => {
    const calls: string[] = [];
    let firstBatchRequested!: () => void;
    const firstBatch = new Promise<void>((resolve) => { firstBatchRequested = resolve; });
    const mock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: { ids?: string[]; cursor?: string | null } };
      if (variables.ids) {
        calls.push(`details:${variables.ids.length}`);
        firstBatchRequested();
        return details(variables.ids.map(id => detail(id.split("/").pop() ?? "")));
      }
      calls.push(`page:${variables.cursor ?? "first"}`);
      if (!variables.cursor) return page(Array.from({ length: 100 }, (_, index) => node(String(index + 1), [{ sku: `A-S1R${(index % 3) + 1}` }])), "cursor-1");
      // The second page answers only once the first batch's details are on their way.
      await firstBatch;
      return page(Array.from({ length: 30 }, (_, index) => node(String(index + 101), [{ sku: "B-D1R1" }])), null);
    });
    vi.stubGlobal("fetch", mock);
    const result = await fetchFrontInventory(shop, "access", new Set(), noSleep);
    expect(calls).toEqual(["page:first", "page:cursor-1", "details:100", "details:30"]);
    expect(result.items).toHaveLength(130);
    expect(result.items.every(item => item.imageUrl !== null && item.currencyCode === "USD")).toBe(true);
    expect(body(mock, 2).query).toContain("url(transform: { maxWidth: 400, maxHeight: 400 })");
  });

  test("fails when a details batch fails, after the scan", async () => {
    const mock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: { ids?: string[]; cursor?: string | null } };
      if (variables.ids) return json({ errors: [{ message: "boom", extensions: { code: "INTERNAL" } }] });
      if (!variables.cursor) return page(Array.from({ length: 100 }, (_, index) => node(String(index + 1), [{ sku: "A-S1R1" }])), "cursor-1");
      return page([], null);
    });
    vi.stubGlobal("fetch", mock);
    await expect(fetchFrontInventory(shop, "access", new Set(), noSleep)).rejects.toThrow();
  });

  test("waits for Shopify's query budget between pages", async () => {
    vi.useFakeTimers();
    const cost = { requestedQueryCost: 802, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 302, restoreRate: 100 } };
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(page([node("1", [{ sku: "A-S1R1" }])], "cursor-1", { cost }))
      .mockResolvedValueOnce(page([], null, { cost }))
      .mockResolvedValueOnce(details([detail("1")])));
    const sleep = vi.fn(async () => undefined);
    await fetchFrontInventory(shop, "access", new Set(), sleep);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(5000);
  });

  test("details batches share the scan's query budget", async () => {
    vi.useFakeTimers();
    // After the first page the bucket holds 500 points and refills 50 a second; the next page reserves 400.
    const cost = { requestedQueryCost: 400, throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 500, restoreRate: 50 } };
    const mock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: { ids?: string[]; cursor?: string | null } };
      if (variables.ids) return details(variables.ids.map(id => detail(id.split("/").pop() ?? "")));
      if (!variables.cursor) return page(Array.from({ length: 100 }, (_, index) => node(String(index + 1), [{ sku: "A-S1R1" }])), "cursor-1", { cost });
      return page([], null, { cost });
    });
    vi.stubGlobal("fetch", mock);
    const sleep = vi.fn(async (_ms: number) => undefined);
    await fetchFrontInventory(shop, "access", new Set(), sleep);
    // The page fits; the details batch running beside it (about 300 points) waits for the rest to refill.
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0][0]).toBeGreaterThanOrEqual(3900);
  });

  test("rejects malformed product pages", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValueOnce(page([{ ...node("1", []), id: "gid://shopify/Collection/1" }], null)));
    await expect(fetchFrontInventory(shop, "access", new Set(), noSleep)).rejects.toThrow("invalid product ID");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValueOnce(page([node("1", [])], "same")).mockResolvedValueOnce(page([node("2", [])], "same")));
    await expect(fetchFrontInventory(shop, "access", new Set(), noSleep)).rejects.toThrow("did not advance");
  });

  test("the action requires a connected store and leaves out the account's hidden products", async () => {
    const t = convexTest(schema, modules);
    await expect(t.action(listFront, {})).rejects.toThrow("Sign in");
    const alice = t.withIdentity({ subject: "alice", tokenIdentifier: owner });
    await expect(alice.action(listFront, {})).rejects.toThrow("Connect your Shopify store");
    await t.run(async ctx => {
      await ctx.db.insert("shopifyConnections", { ownerTokenIdentifier: owner, shop });
      await ctx.db.insert("shopifyStores", {
        shop, encryptedAccessToken: await encryptToken("private-access", storeAad(shop)), encryptedRefreshToken: await encryptToken("private-refresh", storeAad(shop)),
        expiresAt: Date.now() + 3600000, refreshExpiresAt: Date.now() + 86400000,
      });
    });
    await alice.mutation(setHidden, { productId: "gid://shopify/Product/2", title: "Hidden", hidden: true });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { variables } = JSON.parse(String(init?.body)) as { variables: { ids?: string[] } };
      return variables.ids
        ? details(variables.ids.map(id => detail(id.split("/").pop() ?? "")))
        : page([node("1", [{ sku: "A-D1R1" }]), node("2", [{ sku: "B-D1R2" }])], null, undefined, ["read_products", "write_products"]);
    }));
    const result = await alice.action(listFront, { shop });
    expect(result.items.map(item => item.locationCode)).toEqual(["D1R1"]);
    expect(result.canWrite).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private-");
  });

  test("updateVariantFrontLocation rewrites the SKU in Shopify and surfaces missing write_products access clearly", async () => {
    const mock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({
        data: { productVariant: { id: "gid://shopify/ProductVariant/10", sku: "IP13-128-s1R1", product: { id: "gid://shopify/Product/1" } } },
      }))
      .mockResolvedValueOnce(json({
        data: { productVariantsBulkUpdate: { productVariants: [{ id: "gid://shopify/ProductVariant/10", sku: "IP13-128-D1R2" }], userErrors: [] } },
      }));
    vi.stubGlobal("fetch", mock);
    const updated = await updateVariantFrontLocation(shop, "access", {
      productId: "gid://shopify/Product/1",
      variantId: "gid://shopify/ProductVariant/10",
      locationCode: "d1r2",
    });
    expect(updated).toEqual({
      shop,
      productId: "gid://shopify/Product/1",
      variantId: "gid://shopify/ProductVariant/10",
      sku: "IP13-128-D1R2",
      locationCode: "D1R2",
    });
    expect(body(mock, 1).variables).toEqual({
      productId: "gid://shopify/Product/1",
      variants: [{ id: "gid://shopify/ProductVariant/10", inventoryItem: { sku: "IP13-128-D1R2" } }],
    });

    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({
        data: { productVariant: { id: "gid://shopify/ProductVariant/10", sku: "PLAIN-SKU", product: { id: "gid://shopify/Product/1" } } },
      }))
      .mockResolvedValueOnce(json({
        errors: [{ message: "Access denied for productVariantsBulkUpdate field.", extensions: { code: "ACCESS_DENIED" } }],
      })));
    await expect(updateVariantFrontLocation(shop, "access", {
      productId: "gid://shopify/Product/1",
      variantId: "gid://shopify/ProductVariant/10",
      locationCode: "S1R1",
    })).rejects.toThrow(/Reconnect your store.*write_products and write_inventory/);
  });
});

describe("front-of-store review fixes", () => {
  test("shows each variant's own stock, skips sold-out variants, and reads variants past the first page", async () => {
    const product = {
      ...node("7", []),
      totalInventory: 9,
      variants: {
        nodes: [
          { id: "gid://shopify/ProductVariant/71", sku: "JACKET-BLUE-S1R1", price: "40.00", inventoryQuantity: 0 },
          { id: "gid://shopify/ProductVariant/72", sku: "JACKET-RED-D1R1", price: "40.00", inventoryQuantity: 8 },
        ],
        pageInfo: { hasNextPage: true, endCursor: "variants-1" },
      },
    };
    const mock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(page([product], null))
      .mockResolvedValueOnce(json({ data: { product: { variants: {
        nodes: [{ id: "gid://shopify/ProductVariant/76", sku: "JACKET-GREEN-D1R4", price: "40.00", inventoryQuantity: 1 }],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } }))
      .mockResolvedValueOnce(details([detail("7")]));
    vi.stubGlobal("fetch", mock);
    const result = await fetchFrontInventory(shop, "access", new Set(), noSleep);
    expect(result.items.map(item => [item.variantId, item.locationCode, item.totalInventory])).toEqual([
      ["gid://shopify/ProductVariant/72", "D1R1", 8],
      ["gid://shopify/ProductVariant/76", "D1R4", 1],
    ]);
    expect(body(mock, 1).variables).toEqual({ id: "gid://shopify/Product/7", cursor: "variants-1" });
  });

  test("refuses to report a move Shopify didn't confirm", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({
        data: { productVariant: { id: "gid://shopify/ProductVariant/10", sku: "IP13-S1R1", product: { id: "gid://shopify/Product/1" } } },
      }))
      .mockResolvedValueOnce(json({ data: { productVariantsBulkUpdate: { productVariants: null, userErrors: [] } } })));
    await expect(updateVariantFrontLocation(shop, "access", {
      productId: "gid://shopify/Product/1",
      variantId: "gid://shopify/ProductVariant/10",
      locationCode: "D1R2",
    })).rejects.toThrow(/didn't confirm/);
  });

  test("listFrontInventory uses hot Convex cache (0 Shopify calls) and incremental updated_at delta sync", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("shopifyConnections", { ownerTokenIdentifier: owner, shop });
      await ctx.db.insert("shopifyStores", {
        shop,
        encryptedAccessToken: await encryptToken("access", storeAad(shop)),
        encryptedRefreshToken: await encryptToken("refresh", storeAad(shop)),
        expiresAt: Date.now() + 3_600_000,
        refreshExpiresAt: Date.now() + 86_400_000,
      });
    });
    const alice = t.withIdentity({ subject: "alice", tokenIdentifier: owner });

    // 1) Cold load runs full scan (2 fetch calls: page + details) and populates Convex cache.
    const mock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(page([
        node("1", [{ sku: "IP13-S1R1", price: "499.00" }]),
        node("2", [{ sku: "PS5-D1R1", price: "399.00" }]),
      ], null, undefined, ALL_SCOPES))
      .mockResolvedValueOnce(details([detail("1"), detail("2")]));
    vi.stubGlobal("fetch", mock);
    const first = await alice.action(listFront, {});
    expect(first.items.map((item) => item.id)).toEqual(["gid://shopify/Product/1", "gid://shopify/Product/2"]);
    expect(mock).toHaveBeenCalledTimes(2);

    // 2) Hot cache hit within 15s makes ZERO Shopify calls and still filters user's hidden products!
    await alice.mutation(setHidden, { productId: "gid://shopify/Product/2", title: "Product 2", hidden: true });
    vi.advanceTimersByTime(5_000);
    const hot = await alice.action(listFront, {});
    expect(hot.items.map((item) => item.id)).toEqual(["gid://shopify/Product/1"]);
    expect(mock).toHaveBeenCalledTimes(2);

    // 3) Warm cache hit (>15s, <6h) runs 1-page incremental updated_at delta sync (removing sold-out item 1, adding item 3).
    vi.advanceTimersByTime(30_000);
    mock
      .mockResolvedValueOnce(page([
        node("1", [{ sku: "IP13-S1R1", price: "499.00" }], { totalInventory: 0 }),
        node("3", [{ sku: "SWITCH-C1R1", price: "249.00" }]),
      ], null, undefined, ALL_SCOPES))
      .mockResolvedValueOnce(details([detail("3")]));
    const warm = await alice.action(listFront, {});
    expect(warm.items.map((item) => [item.id, item.locationCode])).toEqual([
      ["gid://shopify/Product/3", "C1R1"],
    ]);
    expect(body(mock, 2).query).toContain("FrontInventoryDelta");
    expect(String(body(mock, 2).variables.query)).toMatch(/^updated_at:>='/);
  });
});
