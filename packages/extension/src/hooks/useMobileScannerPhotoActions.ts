import { useCallback, useEffect, useRef } from "react";
import type React from "react";
import type { Dispatch, SetStateAction } from "react";
import type { HydratedMobileScannerPhotoResult } from "../domain/mobile-scanner-results";
import type { SidepanelToastTone } from "../lib/sidepanel-toast";
import {
  PHOTO_DROP_MIME,
  blobToDataUrl,
  blobToFile,
  dataUrlToFile,
  dataUrlToPngBlob,
  insertPhotosIntoPage,
  installPhotoDropBridge,
  normalizeImageFilename,
  type MobilePhoto,
} from "../components/sidepanel/mobile-photo-helpers";
import {
  photoIdsFromBatchEntries,
  photosFromBatchEntries,
  resolvePhotoDragSelection,
} from "../domain/mobile-scanner-timeline";

// Cross-origin drag-and-drop from the sidepanel into Shopify/eBay relies on
// synchronous DataTransfer.setData(PHOTO_DROP_MIME, ...) during dragstart.
// Cache blob -> dataUrl lazily in WeakMaps so thumbnails stay on fast blob: URLs
// without blocking initial mount, while recent/selected photos are ready to drag.
const DRAG_WARMUP_PHOTO_LIMIT = 24;
const photoBlobDataUrlCache = new WeakMap<Blob, string>();
const photoBlobDataUrlInFlight = new WeakSet<Blob>();

function warmBlobDataUrl(blob: Blob | undefined) {
  if (!blob || photoBlobDataUrlCache.has(blob) || photoBlobDataUrlInFlight.has(blob)) return;
  photoBlobDataUrlInFlight.add(blob);
  void blobToDataUrl(blob)
    .then((dataUrl) => {
      if (dataUrl.startsWith("data:")) {
        photoBlobDataUrlCache.set(blob, dataUrl);
      }
    })
    .catch(() => undefined)
    .finally(() => {
      photoBlobDataUrlInFlight.delete(blob);
    });
}

function synchronousDragDataUrl(photo: MobilePhoto): string | undefined {
  if (photo.dataUrl?.startsWith("data:")) return photo.dataUrl;
  if (photo.blob) return photoBlobDataUrlCache.get(photo.blob);
  return undefined;
}

async function photoToClipboardPngBlob(photo: MobilePhoto) {
  if (photo.dataUrl) return dataUrlToPngBlob(photo.dataUrl);
  if (photo.blob) return dataUrlToPngBlob(await blobToDataUrl(photo.blob));
  throw new Error("Photo bytes unavailable");
}

function setPhotoDragImage(event: React.DragEvent, photo: MobilePhoto) {
  if (!photo.dataUrl) return;
  const image = new Image();
  image.src = photo.dataUrl;
  image.alt = photo.name;
  image.className = "pointer-events-none fixed -left-[9999px] top-0 h-28 w-28 rounded-lg object-cover";
  document.body.append(image);
  event.dataTransfer.setDragImage(image, 56, 56);
  window.setTimeout(() => image.remove(), 0);
}

export function useMobileScannerPhotoActions({
  photos = [],
  selectedPhotoIds,
  selectedPhotos,
  setSelectedPhotoIds,
  flashFeedback,
}: {
  photos?: MobilePhoto[];
  selectedPhotoIds: Set<string>;
  selectedPhotos: MobilePhoto[];
  setSelectedPhotoIds: Dispatch<SetStateAction<Set<string>>>;
  flashFeedback: (message: string, tone?: SidepanelToastTone) => void;
}) {
  useEffect(() => {
    const queue: Blob[] = [];
    const seen = new Set<Blob>();
    for (const photo of selectedPhotos) {
      if (photo.blob && !photo.dataUrl?.startsWith("data:") && !photoBlobDataUrlCache.has(photo.blob) && !seen.has(photo.blob)) {
        seen.add(photo.blob);
        queue.push(photo.blob);
      }
    }
    for (const photo of photos.slice(0, DRAG_WARMUP_PHOTO_LIMIT)) {
      if (photo.blob && !photo.dataUrl?.startsWith("data:") && !photoBlobDataUrlCache.has(photo.blob) && !seen.has(photo.blob)) {
        seen.add(photo.blob);
        queue.push(photo.blob);
      }
    }
    if (queue.length === 0) return;

    let cancelled = false;
    let index = 0;
    let handle: number | undefined;
    const schedule = (fn: () => void) => {
      if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
        handle = window.requestIdleCallback(fn, { timeout: 1000 });
      } else {
        handle = window.setTimeout(fn, 16);
      }
    };
    const cancel = () => {
      if (handle === undefined) return;
      if (typeof window !== "undefined" && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(handle);
      } else {
        window.clearTimeout(handle);
      }
    };
    const step = () => {
      if (cancelled || index >= queue.length) return;
      warmBlobDataUrl(queue[index++]);
      if (index < queue.length) schedule(step);
    };
    schedule(step);
    return () => {
      cancelled = true;
      cancel();
    };
  }, [photos, selectedPhotos]);

  const photosRef = useRef(photos);
  photosRef.current = photos;
  const selectedPhotosRef = useRef(selectedPhotos);
  selectedPhotosRef.current = selectedPhotos;

  const prepareActiveTabForPhotoDrop = useCallback(async () => {
    for (const photo of selectedPhotosRef.current) warmBlobDataUrl(photo.blob);
    for (const photo of photosRef.current.slice(0, DRAG_WARMUP_PHOTO_LIMIT)) warmBlobDataUrl(photo.blob);
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) return;
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: installPhotoDropBridge,
        args: [PHOTO_DROP_MIME],
      });
    } catch (_err) {
      // Native file drag can still work without the in-page bridge.
    }
  }, []);

  const copyPhoto = useCallback(
    async (photo: MobilePhoto) => {
      try {
        if ("ClipboardItem" in window && navigator.clipboard?.write) {
          const blob = await photoToClipboardPngBlob(photo);
          await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
          flashFeedback("Photo copied");
          return;
        }
        await navigator.clipboard.writeText(normalizeImageFilename(photo.name, photo.mimeType));
        flashFeedback("Photo name copied");
      } catch (err) {
        console.warn("[Volt Mobile Scanner] Photo clipboard copy failed", err);
        flashFeedback("Could not copy photo", "error");
      }
    },
    [flashFeedback],
  );

  const downloadPhoto = useCallback(
    (photo: MobilePhoto) => {
      if (typeof photo.downloadId === "number") {
        chrome.downloads.show(photo.downloadId);
        return;
      }
      const url = photo.dataUrl ?? (photo.blob ? URL.createObjectURL(photo.blob) : null);
      if (!url) {
        flashFeedback("Photo bytes unavailable", "warning");
        return;
      }
      const link = document.createElement("a");
      link.href = url;
      link.download = normalizeImageFilename(photo.name, photo.mimeType);
      link.click();
    },
    [flashFeedback],
  );

  const getTransferDataUrl = useCallback(async (photo: MobilePhoto) => {
    const syncUrl = synchronousDragDataUrl(photo);
    if (syncUrl) return syncUrl;
    if (photo.blob) {
      const dataUrl = await blobToDataUrl(photo.blob);
      if (dataUrl.startsWith("data:")) photoBlobDataUrlCache.set(photo.blob, dataUrl);
      return dataUrl;
    }
    return null;
  }, []);

  const sendPhotosToTab = useCallback(
    async (photosToSend: MobilePhoto[]) => {
      const transferable = (
        await Promise.all(
          photosToSend.map(async (photo) => {
            const dataUrl = await getTransferDataUrl(photo);
            return dataUrl
              ? { dataUrl, name: photo.name, mimeType: photo.mimeType }
              : null;
          }),
        )
      ).filter((photo): photo is { dataUrl: string; name: string; mimeType: string } => Boolean(photo));

      if (transferable.length === 0) {
        flashFeedback("Photo bytes unavailable", "warning");
        return;
      }

      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id) {
          flashFeedback("No active tab", "warning");
          return;
        }
        const [result] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: insertPhotosIntoPage,
          args: [transferable],
        });
        const payload = result?.result as { inserted?: boolean; reason?: string } | undefined;
        if (!payload?.inserted) {
          flashFeedback(
            payload?.reason === "no_file_input" ? "No upload field on this page" : "Could not insert photos",
            "warning",
          );
          return;
        }
        flashFeedback(transferable.length === 1 ? "Photo inserted" : `${transferable.length} photos inserted`);
      } catch (_err) {
        flashFeedback("Tab access denied", "error");
      }
    },
    [flashFeedback, getTransferDataUrl],
  );

  const writePhotoDragData = useCallback(
    (event: React.DragEvent, sourcePhotos: MobilePhoto[]) => {
      const bridgePayload = sourcePhotos
        .map((item) => {
          const dataUrl = synchronousDragDataUrl(item);
          if (!dataUrl) {
            warmBlobDataUrl(item.blob);
            return null;
          }
          return {
            dataUrl,
            name: item.name,
            mimeType: item.mimeType,
          };
        })
        .filter((item): item is { dataUrl: string; name: string; mimeType: string } => Boolean(item));
      const files = sourcePhotos
        .map((item) => {
          if (item.blob) return blobToFile(item.blob, item.name, item.mimeType);
          if (item.dataUrl?.startsWith("data:")) return dataUrlToFile(item.dataUrl, item.name, item.mimeType);
          return null;
        })
        .filter((file): file is File => Boolean(file));

      if (bridgePayload.length === 0 && files.length === 0) {
        event.preventDefault();
        flashFeedback("Photo bytes unavailable", "warning");
        return;
      }

      event.dataTransfer.effectAllowed = "copy";
      setPhotoDragImage(event, sourcePhotos[0]);
      files.forEach((file) => {
        try {
          event.dataTransfer.items.add(file);
        } catch (_err) {}
      });
      if (bridgePayload.length > 0) {
        event.dataTransfer.setData(PHOTO_DROP_MIME, JSON.stringify(bridgePayload));
        event.dataTransfer.setData("text/uri-list", bridgePayload.map((item) => item.dataUrl).join("\n"));
        event.dataTransfer.setData(
          "text/html",
          bridgePayload.map((item) => `<img src="${item.dataUrl}" alt="${item.name}">`).join(""),
        );
      }
    },
    [flashFeedback],
  );

  const dragPhotos = useCallback(
    (event: React.DragEvent, photo: MobilePhoto) => {
      void prepareActiveTabForPhotoDrop();
      const selection = resolvePhotoDragSelection({
        photo,
        selectedPhotoIds,
        selectedPhotos,
      });
      if (selection.selectedPhotoIds !== selectedPhotoIds) {
        setSelectedPhotoIds(selection.selectedPhotoIds);
      }
      writePhotoDragData(event, selection.sourcePhotos);
    },
    [prepareActiveTabForPhotoDrop, selectedPhotoIds, selectedPhotos, setSelectedPhotoIds, writePhotoDragData],
  );

  const dragPhotoBatch = useCallback(
    (event: React.DragEvent, entries: HydratedMobileScannerPhotoResult[]) => {
      void prepareActiveTabForPhotoDrop();
      setSelectedPhotoIds(new Set(photoIdsFromBatchEntries(entries)));
      writePhotoDragData(event, photosFromBatchEntries(entries));
    },
    [prepareActiveTabForPhotoDrop, setSelectedPhotoIds, writePhotoDragData],
  );

  return {
    prepareActiveTabForPhotoDrop,
    copyPhoto,
    downloadPhoto,
    sendPhotosToTab,
    dragPhotos,
    dragPhotoBatch,
  };
}
