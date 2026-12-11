import assert from "node:assert/strict";
import test from "node:test";

import {
  buildMobilePhotoDownloadFilename,
  normalizeImageFilename,
  normalizeImageMimeType,
  normalizeMobilePhoto,
} from "./mobile-photo.ts";

test("normalizeImageMimeType accepts supported browser image types", () => {
  assert.equal(normalizeImageMimeType(" image/jpg "), "image/jpeg");
  assert.equal(normalizeImageMimeType("image/webp"), "image/webp");
  assert.equal(normalizeImageMimeType("application/octet-stream"), "image/jpeg");
});

test("normalizeImageFilename keeps the filename extension aligned with the mime type", () => {
  assert.equal(normalizeImageFilename("Shelf Photo.PNG", "image/jpeg"), "Shelf-Photo.jpg");
  assert.equal(normalizeImageFilename("scan", "image/heic"), "scan.heic");
});

test("normalizeMobilePhoto validates and completes captured photo metadata", () => {
  const photo = normalizeMobilePhoto({
    id: "photo-1",
    name: "raw name.webp",
    mimeType: "image/png",
    dataUrl: "data:image/png;base64,abc",
    size: "123",
    width: 640.8,
    height: 480.2,
    sessionId: "session-1",
  });

  assert.equal(photo?.kind, "photo");
  assert.equal(photo?.name, "raw-name.png");
  assert.equal(photo?.mimeType, "image/png");
  assert.equal(photo?.size, 123);
  assert.equal(photo?.width, 640);
  assert.equal(photo?.height, 480);
  assert.ok(photo?.capturedAt);
});

test("normalizeMobilePhoto accepts Blob-backed cloud photos without a base64 dataUrl", () => {
  const blob = new Blob(["fake-jpeg-bytes"], { type: "image/jpeg" });
  const photo = normalizeMobilePhoto({
    id: "cloud-photo-1",
    kind: "photo",
    photoBatchId: "batch-1",
    name: "cloud-photo-1.jpg",
    mimeType: "image/jpeg",
    size: blob.size,
    capturedAt: "2026-12-11T15:25:00.000Z",
    blob,
  });

  assert.equal(photo?.id, "cloud-photo-1");
  assert.equal(photo?.kind, "photo");
  assert.equal(photo?.photoBatchId, "batch-1");
  assert.equal(photo?.mimeType, "image/jpeg");
  assert.equal(photo?.dataUrl, undefined);
  assert.equal(photo?.blob, blob);
  assert.equal(photo?.size, blob.size);
});

test("normalizeMobilePhoto rejects photos with neither a data:image URL nor a Blob", () => {
  assert.equal(
    normalizeMobilePhoto({
      id: "bad-photo",
      mimeType: "image/jpeg",
    }),
    null,
  );
  assert.equal(
    normalizeMobilePhoto({
      id: "bad-scheme",
      mimeType: "image/jpeg",
      dataUrl: "https://example.com/photo.jpg",
    }),
    null,
  );
});

test("buildMobilePhotoDownloadFilename avoids disposable session and batch folders", () => {
  assert.equal(
    buildMobilePhotoDownloadFilename({
      id: "photo-1",
      name: "front label",
      mimeType: "image/webp",
      photoBatchId: "batch/456",
      sessionId: "abc/123",
    }),
    "Clover Photos/photo-1-front-label.webp"
  );
});
