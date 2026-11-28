@preconcurrency import AVFoundation
import PhotosUI
import SwiftUI
import UIKit

struct ClipWorkspaceTargetPickerSheet: View {
    @Bindable var store: ClipScannerStore
    let onManageConnection: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    targetButton(
                        title: "This iPhone",
                        subtitle: "Save to the workspace without typing into a computer.",
                        deviceId: nil
                    )
                }
                Section {
                    Button {
                        onManageConnection()
                        dismiss()
                    } label: {
                        Label("Workspace connection", systemImage: "qrcode.viewfinder")
                    }
                } footer: {
                    Text("Manage this guest connection or scan a QR code for another workspace.")
                }
                Section("Workspace Computers") {
                    if store.isLoadingWorkspaceComputers && store.workspaceComputers.isEmpty {
                        HStack(spacing: 12) {
                            ProgressView()
                            Text("Loading computers…")
                                .foregroundStyle(.secondary)
                        }
                    } else if store.availableWorkspaceComputers.isEmpty {
                        ContentUnavailableView(
                            "No Computers Online",
                            systemImage: "desktopcomputer",
                            description: Text("Open the signed-in Clover extension on a computer to make it available.")
                        )
                    } else {
                        ForEach(store.availableWorkspaceComputers) { computer in
                            targetButton(
                                title: computer.label,
                                subtitle: "Online · Ready for text and barcode captures",
                                deviceId: computer.deviceId
                            )
                        }
                    }
                }

                if !store.unavailableWorkspaceComputers.isEmpty {
                    Section("Offline") {
                        ForEach(store.unavailableWorkspaceComputers) { computer in
                            Label(computer.label, systemImage: "desktopcomputer")
                                .foregroundStyle(.secondary)
                                .accessibilityLabel("\(computer.label), offline")
                        }
                    }
                }

                if let error = store.workspaceComputerError {
                    Section {
                        Text(error)
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("Type to Computer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .refreshable {
                await store.refreshWorkspaceComputers()
            }
            .task {
                await store.refreshWorkspaceComputers()
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func targetButton(title: String, subtitle: String, deviceId: String?) -> some View {
        Button {
            store.selectWorkspaceComputer(deviceId: deviceId)
            dismiss()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: deviceId == nil ? "iphone" : "desktopcomputer")
                    .foregroundStyle(.green)
                    .frame(width: 28)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .foregroundStyle(.primary)
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if store.selectedWorkspaceComputerId == deviceId {
                    Image(systemName: "checkmark")
                        .font(.headline)
                        .foregroundStyle(.green)
                }
            }
        }
    }
}
