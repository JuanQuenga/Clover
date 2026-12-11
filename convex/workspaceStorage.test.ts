import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { makeFunctionReference } from "convex/server";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";
import {
  modules,
  result,
  markBatchReady,
  authorizePhotoAccess,
} from "./cloudWorkspace.testSupport";

const DAY = 24 * 60 * 60 * 1000;
const sweep = makeFunctionReference<"mutation", Record<string, never>, number>(
  "workspaceStorage:sweepRetention",
);
const purge = makeFunctionReference<
  "action",
  Record<string, never>,
  { purged: number; failed: number }
>("workspaceStorage:purgeExpiredObjects");
const enroll = makeFunctionReference<
  "mutation",
  { cursor: string | null; dryRun: boolean; workspaceId?: Id<"workspaces"> },
  { cursor: string; isDone: boolean; enrolled: number; pastWindow: number; photos: number; userDeleted: number }
>("workspaceStorage:enrollLegacyHistory");
const recount = makeFunctionReference<
  "mutation",
  { workspaceId: Id<"workspaces"> },
  { records: number; bytes: number }
>("workspaceStorage:recountWorkspaceStorage");
const usage = makeFunctionReference<
  "query",
  Record<string, never>,
  {
    enabled: boolean;
    recordsUsed: number;
    bytesUsed: number;
    recordsLimit: number;
    bytesLimit: number;
  }
>("workspaceStorage:getUsage");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
  vi.stubEnv("WORKSPACE_STORAGE_POLICY_ENABLED", "true");
  vi.stubEnv("R2_ACCOUNT_ID", "test-account");
  vi.stubEnv("R2_BUCKET", "test-bucket");
  vi.stubEnv("R2_ACCESS_KEY_ID", "test-key");
  vi.stubEnv("R2_SECRET_ACCESS_KEY", "test-secret");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function grantLegacySubscription(t: TestConvex<typeof schema>, userId: string) {
  await t.run((ctx) => ctx.db.insert("entitlements", {
    clerkUserId: userId,
    kind: "storekit",
    sourceIdentifier: `legacy-storekit:${userId}`,
    productId: "com.volt.mobile.pro.monthly",
    status: "active",
    validFrom: Date.now(),
    updatedAt: Date.now(),
  }));
}

async function owner(t: ReturnType<typeof convexTest>, user = "owner") {
  const signedIn = t.withIdentity({ subject: user });
  const issued = await signedIn.mutation(
    api.cloudWorkspace.bootstrapMobileDevice,
    { installationId: `${user}-phone`, label: "Phone" },
  );
  return {
    signedIn,
    credential: {
      deviceId: issued.deviceId,
      deviceSecret: issued.deviceSecret,
    },
    workspaceId: issued.workspaceId,
  };
}
async function capture(
  t: ReturnType<typeof convexTest>,
  credential: { deviceId: string; deviceSecret: string },
  id = "one",
  kind: "text" | "photo" = "text",
) {
  return t.mutation(api.cloudWorkspace.putBatch, {
    ...credential,
    batchId: id,
    clientCreatedAt: 1,
    results: [result(id, kind)],
  });
}

test("free writes use server UTF-8 bytes and retries do not reserve twice", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential } = await owner(t);
  const args = {
    ...credential,
    batchId: "unicode",
    clientCreatedAt: 1,
    results: [{ ...result("unicode"), text: "é🙂", byteCount: -500 }],
  };
  await t.mutation(api.cloudWorkspace.putBatch, args);
  expect(await t.mutation(api.cloudWorkspace.putBatch, args)).toMatchObject({
    idempotent: true,
  });
  expect(await signedIn.query(usage, {})).toMatchObject({
    enabled: true,
    recordsUsed: 1,
    bytesUsed: 6,
  });
  expect(
    await t.run((ctx) => ctx.db.query("scanResults").unique()),
  ).toMatchObject({
    storageManaged: true,
    retentionTier: "free",
    byteCount: 6,
    expiresAt: Date.now() + 3 * DAY,
  });
});

test("free records expire after the retention window; expired rows cannot restore or finalize", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential } = await owner(t);
  await capture(t, credential);
  vi.setSystemTime(Date.now() + 7 * DAY);
  await expect(
    signedIn.mutation(api.cloudWorkspace.restoreWorkspaceResults, {
      resultIds: ["one"],
    }),
  ).rejects.toThrow(/Expired/);
  await expect(
    t.mutation(markBatchReady, { ...credential, batchId: "one" }),
  ).rejects.toThrow(/expired/);
  expect(await t.mutation(sweep, {})).toBe(1);
  expect(await signedIn.query(usage, {})).toMatchObject({
    recordsUsed: 0,
    bytesUsed: 3,
  });
  await grantLegacySubscription(t, "owner");
  await expect(
    signedIn.mutation(api.cloudWorkspace.restoreWorkspaceResults, {
      resultIds: ["one"],
    }),
  ).rejects.toThrow(/Expired/);
});

test("legacy results stay protected and disabling rollout keeps new results unmanaged", async () => {
  const t = convexTest(schema, modules);
  const { credential } = await owner(t);
  vi.stubEnv("WORKSPACE_STORAGE_POLICY_ENABLED", "false");
  await capture(t, credential, "legacy");
  vi.stubEnv("WORKSPACE_STORAGE_POLICY_ENABLED", "true");
  vi.setSystemTime(Date.now() + 60 * DAY);
  expect(await t.mutation(sweep, {})).toBe(0);
  expect(
    await t.run((ctx) => ctx.db.query("scanResults").unique()),
  ).not.toHaveProperty("deletedAt");
});

test("legacy subscriptions do not exempt captures from the 3-day window", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential } = await owner(t);
  await capture(t, credential, "before-grant");
  await grantLegacySubscription(t, "owner");
  await capture(t, credential, "after-grant");
  vi.setSystemTime(Date.now() + 2 * DAY);
  expect(await t.mutation(sweep, {})).toBe(0);
  vi.setSystemTime(Date.now() + 2 * DAY);
  expect(await t.mutation(sweep, {})).toBe(2);
  expect(await signedIn.query(usage, {})).toMatchObject({
    recordsUsed: 0,
  });
});

test("a session keeps taking captures after its older captures expire", async () => {
  const t = convexTest(schema, modules);
  const { credential } = await owner(t);
  await capture(t, credential, "session");
  vi.setSystemTime(Date.now() + 8 * DAY);
  expect(await t.mutation(sweep, {})).toBe(1);
  await expect(
    t.mutation(api.cloudWorkspace.putBatch, {
      ...credential,
      batchId: "session",
      clientCreatedAt: 2,
      results: [result("later")],
    }),
  ).resolves.toMatchObject({ batchId: "session" });
  await expect(
    t.mutation(markBatchReady, { ...credential, batchId: "session" }),
  ).resolves.toMatchObject({ idempotent: false });
});

test("a capture the user deleted still blocks adding to its session", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential } = await owner(t);
  await capture(t, credential, "session");
  await signedIn.mutation(api.cloudWorkspace.deleteWorkspaceResults, { resultIds: ["session"] });
  await expect(
    t.mutation(api.cloudWorkspace.putBatch, {
      ...credential,
      batchId: "session",
      clientCreatedAt: 2,
      results: [result("later")],
    }),
  ).rejects.toThrow(/deleted/);
});

test("legacy enrollment moves old captures onto the window without touching anything in dry run", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential, workspaceId } = await owner(t);
  vi.stubEnv("WORKSPACE_STORAGE_POLICY_ENABLED", "false");
  await capture(t, credential, "old");
  await capture(t, credential, "old-photo", "photo");
  await capture(t, credential, "old-deleted");
  await signedIn.mutation(api.cloudWorkspace.deleteWorkspaceResults, { resultIds: ["old-deleted"] });
  vi.setSystemTime(Date.now() + 10 * DAY);
  await capture(t, credential, "recent");
  vi.stubEnv("WORKSPACE_STORAGE_POLICY_ENABLED", "true");
  await capture(t, credential, "managed");

  const dry = await t.mutation(enroll, { cursor: null, dryRun: true });
  expect(dry).toMatchObject({ isDone: true, enrolled: 4, pastWindow: 3, photos: 1, userDeleted: 1 });
  expect(await t.mutation(sweep, {})).toBe(0);
  expect(
    (await t.run((ctx) => ctx.db.query("scanResults").collect())).filter((row) => row.storageManaged),
  ).toHaveLength(1);

  expect(
    await t.mutation(enroll, { cursor: null, dryRun: false, workspaceId }),
  ).toMatchObject({ enrolled: 4, pastWindow: 3 });
  expect(await t.mutation(enroll, { cursor: null, dryRun: false })).toMatchObject({ enrolled: 0 });
  expect(await t.mutation(sweep, {})).toBe(2);

  const rows = await t.run((ctx) => ctx.db.query("scanResults").collect());
  const row = (id: string) => rows.find((item) => item.resultId === id);
  expect(row("old")?.deletedAt).toBeDefined();
  expect(row("old-photo")?.deletedAt).toBeDefined();
  expect(row("old-deleted")?.purgeAfter).toBeDefined();
  expect(row("recent")?.deletedAt).toBeUndefined();
  expect(row("managed")?.deletedAt).toBeUndefined();

  vi.setSystemTime(Date.now() + 8 * DAY);
  expect(await t.mutation(sweep, {})).toBe(2);
});

test("recounting after legacy enrollment keeps expiring captures from erasing newer usage", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential, workspaceId } = await owner(t);
  vi.stubEnv("WORKSPACE_STORAGE_POLICY_ENABLED", "false");
  await capture(t, credential, "legacy");
  vi.stubEnv("WORKSPACE_STORAGE_POLICY_ENABLED", "true");
  vi.setSystemTime(Date.now() + DAY);
  await capture(t, credential, "new");
  await t.mutation(enroll, { cursor: null, dryRun: false });
  expect(await signedIn.query(usage, {})).toMatchObject({ recordsUsed: 1, bytesUsed: 3 });

  expect(await t.mutation(recount, { workspaceId })).toEqual({ records: 2, bytes: 13 });
  expect(await signedIn.query(usage, {})).toMatchObject({ recordsUsed: 2, bytesUsed: 13 });

  vi.setSystemTime(Date.now() + 2.5 * DAY);
  expect(await t.mutation(sweep, {})).toBe(1);
  expect(await signedIn.query(usage, {})).toMatchObject({ recordsUsed: 1, bytesUsed: 13 });
});

async function setStorageUsage(
  t: TestConvex<typeof schema>,
  workspaceId: Id<"workspaces">,
  recordCount: number,
  byteCount: number,
) {
  await t.run(async (ctx) => {
    const row = await ctx.db
      .query("workspaceStorageUsage")
      .withIndex("by_workspaceId", (q) => q.eq("workspaceId", workspaceId))
      .unique();
    if (row) await ctx.db.patch(row._id, { recordCount, byteCount });
    else await ctx.db.insert("workspaceStorageUsage", { workspaceId, recordCount, byteCount });
  });
}

test("captures count storage without rewriting the workspace row", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential, workspaceId } = await owner(t);
  await grantLegacySubscription(t, "owner");
  const before = await t.run((ctx) => ctx.db.get(workspaceId));
  await capture(t, credential, "first");
  await capture(t, credential, "second");
  expect(await t.run((ctx) => ctx.db.get(workspaceId))).toEqual(before);
  expect(await signedIn.query(usage, {})).toMatchObject({ recordsUsed: 2 });
});

test("workspaces without a usage row keep their legacy counters", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential, workspaceId } = await owner(t);
  await grantLegacySubscription(t, "owner");
  await t.run((ctx) => ctx.db.patch(workspaceId, { managedRecordCount: 5, managedByteCount: 7 }));
  expect(await signedIn.query(usage, {})).toMatchObject({ recordsUsed: 5, bytesUsed: 7 });
  await capture(t, credential, "next");
  const captured = await t.run((ctx) => ctx.db.query("scanResults").unique());
  expect(await signedIn.query(usage, {})).toMatchObject({ recordsUsed: 6, bytesUsed: 7 + (captured?.byteCount ?? 0) });
  // Once a usage row exists it wins, even at zero, over the stale legacy fields.
  await setStorageUsage(t, workspaceId, 0, 0);
  expect(await signedIn.query(usage, {})).toMatchObject({ recordsUsed: 0, bytesUsed: 0 });
});

test("record/byte caps, append, invalid photo sizes and restore are transactional", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential, workspaceId } = await owner(t);
  const policy = await signedIn.query(usage, {});
  await capture(t, credential);
  await setStorageUsage(t, workspaceId, policy.recordsLimit, 3);
  await expect(capture(t, credential, "extra")).rejects.toThrow(/record quota/);
  await expect(
    t.mutation(api.cloudWorkspace.putBatch, {
      ...credential,
      batchId: "one",
      clientCreatedAt: 1,
      results: [result("one"), result("appended")],
    }),
  ).rejects.toThrow(/record quota/);
  await setStorageUsage(t, workspaceId, 1, policy.bytesLimit);
  await expect(capture(t, credential, "extra")).rejects.toThrow(
    /storage quota/,
  );
  for (const byteCount of [-1, 0, 1.5, 10 * 1024 * 1024 + 1]) {
    await expect(
      t.mutation(api.cloudWorkspace.putBatch, {
        ...credential,
        batchId: "bad-photo",
        clientCreatedAt: 1,
        results: [{ ...result("bad-photo", "photo"), byteCount }],
      }),
    ).rejects.toThrow(/Photo size/);
  }
  await signedIn.mutation(api.cloudWorkspace.deleteWorkspaceResults, {
    resultIds: ["one"],
  });
  await setStorageUsage(t, workspaceId, policy.recordsLimit, 0);
  await expect(
    signedIn.mutation(api.cloudWorkspace.restoreWorkspaceResults, {
      resultIds: ["one"],
    }),
  ).rejects.toThrow(/record quota/);
  expect(
    await t.run((ctx) => ctx.db.query("scanResults").unique()),
  ).toHaveProperty("deletedAt");
});

test("user-deleted photos deny access and cleanup retries keep bytes reserved", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential } = await owner(t);
  await grantLegacySubscription(t, "owner");
  await capture(t, credential, "photo", "photo");
  await signedIn.mutation(api.cloudWorkspace.deleteWorkspaceResults, {
    resultIds: ["photo"],
  });
  await expect(
    t.query(authorizePhotoAccess, {
      ...credential,
      batchId: "photo",
      resultId: "photo",
      operation: "put",
    }),
  ).rejects.toThrow(/deleted/);
  expect(await signedIn.query(usage, {})).toMatchObject({
    recordsUsed: 0,
    bytesUsed: 10,
  });
  await signedIn.mutation(api.cloudWorkspace.restoreWorkspaceResults, {
    resultIds: ["photo"],
  });
  expect(await signedIn.query(usage, {})).toMatchObject({
    recordsUsed: 1,
    bytesUsed: 10,
  });
  await signedIn.mutation(api.cloudWorkspace.deleteWorkspaceResults, {
    resultIds: ["photo"],
  });
  vi.setSystemTime(Date.now() + 30 * DAY);
  await expect(
    signedIn.mutation(api.cloudWorkspace.restoreWorkspaceResults, {
      resultIds: ["photo"],
    }),
  ).rejects.toThrow(/Expired/);
  const fetch = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  expect(await t.action(purge, {})).toEqual({ purged: 0, failed: 1 });
  expect(await signedIn.query(usage, {})).toMatchObject({ bytesUsed: 10 });
  expect(await t.action(purge, {})).toEqual({ purged: 0, failed: 0 });
  vi.setSystemTime(Date.now() + 15 * 60 * 1000);
  fetch.mockImplementation(async () => new Response(null, { status: 404 }));
  expect(await t.action(purge, {})).toEqual({ purged: 1, failed: 0 });
  expect(await signedIn.query(usage, {})).toMatchObject({ bytesUsed: 0 });
  expect(fetch).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ method: "DELETE" }),
  );
  expect(await t.action(purge, {})).toEqual({ purged: 0, failed: 0 });
  expect(
    await t.run((ctx) => ctx.db.query("scanResults").unique()),
  ).not.toHaveProperty("objectKey");
});

test("quotas and restore never cross account boundaries", async () => {
  const t = convexTest(schema, modules);
  const alice = await owner(t, "alice");
  const bob = await owner(t, "bob");
  await capture(t, alice.credential, "alice-result");
  await alice.signedIn.mutation(api.cloudWorkspace.deleteWorkspaceResults, {
    resultIds: ["alice-result"],
  });
  expect(
    await bob.signedIn.mutation(api.cloudWorkspace.restoreWorkspaceResults, {
      resultIds: ["alice-result"],
    }),
  ).toMatchObject({ restored: 0 });
  expect(await bob.signedIn.query(usage, {})).toMatchObject({
    recordsUsed: 0,
    bytesUsed: 0,
  });
});

test("historical workspace-tier captures use three-day retention without restricting writes", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential } = await owner(t);
  await capture(t, credential, "historical-photo", "photo");
  await t.mutation(markBatchReady, { ...credential, batchId: "historical-photo" });
  await t.run(async (ctx) => {
    const photo = await ctx.db.query("scanResults").unique();
    if (!photo) throw new Error("Expected the captured photo");
    await ctx.db.patch(photo._id, { retentionTier: "workspace", expiresAt: undefined });
  });

  vi.setSystemTime(Date.now() + 2 * DAY);
  expect(await t.mutation(sweep, {})).toBe(0);
  await capture(t, credential, "new-capture");
  expect(await signedIn.query(usage, {})).toMatchObject({ recordsUsed: 2 });
  vi.setSystemTime(Date.now() + DAY);
  await expect(
    t.query(authorizePhotoAccess, {
      ...credential,
      batchId: "historical-photo",
      resultId: "historical-photo",
      operation: "get",
    }),
  ).rejects.toThrow(/expired/);
  expect(await t.mutation(sweep, {})).toBe(1);
  expect(await signedIn.query(usage, {})).toMatchObject({
    recordsUsed: 1,
    bytesUsed: 21,
  });
});

// Snapshot pages never read the clock so Convex can cache them (see cloudWorkspace/snapshot.ts);
// they redact a capture once sweepRetention (every 5 minutes) has expired it. Per-batch reads,
// which are not long-lived subscriptions, still redact before the sweep.
test("snapshot reads redact expired payloads once the sweep runs; batch reads redact before it", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential } = await owner(t);
  await capture(t, credential, "private-text");
  vi.setSystemTime(Date.now() + 3 * DAY);
  const rows = await signedIn.query(api.cloudWorkspace.listBatchResults, {
    batchId: "private-text",
  });
  expect(rows[0]).not.toHaveProperty("text");
  expect(
    await t.run((ctx) => ctx.db.query("scanResults").unique()),
  ).not.toHaveProperty("deletedAt");
  expect(await t.mutation(sweep, {})).toBe(1);
  const page = await signedIn.query(api.cloudWorkspace.workspaceSnapshotPage, {
    kind: "results",
    cursor: null,
  });
  expect(page).toMatchObject({
    kind: "results",
    items: [{ id: "private-text", deliveryState: "deleted" }],
  });
  if (!page || page.kind !== "results")
    throw new Error("Expected a results page");
  expect(page.items[0]).not.toHaveProperty("value");
  const snapshot = await signedIn.query(
    api.cloudWorkspace.workspaceSnapshot,
    {},
  );
  expect(snapshot?.batches[0].results[0]).toMatchObject({
    deliveryState: "deleted",
  });
  expect(snapshot?.batches[0].results[0]).not.toHaveProperty("value");
});

test("a retention backlog drains in one scheduled chain instead of 100 rows per cron tick", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential } = await owner(t);
  await capture(t, credential, "seed");
  await t.run(async (ctx) => {
    const seed = await ctx.db.query("scanResults").unique();
    if (!seed) throw new Error("Expected the seed capture");
    const { _id, _creationTime, ...row } = seed;
    for (let index = 0; index < 249; index++) {
      await ctx.db.insert("scanResults", { ...row, resultId: `backlog-${index}` });
    }
  });
  vi.setSystemTime(Date.now() + 4 * DAY);
  expect(await t.mutation(sweep, {})).toBe(100);
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const rows = await t.run((ctx) => ctx.db.query("scanResults").collect());
  expect(rows).toHaveLength(250);
  expect(rows.every((row) => row.deletedAt !== undefined)).toBe(true);
  const page = await signedIn.query(api.cloudWorkspace.workspaceSnapshotPage, { kind: "results", cursor: null });
  expect(page?.kind === "results" && page.items.every((item) => item.deliveryState === "deleted" && !("value" in item))).toBe(true);
});

const collectTombstones = makeFunctionReference<
  "mutation",
  Record<string, never>,
  { results: number; batches: number }
>("workspaceStorage:collectPurgedTombstones");

test("purged tombstones leave the snapshot a week after their content is erased", async () => {
  const t = convexTest(schema, modules);
  const { signedIn, credential } = await owner(t);
  await capture(t, credential, "old-session");
  await t.mutation(api.cloudWorkspace.putBatch, {
    ...credential,
    batchId: "mixed-session",
    clientCreatedAt: 1,
    results: [result("mixed-old")],
  });

  // Both captures pass the 3-day window, are tombstoned, and have their content erased.
  vi.setSystemTime(Date.now() + 4 * DAY);
  expect(await t.mutation(sweep, {})).toBe(2);
  await t.mutation(api.cloudWorkspace.putBatch, {
    ...credential,
    batchId: "mixed-session",
    clientCreatedAt: 1,
    results: [result("mixed-old"), result("mixed-new")],
  });
  vi.setSystemTime(Date.now() + 11 * 60 * 1000);
  expect(await t.action(purge, {})).toEqual({ purged: 2, failed: 0 });

  const snapshotIds = async () => {
    const [batches, results] = await Promise.all([
      signedIn.query(api.cloudWorkspace.workspaceSnapshotPage, { kind: "batches", cursor: null }),
      signedIn.query(api.cloudWorkspace.workspaceSnapshotPage, { kind: "results", cursor: null }),
    ]);
    return {
      batches: batches?.items.map((item) => item.id).sort(),
      results: results?.kind === "results"
        ? results.items.map((item) => `${item.id}:${item.deliveryState}`).sort()
        : undefined,
    };
  };

  // Inside the grace period the tombstones are still served, so every client sees the deletion.
  vi.setSystemTime(Date.now() + 6 * DAY);
  expect(await t.mutation(collectTombstones, {})).toEqual({ results: 0, batches: 0 });
  expect(await snapshotIds()).toEqual({
    batches: ["mixed-session", "old-session"],
    results: ["mixed-new:available", "mixed-old:deleted", "old-session:deleted"],
  });

  // After it, the tombstones go, and so does the session that has nothing left.
  vi.setSystemTime(Date.now() + 2 * DAY);
  expect(await t.mutation(collectTombstones, {})).toEqual({ results: 2, batches: 1 });
  expect(await snapshotIds()).toEqual({
    batches: ["mixed-session"],
    results: ["mixed-new:available"],
  });
  expect(await t.mutation(collectTombstones, {})).toEqual({ results: 0, batches: 0 });
});

test("collectPurgedTombstones drains more than 100 resultDeliveries before deleting an empty batch", async () => {
  const t = convexTest(schema, modules);
  const { credential, workspaceId } = await owner(t);
  await capture(t, credential, "busy-session");
  await t.run(async (ctx) => {
    for (let i = 0; i < 125; i++) {
      await ctx.db.insert("resultDeliveries", {
        workspaceId,
        batchId: "busy-session",
        targetDeviceId: `chrome-${i}`,
        state: "delivered",
        attempts: 1,
        updatedAt: Date.now(),
      });
    }
  });
  vi.setSystemTime(Date.now() + 4 * DAY);
  await t.mutation(sweep, {});
  vi.setSystemTime(Date.now() + 11 * 60 * 1000);
  await t.action(purge, {});
  vi.setSystemTime(Date.now() + 8 * DAY);
  expect(await t.mutation(collectTombstones, {})).toEqual({ results: 1, batches: 1 });
  const leftoverDeliveries = await t.run((ctx) => ctx.db.query("resultDeliveries").collect());
  const leftoverBatches = await t.run((ctx) => ctx.db.query("resultBatches").collect());
  expect(leftoverDeliveries).toHaveLength(0);
  expect(leftoverBatches).toHaveLength(0);
});

test("collectPurgedTombstones revisits and deletes batches with more than 500 resultDeliveries", async () => {
  const t = convexTest(schema, modules);
  const { credential, workspaceId } = await owner(t);
  await capture(t, credential, "very-busy-session");
  await t.run(async (ctx) => {
    for (let i = 0; i < 550; i++) {
      await ctx.db.insert("resultDeliveries", {
        workspaceId,
        batchId: "very-busy-session",
        targetDeviceId: `chrome-${i}`,
        state: "delivered",
        attempts: 1,
        updatedAt: Date.now(),
      });
    }
  });
  vi.setSystemTime(Date.now() + 4 * DAY);
  await t.mutation(sweep, {});
  vi.setSystemTime(Date.now() + 11 * 60 * 1000);
  await t.action(purge, {});
  vi.setSystemTime(Date.now() + 8 * DAY);
  await t.mutation(collectTombstones, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const leftoverDeliveries = await t.run((ctx) => ctx.db.query("resultDeliveries").collect());
  const leftoverBatches = await t.run((ctx) => ctx.db.query("resultBatches").collect());
  expect(leftoverDeliveries).toHaveLength(0);
  expect(leftoverBatches).toHaveLength(0);
});
