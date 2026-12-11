import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Local persistent cache of synced cloud workspace scan results, durable
/// pending remote deletions, and on-demand remote photo previews.
///
/// Stored separately from `DurableCaptureOutbox` so switching accounts or
/// signing out wipes synced cloud history cleanly without touching pending
/// local captures awaiting an account-switch decision.
@MainActor
final class WorkspaceHistoryCache {
    private struct SnapshotFile: Codable, Sendable {
        var workspaceId: String
        var lastSyncSeq: Int?
        var itemsById: [String: SyncedWorkspaceResult]
        var pendingDeleteIds: Set<String>?
    }

    private let fileManager: FileManager
    private let historyRootURL: URL
    private let photoCacheRootURL: URL
    private(set) var activeWorkspaceId: String?
    private(set) var lastSyncSeq: Int?
    private(set) var itemsById: [String: SyncedWorkspaceResult] = [:]
    private(set) var pendingDeleteIds: Set<String> = []
    /// In-memory index of cached remote photo filenames (`safeFilename(resultId) -> URL`)
    /// so `projectedResults` never stats the filesystem per photo on the main actor.
    private var cachedPhotoFilenames: Set<String> = []
    private var persistTask: Task<Void, Never>?

    /// Bounded on-disk remote photo cache (~80 MB).
    nonisolated static let maxPhotoCacheBytes: Int64 = 80 * 1024 * 1024
    nonisolated static let previewMaxPixelSize = 1280
    nonisolated private static let persistDebounce: Duration = .milliseconds(150)

    init(
        fileManager: FileManager = .default,
        historyRootURL: URL? = nil,
        photoCacheRootURL: URL? = nil
    ) {
        self.fileManager = fileManager
        self.historyRootURL = historyRootURL ?? URL.applicationSupportDirectory
            .appending(path: "VoltWorkspaceHistory", directoryHint: .isDirectory)
        self.photoCacheRootURL = photoCacheRootURL ?? URL.cachesDirectory
            .appending(path: "VoltWorkspacePhotos", directoryHint: .isDirectory)
    }

    func bind(workspaceId: String?) {
        guard activeWorkspaceId != workspaceId else { return }
        persistTask?.cancel()
        persistTask = nil
        activeWorkspaceId = workspaceId
        lastSyncSeq = nil
        itemsById = [:]
        pendingDeleteIds = []
        cachedPhotoFilenames = []
        guard let workspaceId else { return }
        load(workspaceId: workspaceId)
        indexCachedPhotos(workspaceId: workspaceId)
    }

    /// Wipes in-memory and on-disk synced history + remote photo previews for the
    /// active workspace (or all workspaces on sign-out). Never touches the outbox.
    func clearAll() {
        persistTask?.cancel()
        persistTask = nil
        activeWorkspaceId = nil
        lastSyncSeq = nil
        itemsById = [:]
        pendingDeleteIds = []
        cachedPhotoFilenames = []
        let historyRoot = historyRootURL
        let photoRoot = photoCacheRootURL
        Task.detached(priority: .utility) {
            let fm = FileManager.default
            try? fm.removeItem(at: historyRoot)
            try? fm.removeItem(at: photoRoot)
        }
    }

    func advanceSyncSeqIfSequential(to nextSeq: Int) {
        guard let current = lastSyncSeq else { return }
        if nextSeq == current + 1 {
            lastSyncSeq = nextSeq
            schedulePersistActiveWorkspace()
        }
    }

    /// Upserts our own newly uploaded outbox captures so they remain in
    /// `itemsById` even when self-echo suppression skips a delta pull and
    /// after the local outbox prunes uploaded records at 3 days.
    func upsertUploadedRecords(
        _ records: [CloudCaptureRecord],
        deviceId: String,
        syncSeq: Int?
    ) {
        guard activeWorkspaceId != nil, !records.isEmpty else { return }
        let seq = syncSeq ?? (lastSyncSeq ?? 0)
        for record in records {
            let serverId = record.idempotencyKey
            guard !pendingDeleteIds.contains(serverId) else { continue }
            let isPhoto = record.kind == "photo"
            itemsById[serverId] = SyncedWorkspaceResult(
                id: serverId,
                batchId: record.batchId,
                sourceDeviceId: deviceId,
                type: record.kind,
                deliveryState: "available",
                value: isPhoto ? nil : record.value,
                format: record.format,
                photoObjectKey: nil,
                photoReady: isPhoto ? true : nil,
                contentType: record.photoContentType,
                byteCount: 0,
                createdAt: Self.isoFormatterWithFractional.string(from: record.capturedAt),
                syncSeq: seq
            )
        }
        schedulePersistActiveWorkspace()
    }

    /// Applies one or more delta pages from `/api/mobile/workspace/sync` and
    /// returns the server result IDs that were tombstoned (`deliveryState == "deleted"`).
    @discardableResult
    func applyDelta(
        workspaceId: String,
        seq: Int,
        results: [SyncedWorkspaceResult],
        reset: Bool
    ) -> Set<String> {
        if activeWorkspaceId != workspaceId {
            activeWorkspaceId = workspaceId
            lastSyncSeq = nil
            itemsById = [:]
            pendingDeleteIds = []
            indexCachedPhotos(workspaceId: workspaceId)
        }
        if reset {
            itemsById = [:]
        }
        var deletedIds: Set<String> = []
        for item in results {
            if item.deliveryState == "deleted" {
                itemsById.removeValue(forKey: item.id)
                pendingDeleteIds.remove(item.id)
                deletedIds.insert(item.id)
                removeCachedPhoto(workspaceId: workspaceId, resultId: item.id)
            } else if !pendingDeleteIds.contains(item.id) {
                itemsById[item.id] = item
            }
        }
        lastSyncSeq = reset ? seq : max(lastSyncSeq ?? 0, seq)
        schedulePersistActiveWorkspace()
        return deletedIds
    }

    /// Marks result IDs as pending durable remote deletion and removes them
    /// optimistically from `itemsById`.
    @discardableResult
    func markPendingDelete(resultIds: [String]) -> [SyncedWorkspaceResult] {
        var removed: [SyncedWorkspaceResult] = []
        for resultId in resultIds {
            pendingDeleteIds.insert(resultId)
            if let existing = itemsById.removeValue(forKey: resultId) {
                removed.append(existing)
            }
        }
        if !resultIds.isEmpty {
            schedulePersistActiveWorkspace()
        }
        return removed
    }

    func clearPendingDeletes(resultIds: [String]) {
        guard !resultIds.isEmpty else { return }
        var changed = false
        for resultId in resultIds {
            if pendingDeleteIds.remove(resultId) != nil {
                changed = true
            }
        }
        if changed {
            schedulePersistActiveWorkspace()
        }
    }

    func upsertLocal(_ items: [SyncedWorkspaceResult]) {
        guard !items.isEmpty else { return }
        for item in items {
            pendingDeleteIds.remove(item.id)
            itemsById[item.id] = item
        }
        schedulePersistActiveWorkspace()
    }

    func cachedPhotoURL(workspaceId: String, resultId: String) -> URL? {
        guard activeWorkspaceId == workspaceId else { return nil }
        let filename = "\(Self.safeFilename(resultId)).jpg"
        guard cachedPhotoFilenames.contains(filename) else { return nil }
        return photoDirectoryURL(workspaceId: workspaceId).appending(path: filename)
    }

    func photoTargetURL(workspaceId: String, resultId: String) -> (directory: URL, fileURL: URL, filename: String) {
        let dir = photoDirectoryURL(workspaceId: workspaceId)
        let filename = "\(Self.safeFilename(resultId)).jpg"
        return (dir, dir.appending(path: filename), filename)
    }

    func registerCachedPhotoFilename(workspaceId: String, filename: String) {
        guard activeWorkspaceId == workspaceId else { return }
        cachedPhotoFilenames.insert(filename)
    }

    func removeCachedPhoto(workspaceId: String, resultId: String) {
        let filename = "\(Self.safeFilename(resultId)).jpg"
        if activeWorkspaceId == workspaceId {
            cachedPhotoFilenames.remove(filename)
        }
        let url = photoDirectoryURL(workspaceId: workspaceId).appending(path: filename)
        Task.detached(priority: .utility) {
            try? FileManager.default.removeItem(at: url)
        }
    }

    /// Downsamples and writes a remote JPEG preview off the main actor, enforcing
    /// the bounded cache budget, and returns the downsampled bytes.
    nonisolated static func storePhotoPreviewOffMain(
        rawJPEGData: Data,
        directory: URL,
        fileURL: URL
    ) -> Data {
        let previewData = downsampledPreview(of: rawJPEGData) ?? rawJPEGData
        let fm = FileManager.default
        do {
            try fm.createDirectory(at: directory, withIntermediateDirectories: true)
            try previewData.write(to: fileURL, options: [.atomic, .completeFileProtection])
            enforcePhotoCacheBudgetOffMain(in: directory, fileManager: fm)
        } catch {
            // Best-effort disk cache; caller still receives decoded preview bytes.
        }
        return previewData
    }

    /// Projects a unified timeline combining local durable outbox captures with
    /// synced workspace history. Local pending/syncing/failed records take
    /// precedence over remote entries with the same server result ID.
    func projectedResults(
        merging outboxResults: [ScanResult],
        outboxRecords: [CloudCaptureRecord]
    ) -> [ScanResult] {
        var outboxByServerId: [String: ScanResult] = [:]
        var outboxStateByServerId: [String: CloudCaptureRecord.State] = [:]
        for record in outboxRecords {
            outboxStateByServerId[record.idempotencyKey] = record.state
        }
        for result in outboxResults {
            outboxByServerId[result.serverResultId] = result
        }

        var merged: [ScanResult] = []
        var consumedOutboxKeys: Set<String> = []
        let workspaceId = activeWorkspaceId

        for item in itemsById.values where item.deliveryState == "available" && !pendingDeleteIds.contains(item.id) {
            if let local = outboxByServerId[item.id] {
                consumedOutboxKeys.insert(item.id)
                let state = outboxStateByServerId[item.id]
                // Pending/syncing/failed local captures remain authoritative until uploaded.
                if state != .uploaded {
                    merged.append(local)
                } else {
                    var synced = local
                    synced.deliveryState = .sent
                    synced.remoteResultId = item.id
                    synced.sourceDeviceId = item.sourceDeviceId
                    if synced.kind == .photo {
                        if synced.photoURL == nil, let workspaceId {
                            synced.photoURL = cachedPhotoURL(workspaceId: workspaceId, resultId: item.id)
                        }
                        synced.isRemotePhoto = (item.photoReady ?? (item.photoObjectKey != nil))
                    }
                    merged.append(synced)
                }
            } else if let remote = scanResult(from: item, workspaceId: workspaceId) {
                merged.append(remote)
            }
        }

        // Include any local outbox captures not yet present in the remote cache
        // (e.g., offline captures, pending uploads, or retained items).
        for result in outboxResults where !consumedOutboxKeys.contains(result.serverResultId)
            && !pendingDeleteIds.contains(result.serverResultId) {
            merged.append(result)
        }

        return merged.sorted { $0.capturedAt > $1.capturedAt }
    }

    private func scanResult(from item: SyncedWorkspaceResult, workspaceId: String?) -> ScanResult? {
        guard let kind = ScanResult.Kind(rawValue: item.type) else { return nil }
        let uuid = Self.stableUUID(for: item.id)
        let capturedAt = Self.parseISO8601(item.createdAt) ?? .now
        let source: ScanResult.Source = switch kind {
        case .dictation: .dictation
        case .photo: item.batchId.hasPrefix("upload-batch-") ? .upload : .capture
        case .barcode, .text: .capture
        }
        let cachedURL = (kind == .photo && workspaceId != nil)
            ? cachedPhotoURL(workspaceId: workspaceId!, resultId: item.id)
            : nil
        let isRemotePhoto = kind == .photo && (item.photoReady ?? (item.photoObjectKey != nil))
        let displayValue = kind == .photo ? (item.value ?? "Photo") : (item.value ?? "")
        return ScanResult(
            id: uuid,
            kind: kind,
            source: source,
            value: displayValue,
            format: item.format ?? kind.rawValue,
            capturedAt: capturedAt,
            deliveryState: .sent,
            imageData: nil,
            photoURL: cachedURL,
            batchId: item.batchId,
            remoteResultId: item.id,
            sourceDeviceId: item.sourceDeviceId,
            isRemotePhoto: isRemotePhoto
        )
    }

    static func stableUUID(for serverResultId: String) -> UUID {
        if let parsed = UUID(uuidString: serverResultId) {
            return parsed
        }
        let digest = SHA256.hash(data: Data(serverResultId.utf8))
        var bytes = Array(digest.prefix(16))
        bytes[6] = (bytes[6] & 0x0F) | 0x50
        bytes[8] = (bytes[8] & 0x3F) | 0x80
        return UUID(uuid: (
            bytes[0], bytes[1], bytes[2], bytes[3],
            bytes[4], bytes[5], bytes[6], bytes[7],
            bytes[8], bytes[9], bytes[10], bytes[11],
            bytes[12], bytes[13], bytes[14], bytes[15]
        ))
    }

    private func historyFileURL(workspaceId: String) -> URL {
        historyRootURL.appending(path: "\(Self.safeFilename(workspaceId)).json")
    }

    private func photoDirectoryURL(workspaceId: String) -> URL {
        photoCacheRootURL.appending(path: Self.safeFilename(workspaceId), directoryHint: .isDirectory)
    }

    private func indexCachedPhotos(workspaceId: String) {
        let dir = photoDirectoryURL(workspaceId: workspaceId)
        guard let names = try? fileManager.contentsOfDirectory(atPath: dir.path) else {
            cachedPhotoFilenames = []
            return
        }
        cachedPhotoFilenames = Set(names)
    }

    private func load(workspaceId: String) {
        let url = historyFileURL(workspaceId: workspaceId)
        guard let data = try? Data(contentsOf: url),
              let file = try? JSONDecoder().decode(SnapshotFile.self, from: data),
              file.workspaceId == workspaceId
        else { return }
        lastSyncSeq = file.lastSyncSeq
        itemsById = file.itemsById
        pendingDeleteIds = file.pendingDeleteIds ?? []
    }

    private func schedulePersistActiveWorkspace() {
        guard let workspaceId = activeWorkspaceId else { return }
        let snapshot = SnapshotFile(
            workspaceId: workspaceId,
            lastSyncSeq: lastSyncSeq,
            itemsById: itemsById,
            pendingDeleteIds: pendingDeleteIds.isEmpty ? nil : pendingDeleteIds
        )
        let rootURL = historyRootURL
        let fileURL = historyFileURL(workspaceId: workspaceId)
        persistTask?.cancel()
        persistTask = Task.detached(priority: .utility) {
            try? await Task.sleep(for: Self.persistDebounce)
            guard !Task.isCancelled else { return }
            let fm = FileManager.default
            do {
                try fm.createDirectory(at: rootURL, withIntermediateDirectories: true)
                let data = try JSONEncoder().encode(snapshot)
                try data.write(to: fileURL, options: [.atomic, .completeFileProtection])
            } catch {
                // Best-effort cache write; server remains source of truth.
            }
        }
    }

    private nonisolated static func enforcePhotoCacheBudgetOffMain(in directory: URL, fileManager: FileManager) {
        guard let files = try? fileManager.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else { return }
        var entries: [(url: URL, size: Int64, modified: Date)] = []
        var totalSize: Int64 = 0
        for url in files {
            let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
            let size = Int64(values?.fileSize ?? 0)
            let modified = values?.contentModificationDate ?? .distantPast
            totalSize += size
            entries.append((url, size, modified))
        }
        guard totalSize > maxPhotoCacheBytes else { return }
        entries.sort { $0.modified < $1.modified }
        for entry in entries where totalSize > maxPhotoCacheBytes {
            try? fileManager.removeItem(at: entry.url)
            totalSize -= entry.size
        }
    }

    private nonisolated static func safeFilename(_ raw: String) -> String {
        let digest = SHA256.hash(data: Data(raw.utf8))
        return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    private static func parseISO8601(_ value: String) -> Date? {
        if let date = isoFormatterWithFractional.date(from: value) { return date }
        return isoFormatterBasic.date(from: value)
    }

    private static let isoFormatterWithFractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let isoFormatterBasic: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    private nonisolated static func downsampledPreview(of data: Data) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true,
                  kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceThumbnailMaxPixelSize: previewMaxPixelSize,
              ] as CFDictionary)
        else { return nil }
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.78] as CFDictionary)
        return CGImageDestinationFinalize(destination) ? output as Data : nil
    }
}
