import SwiftUI

extension ScanResult {
    var galleryPhoto: GalleryPhoto {
        makeGalleryPhoto(remoteLoader: nil)
    }

    func makeGalleryPhoto(remoteLoader: (@Sendable () async -> UIImage?)?) -> GalleryPhoto {
        let result = self
        let status: HistoryCaptureStatus = switch deliveryState {
        case .sent: .sent
        case .sending: .sending
        case .failed: .failed
        case .saved: .unsent
        }
        return GalleryPhoto(
            id: id,
            capturedAt: capturedAt,
            status: status,
            isStored: hasPhoto,
            image: {
                result.loadPhotoData().flatMap(UIImage.init(data:))
            },
            loadRemoteImage: remoteLoader
        )
    }
}

/// A contiguous photo run in a history session, shown with the shared strip and viewer.
struct CaptureHistoryPhotoBatch: View {
    @Environment(ScannerStore.self) private var store
    let batch: PhotoBatch
    let onResend: (ScanResult) -> Void
    let onDelete: (ScanResult) -> Void

    var body: some View {
        HistoryPhotoStrip(
            title: batch.title,
            photos: batch.results.map(galleryPhoto(for:)),
            onSend: { photo in result(for: photo).map(onResend) },
            onDelete: { photo in result(for: photo).map(onDelete) },
            onDeleteAll: { batch.results.forEach(onDelete) }
        )
    }

    private func galleryPhoto(for result: ScanResult) -> GalleryPhoto {
        guard result.isRemotePhoto, let batchId = result.batchId else {
            return result.galleryPhoto
        }
        let serverResultId = result.serverResultId
        let workspace = store.cloudWorkspace
        return result.makeGalleryPhoto {
            await workspace.loadRemotePhoto(batchId: batchId, resultId: serverResultId)
        }
    }

    private func result(for photo: GalleryPhoto) -> ScanResult? {
        batch.results.first { $0.id == photo.id }
    }
}

/// A `ScanResult` in history, rendered with the shared `HistoryCaptureRow`.
struct CapturedResultRow: View {
    @Environment(ScannerStore.self) private var store
    let result: ScanResult
    let canResend: Bool
    let onResend: () -> Void
    var onDelete: (() -> Void)?

    var body: some View {
        HistoryCaptureRow(
            classification: classification,
            copyText: result.value,
            capturedAt: result.capturedAt,
            status: status,
            statusDescription: result.deliveryState.label,
            sendTitle: sendTitle,
            canSend: canResend,
            onSend: onResend,
            onDelete: onDelete
        ) {
            if result.kind == .photo, result.hasPhoto {
                GalleryPhotoImage(photo: resolvedGalleryPhoto, maxPixelSize: 120)
                    .frame(width: 40, height: 40)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            } else {
                HistoryCaptureIcon(symbol: classification.symbol, color: iconColor)
            }
        }
    }

    private var resolvedGalleryPhoto: GalleryPhoto {
        guard result.isRemotePhoto, let batchId = result.batchId else {
            return result.galleryPhoto
        }
        let serverResultId = result.serverResultId
        let workspace = store.cloudWorkspace
        return result.makeGalleryPhoto {
            await workspace.loadRemotePhoto(batchId: batchId, resultId: serverResultId)
        }
    }

    private var classification: HistoryCaptureClassification {
        let kind: HistoryCaptureClassification.Kind = switch result.kind {
        case .text: .text
        case .barcode: .barcode
        case .photo: .photo
        case .dictation: .dictation
        }
        let value = result.kind == .photo && !result.hasPhoto ? "Photo preview unavailable" : result.value
        return HistoryCaptureClassification(kind: kind, value: value, format: result.format)
    }

    private var status: HistoryCaptureStatus {
        switch result.deliveryState {
        case .sent: .sent
        case .sending: .sending
        case .failed: .failed
        case .saved: .unsent
        }
    }

    private var sendTitle: String {
        switch result.kind {
        case .barcode, .text:
            result.deliveryState == .failed ? "Retry sending" : "Send to computer"
        case .photo, .dictation:
            "Resend"
        }
    }

    private var iconColor: Color {
        switch result.kind {
        case .barcode, .text: .green
        case .photo: .purple
        case .dictation: .orange
        }
    }
}
