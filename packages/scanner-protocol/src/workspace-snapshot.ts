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
export type CompleteWorkspaceSnapshot = { workspaceId: string; revision: number; batches: SnapshotBatch[] };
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
export type WorkspaceDeltaPageArgs = {
  sinceSeq: number | null;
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
    batches: [...batches.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
  };
}

/**
 * Drains a full initial snapshot (sinceSeq === null) via workspaceDeltaPage
 * without reading unused `resultDeliveries` rows.
 */
export async function fetchWorkspaceHeadDelta(
  fetchDelta: (args: WorkspaceDeltaPageArgs) => Promise<WorkspaceDeltaPage | null>,
): Promise<CompleteWorkspaceSnapshot | null> {
  const batchesMap = new Map<string, Omit<SnapshotBatch, "results" | "deliveries">>();
  const resultsMap = new Map<string, SnapshotResult & { batchId: string }>();
  let workspaceId: string | null = null;
  let revision = 0;
  let batchesCursor: string | null | undefined;
  let resultsCursor: string | null | undefined;
  const seen = new Set<string>();
  while (true) {
    const page = await fetchDelta({ sinceSeq: null, batchesCursor, resultsCursor });
    if (page === null) return null;
    if (workspaceId !== null && page.workspaceId !== workspaceId) {
      throw new Error("Workspace changed during pagination");
    }
    workspaceId = page.workspaceId;
    revision = Math.max(revision, page.revision, page.seq);
    for (const { syncSeq: _syncSeq, ...batch } of page.batches) batchesMap.set(batch.id, batch);
    for (const { syncSeq: _syncSeq, sourceDeviceId: _src, photoReady: _pr, ...result } of page.results) {
      resultsMap.set(result.id, result);
    }
    if (page.isDone) return buildSnapshotFromMaps(workspaceId, revision, batchesMap, resultsMap);
    const cursorKey = `${page.batchesCursor ?? ""}|${page.resultsCursor ?? ""}`;
    if (seen.has(cursorKey)) throw new Error("Delta sync cursor did not advance");
    seen.add(cursorKey);
    batchesCursor = page.batchesCursor;
    resultsCursor = page.resultsCursor;
  }
}

/**
 * Holds a single 2-row reactive subscription on `workspaceSyncHead` instead of
 * keeping every snapshot page subscribed. Auth token refreshes (~50s) re-read
 * only the 2-row head, and new scans pull only the changed rows via `sinceSeq`
 * without cascading pagination cursors.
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

  async function drain(initial: boolean, targetWorkspaceId: string, sinceSeq: number | null) {
    const nextBatches = initial ? new Map<string, Omit<SnapshotBatch, "results" | "deliveries">>() : batchesMap;
    const nextResults = initial ? new Map<string, SnapshotResult & { batchId: string }>() : resultsMap;
    let batchesCursor: string | null | undefined;
    let resultsCursor: string | null | undefined;
    let pulledSeq = sinceSeq ?? 0;
    let pulledRevision = revision;
    const seen = new Set<string>();
    while (true) {
      const page = await options.fetchDelta({ sinceSeq, batchesCursor, resultsCursor });
      if (!active) return null;
      if (page === null) return { cleared: true as const };
      if (page.workspaceId !== targetWorkspaceId) return { retry: true as const };
      if (page.resetRequired) return { reset: true as const };
      pulledSeq = Math.max(pulledSeq, page.seq);
      pulledRevision = Math.max(pulledRevision, page.revision, page.seq);
      for (const { syncSeq: _syncSeq, ...batch } of page.batches) nextBatches.set(batch.id, batch);
      for (const { syncSeq: _syncSeq, sourceDeviceId: _src, photoReady: _pr, ...result } of page.results) {
        nextResults.set(result.id, result);
      }
      if (page.isDone) {
        return { cleared: false as const, reset: false as const, retry: false as const, batches: nextBatches, results: nextResults, seq: pulledSeq, revision: pulledRevision };
      }
      const cursorKey = `${page.batchesCursor ?? ""}|${page.resultsCursor ?? ""}`;
      if (seen.has(cursorKey)) throw new Error("Delta sync cursor did not advance");
      seen.add(cursorKey);
      batchesCursor = page.batchesCursor;
      resultsCursor = page.resultsCursor;
    }
  }

  async function syncLoop() {
    if (pulling) return;
    pulling = true;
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
          if (hadState || latestHead === null) {
            options.onSnapshot(null);
          }
          break;
        }
        const switched = workspaceId !== head.workspaceId;
        const needsReset = switched || localSeq === null || head.minAvailableSeq > localSeq;
        if (!needsReset && localSeq !== null && head.seq <= localSeq) break;
        const sinceSeq = needsReset ? null : localSeq;
        const outcome = await drain(needsReset, head.workspaceId, sinceSeq);
        if (!active || outcome === null) break;
        if ("cleared" in outcome && outcome.cleared) {
          workspaceId = null;
          localSeq = null;
          batchesMap = new Map();
          resultsMap = new Map();
          options.onSnapshot(null);
          continue;
        }
        if ("retry" in outcome && outcome.retry) continue;
        if ("reset" in outcome && outcome.reset) {
          localSeq = null;
          continue;
        }
        workspaceId = head.workspaceId;
        localSeq = outcome.seq;
        revision = outcome.revision;
        batchesMap = outcome.batches;
        resultsMap = outcome.results;
        options.onSnapshot(buildSnapshotFromMaps(workspaceId, revision, batchesMap, resultsMap));
      }
    } catch (error) {
      if (active) options.onError(error);
    } finally {
      pulling = false;
      if (
        active
        && latestHead
        && (workspaceId !== latestHead.workspaceId || localSeq === null || latestHead.seq > localSeq || latestHead.minAvailableSeq > localSeq)
      ) {
        void syncLoop();
      }
    }
  }

  let emittedNull = false;
  const stop = options.subscribeHead(
    (head) => {
      if (!active) return;
      latestHead = head;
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
    stop();
  };
}
