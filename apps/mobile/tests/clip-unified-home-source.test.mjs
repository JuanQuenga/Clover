import assert from "node:assert/strict";
import test from "node:test";
import { readClipView, readClipViewSources } from "./clip-view-sources.mjs";

const source = readClipViewSources();
const section = (start, end) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, "Missing source boundary: " + start);
  return source.slice(from, to);
};
const home = section("struct ClipCaptureView:", "struct ClipCaptureLaunchCard:");
const history = section("struct ClipUnifiedHistoryView:", "private extension Array");

test("Clip home orders header chip, library import, then first-run card or session history", () => {
  const landmarks = ["ScannerHomeHeader(chip: targetChip)", "ClipPhotoLibraryUploadSection(", "ClipCaptureLaunchCard(", "ClipUnifiedHistoryView("];
  const positions = landmarks.map((landmark) => home.indexOf(landmark));
  assert.ok(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1])));
  assert.doesNotMatch(source, /TabView\(|\.tabItem|ClipPhotoBatchesSection|private var photoBatches/);
  assert.match(home, /if store\.captures\.isEmpty && store\.photos\.isEmpty \{[\s\S]*ClipCaptureLaunchCard\(action: startCapture\)[\s\S]*\} else \{[\s\S]*ClipUnifiedHistoryView\(/);
  assert.doesNotMatch(home, /ClipWorkspaceTargetCard\(|ClipChromeSectionHeader\(/);
  assert.match(home, /ScannerHomeControls\([\s\S]*onScan: startCapture,[\s\S]*photoSelection: \$photoSelection,[\s\S]*onSettings:[\s\S]*isPhotoPickerEnabled: store\.isConnected/);
  assert.match(home, /ScannerHomeControls\.reservedSpace/);
  assert.match(home, /\.overlay\(alignment: \.bottom\)[\s\S]*GeometryReader \{ proxy in[\s\S]*\.offset\(y: proxy\.safeAreaInsets\.bottom\)/);
});

test("Clip starts offline and resumes the selected session", () => {
  const launch = section("    private func startCapture()", "    private var targetChip:");
  assert.doesNotMatch(launch, /guard|isConnected|onScanQRCode/);
  assert.match(launch, /clearOcrReview\(\)[\s\S]*activeCaptureMode = \.ocr[\s\S]*beginCaptureSession\(\)[\s\S]*isCaptureSessionPresented = true/);
  assert.match(home, /onChange\(of: requestedSessionBatchId\)[\s\S]*resumeCaptureSession\(batchId: batchId\)[\s\S]*requestedSessionBatchId = nil/);
  assert.match(home, /store\.endCaptureSession\(id: captureSessionBatchId\)/);
  assert.match(home, /ClipCaptureSessionView\([\s\S]*activeMode: \$store\.activeCaptureMode/);
  assert.match(source, /isCaptureEnabled: !isCapturingPhoto && !isRecognizingText && !store\.isDictationBusy/);
  assert.match(source, /isModeSelectionEnabled: !store\.isDictating && !store\.isDictationBusy/);
  assert.doesNotMatch(source, /isCaptureEnabled: isConnected|isModeSelectionEnabled: isConnected/);
});

test("Clip history shows photos in the shared strip with viewer, resend and delete", () => {
  assert.match(history, /HistoryPhotoStrip\(/);
  assert.match(history, /store\.removeSession\(batchId: id\)/);
  assert.match(history, /onSend: \{ store\.resendPhoto\(id: \$0\.id\) \}/);
  assert.match(history, /onDelete: \{ store\.removePhoto\(id: \$0\.id\) \}/);
  assert.match(history, /onDeleteAll: \{ store\.removePhotos\(batchId: id\) \}/);
  assert.doesNotMatch(source, /ClipPhotoBatchCard|ClipPhotoPreviewSheet|ClipPhotoBatchGallery/);
});

test("Clip connection choices retain guest QR pairing and expose save-only destination", () => {
  assert.match(home, /\} else if store\.isConnected \{[\s\S]*store\.typingTargetLabel/);
  assert.match(home, /selectedWorkspaceComputerId == nil \{\s*\(store\.typingTargetLabel, "iphone", \.ready/);
  assert.match(home, /selectedWorkspaceComputer == nil \{\s*\(store\.typingTargetLabel, "desktopcomputer", \.warning/);
  assert.match(home, /HomeTargetChip\([\s\S]*action: showConnections/);
  assert.match(source, /title: "This iPhone",[\s\S]*deviceId: nil/);
  assert.match(source, /Section\("Workspace Computers"\)/);
  assert.match(source, /Section\("Offline"\)/);
  assert.match(source, /Label\("Workspace connection", systemImage: "qrcode.viewfinder"\)/);
  assert.match(source, /Label\("Scan QR", systemImage: "qrcode.viewfinder"\)/);
  assert.match(home, /onDismiss: \{[\s\S]*if opensConnectionAfterTargetPicker[\s\S]*onScanQRCode\(\)/);
  const settings = readClipView("ClipCaptureHomeView.swift").split("struct ClipSettingsSheet:")[1].split("struct ClipChromeSectionHeader:")[0];
  assert.match(settings, /Guest workspace session/);
  assert.match(settings, /UIApplication\.openSettingsURLString/);
  assert.doesNotMatch(settings, /Clerk|SignIn|SettingsView\(/);
});

test("Clip pairing choices offer QR and validated manual links with retry and progress retained", () => {
  const choices = section("struct ClipConnectChoicesView:", "struct ClipConnectionProgressView:");
  assert.match(choices, /List \{[\s\S]*Section\("Guest workspace"\)/);
  assert.match(choices, /TextField\("Paste workspace pairing URL", text: \$pairingURL\)/);
  assert.match(choices, /store\.pairFromScannedValue\(value\)/);
  assert.match(choices, /\.disabled\(pairingURL\.trimmingCharacters\(in: \.whitespacesAndNewlines\)\.isEmpty\)/);
  assert.match(choices, /manualPairingError = "Use a Clover workspace pairing URL/);
  assert.match(choices, /store\.isConnected \? "Type to Computer" : "Connect Workspace"/);
  assert.match(source, /ClipConnectionProgressView\(/);
  assert.match(source, /ClipPairingFailureView\(store: store, onScanQRCode: onScanQRCode\)/);
});
