import { ConvexError, v, type ObjectType } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { authenticatedWorkspaceOrNull, credentialArgs, requireDevicePrincipal } from "./identity";

export const DELTA_PAGE_DOCUMENTS = 100;
const DELTA_PAGE_READ_BYTES = 128 * 1024;

const deltaBatchValidator = v.object({
  id: v.string(),
  createdAt: v.string(),
  updatedAt: v.string(),
  deliveryState: v.union(v.literal("available"), v.literal("uploading"), v.literal("deleted")),
  syncSeq: v.number(),
});

const deltaResultValidator = v.object({
  id: v.string(),
  batchId: v.string(),
  sourceDeviceId: v.string(),
  type: v.union(v.literal("text"), v.literal("barcode"), v.literal("photo"), v.literal("dictation")),
  deliveryState: v.union(v.literal("available"), v.literal("deleted")),
  value: v.optional(v.string()),
  format: v.optional(v.string()),
  photoObjectKey: v.optional(v.string()),
  photoReady: v.optional(v.boolean()),
  contentType: v.optional(v.string()),
  byteCount: v.number(),
  createdAt: v.string(),
  syncSeq: v.number(),
});

/**
 * Advances a workspace's monotonic sync sequence without touching the `workspaces`
 * row (preserving Convex query cache isolation for snapshot readers).
 */
export async function bumpWorkspaceSyncSeq(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
): Promise<number> {
  const existing = await ctx.db
    .query("workspaceSyncState")
    .withIndex("by_workspaceId", (q) => q.eq("workspaceId", workspaceId))
    .unique();
  if (!existing) {
    await ctx.db.insert("workspaceSyncState", {
      workspaceId,
      seq: 1,
      minAvailableSeq: 0,
    });
    return 1;
  }
  const next = existing.seq + 1;
  await ctx.db.patch(existing._id, { seq: next });
  return next;
}

/**
 * Records the highest `syncSeq` that has been permanently garbage-collected so
 * clients offline past the tombstone grace period know to perform a clean resync.
 */
export async function advanceMinAvailableSeq(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  minSeq: number,
): Promise<void> {
  if (minSeq <= 0) return;
  const existing = await ctx.db
    .query("workspaceSyncState")
    .withIndex("by_workspaceId", (q) => q.eq("workspaceId", workspaceId))
    .unique();
  if (!existing) {
    await ctx.db.insert("workspaceSyncState", {
      workspaceId,
      seq: minSeq,
      minAvailableSeq: minSeq,
    });
    return;
  }
  const nextMin = Math.max(existing.minAvailableSeq, minSeq);
  const nextSeq = Math.max(existing.seq, nextMin);
  if (nextMin !== existing.minAvailableSeq || nextSeq !== existing.seq) {
    await ctx.db.patch(existing._id, { minAvailableSeq: nextMin, seq: nextSeq });
  }
}

async function readSyncState(ctx: QueryCtx, workspaceId: Id<"workspaces">) {
  const row = await ctx.db
    .query("workspaceSyncState")
    .withIndex("by_workspaceId", (q) => q.eq("workspaceId", workspaceId))
    .unique();
  return {
    seq: row?.seq ?? 0,
    minAvailableSeq: row?.minAvailableSeq ?? 0,
  };
}

function serializeBatch(row: Doc<"resultBatches">) {
  return {
    id: row.batchId,
    createdAt: new Date(row.clientCreatedAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    deliveryState: row.status === "ready" ? ("available" as const) : row.status,
    syncSeq: row.syncSeq ?? 0,
  };
}

function serializeResult(row: Doc<"scanResults">) {
  const deleted = row.deletedAt !== undefined;
  return {
    id: row.resultId,
    batchId: row.batchId,
    sourceDeviceId: row.sourceDeviceId,
    type: row.kind,
    deliveryState: deleted ? ("deleted" as const) : ("available" as const),
    ...(!deleted && row.text !== undefined ? { value: row.text } : {}),
    ...(!deleted && row.format !== undefined ? { format: row.format } : {}),
    ...(!deleted && row.objectKey !== undefined ? { photoObjectKey: row.objectKey } : {}),
    ...(row.photoReady !== undefined ? { photoReady: row.photoReady } : {}),
    ...(!deleted && row.contentType !== undefined ? { contentType: row.contentType } : {}),
    byteCount: row.byteCount,
    createdAt: new Date(row.clientCreatedAt).toISOString(),
    syncSeq: row.syncSeq ?? 0,
  };
}

function decodeDeltaCursor(
  cursor: string | null | undefined,
  workspaceId: string,
  stream: "batches" | "results",
): string | null {
  if (!cursor) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor);
  } catch {
    throw new ConvexError("Invalid sync cursor");
  }
  if (
    !parsed
    || typeof parsed !== "object"
    || !("workspaceId" in parsed)
    || !("stream" in parsed)
    || !("cursor" in parsed)
    || parsed.workspaceId !== workspaceId
    || parsed.stream !== stream
    || typeof parsed.cursor !== "string"
  ) {
    throw new ConvexError("Sync cursor belongs to another workspace or stream");
  }
  return parsed.cursor;
}

function encodeDeltaCursor(workspaceId: string, stream: "batches" | "results", cursor: string) {
  return JSON.stringify({ workspaceId, stream, cursor });
}

export const workspaceSyncHeadArgs = {};
export const workspaceSyncHeadReturns = v.union(
  v.null(),
  v.object({
    workspaceId: v.string(),
    seq: v.number(),
    minAvailableSeq: v.number(),
    revision: v.number(),
  }),
);
/**
 * Two-row reactive sync head (workspaces + workspaceSyncState, ~150 bytes).
 * Never calls Date.now(), so Convex caches it across Clerk JWT refreshes.
 */
export async function workspaceSyncHeadHandler(ctx: QueryCtx) {
  const workspace = await authenticatedWorkspaceOrNull(ctx);
  if (!workspace) return null;
  const state = await readSyncState(ctx, workspace._id);
  return {
    workspaceId: workspace._id,
    seq: state.seq,
    minAvailableSeq: state.minAvailableSeq,
    revision: workspace.updatedAt,
  };
}

export const workspaceSyncHeadForDeviceArgs = { ...credentialArgs };
export const workspaceSyncHeadForDeviceReturns = v.object({
  workspaceId: v.string(),
  seq: v.number(),
  minAvailableSeq: v.number(),
});
export async function workspaceSyncHeadForDeviceHandler(
  ctx: QueryCtx,
  args: ObjectType<typeof workspaceSyncHeadForDeviceArgs>,
) {
  const { workspace } = await requireDevicePrincipal(ctx, args);
  const state = await readSyncState(ctx, workspace._id);
  return {
    workspaceId: workspace._id,
    seq: state.seq,
    minAvailableSeq: state.minAvailableSeq,
  };
}

const deltaResponseValidator = v.object({
  workspaceId: v.string(),
  seq: v.number(),
  minAvailableSeq: v.number(),
  revision: v.number(),
  unchanged: v.boolean(),
  resetRequired: v.boolean(),
  batches: v.array(deltaBatchValidator),
  results: v.array(deltaResultValidator),
  batchesCursor: v.union(v.string(), v.null()),
  resultsCursor: v.union(v.string(), v.null()),
  isDone: v.boolean(),
});

async function runDeltaSync(
  ctx: QueryCtx,
  workspace: Doc<"workspaces">,
  options: {
    sinceSeq: number | null;
    stream: "batches" | "results";
    cursor?: string | null;
    limit?: number;
    includeDeletedOnInitial?: boolean;
  },
) {
  const state = await readSyncState(ctx, workspace._id);
  const limit = Math.min(Math.max(Math.floor(options.limit ?? DELTA_PAGE_DOCUMENTS), 1), DELTA_PAGE_DOCUMENTS);
  const base = {
    workspaceId: workspace._id,
    seq: state.seq,
    minAvailableSeq: state.minAvailableSeq,
    revision: workspace.updatedAt,
  };

  // Fast-path no-op: nothing changed since client's watermark.
  if (
    options.sinceSeq !== null
    && !options.cursor
    && options.sinceSeq >= state.seq
  ) {
    return {
      ...base,
      unchanged: true,
      resetRequired: false,
      batches: [],
      results: [],
      batchesCursor: null,
      resultsCursor: null,
      isDone: true,
    };
  }

  // Tombstones past this client's watermark were garbage-collected; require clean initial resync.
  if (options.sinceSeq !== null && options.sinceSeq < state.minAvailableSeq) {
    return {
      ...base,
      unchanged: false,
      resetRequired: true,
      batches: [],
      results: [],
      batchesCursor: null,
      resultsCursor: null,
      isDone: true,
    };
  }

  // Convex allows at most one .paginate() call per query function invocation.
  // Callers paginate "batches" and "results" in separate single-stream calls.
  const isDelta = options.sinceSeq !== null;
  const paginationDefaults = {
    numItems: limit,
    maximumRowsRead: limit,
    maximumBytesRead: DELTA_PAGE_READ_BYTES,
  };

  if (options.stream === "batches") {
    const rawBatchCursor = decodeDeltaCursor(options.cursor, workspace._id, "batches");
    const batchPage = isDelta
      ? await ctx.db
          .query("resultBatches")
          .withIndex("by_workspaceId_and_syncSeq", (q) =>
            q.eq("workspaceId", workspace._id).gt("syncSeq", options.sinceSeq as number),
          )
          .order("asc")
          .paginate({ ...paginationDefaults, cursor: rawBatchCursor })
      : await ctx.db
          .query("resultBatches")
          .withIndex("by_workspaceId", (q) => q.eq("workspaceId", workspace._id))
          .order("desc")
          .paginate({ ...paginationDefaults, cursor: rawBatchCursor });
    const nextBatchesCursor = batchPage.isDone
      ? null
      : encodeDeltaCursor(workspace._id, "batches", batchPage.continueCursor);
    return {
      ...base,
      unchanged: false,
      resetRequired: false,
      batches: batchPage.page.map(serializeBatch),
      results: [],
      batchesCursor: nextBatchesCursor,
      resultsCursor: null,
      isDone: nextBatchesCursor === null,
    };
  }

  const rawResultCursor = decodeDeltaCursor(options.cursor, workspace._id, "results");
  const resultPage = isDelta
    ? await ctx.db
        .query("scanResults")
        .withIndex("by_workspaceId_and_syncSeq", (q) =>
          q.eq("workspaceId", workspace._id).gt("syncSeq", options.sinceSeq as number),
        )
        .order("asc")
        .paginate({ ...paginationDefaults, cursor: rawResultCursor })
    : await ctx.db
        .query("scanResults")
        .withIndex("by_workspaceId", (q) => q.eq("workspaceId", workspace._id))
        .order("desc")
        .paginate({ ...paginationDefaults, cursor: rawResultCursor });
  const rows = !isDelta && options.includeDeletedOnInitial === false
    ? resultPage.page.filter((row) => row.deletedAt === undefined)
    : resultPage.page;
  const nextResultsCursor = resultPage.isDone
    ? null
    : encodeDeltaCursor(workspace._id, "results", resultPage.continueCursor);

  return {
    ...base,
    unchanged: false,
    resetRequired: false,
    batches: [],
    results: rows.map(serializeResult),
    batchesCursor: null,
    resultsCursor: nextResultsCursor,
    isDone: nextResultsCursor === null,
  };
}

export const workspaceDeltaPageArgs = {
  sinceSeq: v.union(v.number(), v.null()),
  stream: v.optional(v.union(v.literal("batches"), v.literal("results"))),
  cursor: v.optional(v.union(v.string(), v.null())),
  batchesCursor: v.optional(v.union(v.string(), v.null())),
  resultsCursor: v.optional(v.union(v.string(), v.null())),
  limit: v.optional(v.number()),
};
export const workspaceDeltaPageReturns = v.union(v.null(), deltaResponseValidator);
export async function workspaceDeltaPageHandler(
  ctx: QueryCtx,
  args: ObjectType<typeof workspaceDeltaPageArgs>,
) {
  const workspace = await authenticatedWorkspaceOrNull(ctx);
  if (!workspace) {
    if (args.cursor || args.batchesCursor || args.resultsCursor) {
      throw new ConvexError("Workspace changed during sync");
    }
    return null;
  }
  const stream: "batches" | "results" =
    args.stream ?? (args.batchesCursor ? "batches" : "results");
  const cursor = args.cursor ?? (stream === "batches" ? args.batchesCursor : args.resultsCursor);
  return runDeltaSync(ctx, workspace, {
    sinceSeq: args.sinceSeq,
    stream,
    cursor,
    limit: args.limit,
    includeDeletedOnInitial: true,
  });
}

export const mobileWorkspaceSyncArgs = {
  ...credentialArgs,
  sinceSeq: v.union(v.number(), v.null()),
  cursor: v.optional(v.union(v.string(), v.null())),
  limit: v.optional(v.number()),
};
export const mobileWorkspaceSyncReturns = deltaResponseValidator;
export async function mobileWorkspaceSyncHandler(
  ctx: QueryCtx,
  args: ObjectType<typeof mobileWorkspaceSyncArgs>,
) {
  const { workspace } = await requireDevicePrincipal(ctx, args);
  return runDeltaSync(ctx, workspace, {
    sinceSeq: args.sinceSeq,
    stream: "results",
    cursor: args.cursor ?? undefined,
    limit: args.limit,
    includeDeletedOnInitial: false,
  });
}
