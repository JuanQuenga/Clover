import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { describe, expect, test, vi } from "vitest";
import schema from "./schema";
import { MAX_RETAIL_PREF_BYTES } from "./prefSync";

const modules = import.meta.glob("./**/*.ts");
const shop = "example-store.myshopify.com";
type Synced = { value: string; editedAt: number };
const getRetail = makeFunctionReference<"query", { shop: string }, { layout: Synced | null; locations: Synced | null } | null>("prefSync:getRetailPrefs");
const setRetail = makeFunctionReference<"mutation", { shop: string; field: "layout" | "locations"; value: string; editedAt: number; live?: boolean }, Synced>("prefSync:setRetailPref");
const getBrand = makeFunctionReference<"query", Record<string, never>, Synced | null>("prefSync:getBrandPref");
const setBrand = makeFunctionReference<"mutation", { value: string; editedAt: number }, Synced>("prefSync:setBrandPref");
const redactShop = makeFunctionReference<"mutation", { shop: string }, null>("shopifyCompliance:redactShop");

function setup() {
  const t = convexTest(schema, modules);
  const alice = t.withIdentity({ subject: "alice", tokenIdentifier: "clerk|alice" });
  const bob = t.withIdentity({ subject: "bob", tokenIdentifier: "clerk|bob" });
  const eve = t.withIdentity({ subject: "eve", tokenIdentifier: "clerk|eve" });
  return { t, alice, bob, eve };
}
async function connect(t: ReturnType<typeof convexTest>, owner: string) {
  await t.run(async (ctx) => { await ctx.db.insert("shopifyConnections", { ownerTokenIdentifier: owner, shop }); });
}

describe("synced Retail setup", () => {
  test("is shared by every account connected to the store, and hidden from others", async () => {
    const { t, alice, bob, eve } = setup();
    await connect(t, "clerk|alice");
    await connect(t, "clerk|bob");
    await alice.mutation(setRetail, { shop, field: "layout", value: "{\"order\":[\"D1\"]}", editedAt: 100 });
    expect(await bob.query(getRetail, { shop })).toEqual({ layout: { value: "{\"order\":[\"D1\"]}", editedAt: 100 }, locations: null });
    expect(await eve.query(getRetail, { shop })).toBeNull();
    await expect(eve.mutation(setRetail, { shop, field: "layout", value: "{}", editedAt: 200 })).rejects.toThrow("isn't connected");
  });

  test("keeps the latest edit and caps edit times at the server's clock", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      const { t, alice, bob } = setup();
      await connect(t, "clerk|alice");
      await connect(t, "clerk|bob");
      await alice.mutation(setRetail, { shop, field: "locations", value: "[1]", editedAt: 5_000 });
      // An older edit (say, made offline) gets the newer value back instead.
      expect(await bob.mutation(setRetail, { shop, field: "locations", value: "[0]", editedAt: 4_000 })).toEqual({ value: "[1]", editedAt: 5_000 });
      // A clock far ahead counts as now, so it can't lock out later edits.
      expect(await bob.mutation(setRetail, { shop, field: "locations", value: "[2]", editedAt: 99_999_999 })).toEqual({ value: "[2]", editedAt: 10_000 });
      vi.setSystemTime(11_000);
      expect(await alice.mutation(setRetail, { shop, field: "locations", value: "[3]", editedAt: 10_500 })).toEqual({ value: "[3]", editedAt: 10_500 });
      // A live edit is timed by the server, so a computer whose clock runs behind still wins.
      vi.setSystemTime(12_000);
      expect(await bob.mutation(setRetail, { shop, field: "locations", value: "[4]", editedAt: 1_000, live: true })).toEqual({ value: "[4]", editedAt: 12_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("refuses invalid or oversized values and is removed when the shop is redacted", async () => {
    const { t, alice } = setup();
    await connect(t, "clerk|alice");
    await expect(alice.mutation(setRetail, { shop, field: "layout", value: "{nope", editedAt: 1 })).rejects.toThrow();
    await expect(alice.mutation(setRetail, { shop, field: "layout", value: JSON.stringify("x".repeat(MAX_RETAIL_PREF_BYTES)), editedAt: 1 })).rejects.toThrow("too large");
    await alice.mutation(setRetail, { shop, field: "layout", value: "{}", editedAt: 1 });
    await t.mutation(redactShop, { shop });
    expect(await t.run((ctx) => ctx.db.query("retailFloorPrefs").collect())).toEqual([]);
  });
});

describe("synced toolbar brand", () => {
  test("follows the account, not the store", async () => {
    const { alice, bob } = setup();
    expect(await alice.query(getBrand, {})).toBeNull();
    await alice.mutation(setBrand, { value: "{\"name\":\"Shop Tools\"}", editedAt: 1 });
    expect(await alice.query(getBrand, {})).toEqual({ value: "{\"name\":\"Shop Tools\"}", editedAt: 1 });
    expect(await bob.query(getBrand, {})).toBeNull();
  });

  test("requires sign-in", async () => {
    const { t } = setup();
    await expect(t.query(getBrand, {})).rejects.toThrow("Sign in");
  });
});
