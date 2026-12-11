import Foundation

struct BootstrapMobileDeviceRequest: Codable, Sendable {
    let installationId: String
    let label: String
    let existingDeviceId: String?
}

struct BootstrapMobileDeviceResponse: Codable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let workspaceId: String
    let clerkUserId: String
}

struct AtomicCursorDeliveryInput: Codable, Sendable {
    let deliveryId: String
    let resultId: String
    let targetDeviceId: String
    let kind: String
    let text: String
    let format: String?
    let clientCreatedAt: Double
}

struct PutCloudBatchRequest: Codable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let batchId: String
    let clientCreatedAt: Double
    let results: [CloudResultInput]
    let autoReady: Bool?
    let cursorDelivery: AtomicCursorDeliveryInput?

    init(
        deviceId: String,
        deviceSecret: String,
        batchId: String,
        clientCreatedAt: Double,
        results: [CloudResultInput],
        autoReady: Bool? = nil,
        cursorDelivery: AtomicCursorDeliveryInput? = nil
    ) {
        self.deviceId = deviceId
        self.deviceSecret = deviceSecret
        self.batchId = batchId
        self.clientCreatedAt = clientCreatedAt
        self.results = results
        self.autoReady = autoReady
        self.cursorDelivery = cursorDelivery
    }
}

struct CloudResultInput: Codable, Sendable {
    let resultId: String
    let kind: String
    let text: String?
    let format: String?
    let contentType: String?
    let byteCount: Int
    let checksum: String?
    let clientCreatedAt: Double
}

struct PutCloudBatchResponse: Codable, Sendable {
    let batchId: String
    let idempotent: Bool
    let status: String
    let syncSeq: Int?
    let cursorDelivery: QueueCursorDeliveryResponse?
}

struct CreatePhotoUploadURLRequest: Codable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let batchId: String
    let resultId: String
    let contentType: String
    let byteCount: Int
}

struct PresignedPhotoUpload: Codable, Sendable {
    let url: URL
    let headers: [String: String]
}

/// One recognizer region as it was shown in OCR review. Boxes use Vision's normalized,
/// bottom-left-origin coordinates so a flagged capture can be replayed against its photo.
struct OcrFlagRegionPayload: Codable, Sendable {
    let text: String
    let confidence: Double
    let isDeviceIdentifier: Bool
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct CreateOcrFlagRequest: Codable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let flagId: String
    let byteCount: Int
    let selectedRawText: String
    let selectedCleanedText: String?
    let regions: [OcrFlagRegionPayload]
    let rawRegionTexts: [String]
    let appVersion: String?
    let appBuild: String?
    /// What the user typed over the OCR value before flagging: the expected answer for this capture.
    let note: String?
}

struct CreateOcrFlagResponse: Codable, Sendable {
    let flagId: String
    let upload: PresignedPhotoUpload
}

struct FinalizeOcrFlagRequest: Codable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let flagId: String
}

/// The OCR review state a TestFlight tester flags: the captured photo plus what the recognizer read.
struct OcrFlagCapture: Sendable {
    let photoJPEG: Data
    let selectedRawText: String
    let selectedCleanedText: String?
    let regions: [OcrFlagRegionPayload]
    let rawRegionTexts: [String]
    let correctedText: String?
}

struct MarkCloudBatchReadyRequest: Codable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let batchId: String
}

struct ListCloudComputersRequest: Codable, Sendable {
    let deviceId: String
    let deviceSecret: String
}

struct SetCursorTargetRequest: Encodable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let cursorTargetDeviceId: String?

    private enum CodingKeys: String, CodingKey {
        case deviceId
        case deviceSecret
        case cursorTargetDeviceId
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(deviceId, forKey: .deviceId)
        try container.encode(deviceSecret, forKey: .deviceSecret)
        if let cursorTargetDeviceId {
            try container.encode(cursorTargetDeviceId, forKey: .cursorTargetDeviceId)
        } else {
            try container.encodeNil(forKey: .cursorTargetDeviceId)
        }
    }
}

struct SetCursorTargetResponse: Codable, Sendable {
    let cursorTargetDeviceId: String?
}

struct QueueCursorDeliveryRequest: Codable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let deliveryId: String
    let resultId: String
    let targetDeviceId: String
    let kind: String
    let text: String
    let format: String?
    let clientCreatedAt: Double
}

struct QueueCursorDeliveryResponse: Codable, Sendable {
    let deliveryId: String
    let idempotent: Bool
    let state: String
}

struct CursorDeliveryStatusRequest: Codable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let deliveryIds: [String]
}

struct CursorDeliveryStatus: Codable, Sendable {
    let deliveryId: String
    let state: String
    let errorCode: String?
    let deliveredAt: Double?

    var isTerminal: Bool { state == "delivered" || state == "failed" }
}

struct CursorDeliveryStatusResponse: Codable, Sendable {
    let statuses: [CursorDeliveryStatus]
}

struct WorkspaceSyncHeadResponse: Decodable, Equatable, Sendable {
    let workspaceId: String
    let seq: Int
    let minAvailableSeq: Int
}

struct MobileWorkspaceSyncRequest: Encodable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let sinceSeq: Int?
    let cursor: String?
    let limit: Int?

    private enum CodingKeys: String, CodingKey {
        case deviceId
        case deviceSecret
        case sinceSeq
        case cursor
        case limit
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(deviceId, forKey: .deviceId)
        try container.encode(deviceSecret, forKey: .deviceSecret)
        if let sinceSeq {
            try container.encode(sinceSeq, forKey: .sinceSeq)
        } else {
            try container.encodeNil(forKey: .sinceSeq)
        }
        if let cursor {
            try container.encode(cursor, forKey: .cursor)
        }
        if let limit {
            try container.encode(limit, forKey: .limit)
        }
    }
}

struct SyncedWorkspaceResult: Codable, Equatable, Sendable {
    let id: String
    let batchId: String
    let sourceDeviceId: String
    let type: String
    let deliveryState: String
    let value: String?
    let format: String?
    let photoObjectKey: String?
    let photoReady: Bool?
    let contentType: String?
    let byteCount: Int
    let createdAt: String
    let syncSeq: Int
}

struct MobileWorkspaceSyncResponse: Decodable, Sendable {
    let workspaceId: String
    let seq: Int
    let minAvailableSeq: Int
    let revision: Double
    let unchanged: Bool
    let resetRequired: Bool
    let results: [SyncedWorkspaceResult]
    let resultsCursor: String?
    let isDone: Bool
}

struct MobileResultMutationRequest: Encodable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let resultIds: [String]
}

struct MobileResultMutationResponse: Decodable, Sendable {
    let deletedCount: Int?
    let restoredCount: Int?
    let syncSeq: Int?
}

struct PhotoDownloadItemRef: Codable, Hashable, Sendable {
    let batchId: String
    let resultId: String
}

struct BatchPhotoDownloadURLsRequest: Encodable, Sendable {
    let deviceId: String
    let deviceSecret: String
    let items: [PhotoDownloadItemRef]
}

struct BatchPhotoDownloadURLItem: Decodable, Sendable {
    let batchId: String
    let resultId: String
    let url: URL?
    let headers: [String: String]?
    let error: String?
}

struct BatchPhotoDownloadURLsResponse: Decodable, Sendable {
    let items: [BatchPhotoDownloadURLItem]
}
