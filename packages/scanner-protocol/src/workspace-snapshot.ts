export type SnapshotResult = {
  id: string;
  type: "text" | "barcode" | "photo" | "dictation";
  deliveryState: "available" | "deleted";
  value?: string;
  format?: string;
  photoObjectKey?: string;
  contentType?: string;
  byteCount: number;
  createdAt: string;
};
export type SnapshotDelivery = { targetDeviceId: string; state: "pending" | "delivered" | "failed"; attempts: number };
export type SnapshotBatch = {
  id: string;
  createdAt: string;
  updatedAt: string;
  deliveryState: "available" | "uploading" | "deleted";
  results: SnapshotResult[];
  deliveries: SnapshotDelivery[];
};
export type CompleteWorkspaceSnapshot = {
  workspaceId: string;
  revision: number;
  seq?: number;
  authoritative?: boolean;
  batches: SnapshotBatch[];
};
export type SnapshotPageKind = "batches" | "results" | "deliveries";
export type SnapshotPageArgs = { kind: SnapshotPageKind; cursor: string | null };
type PageBoundary = { workspaceId: string; revision: number; continueCursor: string; isDone: boolean };
export type WorkspaceSnapshotPage = PageBoundary & (
  | { kind: "batches"; items: Omit<SnapshotBatch, "results" | "deliveries">[] }
  | { kind: "results"; items: (SnapshotResult & { batchId: string })[] }
  | { kind: "deliveries"; items: (SnapshotDelivery & { id: string; batchId: string })[] }
);
export const snapshotPageKinds: readonly SnapshotPageKind[] = ["batches", "results", "deliveries"];

/** Merge only complete page chains. Result tombstones are data, never filtered. */
export function mergeWorkspaceSnapshotPages(pages: readonly WorkspaceSnapshotPage[]): CompleteWorkspaceSnapshot {
  const first = pages[0];
  if (!first) throw new Error("A workspace snapshot needs page metadata");
  if (pages.some((page) => page.workspaceId !== first.workspaceId)) throw new Error("Workspace changed during pagination");
  const batches = new Map<string, SnapshotBatch>();
  const results = new Map<string, SnapshotResult & { batchId: string }>();
  const deliveries = new Map<string, SnapshotDelivery & { id: string; batchId: string }>();
  let revision = 0;
  for (const page of pages) {
    revision = Math.max(revision, page.revision);
    if (page.kind === "batches") {
      for (const batch of page.items) {
        batches.set(batch.id, { ...batch, results: [], deliveries: [] });
        revision = Math.max(revision, Date.parse(batch.updatedAt));
      }
    } else if (page.kind === "results") {
      for (const result of page.items) results.set(result.id, result);
    } else {
      for (const delivery of page.items) deliveries.set(delivery.id, delivery);
    }
  }
  for (const { batchId, ...result } of results.values()) batches.get(batchId)?.results.push(result);
  for (const { batchId, id: _id, ...delivery } of deliveries.values()) batches.get(batchId)?.deliveries.push(delivery);
  return { workspaceId: first.workspaceId, revision, batches: [...batches.values()] };
}

type SubscribePage = (
  args: SnapshotPageArgs,
  onValue: (page: WorkspaceSnapshotPage | null) => void,
  onError: (error: unknown) => void,
) => () => void;
type Slot = { cursor: string | null; value?: WorkspaceSnapshotPage | null; stop: () => void; active: boolean };

/** Each loaded page remains reactive. Changed boundaries replace the tail. */
export function subscribeWorkspaceSnapshot(options: {
  subscribe: SubscribePage;
  onSnapshot: (snapshot: CompleteWorkspaceSnapshot | null) => void;
  onError: (error: unknown) => void;
}): () => void {
  let active = true;
  const streams = new Map<SnapshotPageKind, Slot[]>();
  function trim(slots: Slot[], from: number) {
    for (const slot of slots.splice(from)) { slot.active = false; slot.stop(); }
  }
  function publish() {
    const pages: WorkspaceSnapshotPage[] = [];
    for (const kind of snapshotPageKinds) {
      const slots = streams.get(kind);
      if (!slots?.length || slots.some((slot) => slot.value === undefined)) return;
      if (slots[0].value === null) {
        if (snapshotPageKinds.every((key) => streams.get(key)?.[0]?.value === null)) options.onSnapshot(null);
        return;
      }
      if (!slots.at(-1)?.value?.isDone) return;
      for (const slot of slots) if (slot.value) pages.push(slot.value);
    }
    // During an account transition the three root subscriptions can update separately.
    if (pages.some((page) => page.workspaceId !== pages[0]?.workspaceId)) return;
    options.onSnapshot(mergeWorkspaceSnapshotPages(pages));
  }
  function add(kind: SnapshotPageKind, slots: Slot[], cursor: string | null) {
    const slot: Slot = { cursor, stop: () => {}, active: true };
    const index = slots.length;
    slots.push(slot);
    const stop = options.subscribe({ kind, cursor }, (page) => {
      if (!active || !slot.active) return;
      slot.value = page;
      const next = page && !page.isDone ? page.continueCursor : null;
      if (next === null) trim(slots, index + 1);
      else if (slots[index + 1]?.cursor !== next) {
        trim(slots, index + 1);
        if (slots.some((item) => item.cursor === next)) { options.onError(new Error("Snapshot cursor did not advance")); return; }
        add(kind, slots, next);
      }
      publish();
    }, (error) => {
      if (!active || !slot.active) return;
      slot.value = undefined;
      options.onError(error);
    });
    slot.stop = stop;
    if (!active || !slot.active) stop();
  }
  for (const kind of snapshotPageKinds) { const slots: Slot[] = []; streams.set(kind, slots); add(kind, slots, null); }
  return () => { active = false; for (const slots of streams.values()) trim(slots, 0); };
}

export async function fetchWorkspaceSnapshot(
  fetchPage: (args: SnapshotPageArgs) => Promise<WorkspaceSnapshotPage | null>,
): Promise<CompleteWorkspaceSnapshot | null> {
  const streams = await Promise.all(snapshotPageKinds.map(async (kind) => {
    const pages: WorkspaceSnapshotPage[] = [];
    let cursor: string | null = null;
    const seen = new Set<string>();
    while (true) {
      const page = await fetchPage({ kind, cursor });
      if (page === null) return null;
      pages.push(page);
      if (page.isDone) return pages;
      if (seen.has(page.continueCursor)) throw new Error("Snapshot cursor did not advance");
      seen.add(page.continueCursor);
      cursor = page.continueCursor;
    }
  }));
  if (streams.every((pages) => pages === null)) return null;
  if (streams.some((pages) => pages === null)) throw new Error("Workspace changed during pagination");
  return mergeWorkspaceSnapshotPages(streams.flatMap((pages) => pages ?? []));
}

export type WorkspaceSyncHead = {
  workspaceId: string;
  seq: number;
  minAvailableSeq: number;
  revision: number;
};

export type WorkspaceDeltaBatch = Omit<SnapshotBatch, "results" | "deliveries"> & { syncSeq: number };
export type WorkspaceDeltaResult = SnapshotResult & {
  batchId: string;
  sourceDeviceId: string;
  photoReady?: boolean;
  syncSeq: number;
};
export type WorkspaceDeltaStream = "batches" | "results";
export type WorkspaceDeltaPageArgs = {
  sinceSeq: number | null;
  stream?: WorkspaceDeltaStream;
  cursor?: string | null;
  batchesCursor?: string | null;
  resultsCursor?: string | null;
  limit?: number;
};
export type WorkspaceDeltaPage = {
  workspaceId: string;
  seq: number;
  minAvailableSeq: number;
  revision: number;
  unchanged: boolean;
  resetRequired: boolean;
  batches: WorkspaceDeltaBatch[];
  results: WorkspaceDeltaResult[];
  batchesCursor: string | null;
  resultsCursor: string | null;
  isDone: boolean;
};

function buildSnapshotFromMaps(
  workspaceId: string,
  revision: number,
  batchesMap: Map<string, Omit<SnapshotBatch, "results" | "deliveries">>,
  resultsMap: Map<string, SnapshotResult & { batchId: string }>,
  options?: { seq?: number; authoritative?: boolean },
): CompleteWorkspaceSnapshot {
  let maxRevision = revision;
  const batches = new Map<string, SnapshotBatch>();
  for (const batch of batchesMap.values()) {
    batches.set(batch.id, { ...batch, results: [], deliveries: [] });
    const updated = Date.parse(batch.updatedAt);
    if (Number.isFinite(updated)) maxRevision = Math.max(maxRevision, updated);
  }
  for (const { batchId, ...result } of resultsMap.values()) {
    batches.get(batchId)?.results.push(result);
  }
  return {
    workspaceId,
    revision: maxRevision,
    ...(options?.seq !== undefined ? { seq: options.seq } : {}),
    ...(options?.authoritative !== undefined ? { authoritative: options.authoritative } : {}),
    batches: [...batches.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
  };
}

type StreamDrainResult<T> =
  | { kind: "cleared" }
  | { kind: "retry" }
  | { kind: "reset" }
  | { kind: "ok"; workspaceId: string; firstSeq: number; revision: number; items: T[] };

async function drainDeltaStream(
  fetchDelta: (args: WorkspaceDeltaPageArgs) => Promise<WorkspaceDeltaPage | null>,
  stream: WorkspaceDeltaStream,
  sinceSeq: number | null,
  targetWorkspaceId: string | null,
): Promise<StreamDrainResult<WorkspaceDeltaBatch | WorkspaceDeltaResult>> {
  let cursor: string | null = null;
  let workspaceId = targetWorkspaceId;
  let firstSeq: number | null = null;
  let revision = 0;
  const items: Array<WorkspaceDeltaBatch | WorkspaceDeltaResult> = [];
  const seen = new Set<string>();
  while (true) {
    const page = await fetchDelta({ sinceSeq, stream, cursor });
    if (page === null) return { kind: "cleared" };
    if (workspaceId !== null && page.workspaceId !== workspaceId) {
      return { kind: "retry" };
    }
    workspaceId = page.workspaceId;
    if (page.resetRequired) return { kind: "reset" };
    // Use the FIRST page's seq as the conservative watermark so any row mutated
    // while draining subsequent pages is picked up on the very next delta.
    if (firstSeq === null) firstSeq = page.seq;
    revision = Math.max(revision, page.revision);
    if (stream === "batches") {
      items.push(...page.batches);
    } else {
      items.push(...page.results);
    }
    if (page.isDone) {
      return { kind: "ok", workspaceId, firstSeq: firstSeq ?? (sinceSeq ?? 0), revision, items };
    }
    const nextCursor = stream === "batches" ? page.batchesCursor : page.resultsCursor;
    if (!nextCursor) {
      return { kind: "ok", workspaceId, firstSeq: firstSeq ?? (sinceSeq ?? 0), revision, items };
    }
    if (seen.has(nextCursor)) throw new Error("Delta sync cursor did not advance");
    seen.add(nextCursor);
    cursor = nextCursor;
  }
}

/**
 * Drains a full initial snapshot (sinceSeq === null) via workspaceDeltaPage
 * using single-stream pagination (one .paginate() per Convex query call).
 */
export async function fetchWorkspaceHeadDelta(
  fetchDelta: (args: WorkspaceDeltaPageArgs) => Promise<WorkspaceDeltaPage | null>,
): Promise<CompleteWorkspaceSnapshot | null> {
  const [batchesOutcome, resultsOutcome] = await Promise.all([
    drainDeltaStream(fetchDelta, "batches", null, null),
    drainDeltaStream(fetchDelta, "results", null, null),
  ]);
  if (batchesOutcome.kind === "cleared" || resultsOutcome.kind === "cleared") return null;
  if (batchesOutcome.kind !== "ok" || resultsOutcome.kind !== "ok") {
    throw new Error("Workspace changed during pagination");
  }
  if (batchesOutcome.workspaceId !== resultsOutcome.workspaceId) {
    throw new Error("Workspace changed during pagination");
  }
  const batchesMap = new Map<string, Omit<SnapshotBatch, "results" | "deliveries">>();
  const resultsMap = new Map<string, SnapshotResult & { batchId: string }>();
  for (const item of batchesOutcome.items as WorkspaceDeltaBatch[]) {
    const { syncSeq: _syncSeq, ...batch } = item;
    batchesMap.set(batch.id, batch);
  }
  for (const item of resultsOutcome.items as WorkspaceDeltaResult[]) {
    const { syncSeq: _syncSeq, sourceDeviceId: _src, photoReady: _pr, ...result } = item;
    resultsMap.set(result.id, result);
  }
  const watermark = Math.min(batchesOutcome.firstSeq, resultsOutcome.firstSeq);
  const revision = Math.max(batchesOutcome.revision, resultsOutcome.revision);
  // One-shot fetches drain batches and results in separate queries; only mark
  // authoritative when both streams observed the exact same server seq.
  const atomic = batchesOutcome.firstSeq === resultsOutcome.firstSeq;
  return buildSnapshotFromMaps(batchesOutcome.workspaceId, revision, batchesMap, resultsMap, {
    seq: watermark,
    authoritative: atomic,
  });
}

const SYNC_RETRY_BASE_MS = 500;
const SYNC_RETRY_MAX_MS = 30_000;

/**
 * Holds a single 2-row reactive subscription on `workspaceSyncHead` instead of
 * keeping every snapshot page subscribed. Auth token refreshes (~50s) re-read
 * only the 2-row head, and new scans pull only the changed rows via `sinceSeq`
 * using one paginated query per stream call.
 */
export function subscribeWorkspaceHeadDelta(options: {
  subscribeHead: (
    onValue: (head: WorkspaceSyncHead | null) => void,
    onError: (error: unknown) => void,
  ) => () => void;
  fetchDelta: (args: WorkspaceDeltaPageArgs) => Promise<WorkspaceDeltaPage | null>;
  onSnapshot: (snapshot: CompleteWorkspaceSnapshot | null) => void;
  onError: (error: unknown) => void;
}): () => void {
  let active = true;
  let workspaceId: string | null = null;
  let localSeq: number | null = null;
  let revision = 0;
  let batchesMap = new Map<string, Omit<SnapshotBatch, "results" | "deliveries">>();
  let resultsMap = new Map<string, SnapshotResult & { batchId: string }>();
  let latestHead: WorkspaceSyncHead | null | undefined = undefined;
  let pulling = false;
  let consecutiveFailures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  function clearRetryTimer() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleBackoffRetry() {
    if (!active || retryTimer !== null) return;
    const baseDelay = Math.min(SYNC_RETRY_MAX_MS, SYNC_RETRY_BASE_MS * 2 ** Math.min(consecutiveFailures, 6));
    const jitter = Math.floor(Math.random() * Math.min(250, baseDelay / 4));
    consecutiveFailures += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (active) void syncLoop();
    }, baseDelay + jitter);
  }

  async function drain(initial: boolean, targetWorkspaceId: string, sinceSeq: number | null) {
    const [batchesOutcome, resultsOutcome] = await Promise.all([
      drainDeltaStream(options.fetchDelta, "batches", sinceSeq, targetWorkspaceId),
      drainDeltaStream(options.fetchDelta, "results", sinceSeq, targetWorkspaceId),
    ]);
    if (!active) return null;
    if (batchesOutcome.kind === "cleared" || resultsOutcome.kind === "cleared") {
      return { cleared: true as const };
    }
    if (batchesOutcome.kind === "reset" || resultsOutcome.kind === "reset") {
      return { reset: true as const };
    }
    if (batchesOutcome.kind === "retry" || resultsOutcome.kind === "retry") {
      return { retry: true as const };
    }
    const nextBatches = initial ? new Map<string, Omit<SnapshotBatch, "results" | "deliveries">>() : batchesMap;
    const nextResults = initial ? new Map<string, SnapshotResult & { batchId: string }>() : resultsMap;
    for (const item of batchesOutcome.items as WorkspaceDeltaBatch[]) {
      const { syncSeq: _syncSeq, ...batch } = item;
      if (batch.deliveryState === "deleted") nextBatches.delete(batch.id);
      else nextBatches.set(batch.id, batch);
    }
    for (const item of resultsOutcome.items as WorkspaceDeltaResult[]) {
      const { syncSeq: _syncSeq, sourceDeviceId: _src, photoReady: _pr, ...result } = item;
      nextResults.set(result.id, result);
    }
    // Conservative watermark: min of both streams' first-page seq guarantees any
    // concurrent batch/result mutation mid-pagination is caught on the next delta.
    const pulledSeq = Math.min(batchesOutcome.firstSeq, resultsOutcome.firstSeq);
    const pulledRevision = Math.max(revision, batchesOutcome.revision, resultsOutcome.revision);
    return {
      cleared: false as const,
      reset: false as const,
      retry: false as const,
      batches: nextBatches,
      results: nextResults,
      seq: pulledSeq,
      revision: pulledRevision,
      streamsAligned: batchesOutcome.firstSeq === resultsOutcome.firstSeq,
    };
  }

  async function syncLoop() {
    if (pulling) return;
    clearRetryTimer();
    pulling = true;
    let shouldBackoff = false;
    try {
      while (active) {
        const head = latestHead;
        if (head === undefined) break;
        if (head === null) {
          const hadState = workspaceId !== null || localSeq !== null;
          workspaceId = null;
          localSeq = null;
          revision = 0;
          batchesMap = new Map();
          resultsMap = new Map();
          consecutiveFailures = 0;
          if (hadState || latestHead === null) {
            options.onSnapshot(null);
          }
          break;
        }
        const switched = workspaceId !== head.workspaceId;
        const needsReset = switched || localSeq === null || head.minAvailableSeq > localSeq;
        if (!needsReset && localSeq !== null && head.seq <= localSeq) {
          consecutiveFailures = 0;
          break;
        }
        const sinceSeq = needsReset ? null : localSeq;
        const outcome = await drain(needsReset, head.workspaceId, sinceSeq);
        if (!active || outcome === null) break;
        if ("cleared" in outcome && outcome.cleared) {
          workspaceId = null;
          localSeq = null;
          batchesMap = new Map();
          resultsMap = new Map();
          consecutiveFailures = 0;
          options.onSnapshot(null);
          break;
        }
        if ("retry" in outcome && outcome.retry) {
          shouldBackoff = true;
          break;
        }
        if ("reset" in outcome && outcome.reset) {
          localSeq = null;
          continue;
        }
        const madeProgress = needsReset || localSeq === null || outcome.seq > localSeq;
        workspaceId = head.workspaceId;
        localSeq = outcome.seq;
        revision = outcome.revision;
        batchesMap = outcome.batches;
        resultsMap = outcome.results;
        if (madeProgress) {
          consecutiveFailures = 0;
        } else {
          // Head is ahead of a lagging delta query: back off instead of spinning.
          shouldBackoff = true;
        }
        options.onSnapshot(buildSnapshotFromMaps(workspaceId, revision, batchesMap, resultsMap, {
          seq: localSeq,
          authoritative: outcome.streamsAligned && (latestHead?.seq ?? localSeq) <= localSeq,
        }));
        if (shouldBackoff) break;
      }
    } catch (error) {
      shouldBackoff = true;
      if (active) options.onError(error);
    } finally {
      pulling = false;
      if (active) {
        if (shouldBackoff) {
          scheduleBackoffRetry();
        } else if (
          latestHead
          && (workspaceId !== latestHead.workspaceId || localSeq === null || latestHead.seq > localSeq || latestHead.minAvailableSeq > localSeq)
        ) {
          void syncLoop();
        }
      }
    }
  }

  let emittedNull = false;
  const stop = options.subscribeHead(
    (head) => {
      if (!active) return;
      latestHead = head;
      consecutiveFailures = 0;
      clearRetryTimer();
      if (head === null) {
        if (!emittedNull || workspaceId !== null) {
          emittedNull = true;
          void syncLoop();
        }
        return;
      }
      emittedNull = false;
      void syncLoop();
    },
    (error) => {
      if (active) options.onError(error);
    },
  );
  return () => {
    active = false;
    clearRetryTimer();
    stop();
  };
}
