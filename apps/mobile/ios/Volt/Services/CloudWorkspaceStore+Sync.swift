import ConvexMobile
import Foundation
import UIKit

/// Cost-controlled cloud workspace history sync, durable remote delete/restore,
/// and batched on-demand remote photo loading for `CloudWorkspaceStore`.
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
        flushPendingDeletesIfNeeded()
    }

    func clearSyncedHistoryCache() {
        workspaceDeltaPullTask?.cancel()
        workspaceDeltaPullTask = nil
        workspaceDeltaPullRequestedWhileRunning = false
        photoBatchFlushTask?.cancel()
        photoBatchFlushTask = nil
        let orphanedRequests = pendingPhotoBatchRequests
        pendingPhotoBatchRequests.removeAll()
        for entry in orphanedRequests {
            entry.continuation.resume(returning: nil)
        }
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
        flushPendingDeletesIfNeeded()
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
        workspaceDeltaPullRequestedWhileRunning = false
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
        flushPendingDeletesIfNeeded()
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
        flushPendingDeletesIfNeeded()
        if !force,
           let lastPull = lastWorkspaceDeltaPullAt,
           Date.now.timeIntervalSince(lastPull) < Self.automaticSyncCooldown,
           historyCache.lastSyncSeq != nil {
            return
        }
        if workspaceDeltaPullTask != nil {
            workspaceDeltaPullRequestedWhileRunning = true
            return
        }
        workspaceDeltaPullRequestedWhileRunning = false
        workspaceDeltaPullTask = Task { [weak self] in
            await self?.runWorkspaceDeltaPull(credential: credential)
        }
    }

    private func runWorkspaceDeltaPull(credential: CloudDeviceCredential) async {
        isRefreshingHistory = true
        defer {
            isRefreshingHistory = false
            workspaceDeltaPullTask = nil
            if workspaceDeltaPullRequestedWhileRunning {
                workspaceDeltaPullRequestedWhileRunning = false
                triggerWorkspaceDeltaPull(force: true)
            }
        }
        historyCache.bind(workspaceId: credential.workspaceId)
        var sinceSeq = historyCache.lastSyncSeq
        var reset = sinceSeq == nil
        var cursor: String? = nil
        var collected: [SyncedWorkspaceResult] = []
        // Conservative watermark: capture the FIRST page's seq so rows mutated
        // while draining subsequent pages are caught by the next delta pull.
        var firstPageSeq: Int? = nil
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
                    firstPageSeq = nil
                    reset = true
                    continue
                }
                if firstPageSeq == nil {
                    firstPageSeq = page.seq
                }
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
        let watermarkSeq = firstPageSeq ?? (sinceSeq ?? 0)
        let deletedServerIds = historyCache.applyDelta(
            workspaceId: credential.workspaceId,
            seq: watermarkSeq,
            results: collected,
            reset: reset
        )
        lastWorkspaceDeltaPullAt = .now

        // Clean matching already-uploaded local outbox rows tombstoned on another device,
        // and on authoritative reset also prune uploaded outbox rows absent from the server.
        var outboxIdsToRemove = Set<UUID>()
        if !deletedServerIds.isEmpty {
            for record in outbox.records where record.state == .uploaded && deletedServerIds.contains(record.idempotencyKey) {
                outboxIdsToRemove.insert(record.id)
            }
        }
        if reset {
            let liveServerIds = Set(collected.filter { $0.deliveryState == "available" }.map(\.id))
            for record in outbox.records where record.state == .uploaded
                && record.workspaceId == credential.workspaceId
                && !liveServerIds.contains(record.idempotencyKey) {
                outboxIdsToRemove.insert(record.id)
            }
        }
        if !outboxIdsToRemove.isEmpty {
            try? outbox.remove(ids: outboxIdsToRemove)
        }
        notifyHistoryChanged()
    }

    @discardableResult
    func deleteWorkspaceResult(_ result: ScanResult) -> [SyncedWorkspaceResult] {
        let serverId = result.serverResultId
        try? outbox.remove(id: result.id)
        let removedRemote = historyCache.markPendingDelete(resultIds: [serverId])
        updateOwnershipConflict()
        notifyHistoryChanged()
        flushPendingDeletesIfNeeded()
        return removedRemote
    }

    func flushPendingDeletesIfNeeded() {
        guard cloudWorkspaceEnabled,
              let credential = activeCredentialForSync,
              !historyCache.pendingDeleteIds.isEmpty
        else { return }
        let idsToDelete = Array(historyCache.pendingDeleteIds)
        Task { [weak self] in
            guard let self else { return }
            do {
                let response = try await self.api.deleteWorkspaceResults(MobileResultMutationRequest(
                    deviceId: credential.deviceId,
                    deviceSecret: credential.value,
                    resultIds: idsToDelete
                ))
                guard self.activeCredentialForSync?.deviceId == credential.deviceId else { return }
                self.historyCache.clearPendingDeletes(resultIds: idsToDelete)
                self.noteSelfMutationSyncSeq(response.syncSeq)
            } catch {
                // Pending deletions stay persisted in WorkspaceHistoryCache and retry on next sync.
            }
        }
    }

    func restoreWorkspaceResults(resultIds: [String], cachedItems: [SyncedWorkspaceResult]) {
        historyCache.clearPendingDeletes(resultIds: resultIds)
        if !cachedItems.isEmpty {
            historyCache.upsertLocal(cachedItems)
            notifyHistoryChanged()
        }
        guard cloudWorkspaceEnabled, let credential = activeCredentialForSync, !resultIds.isEmpty else { return }
        Task { [weak self] in
            guard let self else { return }
            do {
                _ = try await self.api.restoreWorkspaceResults(MobileResultMutationRequest(
                    deviceId: credential.deviceId,
                    deviceSecret: credential.value,
                    resultIds: resultIds
                ))
                // Do NOT skip our own syncSeq here so the forced pull fetches the restored item.
                self.triggerWorkspaceDeltaPull(force: true)
            } catch {
                // Next foreground sync reconciles authoritative server state.
            }
        }
    }

    /// Lazily loads a remote workspace photo on demand, coalescing concurrent
    /// thumbnail requests into batched `POST /api/mobile/photos/download-urls`
    /// action calls (chunked by 20) and decoding/downsampling off the main actor.
    func loadRemotePhoto(batchId: String, resultId: String) async -> UIImage? {
        guard let credential = activeCredentialForSync else { return nil }
        let workspaceId = credential.workspaceId
        if let cachedURL = historyCache.cachedPhotoURL(workspaceId: workspaceId, resultId: resultId) {
            let cachedImage = await Task.detached(priority: .userInitiated) { () -> UIImage? in
                guard let data = try? Data(contentsOf: cachedURL) else { return nil }
                return UIImage(data: data)
            }.value
            if let cachedImage { return cachedImage }
        }

        let key = PhotoDownloadItemRef(batchId: batchId, resultId: resultId)
        if let existing = inFlightPhotoDownloads[key] {
            return await existing.value
        }

        let target = historyCache.photoTargetURL(workspaceId: workspaceId, resultId: resultId)
        let task = Task<UIImage?, Never> { [weak self] in
            guard let self else { return nil }
            let presigned = await self.requestPresignedDownloadURL(for: key, credential: credential)
            guard let presigned, let url = presigned.url else { return nil }
            do {
                let rawData = try await self.api.downloadPhoto(from: url, headers: presigned.headers ?? [:])
                let previewImage = await Task.detached(priority: .userInitiated) { () -> UIImage? in
                    let previewBytes = WorkspaceHistoryCache.storePhotoPreviewOffMain(
                        rawJPEGData: rawData,
                        directory: target.directory,
                        fileURL: target.fileURL
                    )
                    return UIImage(data: previewBytes)
                }.value
                self.historyCache.registerCachedPhotoFilename(workspaceId: workspaceId, filename: target.filename)
                return previewImage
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
        // Take up to 20 distinct photo refs per backend action; leave any overflow
        // queued for an immediate follow-up flush so no awaiting caller gets dropped.
        var selectedKeys: [PhotoDownloadItemRef] = []
        var selectedKeySet: Set<PhotoDownloadItemRef> = []
        var batch: [(key: PhotoDownloadItemRef, continuation: CheckedContinuation<BatchPhotoDownloadURLItem?, Never>)] = []
        var remaining: [(key: PhotoDownloadItemRef, continuation: CheckedContinuation<BatchPhotoDownloadURLItem?, Never>)] = []
        for entry in pendingPhotoBatchRequests {
            if selectedKeySet.contains(entry.key) {
                batch.append(entry)
            } else if selectedKeys.count < Self.maxPhotoDownloadBatch {
                selectedKeySet.insert(entry.key)
                selectedKeys.append(entry.key)
                batch.append(entry)
            } else {
                remaining.append(entry)
            }
        }
        pendingPhotoBatchRequests = remaining
        if !remaining.isEmpty {
            Task { await self.flushPendingPhotoBatch(credential: credential) }
        }

        var resultsByRef: [PhotoDownloadItemRef: BatchPhotoDownloadURLItem] = [:]
        do {
            let response = try await api.createPhotoDownloadURLs(BatchPhotoDownloadURLsRequest(
                deviceId: credential.deviceId,
                deviceSecret: credential.value,
                items: selectedKeys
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
