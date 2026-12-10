import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Local persistent cache of synced cloud workspace scan results and on-demand
/// remote photo previews.
///
/// Stored separately from `DurableCaptureOutbox` so switching accounts or
/// signing out wipes synced cloud history cleanly without touching pending
/// local captures awaiting an account-switch decision.
@MainActor
final class WorkspaceHistoryCache {
    private struct SnapshotFile: Codable {
        var workspaceId: String
        var lastSyncSeq: Int?
        var itemsById: [String: SyncedWorkspaceResult]
    }

    private let fileManager: FileManager
    private let historyRootURL: URL
    private let photoCacheRootURL: URL
    private(set) var activeWorkspaceId: String?
    private(set) var lastSyncSeq: Int?
    private(set) var itemsById: [String: SyncedWorkspaceResult] = [:]

    /// Bounded on-disk remote photo cache (~80 MB).
    static let maxPhotoCacheBytes: Int64 = 80 * 1024 * 1024
    static let previewMaxPixelSize = 1280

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
        activeWorkspaceId = workspaceId
        lastSyncSeq = nil
        itemsById = [:]
        guard let workspaceId else { return }
        load(workspaceId: workspaceId)
    }

    /// Wipes in-memory and on-disk synced history + remote photo previews for the
    /// active workspace (or all workspaces on sign-out). Never touches the outbox.
    func clearAll() {
        activeWorkspaceId = nil
        lastSyncSeq = nil
        itemsById = [:]
        try? fileManager.removeItem(at: historyRootURL)
        try? fileManager.removeItem(at: photoCacheRootURL)
    }

    func advanceSyncSeqIfSequential(to nextSeq: Int) {
        guard let current = lastSyncSeq else { return }
        if nextSeq == current + 1 {
            lastSyncSeq = nextSeq
            persistActiveWorkspace()
        }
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
        }
        if reset {
            itemsById = [:]
        }
        var deletedIds: Set<String> = []
        for item in results {
            if item.deliveryState == "deleted" {
                itemsById.removeValue(forKey: item.id)
                deletedIds.insert(item.id)
                removeCachedPhoto(workspaceId: workspaceId, resultId: item.id)
            } else {
                itemsById[item.id] = item
            }
        }
        lastSyncSeq = max(lastSyncSeq ?? 0, seq)
        persistActiveWorkspace()
        return deletedIds
    }

    @discardableResult
    func removeLocal(resultIds: [String]) -> [SyncedWorkspaceResult] {
        var removed: [SyncedWorkspaceResult] = []
        for resultId in resultIds {
            if let existing = itemsById.removeValue(forKey: resultId) {
                removed.append(existing)
            }
        }
        if !removed.isEmpty {
            persistActiveWorkspace()
        }
        return removed
    }

    func upsertLocal(_ items: [SyncedWorkspaceResult]) {
        guard !items.isEmpty else { return }
        for item in items {
            itemsById[item.id] = item
        }
        persistActiveWorkspace()
    }

    func cachedPhotoURL(workspaceId: String, resultId: String) -> URL? {
        let url = photoFileURL(workspaceId: workspaceId, resultId: resultId)
        return fileManager.fileExists(atPath: url.path) ? url : nil
    }

    @discardableResult
    func storeCachedPhoto(workspaceId: String, resultId: String, rawJPEGData: Data) -> URL? {
        let dir = photoDirectoryURL(workspaceId: workspaceId)
        do {
            try fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
            let bytes = Self.downsampledPreview(of: rawJPEGData) ?? rawJPEGData
            let url = photoFileURL(workspaceId: workspaceId, resultId: resultId)
            try bytes.write(to: url, options: [.atomic, .completeFileProtection])
            enforcePhotoCacheBudget(in: dir)
            return url
        } catch {
            return nil
        }
    }

    func removeCachedPhoto(workspaceId: String, resultId: String) {
        try? fileManager.removeItem(at: photoFileURL(workspaceId: workspaceId, resultId: resultId))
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

        for item in itemsById.values where item.deliveryState == "available" {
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
        for result in outboxResults where !consumedOutboxKeys.contains(result.serverResultId) {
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

    private func photoFileURL(workspaceId: String, resultId: String) -> URL {
        photoDirectoryURL(workspaceId: workspaceId).appending(path: "\(Self.safeFilename(resultId)).jpg")
    }

    private func load(workspaceId: String) {
        let url = historyFileURL(workspaceId: workspaceId)
        guard let data = try? Data(contentsOf: url),
              let file = try? JSONDecoder().decode(SnapshotFile.self, from: data),
              file.workspaceId == workspaceId
        else { return }
        lastSyncSeq = file.lastSyncSeq
        itemsById = file.itemsById
    }

    private func persistActiveWorkspace() {
        guard let workspaceId = activeWorkspaceId else { return }
        do {
            try fileManager.createDirectory(at: historyRootURL, withIntermediateDirectories: true)
            let snapshot = SnapshotFile(
                workspaceId: workspaceId,
                lastSyncSeq: lastSyncSeq,
                itemsById: itemsById
            )
            let data = try JSONEncoder().encode(snapshot)
            try data.write(to: historyFileURL(workspaceId: workspaceId), options: [.atomic, .completeFileProtection])
        } catch {
            // Best-effort cache write; server remains source of truth.
        }
    }

    private func enforcePhotoCacheBudget(in directory: URL) {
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
        guard totalSize > Self.maxPhotoCacheBytes else { return }
        entries.sort { $0.modified < $1.modified }
        for entry in entries where totalSize > Self.maxPhotoCacheBytes {
            try? fileManager.removeItem(at: entry.url)
            totalSize -= entry.size
        }
    }

    private static func safeFilename(_ raw: String) -> String {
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

    private static func downsampledPreview(of data: Data) -> Data? {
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
