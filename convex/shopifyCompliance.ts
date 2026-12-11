import { v } from "convex/values";
import { makeFunctionReference } from "convex/server";
import { internalMutation } from "./_generated/server";

const BATCH_SIZE = 100;
const redactShopReference = makeFunctionReference<"mutation", { shop: string }, null>("shopifyCompliance:redactShop");

export const redactShop = internalMutation({
  args: { shop: v.string() },
  returns: v.null(),
  handler: async (ctx, { shop }) => {
    const connections = await ctx.db.query("shopifyConnections")
      .withIndex("by_shop", (q) => q.eq("shop", shop))
      .take(BATCH_SIZE);
    const states = await ctx.db.query("shopifyOAuthStates")
      .withIndex("by_shop", (q) => q.eq("shop", shop))
      .take(BATCH_SIZE);
    const hiddenProducts = await ctx.db.query("shopifyHiddenProducts")
      .withIndex("by_shop", (q) => q.eq("shop", shop))
      .take(BATCH_SIZE);
    const retailPrefs = await ctx.db.query("retailFloorPrefs")
      .withIndex("by_shop_and_field", (q) => q.eq("shop", shop))
      .take(BATCH_SIZE);
    const installation = await ctx.db.query("shopifyEmbeddedInstallations")
      .withIndex("by_shop", (q) => q.eq("shop", shop)).unique();
    const store = await ctx.db.query("shopifyStores").withIndex("by_shop", (q) => q.eq("shop", shop)).unique();
    const frontCache = await ctx.db.query("shopifyFrontInventoryCache")
      .withIndex("by_shop", (q) => q.eq("shop", shop)).unique();
    for (const row of [...connections, ...states, ...hiddenProducts, ...retailPrefs]) await ctx.db.delete(row._id);
    if (installation) await ctx.db.delete(installation._id);
    if (store) await ctx.db.delete(store._id);
    if (frontCache) await ctx.db.delete(frontCache._id);
    if (connections.length === BATCH_SIZE || states.length === BATCH_SIZE || hiddenProducts.length === BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, redactShopReference, { shop });
    }
    return null;
  },
});
