import ConvexMobile
import Foundation
import UIKit

/// Cost-controlled cloud workspace history sync, remote delete/restore, and
/// batched on-demand remote photo loading for `CloudWorkspaceStore`.
///
/// Subscribes only to the 1-row `cloudWorkspace:workspaceSyncHeadForDevice` query
/// while the app is foregrounded. When `head.seq > localWatermark`, fetches only
/// the changed rows via `POST /api/mobile/workspace/sync` and merges them into
/// `WorkspaceHistoryCache`.
@MainActor
extension CloudWorkspaceStore {
    private static let automaticSyncCooldown: TimeInterval = 15
    private static let maxPhotoDownloadBatch = 20
    private static let photoBatchWindow: Duration = .milliseconds(35)

    var syncedResults: [ScanResult] {
        historyCache.projectedResults(
            merging: outbox.restoredResults,
            outboxRecords: outbox.records
        )
    }

    func setHistoryDidChangeHandler(_ handler: @escaping () -> Void) {
        historyDidChangeHandler = handler
    }

    func notifyHistoryChanged() {
        historyDidChangeHandler?()
    }

    func bindHistoryCacheToActiveWorkspace() {
        historyCache.bind(workspaceId: activeCredentialForSync?.workspaceId)
        notifyHistoryChanged()
    }

    func clearSyncedHistoryCache() {
        workspaceDeltaPullTask?.cancel()
        workspaceDeltaPullTask = nil
        photoBatchFlushTask?.cancel()
        photoBatchFlushTask = nil
        pendingPhotoBatchRequests.removeAll()
        inFlightPhotoDownloads.values.forEach { $0.cancel() }
        inFlightPhotoDownloads.removeAll()
        lastWorkspaceDeltaPullAt = nil
        historyCache.clearAll()
        notifyHistoryChanged()
    }

    func noteSelfMutationSyncSeq(_ seq: Int?) {
        guard let seq else { return }
        historyCache.advanceSyncSeqIfSequential(to: seq)
    }

    func startWorkspaceSyncHeadSubscriptionIfNeeded() {
        guard syncHeadSubscriptionTask == nil,
              subscriptionsAreActive,
              let credential = activeCredentialForSync
        else { return }
        historyCache.bind(workspaceId: credential.workspaceId)
        let deviceId = credential.deviceId
        let workspaceId = credential.workspaceId
        let publisher = client.subscribe(
            to: "cloudWorkspace:workspaceSyncHeadForDevice",
            with: [
                "deviceId": credential.deviceId,
                "deviceSecret": credential.value,
            ],
            yielding: WorkspaceSyncHeadResponse.self
        )
        syncHeadSubscriptionTask = Task { [weak self] in
            do {
                for try await head in publisher.values {
                    guard let self,
                          self.subscriptionsAreActive,
                          self.activeCredentialForSync?.deviceId == deviceId,
                          head.workspaceId == workspaceId
                    else { return }
                    let localSeq = self.historyCache.lastSyncSeq
                    let needsReset = localSeq != nil && localSeq! < head.minAvailableSeq
                    let needsDelta = localSeq == nil || head.seq > localSeq!
                    if needsReset || needsDelta {
                        self.triggerWorkspaceDeltaPull(force: true)
                    }
                }
            } catch {
                guard !Task.isCancelled, let self else { return }
                if self.handleSyncHeadSubscriptionError(error, deviceId: deviceId) { return }
            }
            guard !Task.isCancelled, let self else { return }
            self.scheduleWorkspaceSyncHeadRetry(deviceId: deviceId)
        }
    }

    func stopWorkspaceSyncHeadSubscription() {
        syncHeadSubscriptionTask?.cancel()
        syncHeadSubscriptionTask = nil
        workspaceDeltaPullTask?.cancel()
        workspaceDeltaPullTask = nil
    }

    private func scheduleWorkspaceSyncHeadRetry(deviceId: String) {
        syncHeadSubscriptionTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds(2))
            } catch {
                return
            }
            guard let self,
                  self.subscriptionsAreActive,
                  self.activeCredentialForSync?.deviceId == deviceId
            else { return }
            self.syncHeadSubscriptionTask = nil
            self.startWorkspaceSyncHeadSubscriptionIfNeeded()
        }
    }

    func refreshWorkspaceHistory(force: Bool = false) async {
        guard cloudWorkspaceEnabled, activeCredentialForSync != nil else { return }
        if !force,
           let lastPull = lastWorkspaceDeltaPullAt,
           Date.now.timeIntervalSince(lastPull) < Self.automaticSyncCooldown,
           historyCache.lastSyncSeq != nil {
            return
        }
        triggerWorkspaceDeltaPull(force: force)
        if let task = workspaceDeltaPullTask {
            await task.value
        }
    }

    func triggerWorkspaceDeltaPull(force: Bool = false) {
        guard cloudWorkspaceEnabled, let credential = activeCredentialForSync else { return }
        if !force,
           let lastPull = lastWorkspaceDeltaPullAt,
           Date.now.timeIntervalSince(lastPull) < Self.automaticSyncCooldown,
           historyCache.lastSyncSeq != nil {
            return
        }
        if workspaceDeltaPullTask != nil { return }
        workspaceDeltaPullTask = Task { [weak self] in
            await self?.runWorkspaceDeltaPull(credential: credential)
        }
    }

    private func runWorkspaceDeltaPull(credential: CloudDeviceCredential) async {
        isRefreshingHistory = true
        defer {
            isRefreshingHistory = false
            workspaceDeltaPullTask = nil
        }
        historyCache.bind(workspaceId: credential.workspaceId)
        var sinceSeq = historyCache.lastSyncSeq
        var reset = sinceSeq == nil
        var cursor: String? = nil
        var collected: [SyncedWorkspaceResult] = []
        var latestSeq = sinceSeq ?? 0
        var workspaceChanged = false

        while !Task.isCancelled {
            guard activeCredentialForSync?.deviceId == credential.deviceId else { return }
            do {
                let page = try await api.syncWorkspace(MobileWorkspaceSyncRequest(
                    deviceId: credential.deviceId,
                    deviceSecret: credential.value,
                    sinceSeq: sinceSeq,
                    cursor: cursor,
                    limit: 100
                ))
                if page.workspaceId != credential.workspaceId {
                    workspaceChanged = true
                    break
                }
                if page.resetRequired {
                    sinceSeq = nil
                    cursor = nil
                    collected = []
                    reset = true
                    continue
                }
                latestSeq = max(latestSeq, page.seq)
                if page.unchanged {
                    lastWorkspaceDeltaPullAt = .now
                    return
                }
                collected.append(contentsOf: page.results)
                if page.isDone || page.resultsCursor == nil {
                    break
                }
                cursor = page.resultsCursor
            } catch is CancellationError {
                return
            } catch MobileCloudError.credentialRevoked {
                revokeLocalCredential()
                return
            } catch {
                // Keep existing cached timeline intact on transient offline failures.
                return
            }
        }

        guard !Task.isCancelled, !workspaceChanged, activeCredentialForSync?.deviceId == credential.deviceId else { return }
        let deletedServerIds = historyCache.applyDelta(
            workspaceId: credential.workspaceId,
            seq: latestSeq,
            results: collected,
            reset: reset
        )
        lastWorkspaceDeltaPullAt = .now

        // Clean matching already-uploaded local outbox rows tombstoned on another device.
        if !deletedServerIds.isEmpty {
            let matchingLocalIds = Set(
                outbox.records
                    .filter { $0.state == .uploaded && deletedServerIds.contains($0.idempotencyKey) }
                    .map(\.id)
            )
            if !matchingLocalIds.isEmpty {
                try? outbox.remove(ids: matchingLocalIds)
            }
        }
        notifyHistoryChanged()
    }

    @discardableResult
    func deleteWorkspaceResult(_ result: ScanResult) -> [SyncedWorkspaceResult] {
        let serverId = result.serverResultId
        try? outbox.remove(id: result.id)
        let removedRemote = historyCache.removeLocal(resultIds: [serverId])
        updateOwnershipConflict()
        notifyHistoryChanged()

        guard cloudWorkspaceEnabled, let credential = activeCredentialForSync else { return removedRemote }
        Task { [weak self] in
            guard let self else { return }
            do {
                let response = try await self.api.deleteWorkspaceResults(MobileResultMutationRequest(
                    deviceId: credential.deviceId,
                    deviceSecret: credential.value,
                    resultIds: [serverId]
                ))
                self.noteSelfMutationSyncSeq(response.syncSeq)
            } catch {
                // Delta sync will reconcile if the deletion failed while offline.
            }
        }
        return removedRemote
    }

    func restoreWorkspaceResults(resultIds: [String], cachedItems: [SyncedWorkspaceResult]) {
        if !cachedItems.isEmpty {
            historyCache.upsertLocal(cachedItems)
            notifyHistoryChanged()
        }
        guard cloudWorkspaceEnabled, let credential = activeCredentialForSync, !resultIds.isEmpty else { return }
        Task { [weak self] in
            guard let self else { return }
            do {
                let response = try await self.api.restoreWorkspaceResults(MobileResultMutationRequest(
                    deviceId: credential.deviceId,
                    deviceSecret: credential.value,
                    resultIds: resultIds
                ))
                self.noteSelfMutationSyncSeq(response.syncSeq)
                self.triggerWorkspaceDeltaPull(force: true)
            } catch {
                // Next foreground sync reconciles authoritative server state.
            }
        }
    }

    /// Lazily loads a remote workspace photo on demand, coalescing concurrent
    /// thumbnail requests into a single batched `POST /api/mobile/photos/download-urls`
    /// action call (up to 20 photos per Convex action) and caching on disk.
    func loadRemotePhoto(batchId: String, resultId: String) async -> UIImage? {
        guard let credential = activeCredentialForSync else { return nil }
        let workspaceId = credential.workspaceId
        if let cachedURL = historyCache.cachedPhotoURL(workspaceId: workspaceId, resultId: resultId),
           let data = try? Data(contentsOf: cachedURL),
           let image = UIImage(data: data) {
            return image
        }

        let key = PhotoDownloadItemRef(batchId: batchId, resultId: resultId)
        if let existing = inFlightPhotoDownloads[key] {
            return await existing.value
        }

        let task = Task<UIImage?, Never> { [weak self] in
            guard let self else { return nil }
            let presigned = await self.requestPresignedDownloadURL(for: key, credential: credential)
            guard let presigned, let url = presigned.url else { return nil }
            do {
                let data = try await self.api.downloadPhoto(from: url, headers: presigned.headers ?? [:])
                _ = self.historyCache.storeCachedPhoto(workspaceId: workspaceId, resultId: resultId, rawJPEGData: data)
                return UIImage(data: data)
            } catch {
                return nil
            }
        }
        inFlightPhotoDownloads[key] = task
        let image = await task.value
        inFlightPhotoDownloads.removeValue(forKey: key)
        return image
    }

    private func requestPresignedDownloadURL(
        for key: PhotoDownloadItemRef,
        credential: CloudDeviceCredential
    ) async -> BatchPhotoDownloadURLItem? {
        await withCheckedContinuation { continuation in
            pendingPhotoBatchRequests.append((key: key, continuation: continuation))
            if pendingPhotoBatchRequests.count >= Self.maxPhotoDownloadBatch {
                photoBatchFlushTask?.cancel()
                photoBatchFlushTask = nil
                Task { await self.flushPendingPhotoBatch(credential: credential) }
            } else if photoBatchFlushTask == nil {
                photoBatchFlushTask = Task { [weak self] in
                    try? await Task.sleep(for: Self.photoBatchWindow)
                    guard !Task.isCancelled, let self else { return }
                    self.photoBatchFlushTask = nil
                    await self.flushPendingPhotoBatch(credential: credential)
                }
            }
        }
    }

    private func flushPendingPhotoBatch(credential: CloudDeviceCredential) async {
        guard !pendingPhotoBatchRequests.isEmpty else { return }
        let batch = pendingPhotoBatchRequests
        pendingPhotoBatchRequests.removeAll()
        let uniqueRefs = Array(Set(batch.map(\.key))).prefix(Self.maxPhotoDownloadBatch)
        var resultsByRef: [PhotoDownloadItemRef: BatchPhotoDownloadURLItem] = [:]
        do {
            let response = try await api.createPhotoDownloadURLs(BatchPhotoDownloadURLsRequest(
                deviceId: credential.deviceId,
                deviceSecret: credential.value,
                items: Array(uniqueRefs)
            ))
            for item in response.items {
                resultsByRef[PhotoDownloadItemRef(batchId: item.batchId, resultId: item.resultId)] = item
            }
        } catch {
            // Return nil to waiting callers so thumbnails gracefully show placeholder.
        }
        for entry in batch {
            entry.continuation.resume(returning: resultsByRef[entry.key])
        }
    }

    func retainConflictingCaptures() {
        guard let conflict = accountSwitchConflict else { return }
        do {
            try outbox.retain(ids: conflict.recordIds)
            accountSwitchConflict = nil
        } catch {
            setLastErrorForSync(error.localizedDescription)
        }
    }

    func attachConflictingCaptures() {
        guard let conflict = accountSwitchConflict,
              let credential = activeCredentialForSync,
              let ownerClerkUserId = credential.clerkUserId
        else { return }
        do {
            try outbox.attach(
                ids: conflict.recordIds,
                ownerClerkUserId: ownerClerkUserId,
                workspaceId: credential.workspaceId
            )
            accountSwitchConflict = nil
            requestSync()
        } catch {
            setLastErrorForSync(error.localizedDescription)
        }
    }

    func deleteConflictingCaptures() {
        guard let conflict = accountSwitchConflict else { return }
        do {
            try outbox.remove(ids: conflict.recordIds)
            accountSwitchConflict = nil
        } catch {
            setLastErrorForSync(error.localizedDescription)
        }
    }

    func updateOwnershipConflict() {
        guard let credential = activeCredentialForSync,
              let ownerClerkUserId = credential.clerkUserId
        else {
            accountSwitchConflict = nil
            return
        }
        let records = outbox.pendingOwnershipConflicts(for: ownerClerkUserId)
        guard !records.isEmpty else {
            accountSwitchConflict = nil
            return
        }
        let ids = Set(records.map(\.id))
        accountSwitchConflict = CaptureOwnershipConflict(
            currentClerkUserId: ownerClerkUserId,
            recordIds: ids,
            priorOwnerClerkUserIds: Array(Set(records.compactMap(\.ownerClerkUserId))).sorted(),
            exportText: outbox.exportText(for: ids),
            exportPhotoURLs: outbox.exportPhotoURLs(for: ids)
        )
    }
}
