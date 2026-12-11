import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(`../ios/${path}`, import.meta.url), "utf8");

const apiClient = read("Volt/Services/MobileCloudAPIClient.swift");
const contracts = read("Volt/Models/CloudAPIContracts.swift");
const workspaceStore = read("Volt/Services/CloudWorkspaceStore.swift");
const workspaceSync = read("Volt/Services/CloudWorkspaceStore+Sync.swift");
const historyCache = read("Volt/Services/WorkspaceHistoryCache.swift");
const scannerStore = read("Volt/Services/ScannerStore.swift");
const captureActions = read("Volt/Services/ScannerStoreCaptureActions.swift");
const sharedGallery = read("Volt/Views/SharedPhotoGalleryComponents.swift");
const rows = read("Volt/Views/CapturedResultRow.swift");
const scannerView = read("Volt/Views/ScannerView.swift");
const project = read("Volt.xcodeproj/project.pbxproj");

test("mobile client uses head+delta workspace sync without full-history subscriptions", () => {
  assert.match(apiClient, /api\/mobile\/workspace\/sync/);
  assert.match(apiClient, /api\/mobile\/results\/delete/);
  assert.match(apiClient, /api\/mobile\/results\/restore/);
  assert.match(apiClient, /api\/mobile\/photos\/download-urls/);

  assert.match(workspaceSync, /client\.subscribe\(\s*to: "cloudWorkspace:workspaceSyncHeadForDevice"/);
  assert.doesNotMatch(workspaceSync, /workspaceSnapshot/);
  assert.match(workspaceSync, /automaticSyncCooldown: TimeInterval = 15/);
  assert.match(workspaceSync, /maxPhotoDownloadBatch = 20/);
  assert.match(workspaceSync, /if page\.resetRequired/);
  assert.match(workspaceSync, /noteSelfMutationSyncSeq/);
});

test("synced workspace history stays separate from durable outbox so account switching stays safe", () => {
  assert.match(historyCache, /VoltWorkspaceHistory/);
  assert.match(historyCache, /VoltWorkspacePhotos/);
  assert.match(historyCache, /maxPhotoCacheBytes: Int64 = 80 \* 1024 \* 1024/);
  assert.match(historyCache, /if state != \.uploaded/);
  assert.match(historyCache, /static func stableUUID\(for serverResultId: String\)/);
  assert.doesNotMatch(historyCache, /VoltCaptureOutbox/);

  const pauseSignOut = workspaceStore.match(/private func pauseForSignOut\(\)[\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(pauseSignOut, /clearSyncedHistoryCache\(\)/);
  const revokeLocal = workspaceStore.match(/func revokeLocalCredential\(\)[\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(revokeLocal, /clearSyncedHistoryCache\(\)/);
});

test("non-photo captures prioritize ahead of photos and collapse into one atomic outbox request", () => {
  assert.match(contracts, /struct AtomicCursorDeliveryInput/);
  assert.match(contracts, /let autoReady: Bool\?/);
  assert.match(contracts, /let cursorDelivery: AtomicCursorDeliveryInput\?/);
  // Server returns nested `cursorDelivery: { deliveryId, idempotent, state }` on PutCloudBatchResponse.
  assert.match(contracts, /let cursorDelivery: QueueCursorDeliveryResponse\?/);

  assert.match(workspaceStore, /if lhsHasPhoto != rhsHasPhoto \{ return !lhsHasPhoto \}/);
  assert.match(workspaceStore, /autoReady: !hasPhotos/);
  assert.match(workspaceStore, /if putResponse\.status != "ready"/);
  assert.match(workspaceStore, /putResponse\.cursorDelivery\?\.deliveryId/);
  assert.match(workspaceStore, /atomicallyQueuedDeliveryIds\.insert\(queuedId\)/);
  assert.match(workspaceStore, /historyCache\.upsertUploadedRecords/);
  assert.match(workspaceSync, /workspaceDeltaPullRequestedWhileRunning = true/);
  assert.match(workspaceSync, /pendingDeleteIds/);
  assert.match(workspaceSync, /entry\.continuation\.resume\(returning: nil\)/);
  assert.match(captureActions, /atomicCursorDeliveryId:/);
});

test("mobile history supports remote delete/undo, pull-to-refresh, foreign-batch guard, and lazy remote photos", () => {
  assert.match(scannerStore, /cloudWorkspace\.setHistoryDidChangeHandler/);
  assert.match(scannerStore, /func undoLastDelete\(\)/);
  assert.match(scannerStore, /if hasForeignOrigin \{\s*return beginCaptureSession\(\)/);
  assert.match(captureActions, /cloudWorkspace\.deleteWorkspaceResult\(existing\)/);
  assert.match(sharedGallery, /loadRemoteImage:/);
  assert.match(rows, /workspace\.loadRemotePhoto\(batchId: batchId, resultId: serverResultId\)/);
  assert.match(scannerView, /\.refreshable \{ await store\.refreshWorkspaceHistory\(\) \}/);
  assert.match(scannerView, /UndoDeleteBanner/);
});

test("workspace sync files are compiled into the full app only, never the App Clip", () => {
  const syncSources = project.match(/B9000000000000000000000[12] \/\* (?:WorkspaceHistoryCache|CloudWorkspaceStore\+Sync)\.swift in Sources \*\//g) ?? [];
  assert.equal(syncSources.length, 4);
  for (const file of readdirSync(new URL("../ios/VoltClip/", import.meta.url), { recursive: true })) {
    if (!String(file).endsWith(".swift")) continue;
    assert.doesNotMatch(
      read(`VoltClip/${file}`),
      /WorkspaceHistoryCache|workspaceSyncHeadForDevice|api\/mobile\/workspace\/sync/,
      `${file} must not pull account workspace history`,
    );
  }
});
