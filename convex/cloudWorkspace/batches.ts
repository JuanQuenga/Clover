import { v, ConvexError, type ObjectType } from "convex/values";
import { type MutationCtx, type QueryCtx } from "../_generated/server";
import { type Id, type Doc } from "../_generated/dataModel";
import {
  type Principal,
  credentialArgs,
  requireDevicePrincipal,
  guestCredentialArgs,
  requireGuestPrincipal,
  requireAuthenticatedWorkspace,
  requireOrCreateAuthenticatedWorkspace,
} from "./identity";
import { adjustWorkspaceStorage, liveBatchResults, managedResultByteCount, reserveWorkspaceStorage, resultExpiredForPolicy, WORKSPACE_UNDO_MS } from "../workspaceStorage";
import { accountPolicy, workspaceLifecycleEnabled, WORKSPACE_RETENTION_DAYS } from "../monetization";
import { bumpWorkspaceSyncSeq } from "./syncState";
import {
  cursorDeliveryInputValidator,
  queueCursorDeliveryForPrincipal,
  type CursorDeliveryInput,
} from "./deliveries";

const resultInput = v.object({
  resultId: v.string(),
  kind: v.union(v.literal("text"), v.literal("barcode"), v.literal("photo"), v.literal("dictation")),
  text: v.optional(v.string()),
  format: v.optional(v.string()),
  contentType: v.optional(v.string()),
  byteCount: v.number(),
  checksum: v.optional(v.string()),
  clientCreatedAt: v.number(),
});

type CloudResultInput = {
  resultId: string;
  kind: "text" | "barcode" | "photo" | "dictation";
  text?: string;
  format?: string;
  contentType?: string;
  byteCount: number;
  checksum?: string;
  clientCreatedAt: number;
};

type CloudBatchInput = {
  batchId: string;
  clientCreatedAt: number;
  results: CloudResultInput[];
  autoReady?: boolean;
  cursorDelivery?: CursorDeliveryInput;
};

async function insertBatchResults(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  sourceDeviceId: string,
  batchId: string,
  results: CloudBatchInput["results"],
  now: number,
  storageManaged: boolean,
  syncSeq: number,
) {
  for (const result of results) {
    const objectKey = result.kind === "photo"
      ? `workspaces/${workspaceId}/batches/${encodeURIComponent(batchId)}/${encodeURIComponent(result.resultId)}`
      : undefined;
    await ctx.db.insert("scanResults", {
      workspaceId,
      batchId,
      resultId: result.resultId,
      sourceDeviceId,
      kind: result.kind,
      ...(result.text !== undefined ? { text: result.text } : {}),
      ...(result.format !== undefined ? { format: result.format } : {}),
      ...(objectKey ? { objectKey, photoReady: false } : {}),
      ...(result.contentType ? { contentType: result.contentType } : {}),
      byteCount: result.byteCount,
      ...(result.checksum ? { checksum: result.checksum } : {}),
      syncSeq,
      clientCreatedAt: result.clientCreatedAt,
      createdAt: now,
      ...(storageManaged ? { storageManaged: true, retentionTier: "free", retentionCheckAt: now + 24 * 60 * 60 * 1000, expiresAt: now + WORKSPACE_RETENTION_DAYS * 24 * 60 * 60 * 1000 } : {}),
    });
  }
}

async function assertResultsAreBatchCompatible(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  results: CloudBatchInput["results"],
) {
  const seen = new Set<string>();
  for (const result of results) {
    if (seen.has(result.resultId)) throw new ConvexError("Duplicate result id in batch");
    seen.add(result.resultId);
    const conflicting = await ctx.db
      .query("scanResults")
      .withIndex("by_workspaceId_and_resultId", (q) =>
        q.eq("workspaceId", workspaceId).eq("resultId", result.resultId),
      )
      .first();
    if (conflicting) throw new ConvexError("Result id already belongs to another batch");
  }
}

async function putBatchForPrincipal(
  ctx: MutationCtx,
  principal: Principal,
  args: CloudBatchInput,
) {
    const { workspace, sourceDeviceId } = principal;
    const normalizedResults = workspaceLifecycleEnabled()
      ? args.results.map(result => ({ ...result, byteCount: managedResultByteCount(result) }))
      : args.results;
    if (args.results.length === 0) throw new ConvexError("A batch must contain at least one result");
    if (args.results.length > 500) throw new ConvexError("A batch may contain at most 500 results");
    const existing = await ctx.db
      .query("resultBatches")
      .withIndex("by_workspaceId_and_batchId", (q) =>
        q.eq("workspaceId", workspace._id).eq("batchId", args.batchId),
      )
      .unique();
    if (existing) {
      if (existing.sourceDeviceId !== sourceDeviceId) {
        throw new ConvexError("Batch id belongs to another source");
      }
      if (existing.status === "deleted") {
        throw new ConvexError("Batch was deleted");
      }

      const existingResults = await ctx.db
        .query("scanResults")
        .withIndex("by_workspaceId_and_batchId", (q) =>
          q.eq("workspaceId", workspace._id).eq("batchId", args.batchId),
        )
        .take(500);
      const existingIds = new Set(existingResults.map((item) => item.resultId));
      const appendedResults = normalizedResults.filter((result) => !existingIds.has(result.resultId));
      if (appendedResults.length === 0) {
        const cursorDelivery = args.cursorDelivery
          ? await queueCursorDeliveryForPrincipal(ctx, principal, args.cursorDelivery)
          : undefined;
        return {
          batchId: existing.batchId,
          idempotent: true,
          status: existing.status,
          ...(existing.syncSeq !== undefined ? { syncSeq: existing.syncSeq } : {}),
          ...(cursorDelivery ? { cursorDelivery } : {}),
        };
      }
      const policyForExisting = accountPolicy().workspace;
      for (const result of existingResults) {
        // Rolling retention expires older captures in a session the phone can still continue, so
        // only a capture the user deleted blocks the batch. Otherwise new captures could never upload.
        if (result.deletedAt !== undefined && !resultExpiredForPolicy(result, policyForExisting)) throw new ConvexError("Cannot append to a batch with deleted results");
      }
      if (existingResults.length + appendedResults.length > 500) {
        throw new ConvexError("A batch may contain at most 500 results");
      }

      await assertResultsAreBatchCompatible(ctx, workspace._id, appendedResults);
      const addedBytes = appendedResults.reduce((sum, result) => sum + result.byteCount, 0);
      const now = Date.now();
      const storageManaged = await reserveWorkspaceStorage(ctx, workspace, appendedResults.length, addedBytes);
      const syncSeq = await bumpWorkspaceSyncSeq(ctx, workspace._id);
      const hasNewPhoto = appendedResults.some((result) => result.kind === "photo");
      const canAutoReady = args.autoReady === true && !hasNewPhoto && existing.status === "ready";
      const nextStatus = canAutoReady ? ("ready" as const) : ("uploading" as const);
      await insertBatchResults(
        ctx,
        workspace._id,
        sourceDeviceId,
        args.batchId,
        appendedResults,
        now,
        storageManaged,
        syncSeq,
      );
      await ctx.db.patch(existing._id, {
        status: nextStatus,
        resultCount: existing.resultCount + appendedResults.length,
        byteCount: existing.byteCount + addedBytes,
        syncSeq,
        updatedAt: now,
      });
      const cursorDelivery = args.cursorDelivery
        ? await queueCursorDeliveryForPrincipal(ctx, principal, args.cursorDelivery)
        : undefined;
      return {
        batchId: args.batchId,
        idempotent: false,
        status: nextStatus,
        syncSeq,
        ...(cursorDelivery ? { cursorDelivery } : {}),
      };
    }

    await assertResultsAreBatchCompatible(ctx, workspace._id, normalizedResults);
    const byteCount = normalizedResults.reduce((sum, result) => sum + result.byteCount, 0);
    const now = Date.now();
    const storageManaged = await reserveWorkspaceStorage(ctx, workspace, normalizedResults.length, byteCount);
    const syncSeq = await bumpWorkspaceSyncSeq(ctx, workspace._id);
    const hasPhoto = normalizedResults.some((result) => result.kind === "photo");
    const initialStatus = args.autoReady === true && !hasPhoto ? ("ready" as const) : ("uploading" as const);
    await ctx.db.insert("resultBatches", {
      workspaceId: workspace._id,
      batchId: args.batchId,
      sourceDeviceId,
      clientCreatedAt: args.clientCreatedAt,
      status: initialStatus,
      resultCount: args.results.length,
      byteCount,
      syncSeq,
      createdAt: now,
      updatedAt: now,
    });
    await insertBatchResults(
      ctx,
      workspace._id,
      sourceDeviceId,
      args.batchId,
      normalizedResults,
      now,
      storageManaged,
      syncSeq,
    );
    const cursorDelivery = args.cursorDelivery
      ? await queueCursorDeliveryForPrincipal(ctx, principal, args.cursorDelivery)
      : undefined;
    return {
      batchId: args.batchId,
      idempotent: false,
      status: initialStatus,
      syncSeq,
      ...(cursorDelivery ? { cursorDelivery } : {}),
    };
}

export const putBatchArgs = {
    ...credentialArgs,
    batchId: v.string(),
    clientCreatedAt: v.number(),
    results: v.array(resultInput),
    autoReady: v.optional(v.boolean()),
    cursorDelivery: v.optional(cursorDeliveryInputValidator),
  };
export const putBatchHandler = async (ctx: MutationCtx, args: ObjectType<typeof putBatchArgs>) => {
    const principal = await requireDevicePrincipal(ctx, args);
    return putBatchForPrincipal(ctx, principal, args);
  };

export const putGuestBatchArgs = {
    ...guestCredentialArgs,
    batchId: v.string(),
    clientCreatedAt: v.number(),
    results: v.array(resultInput),
    autoReady: v.optional(v.boolean()),
    cursorDelivery: v.optional(cursorDeliveryInputValidator),
  };
export const putGuestBatchHandler = async (ctx: MutationCtx, args: ObjectType<typeof putGuestBatchArgs>) => {
    const principal = await requireGuestPrincipal(ctx, args);
    if (principal.guestGrant) {
      await ctx.db.patch(principal.guestGrant._id, { lastUsedAt: Date.now() });
    }
    return putBatchForPrincipal(ctx, principal, args);
  };

async function markBatchReadyForPrincipal(
  ctx: MutationCtx,
  principal: Principal,
  batchId: string,
) {
  const batch = await ctx.db
    .query("resultBatches")
    .withIndex("by_workspaceId_and_batchId", (q) =>
      q.eq("workspaceId", principal.workspace._id).eq("batchId", batchId),
    )
    .unique();
  if (!batch || batch.sourceDeviceId !== principal.sourceDeviceId) {
    throw new ConvexError("Batch not found");
  }
  if (batch.status === "deleted") throw new ConvexError("Batch was deleted");
  // Retrying a finished batch stays idempotent.
  if (batch.status === "ready") return { idempotent: true, ...(batch.syncSeq !== undefined ? { syncSeq: batch.syncSeq } : {}) };
  const results = await ctx.db.query("scanResults").withIndex("by_workspaceId_and_batchId", q => q.eq("workspaceId", principal.workspace._id).eq("batchId", batchId)).take(500);
  const policy = accountPolicy().workspace;
  liveBatchResults(results, policy);
  const syncSeq = await bumpWorkspaceSyncSeq(ctx, principal.workspace._id);
  const now = Date.now();
  for (const row of results) {
    if (row.kind === "photo" && row.deletedAt === undefined && row.photoReady !== true) {
      await ctx.db.patch(row._id, { photoReady: true, syncSeq });
    }
  }
  await ctx.db.patch(batch._id, { status: "ready", syncSeq, updatedAt: now });
  return { idempotent: false, syncSeq };
}

export const markBatchReadyArgs = { ...credentialArgs, batchId: v.string() };
export const markBatchReadyHandler = async (ctx: MutationCtx, args: ObjectType<typeof markBatchReadyArgs>) => {
    return markBatchReadyForPrincipal(ctx, await requireDevicePrincipal(ctx, args), args.batchId);
  };

export const markGuestBatchReadyArgs = { ...guestCredentialArgs, batchId: v.string() };
export const markGuestBatchReadyHandler = async (ctx: MutationCtx, args: ObjectType<typeof markGuestBatchReadyArgs>) => {
    const result = await markBatchReadyForPrincipal(ctx, await requireGuestPrincipal(ctx, args), args.batchId);
    return { idempotent: result.idempotent };
  };

export const listBatchesArgs = {};
export const listBatchesHandler = async (ctx: QueryCtx) => {
    const workspace = await requireAuthenticatedWorkspace(ctx);
    return ctx.db
      .query("resultBatches")
      .withIndex("by_workspaceId", (q) => q.eq("workspaceId", workspace._id))
      .order("desc")
      .take(100);
  };

export const listBatchResultsArgs = { batchId: v.string() };
export const listBatchResultsHandler = async (ctx: QueryCtx, args: ObjectType<typeof listBatchResultsArgs>) => {
    const workspace = await requireAuthenticatedWorkspace(ctx);
    const results = await ctx.db
      .query("scanResults")
      .withIndex("by_workspaceId_and_batchId", (q) =>
        q.eq("workspaceId", workspace._id).eq("batchId", args.batchId),
      )
      .take(500);
    const visible = [];
    const policy = accountPolicy().workspace;
    for (const result of results) {
      if (result.deletedAt !== undefined || resultExpiredForPolicy(result, policy)) {
        const { text: _text, objectKey: _objectKey, ...tombstone } = result;
        visible.push({ ...tombstone, deletedAt: result.deletedAt ?? Date.now() });
      } else visible.push(result);
    }
    return visible;
  };

async function deleteWorkspaceResultsForWorkspace(
  ctx: MutationCtx,
  workspace: Doc<"workspaces">,
  resultIds: string[],
) {
    const requestedIds = [...new Set(resultIds)].slice(0, 500);
    const now = Date.now();
    const policy = accountPolicy().workspace;
    const affectedBatches = new Map<string, { resultCount: number; byteCount: number }>();
    const deletedIds: string[] = [];
    const newlyDeletedIds: string[] = [];
    const toDelete: Doc<"scanResults">[] = [];
    let idempotent = 0;
    for (const resultId of requestedIds) {
      const result = await ctx.db
        .query("scanResults")
        .withIndex("by_workspaceId_and_resultId", (q) =>
          q.eq("workspaceId", workspace._id).eq("resultId", resultId),
        )
        .first();
      if (!result) continue;
      deletedIds.push(resultId);
      if (result.deletedAt !== undefined) {
        idempotent += 1;
        continue;
      }
      toDelete.push(result);
    }
    const syncSeq = toDelete.length > 0 ? await bumpWorkspaceSyncSeq(ctx, workspace._id) : undefined;
    for (const result of toDelete) {
      await ctx.db.patch(result._id, {
        deletedAt: now,
        syncSeq,
        ...(result.storageManaged ? { purgeAfter: now + WORKSPACE_UNDO_MS, retentionCheckAt: undefined, ...(resultExpiredForPolicy(result, policy, now) ? { expiresAt: now } : { expiresAt: undefined }) } : {}),
      });
      if (result.storageManaged) await adjustWorkspaceStorage(ctx, workspace._id, -1, 0);
      newlyDeletedIds.push(result.resultId);
      const adjustment = affectedBatches.get(result.batchId) ?? { resultCount: 0, byteCount: 0 };
      adjustment.resultCount += 1;
      adjustment.byteCount += result.byteCount;
      affectedBatches.set(result.batchId, adjustment);
    }
    for (const [batchId, adjustment] of affectedBatches) {
      const batch = await ctx.db
        .query("resultBatches")
        .withIndex("by_workspaceId_and_batchId", (q) =>
          q.eq("workspaceId", workspace._id).eq("batchId", batchId),
        )
        .unique();
      if (!batch) continue;
      await ctx.db.patch(batch._id, {
        resultCount: Math.max(0, batch.resultCount - adjustment.resultCount),
        byteCount: Math.max(0, batch.byteCount - adjustment.byteCount),
        syncSeq,
        updatedAt: now,
      });
    }
    return {
      deletedIds,
      newlyDeletedIds,
      deleted: newlyDeletedIds.length,
      idempotent,
      requested: requestedIds.length,
      revision: now,
      ...(syncSeq !== undefined ? { syncSeq } : {}),
    };
}

export const deleteWorkspaceResultsArgs = { resultIds: v.array(v.string()) };
export const deleteWorkspaceResultsHandler = async (ctx: MutationCtx, args: ObjectType<typeof deleteWorkspaceResultsArgs>) => {
    const workspace = await requireOrCreateAuthenticatedWorkspace(ctx);
    return deleteWorkspaceResultsForWorkspace(ctx, workspace, args.resultIds);
  };

export const deleteWorkspaceResultsForDeviceArgs = { ...credentialArgs, resultIds: v.array(v.string()) };
export const deleteWorkspaceResultsForDeviceHandler = async (ctx: MutationCtx, args: ObjectType<typeof deleteWorkspaceResultsForDeviceArgs>) => {
    const { workspace } = await requireDevicePrincipal(ctx, args);
    return deleteWorkspaceResultsForWorkspace(ctx, workspace, args.resultIds);
  };

async function restoreWorkspaceResultsForWorkspace(
  ctx: MutationCtx,
  workspace: Doc<"workspaces">,
  resultIds: string[],
) {
    const requestedIds = [...new Set(resultIds)].slice(0, 500);
    const matches: Array<Doc<"scanResults">> = [];
    const now = Date.now();
    const policy = accountPolicy().workspace;
    const restoredIds: string[] = [];
    const newlyRestoredIds: string[] = [];
    for (const resultId of requestedIds) {
      const result = await ctx.db
        .query("scanResults")
        .withIndex("by_workspaceId_and_resultId", (q) =>
          q.eq("workspaceId", workspace._id).eq("resultId", resultId),
        )
        .first();
      if (!result) continue;
      if (result.storageManaged && (result.objectPurgedAt !== undefined || (result.deletedAt !== undefined && result.deletedAt + WORKSPACE_UNDO_MS <= now) || resultExpiredForPolicy(result, policy, now))) {
        throw new ConvexError("Expired workspace results cannot be restored");
      }
      restoredIds.push(resultId);
      if (result.deletedAt !== undefined) matches.push(result);
    }
    const managedCount = matches.filter(result => result.storageManaged).length;
    if (managedCount) {
      if (workspaceLifecycleEnabled()) await reserveWorkspaceStorage(ctx, workspace, managedCount, 0);
      else await adjustWorkspaceStorage(ctx, workspace._id, managedCount, 0);
    }
    const syncSeq = matches.length > 0 ? await bumpWorkspaceSyncSeq(ctx, workspace._id) : undefined;
    const affectedBatches = new Map<string, { resultCount: number; byteCount: number }>();
    for (const result of matches) {
      await ctx.db.patch(result._id, {
        deletedAt: undefined,
        syncSeq,
        ...(result.storageManaged ? { purgeAfter: undefined, retentionCheckAt: now + 24 * 60 * 60 * 1000 } : {}),
      });
      newlyRestoredIds.push(result.resultId);
      const adjustment = affectedBatches.get(result.batchId) ?? { resultCount: 0, byteCount: 0 };
      adjustment.resultCount += 1;
      adjustment.byteCount += result.byteCount;
      affectedBatches.set(result.batchId, adjustment);
    }
    for (const [batchId, adjustment] of affectedBatches) {
      const batch = await ctx.db
        .query("resultBatches")
        .withIndex("by_workspaceId_and_batchId", (q) =>
          q.eq("workspaceId", workspace._id).eq("batchId", batchId),
        )
        .unique();
      if (!batch) continue;
      await ctx.db.patch(batch._id, {
        resultCount: batch.resultCount + adjustment.resultCount,
        byteCount: batch.byteCount + adjustment.byteCount,
        syncSeq,
        updatedAt: now,
      });
    }
    return {
      restoredIds,
      newlyRestoredIds,
      restored: newlyRestoredIds.length,
      idempotent: restoredIds.length - newlyRestoredIds.length,
      requested: requestedIds.length,
      revision: now,
      ...(syncSeq !== undefined ? { syncSeq } : {}),
    };
}

export const restoreWorkspaceResultsArgs = { resultIds: v.array(v.string()) };
export const restoreWorkspaceResultsHandler = async (ctx: MutationCtx, args: ObjectType<typeof restoreWorkspaceResultsArgs>) => {
    const workspace = await requireOrCreateAuthenticatedWorkspace(ctx);
    return restoreWorkspaceResultsForWorkspace(ctx, workspace, args.resultIds);
  };

export const restoreWorkspaceResultsForDeviceArgs = { ...credentialArgs, resultIds: v.array(v.string()) };
export const restoreWorkspaceResultsForDeviceHandler = async (ctx: MutationCtx, args: ObjectType<typeof restoreWorkspaceResultsForDeviceArgs>) => {
    const { workspace } = await requireDevicePrincipal(ctx, args);
    return restoreWorkspaceResultsForWorkspace(ctx, workspace, args.resultIds);
  };
