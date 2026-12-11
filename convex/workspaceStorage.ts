import { ConvexError, v } from "convex/values";
import { makeFunctionReference } from "convex/server";
import {
  internalAction,
  internalMutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { type Doc, type Id } from "./_generated/dataModel";
import { accountPolicy, workspaceLifecycleEnabled } from "./monetization";
import { workspaceForUser } from "./cloudWorkspace/identity";
import { presignR2 } from "./cloudWorkspace/photos";
import { advanceMinAvailableSeq, bumpWorkspaceSyncSeq } from "./cloudWorkspace/syncState";

const DAY = 24 * 60 * 60 * 1000;
export const WORKSPACE_UNDO_MS = 30 * DAY;
const PURGE_DELAY_MS = 10 * 60 * 1000;
/**
 * How long a capture's tombstone outlives the purge of its content. Signed-in
 * clients re-read the whole workspace snapshot each time their auth token
 * refreshes (about once a minute per open client), so tombstones kept forever
 * made that read grow without bound: one workspace held 127 days of them, 98%
 * of its rows. A week is long enough for every client to see the deletion.
 */
export const TOMBSTONE_GRACE_MS = 7 * DAY;
const TOMBSTONE_BATCH = 100;
const PURGE_RETRY_MS = 15 * 60 * 1000;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
type ReaderCtx = Pick<QueryCtx, "db">;
type WorkspacePolicy = ReturnType<typeof accountPolicy>["workspace"];

export function retentionDeadline(
  result: Pick<
    Doc<"scanResults">,
    "storageManaged" | "createdAt" | "deletedAt" | "expiresAt"
  >,
  policy: WorkspacePolicy,
): number | null {
  if (!result.storageManaged) return null;
  // A retention tombstone is irreversible.
  if (result.deletedAt !== undefined && result.expiresAt !== undefined)
    return result.expiresAt;
  return result.createdAt + policy.retentionDays * DAY;
}

export function resultExpiredForPolicy(
  result: Doc<"scanResults">,
  policy: WorkspacePolicy,
  now = Date.now(),
) {
  const deadline = retentionDeadline(result, policy);
  return deadline !== null && deadline <= now;
}

/**
 * The captures of a batch that still count. Rolling retention expires the older captures of a
 * session the phone can keep adding to, so those are skipped instead of stranding new uploads.
 * A capture the user deleted, or a batch with nothing left, is still rejected.
 */
export function liveBatchResults(
  results: Array<Doc<"scanResults">>,
  policy: WorkspacePolicy,
) {
  const live = results.filter((result) => !resultExpiredForPolicy(result, policy));
  if (live.length === 0 || live.some((result) => result.deletedAt !== undefined)) {
    throw new ConvexError("Batch contains deleted or expired results");
  }
  return live;
}

export async function resultIsExpired(
  ctx: ReaderCtx,
  result: Doc<"scanResults">,
  workspace?: Doc<"workspaces">,
  now = Date.now(),
): Promise<boolean> {
  if (!result.storageManaged) return false;
  const owner = workspace ?? (await ctx.db.get(result.workspaceId));
  if (!owner) return true;
  const policy = accountPolicy().workspace;
  return resultExpiredForPolicy(result, policy, now);
}

export function managedResultByteCount(result: {
  kind: string;
  byteCount: number;
  text?: string;
  format?: string;
  contentType?: string;
  checksum?: string;
}) {
  if (result.kind === "photo") {
    if (
      !Number.isSafeInteger(result.byteCount) ||
      result.byteCount <= 0 ||
      result.byteCount > MAX_PHOTO_BYTES
    ) {
      throw new ConvexError(
        "Photo size must be a positive integer of at most 10 MiB",
      );
    }
    return result.byteCount;
  }
  return new TextEncoder().encode(result.text ?? "").byteLength;
}

export async function reserveWorkspaceStorage(
  ctx: MutationCtx,
  workspace: Doc<"workspaces">,
  records: number,
  bytes: number,
) {
  if (!workspaceLifecycleEnabled()) return false;
  const policy = accountPolicy().workspace;
  // Read the row again so a caller performing multiple adjustments cannot use stale counters.
  const current = await ctx.db.get(workspace._id);
  if (!current) throw new ConvexError("Workspace no longer exists");
  const usage = await storageUsage(ctx, current);
  const recordsUsed = usage.records + records;
  const bytesUsed = usage.bytes + bytes;
  if (recordsUsed > policy.recordsLimit)
    throw new ConvexError("Workspace record quota exceeded");
  if (bytesUsed > policy.bytesLimit)
    throw new ConvexError("Workspace storage quota exceeded");
  await writeStorageUsage(ctx, current._id, usage.row, recordsUsed, bytesUsed);
  return true;
}

export async function adjustWorkspaceStorage(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  records: number,
  bytes: number,
) {
  const workspace = await ctx.db.get(workspaceId);
  if (!workspace) return;
  const usage = await storageUsage(ctx, workspace);
  await writeStorageUsage(
    ctx,
    workspaceId,
    usage.row,
    Math.max(0, usage.records + records),
    Math.max(0, usage.bytes + bytes),
  );
}

/**
 * Counters live beside the workspace, not on it: every snapshot page reads the
 * workspace row, so patching it on each capture re-ran every subscribed page.
 * Workspaces without a usage row fall back to the legacy fields.
 */
async function storageUsage(ctx: ReaderCtx, workspace: Doc<"workspaces">) {
  const row = await ctx.db
    .query("workspaceStorageUsage")
    .withIndex("by_workspaceId", (q) => q.eq("workspaceId", workspace._id))
    .unique();
  return {
    row,
    records: row?.recordCount ?? workspace.managedRecordCount ?? 0,
    bytes: row?.byteCount ?? workspace.managedByteCount ?? 0,
  };
}

async function writeStorageUsage(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  row: Doc<"workspaceStorageUsage"> | null,
  recordCount: number,
  byteCount: number,
) {
  if (row) await ctx.db.patch(row._id, { recordCount, byteCount });
  else await ctx.db.insert("workspaceStorageUsage", { workspaceId, recordCount, byteCount });
}

export const getUsage = query({
  args: {},
  returns: v.object({
    enabled: v.boolean(),
    retentionDays: v.number(),
    recordsUsed: v.number(),
    recordsLimit: v.number(),
    bytesUsed: v.number(),
    bytesLimit: v.number(),
  }),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new ConvexError("Authentication required");
    const workspace = await workspaceForUser(ctx, identity.subject);
    const policy = accountPolicy().workspace;
    const usage = workspace ? await storageUsage(ctx, workspace) : null;
    return {
      enabled: workspaceLifecycleEnabled(),
      ...policy,
      recordsUsed: usage?.records ?? 0,
      bytesUsed: usage?.bytes ?? 0,
    };
  },
});

const SWEEP_BATCH = 100;
const sweepRetentionRef = makeFunctionReference<"mutation", Record<string, never>, number>(
  "workspaceStorage:sweepRetention",
);
export const sweepRetention = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    if (!workspaceLifecycleEnabled()) return 0;
    const now = Date.now();
    const results = await ctx.db
      .query("scanResults")
      .withIndex("by_retentionCheckAt", (q) =>
        q.gt("retentionCheckAt", 0).lte("retentionCheckAt", now),
      )
      .take(SWEEP_BATCH);
    const policy = accountPolicy().workspace;
    let expired = 0;
    const syncSeqByWorkspace = new Map<Id<"workspaces">, number>();
    for (const result of results) {
      if (!result.storageManaged || result.deletedAt !== undefined) {
        await ctx.db.patch(result._id, { retentionCheckAt: undefined });
        continue;
      }
      const workspace = await ctx.db.get(result.workspaceId);
      if (!workspace) {
        await ctx.db.patch(result._id, {
          deletedAt: now,
          expiresAt: now,
          retentionCheckAt: undefined,
          purgeAfter: now + PURGE_DELAY_MS,
        });
        expired++;
        continue;
      }
      const deadline = retentionDeadline(result, policy);
      if (deadline === null || deadline > now) {
        await ctx.db.patch(result._id, {
          expiresAt: deadline ?? undefined,
          retentionCheckAt: Math.min(deadline ?? Infinity, now + DAY),
        });
        continue;
      }
      let syncSeq = syncSeqByWorkspace.get(workspace._id);
      if (syncSeq === undefined) {
        syncSeq = await bumpWorkspaceSyncSeq(ctx, workspace._id);
        syncSeqByWorkspace.set(workspace._id, syncSeq);
      }
      await ctx.db.patch(result._id, {
        deletedAt: now,
        expiresAt: deadline,
        retentionCheckAt: undefined,
        purgeAfter: now + PURGE_DELAY_MS,
        syncSeq,
      });
      await adjustWorkspaceStorage(ctx, workspace._id, -1, 0);
      const batch = await ctx.db
        .query("resultBatches")
        .withIndex("by_workspaceId_and_batchId", (q) =>
          q.eq("workspaceId", workspace._id).eq("batchId", result.batchId),
        )
        .unique();
      if (batch)
        await ctx.db.patch(batch._id, {
          resultCount: Math.max(0, batch.resultCount - 1),
          byteCount: Math.max(0, batch.byteCount - result.byteCount),
          syncSeq,
          updatedAt: now,
        });
      expired++;
    }
    // Snapshot pages rely on this sweep to hide expired captures, so a backlog must drain now,
    // not 100 rows per cron tick. Every processed row leaves the due range, so this terminates.
    if (results.length === SWEEP_BATCH) await ctx.scheduler.runAfter(0, sweepRetentionRef, {});
    return expired;
  },
});

/**
 * Makes every live managed capture due for sweepRetention now, so a shorter retention window
 * applies immediately instead of at each row's next daily check. It only reschedules rows;
 * sweepRetention and purgeExpiredObjects still do all the deleting.
 */
export const recheckRetentionNow = internalMutation({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({ cursor: v.string(), isDone: v.boolean(), rescheduled: v.number() }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const page = await ctx.db.query("scanResults").paginate({ cursor: args.cursor, numItems: 200 });
    let rescheduled = 0;
    for (const result of page.page) {
      if (!result.storageManaged || result.deletedAt !== undefined) continue;
      if (result.retentionCheckAt !== undefined && result.retentionCheckAt <= now) continue;
      await ctx.db.patch(result._id, { retentionCheckAt: now });
      rescheduled++;
    }
    return { cursor: page.continueCursor, isDone: page.isDone, rescheduled };
  },
});

/**
 * One-time move of captures saved before retention was enabled onto the retention window. It only
 * marks rows; sweepRetention and purgeExpiredObjects still do all the deleting. Those rows never
 * reserved usage, so run recountWorkspaceStorage afterwards to make the counters match.
 */
export const enrollLegacyHistory = internalMutation({
  args: {
    cursor: v.union(v.string(), v.null()),
    dryRun: v.boolean(),
    workspaceId: v.optional(v.id("workspaces")),
  },
  returns: v.object({
    cursor: v.string(),
    isDone: v.boolean(),
    enrolled: v.number(),
    pastWindow: v.number(),
    photos: v.number(),
    userDeleted: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const query = args.workspaceId
      ? ctx.db
          .query("scanResults")
          .withIndex("by_workspaceId", (q) => q.eq("workspaceId", args.workspaceId!))
      : ctx.db.query("scanResults");
    const page = await query.paginate({ cursor: args.cursor, numItems: 200 });
    let enrolled = 0;
    let pastWindow = 0;
    let photos = 0;
    let userDeleted = 0;
    const { retentionDays } = accountPolicy().workspace;
    for (const result of page.page) {
      if (result.storageManaged || result.objectPurgedAt !== undefined) continue;
      const deadline = result.createdAt + retentionDays * DAY;
      enrolled++;
      if (deadline <= now) pastWindow++;
      if (result.objectKey) photos++;
      if (result.deletedAt !== undefined) userDeleted++;
      if (args.dryRun) continue;
      await ctx.db.patch(result._id, {
        storageManaged: true,
        retentionTier: "free",
        expiresAt: deadline,
        ...(result.deletedAt === undefined
          ? { retentionCheckAt: Math.max(deadline, now) }
          : { purgeAfter: Math.max(deadline, now + PURGE_DELAY_MS) }),
      });
    }
    return {
      cursor: page.continueCursor,
      isDone: page.isDone,
      enrolled,
      pastWindow,
      photos,
      userDeleted,
    };
  },
});

/** Rebuilds a workspace's usage from its rows, on the same terms the sweep and purge decrement. */
export const recountWorkspaceStorage = internalMutation({
  args: { workspaceId: v.id("workspaces") },
  returns: v.object({ records: v.number(), bytes: v.number() }),
  handler: async (ctx, args) => {
    const workspace = await ctx.db.get(args.workspaceId);
    if (!workspace) throw new ConvexError("Workspace no longer exists");
    const results = await ctx.db
      .query("scanResults")
      .withIndex("by_workspaceId", (q) => q.eq("workspaceId", args.workspaceId))
      .collect();
    const managed = results.filter((result) => result.storageManaged);
    const records = managed.filter((result) => result.deletedAt === undefined).length;
    const bytes = managed
      .filter((result) => result.objectPurgedAt === undefined)
      .reduce((sum, result) => sum + result.byteCount, 0);
    const usage = await storageUsage(ctx, workspace);
    await writeStorageUsage(ctx, args.workspaceId, usage.row, records, bytes);
    return { records, bytes };
  },
});

const purgeItem = v.object({
  resultId: v.id("scanResults"),
  objectKey: v.union(v.string(), v.null()),
});
export const claimPurges = internalMutation({
  args: {},
  returns: v.array(purgeItem),
  handler: async (ctx) => {
    if (!workspaceLifecycleEnabled()) return [];
    const now = Date.now();
    const results = await ctx.db
      .query("scanResults")
      .withIndex("by_purgeAfter", (q) =>
        q.gt("purgeAfter", 0).lte("purgeAfter", now),
      )
      .take(25);
    const items: Array<{
      resultId: Id<"scanResults">;
      objectKey: string | null;
    }> = [];
    for (const result of results) {
      if (
        !result.storageManaged ||
        result.deletedAt === undefined ||
        result.objectPurgedAt !== undefined
      ) {
        await ctx.db.patch(result._id, { purgeAfter: undefined });
        continue;
      }
      await ctx.db.patch(result._id, { purgeAfter: now + PURGE_RETRY_MS });
      items.push({ resultId: result._id, objectKey: result.objectKey ?? null });
    }
    return items;
  },
});

export const completePurge = internalMutation({
  args: { resultId: v.id("scanResults") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const result = await ctx.db.get(args.resultId);
    if (
      !result?.storageManaged ||
      result.deletedAt === undefined ||
      result.objectPurgedAt !== undefined
    )
      return null;
    await adjustWorkspaceStorage(ctx, result.workspaceId, 0, -result.byteCount);
    await ctx.db.patch(result._id, {
      objectPurgedAt: Date.now(),
      purgeAfter: undefined,
      text: undefined,
      objectKey: undefined,
      format: undefined,
      contentType: undefined,
      checksum: undefined,
    });
    return null;
  },
});

/**
 * Removes capture tombstones whose content was purged more than
 * TOMBSTONE_GRACE_MS ago, then any session left without captures. Nothing
 * recoverable is deleted: completePurge already erased the text and the
 * stored object, and released the storage counters.
 */
export const collectPurgedTombstones = internalMutation({
  args: {
    pendingSessions: v.optional(v.array(v.object({
      workspaceId: v.id("workspaces"),
      batchId: v.string(),
    }))),
  },
  returns: v.object({ results: v.number(), batches: v.number() }),
  handler: async (ctx, args) => {
    if (!workspaceLifecycleEnabled()) return { results: 0, batches: 0 };
    const cutoff = Date.now() - TOMBSTONE_GRACE_MS;
    const tombstones = await ctx.db
      .query("scanResults")
      .withIndex("by_objectPurgedAt", (q) =>
        q.gt("objectPurgedAt", 0).lte("objectPurgedAt", cutoff),
      )
      .take(TOMBSTONE_BATCH);
    const sessions = new Map<string, { workspaceId: Id<"workspaces">; batchId: string }>();
    for (const pending of args.pendingSessions ?? []) {
      sessions.set(`${pending.workspaceId}|${pending.batchId}`, pending);
    }
    const maxPurgedSeqByWorkspace = new Map<Id<"workspaces">, number>();
    for (const tombstone of tombstones) {
      if (tombstone.syncSeq !== undefined) {
        const prev = maxPurgedSeqByWorkspace.get(tombstone.workspaceId) ?? 0;
        if (tombstone.syncSeq > prev) maxPurgedSeqByWorkspace.set(tombstone.workspaceId, tombstone.syncSeq);
      }
      await ctx.db.delete(tombstone._id);
      sessions.set(`${tombstone.workspaceId}|${tombstone.batchId}`, {
        workspaceId: tombstone.workspaceId,
        batchId: tombstone.batchId,
      });
    }
    for (const [workspaceId, maxSeq] of maxPurgedSeqByWorkspace) {
      await advanceMinAvailableSeq(ctx, workspaceId, maxSeq);
    }
    let batches = 0;
    let hasMoreWork = tombstones.length === TOMBSTONE_BATCH;
    const remainingSessions: Array<{ workspaceId: Id<"workspaces">; batchId: string }> = [];
    for (const { workspaceId, batchId } of sessions.values()) {
      const remaining = await ctx.db
        .query("scanResults")
        .withIndex("by_workspaceId_and_batchId", (q) =>
          q.eq("workspaceId", workspaceId).eq("batchId", batchId),
        )
        .first();
      if (remaining) continue;
      const batch = await ctx.db
        .query("resultBatches")
        .withIndex("by_workspaceId_and_batchId", (q) =>
          q.eq("workspaceId", workspaceId).eq("batchId", batchId),
        )
        .unique();
      // A session touched inside the grace period may still be receiving captures.
      if (!batch || batch.updatedAt > cutoff) continue;
      let deletedDeliveries = 0;
      while (true) {
        const deliveries = await ctx.db
          .query("resultDeliveries")
          .withIndex("by_workspaceId_and_batchId", (q) =>
            q.eq("workspaceId", workspaceId).eq("batchId", batchId),
          )
          .take(100);
        for (const delivery of deliveries) await ctx.db.delete(delivery._id);
        deletedDeliveries += deliveries.length;
        if (deliveries.length < 100) break;
        if (deletedDeliveries >= 500) {
          hasMoreWork = true;
          break;
        }
      }
      const leftoverDelivery = await ctx.db
        .query("resultDeliveries")
        .withIndex("by_workspaceId_and_batchId", (q) =>
          q.eq("workspaceId", workspaceId).eq("batchId", batchId),
        )
        .first();
      if (leftoverDelivery) {
        hasMoreWork = true;
        remainingSessions.push({ workspaceId, batchId });
        continue;
      }
      await ctx.db.delete(batch._id);
      batches++;
    }
    // Every processed tombstone leaves the range, so a backlog drains and stops.
    if (hasMoreWork) {
      await ctx.scheduler.runAfter(
        0,
        collectPurgedTombstonesRef,
        remainingSessions.length > 0 ? { pendingSessions: remainingSessions } : {},
      );
    }
    return { results: tombstones.length, batches };
  },
});
const collectPurgedTombstonesRef = makeFunctionReference<
  "mutation",
  { pendingSessions?: Array<{ workspaceId: Id<"workspaces">; batchId: string }> },
  { results: number; batches: number }
>("workspaceStorage:collectPurgedTombstones");

const claimPurgesRef = makeFunctionReference<
  "mutation",
  Record<string, never>,
  Array<{ resultId: Id<"scanResults">; objectKey: string | null }>
>("workspaceStorage:claimPurges");
const completePurgeRef = makeFunctionReference<
  "mutation",
  { resultId: Id<"scanResults"> },
  null
>("workspaceStorage:completePurge");
export const purgeExpiredObjects = internalAction({
  args: {},
  returns: v.object({ purged: v.number(), failed: v.number() }),
  handler: async (ctx) => {
    const items = await ctx.runMutation(claimPurgesRef, {});
    let purged = 0;
    let failed = 0;
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const item = items[next++];
        try {
          if (item.objectKey) {
            const signed = await presignR2("DELETE", item.objectKey);
            const response = await fetch(signed.url, {
              method: "DELETE",
              signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok && response.status !== 404)
              throw new Error("R2 delete failed");
          }
          await ctx.runMutation(completePurgeRef, { resultId: item.resultId });
          purged++;
        } catch {
          // The claim has a retry deadline; counters stay reserved until DELETE succeeds.
          failed++;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(4, items.length) }, worker),
    );
    return { purged, failed };
  },
});
