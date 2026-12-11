import { ConvexError, v } from "convex/values";
import { makeFunctionReference } from "convex/server";
import { internalAction, internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { decryptToken, encryptToken, storeAad } from "./shopifyHelpers";

const tokenFields = {
  encryptedAccessToken: v.string(), encryptedRefreshToken: v.string(),
  expiresAt: v.number(), refreshExpiresAt: v.number(),
};
export const MAX_HIDDEN_PRODUCTS = 500;
/** A franchise can connect each of its stores to one Volt account. */
export const MAX_SHOPIFY_STORES = 5;
const storeLimitMessage = `You can connect up to ${MAX_SHOPIFY_STORES} Shopify stores. Disconnect one first.`;
const storeFor = (ctx: QueryCtx, shop: string) =>
  ctx.db.query("shopifyStores").withIndex("by_shop", q => q.eq("shop", shop)).unique();
const connections = (ctx: QueryCtx, owner: string) =>
  ctx.db.query("shopifyConnections").withIndex("by_ownerTokenIdentifier", q => q.eq("ownerTokenIdentifier", owner));
/** The owner's connection to `shop`, or their first-connected store when no shop is named (older extensions). */
export function connectionFor(ctx: QueryCtx, owner: string, shop?: string) {
  return shop === undefined ? connections(ctx, owner).first()
    : ctx.db.query("shopifyConnections").withIndex("by_ownerTokenIdentifier_and_shop", q => q.eq("ownerTokenIdentifier", owner).eq("shop", shop)).unique();
}
async function atStoreLimit(ctx: QueryCtx, owner: string, shop: string) {
  const rows = await connections(ctx, owner).take(MAX_SHOPIFY_STORES + 1);
  return rows.filter(row => row.shop !== shop).length >= MAX_SHOPIFY_STORES;
}
/** Removes an account from a store, and the store's shared token once no account uses it. */
export async function removeConnection(ctx: MutationCtx, row: Doc<"shopifyConnections">) {
  await ctx.db.delete(row._id);
  const remaining = await ctx.db.query("shopifyConnections").withIndex("by_shop", q => q.eq("shop", row.shop)).first();
  const store = remaining ? null : await storeFor(ctx, row.shop);
  if (store) await ctx.db.delete(store._id);
}
const storeValidator = v.object({
  _id: v.id("shopifyStores"), _creationTime: v.number(), shop: v.string(),
  ...tokenFields, refreshLease: v.optional(v.object({ nonce: v.string(), expiresAt: v.number() })),
});
export const begin = internalMutation({
  args: { ownerTokenIdentifier: v.string(), shop: v.string(), state: v.string(), browserNonceHash: v.string() }, returns: v.null(),
  handler: async (ctx, args) => {
    if (await atStoreLimit(ctx, args.ownerTokenIdentifier, args.shop)) throw new ConvexError(storeLimitMessage);
    const old = await ctx.db.query("shopifyOAuthStates").withIndex("by_ownerTokenIdentifier", q => q.eq("ownerTokenIdentifier", args.ownerTokenIdentifier)).unique();
    if (old) await ctx.db.delete(old._id);
    await ctx.db.insert("shopifyOAuthStates", { ...args, expiresAt: Date.now() + 10 * 60000 });
    return null;
  },
});
export const consume = internalMutation({
  args: { state: v.string(), shop: v.string(), browserNonceHash: v.string() },
  returns: v.object({ id: v.id("shopifyOAuthStates"), ownerTokenIdentifier: v.string() }),
  handler: async (ctx, args) => {
    const row = await ctx.db.query("shopifyOAuthStates").withIndex("by_state", q => q.eq("state", args.state)).unique();
    if (!row || row.shop !== args.shop || row.browserNonceHash !== args.browserNonceHash
      || row.expiresAt <= Date.now() || row.consumedAt !== undefined) throw new ConvexError("Shopify connection request expired. Start again.");
    await ctx.db.patch(row._id, { consumedAt: Date.now() });
    return { id: row._id, ownerTokenIdentifier: row.ownerTokenIdentifier };
  },
});
/** Returns whether the account is now connected. `shop` comes from Shopify's signed callback. */
export const finish = internalMutation({
  args: { stateId: v.id("shopifyOAuthStates"), shop: v.string(), ...tokenFields }, returns: v.boolean(),
  handler: async (ctx, { stateId, shop, ...tokens }) => {
    // Shopify retired the store's previous token when it issued this one, so the new token
    // replaces the shared one for every connected account even if this account's connect fails.
    const store = await storeFor(ctx, shop);
    if (store) await ctx.db.patch(store._id, { ...tokens, refreshLease: undefined });
    const state = await ctx.db.get(stateId);
    if (!state || state.shop !== shop || state.consumedAt === undefined || state.expiresAt <= Date.now()) return false;
    // Reconnecting keeps the account's existing row, so the first-connected store
    // (the default for clients that don't pass a shop) stays first. Other stores are kept.
    if (!await connectionFor(ctx, state.ownerTokenIdentifier, shop)) {
      if (await atStoreLimit(ctx, state.ownerTokenIdentifier, shop)) return false;
      await ctx.db.insert("shopifyConnections", { ownerTokenIdentifier: state.ownerTokenIdentifier, shop });
    }
    if (!store) await ctx.db.insert("shopifyStores", { ...tokens, shop });
    await ctx.db.delete(stateId);
    return true;
  },
});
/** The shared token of a store the account is connected to. */
export const read = internalQuery({
  args: { ownerTokenIdentifier: v.string(), shop: v.optional(v.string()) }, returns: v.union(storeValidator, v.null()),
  handler: async (ctx, args) => {
    const connection = await connectionFor(ctx, args.ownerTokenIdentifier, args.shop);
    return connection ? storeFor(ctx, connection.shop) : null;
  },
});
export const leaseRefresh = internalMutation({
  args: { storeId: v.id("shopifyStores"), nonce: v.string() }, returns: v.boolean(),
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.storeId);
    if (!row) throw new ConvexError("Store disconnected.");
    if (row.expiresAt > Date.now() + 60000 || (row.refreshLease && row.refreshLease.expiresAt > Date.now())) return false;
    await ctx.db.patch(row._id, { refreshLease: { nonce: args.nonce, expiresAt: Date.now() + 60000 } });
    return true;
  },
});
export const finishRefresh = internalMutation({
  args: { storeId: v.id("shopifyStores"), nonce: v.string(), tokens: v.union(v.object(tokenFields), v.null()) }, returns: v.null(),
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.storeId);
    if (!row || row.refreshLease?.nonce !== args.nonce) throw new ConvexError("Shopify connection changed. Try again.");
    await ctx.db.patch(row._id, { ...(args.tokens ?? {}), refreshLease: undefined });
    return null;
  },
});
export const hiddenProductIds = internalQuery({
  args: { ownerTokenIdentifier: v.string(), shop: v.string() }, returns: v.array(v.string()),
  handler: async (ctx, args) => {
    const rows = await ctx.db.query("shopifyHiddenProducts")
      .withIndex("by_ownerTokenIdentifier_and_shop_and_productId", q => q.eq("ownerTokenIdentifier", args.ownerTokenIdentifier).eq("shop", args.shop))
      .take(MAX_HIDDEN_PRODUCTS);
    return rows.map(row => row.productId);
  },
});

const frontInventoryCacheValidator = v.object({
  shop: v.string(),
  itemsJson: v.string(),
  scannedProducts: v.number(),
  truncated: v.boolean(),
  canWrite: v.boolean(),
  syncedAt: v.number(),
  fullSyncedAt: v.number(),
});

export const readFrontInventoryCache = internalQuery({
  args: { shop: v.string() },
  returns: v.union(frontInventoryCacheValidator, v.null()),
  handler: async (ctx, { shop }) => {
    const row = await ctx.db.query("shopifyFrontInventoryCache")
      .withIndex("by_shop", (q) => q.eq("shop", shop))
      .unique();
    if (!row) return null;
    return {
      shop: row.shop,
      itemsJson: row.itemsJson,
      scannedProducts: row.scannedProducts,
      truncated: row.truncated,
      canWrite: row.canWrite,
      syncedAt: row.syncedAt,
      fullSyncedAt: row.fullSyncedAt,
    };
  },
});

export const writeFrontInventoryCache = internalMutation({
  args: frontInventoryCacheValidator,
  returns: v.null(),
  handler: async (ctx, args) => {
    // Keep cache row safely under Convex's 1 MiB document ceiling.
    if (new TextEncoder().encode(args.itemsJson).byteLength > 700_000) return null;
    const existing = await ctx.db.query("shopifyFrontInventoryCache")
      .withIndex("by_shop", (q) => q.eq("shop", args.shop))
      .unique();
    if (existing) await ctx.db.patch(existing._id, args);
    else await ctx.db.insert("shopifyFrontInventoryCache", args);
    return null;
  },
});

export const touchFrontInventoryCache = internalMutation({
  args: { shop: v.string(), syncedAt: v.number(), canWrite: v.boolean() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("shopifyFrontInventoryCache")
      .withIndex("by_shop", (q) => q.eq("shop", args.shop))
      .unique();
    if (existing) {
      await ctx.db.patch(existing._id, { syncedAt: args.syncedAt, canWrite: args.canWrite });
    }
    return null;
  },
});

export const patchFrontInventoryItem = internalMutation({
  args: { shop: v.string(), variantId: v.string(), sku: v.string(), locationCode: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("shopifyFrontInventoryCache")
      .withIndex("by_shop", (q) => q.eq("shop", args.shop))
      .unique();
    if (!existing) return null;
    try {
      const items = JSON.parse(existing.itemsJson) as Array<{ variantId?: string; sku?: string; locationCode?: string; updatedAt?: string }>;
      if (!Array.isArray(items)) return null;
      let changed = false;
      const nowIso = new Date().toISOString();
      for (const item of items) {
        if (item.variantId === args.variantId) {
          item.sku = args.sku;
          item.locationCode = args.locationCode;
          item.updatedAt = nowIso;
          changed = true;
        }
      }
      if (changed) {
        await ctx.db.patch(existing._id, { itemsJson: JSON.stringify(items) });
      }
    } catch {
      return null;
    }
    return null;
  },
});

const legacyFields = { ownerTokenIdentifier: v.string(), shop: v.string(), ...tokenFields };
const legacyConnectionsReference = makeFunctionReference<"query", Record<string, never>, Array<{ ownerTokenIdentifier: string; shop: string } & Tokens>>("shopifyStore:legacyConnections");
const adoptStoreReference = makeFunctionReference<"mutation", { shop: string; tokens: Tokens }, null>("shopifyStore:adoptStore");
type Tokens = Pick<Doc<"shopifyStores">, "encryptedAccessToken" | "encryptedRefreshToken" | "expiresAt" | "refreshExpiresAt">;
export const legacyConnections = internalQuery({
  args: {}, returns: v.array(v.object(legacyFields)),
  handler: async (ctx) => (await ctx.db.query("shopifyConnections").take(1000)).flatMap(row =>
    row.encryptedAccessToken === undefined || row.encryptedRefreshToken === undefined || row.expiresAt === undefined || row.refreshExpiresAt === undefined ? []
      : [{ ownerTokenIdentifier: row.ownerTokenIdentifier, shop: row.shop, encryptedAccessToken: row.encryptedAccessToken, encryptedRefreshToken: row.encryptedRefreshToken, expiresAt: row.expiresAt, refreshExpiresAt: row.refreshExpiresAt }]),
});
export const adoptStore = internalMutation({
  args: { shop: v.string(), tokens: v.object(tokenFields) }, returns: v.null(),
  handler: async (ctx, { shop, tokens }) => {
    const rows = await ctx.db.query("shopifyConnections").withIndex("by_shop", q => q.eq("shop", shop)).take(1000);
    // Skip stores disconnected or redacted since the snapshot, and stores connected since the deploy (their token is newer).
    if (rows.length && !await storeFor(ctx, shop)) await ctx.db.insert("shopifyStores", { shop, ...tokens });
    for (const row of rows) {
      await ctx.db.patch(row._id, { encryptedAccessToken: undefined, encryptedRefreshToken: undefined, expiresAt: undefined, refreshExpiresAt: undefined, refreshLease: undefined });
    }
    return null;
  },
});
/** One-time move of per-account tokens into shopifyStores; run right after deploying shared stores. */
export const migrateSharedStores = internalAction({
  args: {}, returns: v.null(),
  handler: async (ctx) => {
    const newest = new Map<string, { ownerTokenIdentifier: string; shop: string } & Tokens>();
    for (const row of await ctx.runQuery(legacyConnectionsReference, {})) {
      // Only a store's most recently minted token still refreshes.
      if (row.expiresAt > (newest.get(row.shop)?.expiresAt ?? -Infinity)) newest.set(row.shop, row);
    }
    for (const row of newest.values()) {
      const from = `${row.ownerTokenIdentifier}|${row.shop}`;
      // Throws on a decryption failure so a misconfigured key can't discard recoverable tokens.
      const [access, refresh] = await Promise.all([decryptToken(row.encryptedAccessToken, from), decryptToken(row.encryptedRefreshToken, from)]);
      await ctx.runMutation(adoptStoreReference, { shop: row.shop, tokens: {
        encryptedAccessToken: await encryptToken(access, storeAad(row.shop)), encryptedRefreshToken: await encryptToken(refresh, storeAad(row.shop)),
        expiresAt: row.expiresAt, refreshExpiresAt: row.refreshExpiresAt,
      } });
    }
    return null;
  },
});
