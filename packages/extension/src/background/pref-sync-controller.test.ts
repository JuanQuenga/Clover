import { describe, expect, test } from "vitest";
import { EXTENSION_BRAND_STORAGE_KEY } from "../domain/extension-brand";
import { SHOPIFY_FLOOR_LAYOUT_KEY, SHOPIFY_FLOOR_LOCATIONS_KEY } from "../domain/front-of-store";
import { SHOPIFY_ACTIVE_SHOP_KEY } from "../domain/shopify-audit";
import { ACTIVE_CLERK_SUBJECT_KEY } from "../cloud-scanner/active-account";
import { createPrefSyncController, PREF_SYNC_BACKUP_KEY, PREF_SYNC_PULL_INTERVAL_MS } from "./pref-sync-controller";

const shop = "example-store.myshopify.com";
type Synced = { value: string; editedAt: number };
type Listener = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void;

/** The backend: last edit wins; live edits are timed by its own clock. */
function fakeServer(clock = { now: 1_000 }) {
  const brand = new Map<string, Synced>();
  const retail = new Map<string, Synced>();
  let online = true;
  let brandGate: Promise<void> | null = null;
  const state = { account: "alice" };
  const save = (map: Map<string, Synced>, key: string, message: Record<string, unknown>) => {
    const editedAt = message.live === true ? clock.now : Math.min(message.editedAt as number, clock.now);
    const row = map.get(key);
    if (!row || row.editedAt < editedAt) map.set(key, { value: message.value as string, editedAt });
    return map.get(key);
  };
  return {
    brand, retail, clock, state,
    setOnline(value: boolean) { online = value; },
    /** Holds brand reads until the returned function is called. */
    holdBrandReads() { let release!: () => void; brandGate = new Promise((resolve) => { release = resolve; }); return () => { brandGate = null; release(); }; },
    async handle(message: Record<string, unknown>) {
      if (!online) return { success: false, error: "offline" };
      const account = state.account;
      switch (message.action) {
        case "prefSyncOffscreenGetBrand": {
          const synced = brand.get(account) ?? null;
          if (brandGate) await brandGate;
          return { success: true, value: { account, synced } };
        }
        case "prefSyncOffscreenSetBrand":
          if (message.account !== undefined && message.account !== account) return { success: false, error: "Clover account changed." };
          return { success: true, value: { account, synced: save(brand, account, message) } };
        case "prefSyncOffscreenGetRetail": return { success: true, value: { layout: retail.get(`${message.shop}:layout`) ?? null, locations: retail.get(`${message.shop}:locations`) ?? null } };
        case "prefSyncOffscreenSetRetail": return { success: true, value: save(retail, `${message.shop}:${message.field}`, message) };
        default: return { success: false, error: "unknown" };
      }
    },
  };
}

/** One computer: its own chrome.storage, sharing the server. */
function computer(server: ReturnType<typeof fakeServer>, initial: Record<string, unknown> = {}, clock = { now: 1_000 }) {
  const data: Record<string, unknown> = structuredClone(initial);
  const session: Record<string, unknown> = {};
  const listeners: Listener[] = [];
  const pick = (store: Record<string, unknown>, keys: string | string[]) => Object.fromEntries([keys].flat().filter((key) => key in store).map((key) => [key, structuredClone(store[key])]));
  const notify = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => { for (const listener of listeners) listener(changes, "local"); };
  const chromeApi = {
    storage: {
      local: {
        get: async (keys: string | string[]) => pick(data, keys),
        set: async (items: Record<string, unknown>) => {
          const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
          for (const [key, value] of Object.entries(items)) { changes[key] = { oldValue: data[key], newValue: structuredClone(value) }; data[key] = structuredClone(value); }
          notify(changes);
        },
        remove: async (keys: string | string[]) => {
          const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
          for (const key of [keys].flat()) { changes[key] = { oldValue: data[key] }; delete data[key]; }
          notify(changes);
        },
      },
      session: { get: async (keys: string | string[]) => pick(session, keys), set: async (items: Record<string, unknown>) => { Object.assign(session, items); } },
      onChanged: { addListener: (listener: Listener) => listeners.push(listener), removeListener: () => undefined },
    },
  } as unknown as typeof chrome;
  const sent: Record<string, unknown>[] = [];
  const controller = createPrefSyncController({
    chromeApi,
    extensionId: "ext",
    now: () => clock.now,
    sendOffscreenMessage: async (message) => { sent.push(message as Record<string, unknown>); return server.handle(message as Record<string, unknown>); },
  });
  controller.start();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  return { data, controller, chromeApi, sent, settle, clock };
}

const layout = (order: string[]) => ({ order, shelves: { S1R1: ["gid://shopify/ProductVariant/1", "gid://shopify/ProductVariant/2"] } });
const locations = [{ id: "S1", name: "Front wall", shelves: 3 }];

describe("pref sync", () => {
  test("a Retail layout edit reaches another computer without echoing back", async () => {
    const server = fakeServer();
    const a = computer(server);
    const b = computer(server, { [SHOPIFY_ACTIVE_SHOP_KEY]: shop });
    await a.chromeApi.storage.local.set({ [SHOPIFY_FLOOR_LAYOUT_KEY]: { [shop]: layout(["D1", "S1"]) } });
    await a.settle();
    expect(JSON.parse(server.retail.get(`${shop}:layout`)!.value)).toEqual(layout(["D1", "S1"]));

    await b.controller.pull({ force: true });
    await b.settle();
    expect(b.data[SHOPIFY_FLOOR_LAYOUT_KEY]).toEqual({ [shop]: layout(["D1", "S1"]) });
    expect(b.sent.filter((message) => message.action === "prefSyncOffscreenSetRetail")).toEqual([]);
  });

  test("the first computer's existing setup becomes the store's; later computers take it", async () => {
    const server = fakeServer();
    const a = computer(server, { [SHOPIFY_FLOOR_LOCATIONS_KEY]: { [shop]: locations } });
    await a.controller.pull({ shop });
    expect(JSON.parse(server.retail.get(`${shop}:locations`)!.value)).toEqual(locations);

    const b = computer(server, { [SHOPIFY_FLOOR_LOCATIONS_KEY]: { [shop]: [{ id: "C1", name: "Old", shelves: 2 }] } });
    await b.controller.pull({ shop });
    await b.settle();
    expect(b.data[SHOPIFY_FLOOR_LOCATIONS_KEY]).toEqual({ [shop]: locations });
    // The setup it replaced is kept.
    expect(b.data[PREF_SYNC_BACKUP_KEY]).toMatchObject({ [`locations:${shop}`]: { json: JSON.stringify([{ id: "C1", name: "Old", shelves: 2 }]) } });
  });

  test("an edit made offline is pushed on the next pull, unless a later edit won", async () => {
    const clock = { now: 1_000 };
    const server = fakeServer(clock);
    const a = computer(server, {}, clock);
    server.setOnline(false);
    await a.chromeApi.storage.local.set({ [EXTENSION_BRAND_STORAGE_KEY]: { name: "Shop Tools", iconPreset: "volt" } });
    await a.settle();
    expect(server.brand.size).toBe(0);
    server.setOnline(true);
    clock.now = 1_000 + PREF_SYNC_PULL_INTERVAL_MS;
    await a.controller.pull();
    expect(JSON.parse(server.brand.get("alice")!.value)).toMatchObject({ name: "Shop Tools", iconPreset: "volt" });

    // Another computer saves later; a stale offline edit here loses to it.
    server.brand.set("alice", { value: JSON.stringify({ name: "Newer", iconPreset: "donut" }), editedAt: 5_000 });
    server.setOnline(false);
    clock.now = 2_000;
    await a.chromeApi.storage.local.set({ [EXTENSION_BRAND_STORAGE_KEY]: { name: "Stale", iconPreset: "clover" } });
    await a.settle();
    server.setOnline(true);
    await a.controller.pull({ force: true });
    await a.settle();
    expect(a.data[EXTENSION_BRAND_STORAGE_KEY]).toMatchObject({ name: "Newer", iconPreset: "donut" });
  });

  test("ignores malformed values from the server and stores that aren't connected", async () => {
    const server = fakeServer();
    server.retail.set(`${shop}:layout`, { value: "{not json", editedAt: 10 });
    const a = computer(server, { [SHOPIFY_FLOOR_LAYOUT_KEY]: { [shop]: layout(["S1"]) } });
    // An existing local value with no sync record yet: the server copy is adopted only when valid.
    await a.controller.pull({ shop });
    await a.settle();
    expect(a.data[SHOPIFY_FLOOR_LAYOUT_KEY]).toEqual({ [shop]: layout(["S1"]) });
  });

  test("background pulls run at most every few minutes; page requests always run", async () => {
    const server = fakeServer();
    const a = computer(server);
    await a.controller.pull();
    await a.controller.pull();
    expect(a.sent.filter((message) => message.action === "prefSyncOffscreenGetBrand")).toHaveLength(1);
    await a.controller.pull({ force: true });
    expect(a.sent.filter((message) => message.action === "prefSyncOffscreenGetBrand")).toHaveLength(2);
  });

  test("a pull that crosses a local edit doesn't undo it", async () => {
    const server = fakeServer();
    server.brand.set("alice", { value: JSON.stringify({ name: "Old", iconPreset: "volt" }), editedAt: 500 });
    const a = computer(server, { [ACTIVE_CLERK_SUBJECT_KEY]: "alice", [EXTENSION_BRAND_STORAGE_KEY]: { name: "Old", iconPreset: "volt" } });
    await a.controller.pull({ force: true });
    const release = server.holdBrandReads();
    const pulling = a.controller.pull({ force: true });
    server.clock.now = 2_000;
    await a.chromeApi.storage.local.set({ [EXTENSION_BRAND_STORAGE_KEY]: { name: "New", iconPreset: "donut" } });
    await a.settle();
    release();
    await pulling;
    await a.settle();
    expect(a.data[EXTENSION_BRAND_STORAGE_KEY]).toMatchObject({ name: "New" });
    expect(JSON.parse(server.brand.get("alice")!.value)).toMatchObject({ name: "New" });
  });

  test("a computer whose clock runs behind still saves its edits", async () => {
    const server = fakeServer({ now: 100_000 });
    server.retail.set(`${shop}:layout`, { value: JSON.stringify(layout(["S1"])), editedAt: 90_000 });
    const a = computer(server, { [SHOPIFY_FLOOR_LAYOUT_KEY]: { [shop]: layout(["S1"]) } }, { now: 1_000 });
    await a.controller.pull({ shop });
    await a.chromeApi.storage.local.set({ [SHOPIFY_FLOOR_LAYOUT_KEY]: { [shop]: layout(["D1", "S1"]) } });
    await a.settle();
    expect(JSON.parse(server.retail.get(`${shop}:layout`)!.value)).toEqual(layout(["D1", "S1"]));
    expect(a.data[SHOPIFY_FLOOR_LAYOUT_KEY]).toEqual({ [shop]: layout(["D1", "S1"]) });
  });

  test("after another account signs in, its own brand replaces the last one's, and unsent edits are dropped", async () => {
    const server = fakeServer();
    const a = computer(server, { [ACTIVE_CLERK_SUBJECT_KEY]: "alice" });
    await a.chromeApi.storage.local.set({ [EXTENSION_BRAND_STORAGE_KEY]: { name: "Alice Tools", iconPreset: "volt" } });
    await a.settle();
    server.setOnline(false);
    await a.chromeApi.storage.local.set({ [EXTENSION_BRAND_STORAGE_KEY]: { name: "Alice Offline", iconPreset: "volt" } });
    await a.settle();

    // Bob signs in on the same Chrome profile; he has no brand saved.
    server.setOnline(true);
    server.state.account = "bob";
    await a.chromeApi.storage.local.set({ [ACTIVE_CLERK_SUBJECT_KEY]: "bob" });
    await a.controller.pull({ force: true });
    await a.settle();
    expect(server.brand.has("bob")).toBe(false);
    expect(JSON.parse(server.brand.get("alice")!.value)).toMatchObject({ name: "Alice Tools" });
    expect(a.data[EXTENSION_BRAND_STORAGE_KEY]).toBeUndefined();

    // Alice signs back in: her saved brand comes back.
    server.state.account = "alice";
    await a.chromeApi.storage.local.set({ [ACTIVE_CLERK_SUBJECT_KEY]: "alice" });
    await a.controller.pull({ force: true });
    await a.settle();
    expect(a.data[EXTENSION_BRAND_STORAGE_KEY]).toMatchObject({ name: "Alice Tools" });
  });

  test("recreates remote retail prefs when the server row was deleted", async () => {
    const server = fakeServer();
    const a = computer(server, { [SHOPIFY_FLOOR_LOCATIONS_KEY]: { [shop]: locations } });
    await a.controller.pull({ shop });
    expect(server.retail.has(`${shop}:locations`)).toBe(true);

    // Server row is deleted (e.g., Shopify shop redaction + reconnect).
    server.retail.delete(`${shop}:locations`);
    await a.controller.pull({ shop });
    await a.settle();
    expect(JSON.parse(server.retail.get(`${shop}:locations`)!.value)).toEqual(locations);
  });
});
