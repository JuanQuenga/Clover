import { ConvexError, v } from "convex/values";
import { mutation, query, type QueryCtx } from "./_generated/server";
import { shopDomain } from "./shopifyHelpers";
import { connectionFor } from "./shopifyStore";

/**
 * Settings the extension keeps in chrome.storage.local, synced so they follow
 * the user (toolbar name and icon) or the store (Retail locations and layout)
 * to every computer. Values are the extension's own JSON; it validates them
 * when applying. The latest edit wins: a live edit is timed here, so a
 * computer whose clock runs behind can't lose it; an edit saved offline
 * keeps the time it was made.
 */

/** A store's layout lists every shelved product's variant ID; 2,000 of them fit easily. */
export const MAX_RETAIL_PREF_BYTES = 256 * 1024;
/** A custom icon is a data URL of up to 256 KiB, plus the name. */
export const MAX_BRAND_PREF_BYTES = 272 * 1024;

const retailField = v.union(v.literal("layout"), v.literal("locations"));
const syncedValue = v.object({ value: v.string(), editedAt: v.number() });

function checkValue(value: string, limit: number) {
  if (new TextEncoder().encode(value).byteLength > limit) throw new ConvexError("This setting is too large to sync.");
  try {
    JSON.parse(value);
  } catch {
    throw new ConvexError("This setting couldn't be synced.");
  }
}

/** Live edits are timed now; an offline edit's time is capped, so a clock running ahead can't make it win over later ones. */
function editTime(editedAt: number, live: boolean | undefined): number {
  if (!Number.isFinite(editedAt) || editedAt <= 0) throw new ConvexError("This setting couldn't be synced.");
  return live ? Date.now() : Math.min(editedAt, Date.now());
}

async function connectedShop(ctx: QueryCtx, input: string) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new ConvexError("Sign in to sync Retail.");
  const connection = await connectionFor(ctx, identity.tokenIdentifier, shopDomain(input));
  return connection ? { shop: connection.shop, owner: identity.tokenIdentifier } : null;
}

function retailRow(ctx: QueryCtx, shop: string, field: "layout" | "locations") {
  return ctx.db.query("retailFloorPrefs").withIndex("by_shop_and_field", (q) => q.eq("shop", shop).eq("field", field)).unique();
}

/** A store's synced Retail setup, or null when this account isn't connected to it. */
export const getRetailPrefs = query({
  args: { shop: v.string() },
  returns: v.union(v.null(), v.object({ layout: v.union(syncedValue, v.null()), locations: v.union(syncedValue, v.null()) })),
  handler: async (ctx, args) => {
    const access = await connectedShop(ctx, args.shop);
    if (!access) return null;
    const [layout, locations] = await Promise.all([retailRow(ctx, access.shop, "layout"), retailRow(ctx, access.shop, "locations")]);
    return {
      layout: layout ? { value: layout.value, editedAt: layout.editedAt } : null,
      locations: locations ? { value: locations.value, editedAt: locations.editedAt } : null,
    };
  },
});

/** Saves one part of a store's Retail setup unless a later edit is already saved; returns what's saved. */
export const setRetailPref = mutation({
  args: { shop: v.string(), field: retailField, value: v.string(), editedAt: v.number(), live: v.optional(v.boolean()) },
  returns: syncedValue,
  handler: async (ctx, args) => {
    const access = await connectedShop(ctx, args.shop);
    if (!access) throw new ConvexError(`${shopDomain(args.shop)} isn't connected to Clover. Connect it in Clover settings.`);
    checkValue(args.value, MAX_RETAIL_PREF_BYTES);
    const editedAt = editTime(args.editedAt, args.live);
    const row = await retailRow(ctx, access.shop, args.field);
    if (row && row.editedAt >= editedAt) return { value: row.value, editedAt: row.editedAt };
    if (row) await ctx.db.patch(row._id, { value: args.value, editedAt, updatedBy: access.owner });
    else await ctx.db.insert("retailFloorPrefs", { shop: access.shop, field: args.field, value: args.value, editedAt, updatedBy: access.owner });
    return { value: args.value, editedAt };
  },
});

async function brandRow(ctx: QueryCtx) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new ConvexError("Sign in to sync your extension name and icon.");
  const row = await ctx.db.query("extensionBrandPrefs")
    .withIndex("by_ownerTokenIdentifier", (q) => q.eq("ownerTokenIdentifier", identity.tokenIdentifier))
    .unique();
  return { owner: identity.tokenIdentifier, row };
}

/** The account's synced toolbar name and icon, or null before it saves one. */
export const getBrandPref = query({
  args: {},
  returns: v.union(syncedValue, v.null()),
  handler: async (ctx) => {
    const { row } = await brandRow(ctx);
    return row ? { value: row.value, editedAt: row.editedAt } : null;
  },
});

/** Saves the account's toolbar name and icon unless a later edit is already saved; returns what's saved. */
export const setBrandPref = mutation({
  args: { value: v.string(), editedAt: v.number(), live: v.optional(v.boolean()) },
  returns: syncedValue,
  handler: async (ctx, args) => {
    checkValue(args.value, MAX_BRAND_PREF_BYTES);
    const editedAt = editTime(args.editedAt, args.live);
    const { owner, row } = await brandRow(ctx);
    if (row && row.editedAt >= editedAt) return { value: row.value, editedAt: row.editedAt };
    if (row) await ctx.db.patch(row._id, { value: args.value, editedAt });
    else await ctx.db.insert("extensionBrandPrefs", { ownerTokenIdentifier: owner, value: args.value, editedAt });
    return { value: args.value, editedAt };
  },
});
