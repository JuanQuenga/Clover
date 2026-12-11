import ClerkKit
import Combine
import ConvexMobile
import Foundation
import Observation
import UIKit

struct CaptureOwnershipConflict: Identifiable, Equatable {
    let currentClerkUserId: String
    let recordIds: Set<UUID>
    let priorOwnerClerkUserIds: [String]
    let exportText: String
    let exportPhotoURLs: [URL]

    var id: String {
        ([currentClerkUserId] + priorOwnerClerkUserIds + recordIds.map(\.uuidString).sorted()).joined(separator: ":")
    }

    var count: Int { recordIds.count }
}

struct CursorDeliveryResolution: Equatable, Sendable {
    let resultId: UUID
    let state: ScanResult.DeliveryState
    let errorCode: String?
}

private struct InFlightDelivery: Equatable, Sendable {
    let resultId: UUID
    let giveUpAt: Date
}

private struct CredentialBootstrapAttempt {
    let id: UUID
    let clerkUserId: String
    let task: Task<Void, Never>
}

@MainActor
@Observable
final class CloudWorkspaceStore {
    private(set) var credential: CloudDeviceCredential?
    private(set) var isBootstrapping = false
    private(set) var isSyncing = false
    var isRefreshingHistory = false
    private(set) var lastError: String?
    private(set) var computers: [CloudComputer] = []
    private(set) var selectedTargetDeviceId: String?
    var accountSwitchConflict: CaptureOwnershipConflict?

    @ObservationIgnored let api: MobileCloudAPI
    // ConvexClient owns a thread-safe websocket runtime but has not adopted Sendable.
    @ObservationIgnored nonisolated(unsafe) let client: ConvexClient
    @ObservationIgnored let outbox: DurableCaptureOutbox
    @ObservationIgnored let historyCache: WorkspaceHistoryCache
    @ObservationIgnored private var authenticatedClerkUserId: String?
    @ObservationIgnored private var lastBootstrappedClerkUserId: String?
    @ObservationIgnored private var credentialBootstrapAttempt: CredentialBootstrapAttempt?
    @ObservationIgnored private var syncTask: Task<Void, Never>?
    @ObservationIgnored private var retryTask: Task<Void, Never>?
    @ObservationIgnored private var computersSubscriptionTask: Task<Void, Never>?
    @ObservationIgnored private var computerPages: CloudComputerSubscriptions?
    @ObservationIgnored private var deliveryStatusSubscriptionTask: Task<Void, Never>?
    @ObservationIgnored private var deliveryExpiryTask: Task<Void, Never>?
    @ObservationIgnored var syncHeadSubscriptionTask: Task<Void, Never>?
    @ObservationIgnored var workspaceDeltaPullTask: Task<Void, Never>?
    @ObservationIgnored var workspaceDeltaPullRequestedWhileRunning = false
    @ObservationIgnored var lastWorkspaceDeltaPullAt: Date?
    @ObservationIgnored var historyDidChangeHandler: (() -> Void)?
    @ObservationIgnored var pendingPhotoBatchRequests: [(key: PhotoDownloadItemRef, continuation: CheckedContinuation<BatchPhotoDownloadURLItem?, Never>)] = []
    @ObservationIgnored var photoBatchFlushTask: Task<Void, Never>?
    @ObservationIgnored var inFlightPhotoDownloads: [PhotoDownloadItemRef: Task<UIImage?, Never>] = [:]
    @ObservationIgnored private var pendingAtomicCursorDeliveries: [UUID: AtomicCursorDeliveryInput] = [:]
    @ObservationIgnored private var atomicallyQueuedDeliveryIds: Set<String> = []
    @ObservationIgnored private var subscriptionsRequested = false
    @ObservationIgnored var subscriptionsAreActive = false
    @ObservationIgnored var cloudWorkspaceEnabled = false
    @ObservationIgnored private var syncRequestedWhileDraining = false
    @ObservationIgnored private var inFlightDeliveries: [String: InFlightDelivery] = [:]
    @ObservationIgnored private var bufferedDeliveryResolutions: [CursorDeliveryResolution] = []
    @ObservationIgnored private var deliveryResolutionHandler: ((CursorDeliveryResolution) -> Void)?

    init(
        api: MobileCloudAPI = MobileCloudAPIClient(baseURL: AppConfiguration.convexSiteURL),
        outbox: DurableCaptureOutbox? = nil,
        historyCache: WorkspaceHistoryCache? = nil
    ) {
        self.api = api
        self.client = ConvexClient(deploymentUrl: AppConfiguration.convexCloudURL.absoluteString)
        self.outbox = outbox ?? DurableCaptureOutbox()
        self.historyCache = historyCache ?? WorkspaceHistoryCache()
        self.credential = DeviceCredentialStore.load()
        if let workspaceId = self.credential?.workspaceId {
            self.historyCache.bind(workspaceId: workspaceId)
        }
    }

    var workspaceId: String? { activeCredential?.workspaceId }
    var pendingCount: Int { outbox.records.count { $0.state != .uploaded } }
    var restoredResults: [ScanResult] { syncedResults }
    var availableComputers: [CloudComputer] {
        computers
            .filter { $0.online && $0.supportsCursorInsertion }
            .sorted { $0.label.localizedCaseInsensitiveCompare($1.label) == .orderedAscending }
    }
    var unavailableComputers: [CloudComputer] {
        computers
            .filter { !$0.online && $0.supportsCursorInsertion }
            .sorted { $0.label.localizedCaseInsensitiveCompare($1.label) == .orderedAscending }
    }
    var selectedTargetComputer: CloudComputer? {
        guard let selectedTargetDeviceId else { return nil }
        return computers.first { $0.deviceId == selectedTargetDeviceId }
    }
    var selectedComputer: CloudComputer? {
        guard let selectedTargetComputer, selectedTargetComputer.online else { return nil }
        return selectedTargetComputer
    }

    func persist(_ result: ScanResult, photoData: Data? = nil, atomicCursorDeliveryId: String? = nil) throws {
        let credential = activeCredential
        try outbox.enqueue(
            result: result,
            photoData: photoData,
            ownerClerkUserId: credential?.clerkUserId,
            workspaceId: credential?.workspaceId
        )
        if let deliveryId = atomicCursorDeliveryId,
           photoData == nil,
           result.kind == .barcode || result.kind == .text || result.kind == .dictation,
           let target = selectedComputer {
            let deliveryKind = result.kind == .dictation ? "text" : result.kind.rawValue
            pendingAtomicCursorDeliveries[result.id] = AtomicCursorDeliveryInput(
                deliveryId: deliveryId,
                resultId: result.id.uuidString.lowercased(),
                targetDeviceId: target.deviceId,
                kind: deliveryKind,
                text: result.value,
                format: result.format,
                clientCreatedAt: Date.now.timeIntervalSince1970 * 1_000
            )
        }
        requestSync()
    }

    func remove(resultId: UUID) {
        try? outbox.remove(id: resultId)
        updateOwnershipConflict()
    }

    func pruneExpiredHistory() -> Set<UUID> {
        (try? outbox.pruneExpiredHistory()) ?? []
    }

    func bootstrapIfNeeded(using clerk: Clerk) async {
        guard let clerkUserId = clerk.user?.id else {
            pauseForSignOut()
            return
        }
        if authenticatedClerkUserId != clerkUserId {
            cancelSubscriptionTasks()
            clearSyncedHistoryCache()
            computers = []
            selectedTargetDeviceId = nil
        }
        authenticatedClerkUserId = clerkUserId

        if let credential,
           credential.clerkUserId == clerkUserId,
           lastBootstrappedClerkUserId == clerkUserId {
            do {
                try outbox.reconcileOwnership(
                    ownerClerkUserId: clerkUserId,
                    workspaceId: credential.workspaceId
                )
                updateOwnershipConflict()
                bindHistoryCacheToActiveWorkspace()
                requestSync()
                startSubscriptionsIfNeeded()
            } catch {
                lastError = error.localizedDescription
            }
            return
        }

        if let attempt = credentialBootstrapAttempt {
            await attempt.task.value
            finishCredentialBootstrapAttempt(id: attempt.id)
            if attempt.clerkUserId != clerkUserId {
                await bootstrapIfNeeded(using: clerk)
            }
            return
        }

        cancelUploadTasks()
        let attemptID = UUID()
        isBootstrapping = true
        let task: Task<Void, Never> = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performCredentialBootstrap(using: clerk, clerkUserId: clerkUserId)
        }
        credentialBootstrapAttempt = CredentialBootstrapAttempt(
            id: attemptID,
            clerkUserId: clerkUserId,
            task: task
        )
        await task.value
        finishCredentialBootstrapAttempt(id: attemptID)
    }

    private func performCredentialBootstrap(using clerk: Clerk, clerkUserId: String) async {
        do {
            let bearerToken = try await freshBearerToken(using: clerk)
            let response = try await bootstrapResponse(
                bearerToken: bearerToken,
                clerkUserId: clerkUserId
            )
            guard authenticatedClerkUserId == clerkUserId,
                  response.clerkUserId == clerkUserId
            else { return }
            let nextCredential = CloudDeviceCredential(
                value: response.deviceSecret,
                deviceId: response.deviceId,
                workspaceId: response.workspaceId,
                ownerClerkUserId: response.clerkUserId,
                enrolledAt: .now
            )
            try DeviceCredentialStore.save(nextCredential)
            credential = nextCredential
            lastBootstrappedClerkUserId = response.clerkUserId
            try outbox.reconcileOwnership(
                ownerClerkUserId: response.clerkUserId,
                workspaceId: response.workspaceId
            )
            updateOwnershipConflict()
            bindHistoryCacheToActiveWorkspace()
            lastError = nil
            requestSync()
            restartSubscriptions()
            triggerWorkspaceDeltaPull(force: true)
        } catch is CancellationError {
            return
        } catch {
            lastError = error.localizedDescription
            requestSync()
        }
    }

    private func finishCredentialBootstrapAttempt(id: UUID) {
        guard credentialBootstrapAttempt?.id == id else { return }
        credentialBootstrapAttempt = nil
        isBootstrapping = false
    }

    func setSubscriptionsActive(_ isActive: Bool) {
        subscriptionsRequested = isActive
        let shouldActivate = isActive && cloudWorkspaceEnabled
        guard subscriptionsAreActive != shouldActivate else { return }
        subscriptionsAreActive = shouldActivate
        if shouldActivate {
            startSubscriptionsIfNeeded()
        } else {
            cancelSubscriptionTasks()
        }
    }

    func setCloudWorkspaceEnabled(_ isEnabled: Bool) {
        guard cloudWorkspaceEnabled != isEnabled else { return }
        cloudWorkspaceEnabled = isEnabled
        if isEnabled {
            requestSync()
            if subscriptionsRequested {
                subscriptionsAreActive = true
                startSubscriptionsIfNeeded()
            }
        } else {
            subscriptionsAreActive = false
            cancelUploadTasks()
            cancelSubscriptionTasks()
            computers = []
            selectedTargetDeviceId = nil
        }
    }

    func setDeliveryResolutionHandler(_ handler: @escaping (CursorDeliveryResolution) -> Void) {
        deliveryResolutionHandler = handler
        deliverBufferedResolutions()
    }

    private func startSubscriptionsIfNeeded() {
        guard subscriptionsAreActive, activeCredential != nil else { return }
        startComputersSubscriptionIfNeeded()
        startDeliveryStatusSubscriptionIfNeeded()
        startWorkspaceSyncHeadSubscriptionIfNeeded()
        scheduleDeliveryExpiryTimer()
    }

    private func restartSubscriptions() {
        cancelSubscriptionTasks()
        startSubscriptionsIfNeeded()
    }

    private func cancelSubscriptionTasks() {
        computerPages?.stop()
        computerPages = nil
        computersSubscriptionTask?.cancel()
        computersSubscriptionTask = nil
        deliveryStatusSubscriptionTask?.cancel()
        deliveryStatusSubscriptionTask = nil
        deliveryExpiryTask?.cancel()
        deliveryExpiryTask = nil
        stopWorkspaceSyncHeadSubscription()
    }

    private func startComputersSubscriptionIfNeeded() {
        guard computersSubscriptionTask == nil,
              computerPages == nil,
              subscriptionsAreActive,
              let credential = activeCredential
        else { return }
        let deviceId = credential.deviceId
        let subscription = CloudComputerSubscriptions(
            client: client,
            credential: credential,
            onResponse: { [weak self] response in
                guard let self, self.subscriptionsAreActive, self.activeCredential == credential else { return }
                self.computers = response.computers
                self.selectedTargetDeviceId = response.cursorTargetDeviceId
                self.lastError = nil
            },
            onError: { [weak self] error in
                guard let self, self.activeCredential == credential else { return }
                self.computerPages = nil
                if self.handleSubscriptionError(error, deviceId: deviceId) { return }
                self.scheduleComputersSubscriptionRetry(deviceId: deviceId)
            }
        )
        computerPages = subscription
        subscription.start()
    }

    private func scheduleComputersSubscriptionRetry(deviceId: String) {
        computersSubscriptionTask = Task { [weak self] in
            do {
                try await Task.sleep(for: Self.subscriptionRetryDelay)
            } catch {
                return
            }
            guard let self,
                  self.subscriptionsAreActive,
                  self.activeCredential?.deviceId == deviceId
            else { return }
            self.computersSubscriptionTask = nil
            self.startComputersSubscriptionIfNeeded()
        }
    }

    func selectTarget(deviceId: String?) async {
        guard cloudWorkspaceEnabled, let credential = activeCredential else { return }
        do {
            let response = try await api.setCursorTarget(SetCursorTargetRequest(
                deviceId: credential.deviceId,
                deviceSecret: credential.value,
                cursorTargetDeviceId: deviceId
            ))
            selectedTargetDeviceId = response.cursorTargetDeviceId
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
    }

    func queueCursorDelivery(result: ScanResult, deliveryId: String) async -> Bool? {
        guard cloudWorkspaceEnabled,
              result.kind == .barcode || result.kind == .text || result.kind == .dictation,
              let credential = activeCredential,
              let target = selectedComputer
        else { return nil }

        if atomicallyQueuedDeliveryIds.remove(deliveryId) != nil {
            lastError = nil
            return true
        }
        let isLocalOutboxRecord = outbox.records.contains { $0.id == result.id }
        if isLocalOutboxRecord {
            requestSync()
            if let syncTask { await syncTask.value }
            if atomicallyQueuedDeliveryIds.remove(deliveryId) != nil {
                lastError = nil
                return true
            }
            guard outbox.records.first(where: { $0.id == result.id })?.state == .uploaded else {
                return false
            }
        } else if historyCache.itemsById[result.serverResultId] == nil {
            return false
        }
        let deliveryKind = result.kind == .dictation ? "text" : result.kind.rawValue
        let request = QueueCursorDeliveryRequest(
            deviceId: credential.deviceId,
            deviceSecret: credential.value,
            deliveryId: deliveryId,
            resultId: result.serverResultId,
            targetDeviceId: target.deviceId,
            kind: deliveryKind,
            text: result.value,
            format: result.format,
            clientCreatedAt: Date.now.timeIntervalSince1970 * 1_000
        )
        for attempt in 0..<3 {
            do {
                guard credential.deviceId == activeCredential?.deviceId else { return false }
                if attempt > 0 {
                    try await Task.sleep(for: .seconds(Double(attempt) * 0.5))
                    guard credential.deviceId == activeCredential?.deviceId else { return false }
                }
                _ = try await api.queueCursorDelivery(request)
                lastError = nil
                return true
            } catch is CancellationError {
                return false
            } catch {
                if attempt == 2 {
                    lastError = "Capture saved. Computer insertion could not be queued."
                    return false
                }
            }
        }
        return false
    }

    /// Sends a flagged OCR capture (photo to R2, recognizer output to Convex) for parser work.
    func flagOcrCapture(_ capture: OcrFlagCapture, flagId: UUID, using clerk: Clerk) async throws {
        await bootstrapIfNeeded(using: clerk)
        guard let credential = activeCredential else {
            throw MobileCloudError.credentialRevoked
        }
        do {
            try await submitOcrFlag(capture, flagId: flagId, credential: credential)
        } catch MobileCloudError.credentialRevoked {
            revokeLocalCredential()
            await bootstrapIfNeeded(using: clerk)
            guard let recoveredCredential = activeCredential else {
                throw MobileCloudError.credentialRevoked
            }
            try await submitOcrFlag(capture, flagId: flagId, credential: recoveredCredential)
        }
    }

    private func submitOcrFlag(
        _ capture: OcrFlagCapture,
        flagId: UUID,
        credential: CloudDeviceCredential
    ) async throws {
        let info = Bundle.main.infoDictionary
        let flagIdString = flagId.uuidString.lowercased()
        let created = try await api.createOcrFlag(CreateOcrFlagRequest(
            deviceId: credential.deviceId,
            deviceSecret: credential.value,
            flagId: flagIdString,
            byteCount: capture.photoJPEG.count,
            selectedRawText: capture.selectedRawText,
            selectedCleanedText: capture.selectedCleanedText,
            regions: capture.regions,
            rawRegionTexts: capture.rawRegionTexts,
            appVersion: info?["CFBundleShortVersionString"] as? String,
            appBuild: info?["CFBundleVersion"] as? String,
            note: capture.correctedText.map { "Corrected to: \($0)" }
        ))
        try await api.uploadPhoto(capture.photoJPEG, using: created.upload)
        try await api.finalizeOcrFlag(FinalizeOcrFlagRequest(
            deviceId: credential.deviceId,
            deviceSecret: credential.value,
            flagId: flagIdString
        ))
    }

    func updateDictationDraft(draftId: String, text: String) async -> String? {
        guard cloudWorkspaceEnabled,
              let credential = activeCredential,
              let target = selectedComputer
        else {
            return "Choose an online computer before dictating."
        }
        do {
            try await client.mutation(
                "cloudWorkspace:updateDictationDraft",
                with: [
                    "deviceId": credential.deviceId,
                    "deviceSecret": credential.value,
                    "draftId": draftId,
                    "targetDeviceId": target.deviceId,
                    "text": text,
                ]
            )
            lastError = nil
            return nil
        } catch {
            lastError = error.localizedDescription
            return error.localizedDescription
        }
    }

    func clearDictationDraft(draftId: String) async {
        guard cloudWorkspaceEnabled, let credential = activeCredential else { return }
        do {
            try await client.mutation(
                "cloudWorkspace:clearDictationDraft",
                with: [
                    "deviceId": credential.deviceId,
                    "deviceSecret": credential.value,
                    "draftId": draftId,
                ]
            )
            lastError = nil
        } catch {
            // Best-effort cleanup; drafts expire server-side.
        }
    }

    func trackCursorDelivery(deliveryId: String, resultId: UUID) {
        inFlightDeliveries[deliveryId] = InFlightDelivery(
            resultId: resultId,
            giveUpAt: Date.now.addingTimeInterval(Self.deliveryGiveUpInterval)
        )
        restartDeliveryStatusSubscription()
        scheduleDeliveryExpiryTimer()
    }

    private func startDeliveryStatusSubscriptionIfNeeded() {
        guard deliveryStatusSubscriptionTask == nil,
              subscriptionsAreActive,
              let credential = activeCredential,
              !inFlightDeliveries.isEmpty
        else { return }
        let deviceId = credential.deviceId
        let deliveryIds = Array(inFlightDeliveries.keys.sorted().prefix(Self.deliveryStatusBatchLimit))
        let encodedDeliveryIds = deliveryIds.map { $0 as ConvexEncodable? }
        let publisher = client.subscribe(
            to: "cloudWorkspace:cursorDeliveryStatus",
            with: [
                "deviceId": credential.deviceId,
                "deviceSecret": credential.value,
                "deliveryIds": encodedDeliveryIds,
            ],
            yielding: CursorDeliveryStatusResponse.self
        )
        deliveryStatusSubscriptionTask = Task { [weak self] in
            do {
                for try await response in publisher.values {
                    guard let self,
                          self.subscriptionsAreActive,
                          self.activeCredential?.deviceId == deviceId
                    else { return }
                    var removedDelivery = false
                    for status in response.statuses where status.isTerminal {
                        guard let tracked = self.inFlightDeliveries.removeValue(forKey: status.deliveryId) else {
                            continue
                        }
                        removedDelivery = true
                        self.publishDeliveryResolution(CursorDeliveryResolution(
                            resultId: tracked.resultId,
                            state: status.state == "delivered" ? .sent : .failed,
                            errorCode: status.errorCode
                        ))
                    }
                    self.lastError = nil
                    if removedDelivery {
                        self.deliveryStatusSubscriptionTask = nil
                        self.startDeliveryStatusSubscriptionIfNeeded()
                        self.scheduleDeliveryExpiryTimer()
                        return
                    }
                }
            } catch {
                guard !Task.isCancelled, let self else { return }
                if self.handleSubscriptionError(error, deviceId: deviceId) { return }
            }
            guard !Task.isCancelled, let self else { return }
            self.scheduleDeliveryStatusSubscriptionRetry(deviceId: deviceId)
        }
    }

    private func restartDeliveryStatusSubscription() {
        deliveryStatusSubscriptionTask?.cancel()
        deliveryStatusSubscriptionTask = nil
        startDeliveryStatusSubscriptionIfNeeded()
    }

    private func scheduleDeliveryStatusSubscriptionRetry(deviceId: String) {
        deliveryStatusSubscriptionTask = Task { [weak self] in
            do {
                try await Task.sleep(for: Self.subscriptionRetryDelay)
            } catch {
                return
            }
            guard let self,
                  self.subscriptionsAreActive,
                  self.activeCredential?.deviceId == deviceId
            else { return }
            self.deliveryStatusSubscriptionTask = nil
            self.startDeliveryStatusSubscriptionIfNeeded()
        }
    }

    private func scheduleDeliveryExpiryTimer() {
        deliveryExpiryTask?.cancel()
        deliveryExpiryTask = nil
        guard subscriptionsAreActive,
              let deadline = inFlightDeliveries.values.map(\.giveUpAt).min()
        else { return }
        let delay = max(0, deadline.timeIntervalSinceNow)
        deliveryExpiryTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds(delay))
            } catch {
                return
            }
            guard !Task.isCancelled, let self else { return }
            self.deliveryExpiryTask = nil
            self.expireOverdueDeliveries()
        }
    }

    private func expireOverdueDeliveries() {
        let now = Date.now
        let expiredIds = inFlightDeliveries
            .filter { $0.value.giveUpAt <= now }
            .map(\.key)
        for deliveryId in expiredIds {
            guard let tracked = inFlightDeliveries.removeValue(forKey: deliveryId) else { continue }
            publishDeliveryResolution(CursorDeliveryResolution(
                resultId: tracked.resultId,
                state: .failed,
                errorCode: "expired"
            ))
        }
        if !expiredIds.isEmpty {
            restartDeliveryStatusSubscription()
        }
        scheduleDeliveryExpiryTimer()
    }

    private func publishDeliveryResolution(_ resolution: CursorDeliveryResolution) {
        guard let deliveryResolutionHandler else {
            bufferedDeliveryResolutions.append(resolution)
            return
        }
        deliveryResolutionHandler(resolution)
    }

    private func deliverBufferedResolutions() {
        guard let deliveryResolutionHandler, !bufferedDeliveryResolutions.isEmpty else { return }
        let resolutions = bufferedDeliveryResolutions
        bufferedDeliveryResolutions.removeAll()
        for resolution in resolutions {
            deliveryResolutionHandler(resolution)
        }
    }

    func handleSyncHeadSubscriptionError(_ error: Error, deviceId: String) -> Bool {
        handleSubscriptionError(error, deviceId: deviceId)
    }

    func setLastErrorForSync(_ message: String) {
        lastError = message
    }

    private func handleSubscriptionError(_ error: Error, deviceId: String) -> Bool {
        guard activeCredential?.deviceId == deviceId else { return true }
        if Self.isRevokedCredentialError(error) {
            revokeLocalCredential()
            lastError = MobileCloudError.credentialRevoked.localizedDescription
            return true
        }
        lastError = error.localizedDescription
        return false
    }

    private static func isRevokedCredentialError(_ error: Error) -> Bool {
        guard let clientError = error as? ClientError,
              case let .ConvexError(data) = clientError
        else { return false }
        let decodedMessage = try? JSONDecoder().decode(String.self, from: Data(data.utf8))
        return decodedMessage == revokedCredentialMessage || data == revokedCredentialMessage
    }

    private func bufferClearedDeliveryTracking() {
        for tracked in inFlightDeliveries.values {
            bufferedDeliveryResolutions.append(CursorDeliveryResolution(
                resultId: tracked.resultId,
                state: .saved,
                errorCode: nil
            ))
        }
        inFlightDeliveries.removeAll()
    }

    func revokeLocalCredential() {
        cancelSubscriptionTasks()
        clearSyncedHistoryCache()
        try? DeviceCredentialStore.remove()
        credential = nil
        lastBootstrappedClerkUserId = nil
        computers = []
        selectedTargetDeviceId = nil
        bufferClearedDeliveryTracking()
        deliverBufferedResolutions()
        cancelUploadTasks()
    }

    func requestSync() {
        guard cloudWorkspaceEnabled, activeCredential != nil else { return }
        if syncTask != nil {
            syncRequestedWhileDraining = true
            return
        }
        syncRequestedWhileDraining = false
        retryTask?.cancel()
        retryTask = nil
        syncTask = Task { [weak self] in
            await self?.drainOutbox()
        }
    }

    private var activeCredential: CloudDeviceCredential? {
        guard let credential,
              let authenticatedClerkUserId,
              credential.clerkUserId == authenticatedClerkUserId
        else { return nil }
        return credential
    }

    var activeCredentialForSync: CloudDeviceCredential? { activeCredential }

    private func pauseForSignOut() {
        credentialBootstrapAttempt?.task.cancel()
        credentialBootstrapAttempt = nil
        isBootstrapping = false
        authenticatedClerkUserId = nil
        lastBootstrappedClerkUserId = nil
        cloudWorkspaceEnabled = false
        subscriptionsRequested = false
        subscriptionsAreActive = false
        cancelSubscriptionTasks()
        cancelUploadTasks()
        clearSyncedHistoryCache()
        computers = []
        selectedTargetDeviceId = nil
        accountSwitchConflict = nil
        bufferClearedDeliveryTracking()
        deliverBufferedResolutions()
        try? outbox.pauseUploads()
    }

    private func cancelUploadTasks() {
        syncTask?.cancel()
        syncTask = nil
        syncRequestedWhileDraining = false
        retryTask?.cancel()
        retryTask = nil
    }

    private func drainOutbox() async {
        isSyncing = true
        defer {
            isSyncing = false
            syncTask = nil
            if syncRequestedWhileDraining || hasReadyRecordsForActiveCredential {
                syncRequestedWhileDraining = false
                requestSync()
            } else {
                scheduleRetryIfNeeded()
            }
        }
        guard let credential,
              credential.deviceId == activeCredential?.deviceId,
              let ownerClerkUserId = credential.clerkUserId
        else { return }
        let batches = Dictionary(
            grouping: outbox.readyRecords(ownerClerkUserId: ownerClerkUserId),
            by: \.batchId
        )
            .values
            .sorted { lhs, rhs in
                let lhsHasPhoto = lhs.contains { $0.photoFilename != nil }
                let rhsHasPhoto = rhs.contains { $0.photoFilename != nil }
                if lhsHasPhoto != rhsHasPhoto { return !lhsHasPhoto }
                return (lhs.first?.capturedAt ?? .distantPast) < (rhs.first?.capturedAt ?? .distantPast)
            }
        for records in batches {
            guard !Task.isCancelled else { return }
            do {
                for record in records { try outbox.markSyncing(id: record.id) }
                var photoDataByResult: [UUID: Data] = [:]
                for record in records {
                    photoDataByResult[record.id] = try outbox.photoData(for: record)
                }
                let hasPhotos = !photoDataByResult.isEmpty
                let atomicDelivery = (!hasPhotos && records.count == 1)
                    ? records.first.flatMap { pendingAtomicCursorDeliveries.removeValue(forKey: $0.id) }
                    : nil
                let putResponse: PutCloudBatchResponse
                do {
                    putResponse = try await api.putBatch(batchRequest(
                        for: records,
                        photoDataByResult: photoDataByResult,
                        credential: credential,
                        autoReady: !hasPhotos,
                        cursorDelivery: atomicDelivery
                    ))
                } catch where atomicDelivery != nil && !(error is CancellationError) {
                    // Do not let a stale/revoked cursor target fail saving the capture itself.
                    if case MobileCloudError.credentialRevoked = error { throw error }
                    putResponse = try await api.putBatch(batchRequest(
                        for: records,
                        photoDataByResult: photoDataByResult,
                        credential: credential,
                        autoReady: !hasPhotos,
                        cursorDelivery: nil
                    ))
                }
                if let queuedId = putResponse.cursorDelivery?.deliveryId {
                    atomicallyQueuedDeliveryIds.insert(queuedId)
                }
                for record in records {
                    guard let photoData = photoDataByResult[record.id] else { continue }
                    let upload = try await api.createPhotoUploadURL(CreatePhotoUploadURLRequest(
                        deviceId: credential.deviceId,
                        deviceSecret: credential.value,
                        batchId: record.batchId,
                        resultId: record.id.uuidString.lowercased(),
                        contentType: record.photoContentType ?? "image/jpeg",
                        byteCount: photoData.count
                    ))
                    try await api.uploadPhoto(photoData, using: upload)
                }
                if putResponse.status != "ready", let batchId = records.first?.batchId {
                    try await api.markBatchReady(MarkCloudBatchReadyRequest(
                        deviceId: credential.deviceId,
                        deviceSecret: credential.value,
                        batchId: batchId
                    ))
                }
                guard !Task.isCancelled, credential.deviceId == activeCredential?.deviceId else { return }
                for record in records { try outbox.markUploaded(id: record.id) }
                historyCache.upsertUploadedRecords(records, deviceId: credential.deviceId, syncSeq: putResponse.syncSeq)
                noteSelfMutationSyncSeq(putResponse.syncSeq)
                notifyHistoryChanged()
                lastError = nil
            } catch is CancellationError {
                return
            } catch MobileCloudError.credentialRevoked {
                revokeLocalCredential()
                lastError = MobileCloudError.credentialRevoked.localizedDescription
                return
            } catch {
                guard !Task.isCancelled else { return }
                for record in records { try? outbox.markFailed(id: record.id) }
                lastError = error.localizedDescription
            }
        }
    }

    private var hasReadyRecordsForActiveCredential: Bool {
        guard let ownerClerkUserId = activeCredential?.clerkUserId else { return false }
        return !outbox.readyRecords(ownerClerkUserId: ownerClerkUserId).isEmpty
    }

    private func scheduleRetryIfNeeded() {
        guard cloudWorkspaceEnabled,
              let credential = activeCredential,
              let ownerClerkUserId = credential.clerkUserId,
              let retryAt = outbox.records
                .filter({ $0.ownerClerkUserId == ownerClerkUserId && $0.state == .failed })
                .compactMap(\.nextAttemptAt)
                .min()
        else { return }
        let delay = max(0, retryAt.timeIntervalSinceNow)
        retryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            self?.retryTask = nil
            self?.requestSync()
        }
    }

    private func bootstrapResponse(
        bearerToken: String,
        clerkUserId: String
    ) async throws -> BootstrapMobileDeviceResponse {
        let canReuseExistingDevice = credential?.clerkUserId == clerkUserId || credential?.clerkUserId == nil
        let existingDeviceId = canReuseExistingDevice ? credential?.deviceId : nil
        do {
            return try await api.bootstrapDevice(
                BootstrapMobileDeviceRequest(
                    installationId: Self.installationId,
                    label: Self.installationLabel,
                    existingDeviceId: existingDeviceId
                ),
                bearerToken: bearerToken
            )
        } catch MobileCloudError.httpStatus(let status) where status == 500 {
            guard existingDeviceId != nil, credential?.clerkUserId == nil else {
                throw MobileCloudError.httpStatus(status)
            }
            return try await api.bootstrapDevice(
                BootstrapMobileDeviceRequest(
                    installationId: Self.installationId,
                    label: Self.installationLabel,
                    existingDeviceId: nil
                ),
                bearerToken: bearerToken
            )
        }
    }

    private func freshBearerToken(using clerk: Clerk) async throws -> String {
        guard clerk.user != nil,
              let token = try await clerk.auth.getToken(
                  .init(
                      template: AppConfiguration.clerkJWTTemplate,
                      skipCache: true
                  )
              )
        else {
            throw MobileAccessError.signInRequired
        }
        return token
    }

    private func batchRequest(
        for records: [CloudCaptureRecord],
        photoDataByResult: [UUID: Data],
        credential: CloudDeviceCredential,
        autoReady: Bool = false,
        cursorDelivery: AtomicCursorDeliveryInput? = nil
    ) -> PutCloudBatchRequest {
        let createdAt = records.map(\.capturedAt).min() ?? .now
        return PutCloudBatchRequest(
            deviceId: credential.deviceId,
            deviceSecret: credential.value,
            batchId: records.first?.batchId ?? UUID().uuidString.lowercased(),
            clientCreatedAt: createdAt.timeIntervalSince1970 * 1_000,
            results: records.map { record in
                CloudResultInput(
                    resultId: record.idempotencyKey,
                    kind: record.kind,
                    text: record.kind == "photo" ? nil : record.value,
                    format: record.format,
                    contentType: record.photoContentType,
                    byteCount: photoDataByResult[record.id]?.count ?? 0,
                    checksum: nil,
                    clientCreatedAt: record.capturedAt.timeIntervalSince1970 * 1_000
                )
            },
            autoReady: autoReady ? true : nil,
            cursorDelivery: cursorDelivery
        )
    }

    // Server TTL is 120s; 15 min is a generous client-side give-up window.
    private static let deliveryGiveUpInterval: TimeInterval = 15 * 60
    private static let deliveryStatusBatchLimit = 100
    private static let subscriptionRetryDelay: Duration = .seconds(2)
    private static let revokedCredentialMessage = "Invalid or revoked device credential"

    private static let installationIdKey = "volt.mobile.installation-id.v1"

    private static var installationId: String {
        if let existing = UserDefaults.standard.string(forKey: installationIdKey), !existing.isEmpty {
            return existing
        }
        let value = "ios-install-\(UUID().uuidString.lowercased())"
        UserDefaults.standard.set(value, forKey: installationIdKey)
        return value
    }

    private static var installationLabel: String {
        let name = UIDevice.current.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let model = UIDevice.current.model.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { return model.isEmpty ? "iPhone" : model }
        if model.isEmpty || name.localizedCaseInsensitiveContains(model) { return name }
        return "\(name) (\(model))"
    }
}
