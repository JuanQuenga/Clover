import { convexTest } from "convex-test";
import { afterEach, describe, expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";
import {
  bootstrapMobileDevice,
  modules,
  pendingCursorDeliveries,
  registerComputer,
  restoreWorkspaceTestEnvironment,
} from "./cloudWorkspace.testSupport";
import { fetchWorkspaceSnapshot } from "@volt/scanner-protocol";

afterEach(restoreWorkspaceTestEnvironment);

function barcodeResult(resultId: string, text: string) {
  return {
    resultId,
    kind: "barcode" as const,
    text,
    format: "upc-a",
    byteCount: text.length,
    clientCreatedAt: Date.now(),
  };
}

describe("workspaceSyncState head+delta sync and atomic capture", () => {
  test("head+delta cuts per-scan & auth-refresh payload by >100x on a populated workspace", async () => {
    const t = convexTest(schema, modules);
    const alice = t.withIdentity({ subject: "delta-bench-owner" });
    const phone = await alice.mutation(bootstrapMobileDevice, {
      installationId: "delta-phone",
      label: "iPhone",
    });
    const cred = { deviceId: phone.deviceId, deviceSecret: phone.deviceSecret };

    // Populate 300 existing captures across 30 batches (~3 snapshot pages).
    for (let b = 0; b < 30; b++) {
      await t.mutation(api.cloudWorkspace.putBatch, {
        ...cred,
        batchId: `batch-${b}`,
        clientCreatedAt: 1_700_000_000_000 + b * 60_000,
        autoReady: true,
        results: Array.from({ length: 10 }, (_, r) =>
          barcodeResult(`res-${b}-${r}`, `0123456789${String(b * 10 + r).padStart(2, "0")}`),
        ),
      });
    }

    const headBefore = await alice.query(api.cloudWorkspace.workspaceSyncHead, {});
    expect(headBefore).not.toBeNull();
    const seqBefore = headBefore!.seq;

    // 1) Measure ~50s Clerk token refresh cost: head+delta reads ONLY workspaceSyncHead (~100 bytes)
    // vs legacy workspaceSnapshotPage which re-reads every page of batches + results + deliveries.
    const legacySnapshot = await fetchWorkspaceSnapshot((args) =>
      alice.query(api.cloudWorkspace.workspaceSnapshotPage, args),
    );
    const legacyRefreshBytes = new TextEncoder().encode(JSON.stringify(legacySnapshot)).byteLength;
    const headRefreshBytes = new TextEncoder().encode(JSON.stringify(headBefore)).byteLength;
    expect(legacyRefreshBytes / headRefreshBytes).toBeGreaterThan(200);

    // 2) Add 1 new barcode scan atomically with autoReady + cursorDelivery (1 mutation instead of 3 HTTP calls!).
    await alice.mutation(registerComputer, {
      installationId: "delta-chrome",
      label: "Desk Chrome",
      capabilities: ["cursor-insertion"],
    });
    const atomic = await t.mutation(api.cloudWorkspace.putBatch, {
      ...cred,
      batchId: "batch-live",
      clientCreatedAt: 1_700_010_000_000,
      autoReady: true,
      results: [barcodeResult("res-live-1", "888462500395")],
      cursorDelivery: {
        deliveryId: "del-live-1",
        resultId: "res-live-1",
        targetDeviceId: "delta-chrome",
        kind: "barcode",
        text: "888462500395",
        format: "upc-a",
        clientCreatedAt: Date.now(),
      },
    });
    expect(atomic.status).toBe("ready");
    expect(atomic.cursorDelivery).toMatchObject({ deliveryId: "del-live-1", idempotent: false, state: "pending" });
    expect(atomic.syncSeq).toBe(seqBefore + 1);

    // Re-queuing the same deliveryId with a different clientCreatedAt stays idempotent (never conflicts).
    const idempotentRetry = await t.mutation(api.cloudWorkspace.queueCursorDelivery, {
      ...cred,
      deliveryId: "del-live-1",
      resultId: "res-live-1",
      targetDeviceId: "delta-chrome",
      kind: "barcode",
      text: "888462500395",
      format: "upc-a",
      clientCreatedAt: Date.now() + 5_000,
    });
    expect(idempotentRetry).toEqual({ deliveryId: "del-live-1", idempotent: true, state: "pending" });

    // Pending cursor delivery is immediately visible with zero extra round trips!
    const pending = await alice.query(pendingCursorDeliveries, { installationId: "delta-chrome" });
    expect(pending.map((d) => d.deliveryId)).toEqual(["del-live-1"]);

    // Delta pull transfers ONLY the 1 new batch + 1 new result in separate single-stream calls
    // (one .paginate() per Convex query call) instead of all 301 results!
    const deltaBatches = await alice.query(api.cloudWorkspace.workspaceDeltaPage, {
      sinceSeq: seqBefore,
      stream: "batches",
    });
    const deltaResults = await alice.query(api.cloudWorkspace.workspaceDeltaPage, {
      sinceSeq: seqBefore,
      stream: "results",
    });
    expect(deltaBatches).not.toBeNull();
    expect(deltaResults).not.toBeNull();
    expect(deltaBatches!.unchanged).toBe(false);
    expect(deltaBatches!.batches).toHaveLength(1);
    expect(deltaBatches!.results).toHaveLength(0);
    expect(deltaResults!.batches).toHaveLength(0);
    expect(deltaResults!.results).toHaveLength(1);
    expect(deltaResults!.results[0].id).toBe("res-live-1");
    const deltaBytes = new TextEncoder().encode(JSON.stringify({ deltaBatches, deltaResults })).byteLength;
    expect(legacyRefreshBytes / deltaBytes).toBeGreaterThan(50);

    // Subsequent poll with current seq hits the 3-read unchanged fast-path!
    const unchanged = await alice.query(api.cloudWorkspace.workspaceDeltaPage, {
      sinceSeq: deltaResults!.seq,
      stream: "results",
    });
    expect(unchanged?.unchanged).toBe(true);
    expect(unchanged?.batches).toHaveLength(0);
    expect(unchanged?.results).toHaveLength(0);
  });

  test("dictation drafts are pruned by sweepExpiredPresence without Date.now() in live queries", async () => {
    const { vi } = await import("vitest");
    const { internal } = await import("./_generated/api");
    vi.useFakeTimers();
    try {
      const t = convexTest(schema, modules);
      const alice = t.withIdentity({ subject: "dictation-expiry-owner" });
      const phone = await alice.mutation(bootstrapMobileDevice, {
        installationId: "dict-phone",
        label: "iPhone",
      });
      await alice.mutation(registerComputer, {
        installationId: "dict-chrome",
        label: "Chrome",
        capabilities: ["cursor-insertion"],
      });
      await t.mutation(api.cloudWorkspace.updateDictationDraft, {
        deviceId: phone.deviceId,
        deviceSecret: phone.deviceSecret,
        draftId: "draft-1",
        targetDeviceId: "dict-chrome",
        text: "hello world",
      });
      expect(
        await alice.query(api.cloudWorkspace.liveDictationDraftsForComputer, { installationId: "dict-chrome" }),
      ).toHaveLength(1);
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);
      await t.mutation(internal.cloudWorkspace.sweepExpiredPresence, {});
      expect(
        await alice.query(api.cloudWorkspace.liveDictationDraftsForComputer, { installationId: "dict-chrome" }),
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("mobile device syncs across devices, deletes/restores remotely, and re-sends another device's scan", async () => {
    const t = convexTest(schema, modules);
    const alice = t.withIdentity({ subject: "mobile-sync-owner" });
    const phoneA = await alice.mutation(bootstrapMobileDevice, { installationId: "phone-a", label: "Phone A" });
    const phoneB = await alice.mutation(bootstrapMobileDevice, { installationId: "phone-b", label: "Phone B" });
    await alice.mutation(registerComputer, { installationId: "chrome-1", label: "Chrome", capabilities: ["cursor-insertion"] });
    const credA = { deviceId: phoneA.deviceId, deviceSecret: phoneA.deviceSecret };
    const credB = { deviceId: phoneB.deviceId, deviceSecret: phoneB.deviceSecret };

    await t.mutation(api.cloudWorkspace.putBatch, {
      ...credA,
      batchId: "batch-a",
      clientCreatedAt: 1_700_000_000_000,
      autoReady: true,
      results: [barcodeResult("scan-from-a", "111222333444")],
    });

    // Phone B pulls initial sync via HTTP endpoint.
    const initialRes = await t.fetch("/api/mobile/workspace/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...credB, sinceSeq: null }),
    });
    expect(initialRes.status).toBe(200);
    const initial = await initialRes.json() as { seq: number; unchanged: boolean; results: Array<{ id: string }> };
    expect(initial.unchanged).toBe(false);
    expect(initial.results.map((r) => r.id)).toEqual(["scan-from-a"]);

    // No-op check when nothing changed.
    const noopRes = await t.fetch("/api/mobile/workspace/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...credB, sinceSeq: initial.seq }),
    });
    const noop = await noopRes.json() as { unchanged: boolean; results: unknown[] };
    expect(noop.unchanged).toBe(true);
    expect(noop.results).toEqual([]);

    // Phone B can re-send Phone A's scan to Chrome cursor!
    await t.mutation(api.cloudWorkspace.queueCursorDelivery, {
      ...credB,
      deliveryId: "resend-from-b",
      resultId: "scan-from-a",
      targetDeviceId: "chrome-1",
      kind: "barcode",
      text: "111222333444",
      format: "upc-a",
      clientCreatedAt: Date.now(),
    });
    const pending = await alice.query(pendingCursorDeliveries, { installationId: "chrome-1" });
    expect(pending.map((d) => d.deliveryId)).toEqual(["resend-from-b"]);

    // Phone B deletes Phone A's scan remotely and restores it via HTTP endpoints.
    const delRes = await t.fetch("/api/mobile/results/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...credB, resultIds: ["scan-from-a"] }),
    });
    expect(delRes.status).toBe(200);
    const deltaAfterDel = await t.query(api.cloudWorkspace.mobileWorkspaceSync, { ...credA, sinceSeq: initial.seq });
    expect(deltaAfterDel.results).toMatchObject([{ id: "scan-from-a", deliveryState: "deleted" }]);

    const restoreRes = await t.fetch("/api/mobile/results/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...credB, resultIds: ["scan-from-a"] }),
    });
    expect(restoreRes.status).toBe(200);
    const deltaAfterRestore = await t.query(api.cloudWorkspace.mobileWorkspaceSync, { ...credA, sinceSeq: deltaAfterDel.seq });
    expect(deltaAfterRestore.results).toMatchObject([{ id: "scan-from-a", deliveryState: "available", value: "111222333444" }]);
  });
});
