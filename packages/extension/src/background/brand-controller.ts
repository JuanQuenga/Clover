import {
  EXTENSION_BRAND_STORAGE_KEY,
  getExtensionAssetUrl,
  resolveExtensionBrand,
  type ResolvedExtensionBrand,
} from "../domain/extension-brand";
import type { LogFn } from "./runtime-action-registry";

type BrandControllerOptions = {
  chromeApi: typeof chrome;
  log?: LogFn;
  renderCustomIcon?: (
    dataUrl: string,
  ) => Promise<Record<16 | 32 | 48 | 128, ImageData> | null>;
};

const TOOLBAR_ICON_SIZES = [16, 32, 48, 128] as const;

async function renderDataUrlToActionImageData(
  dataUrl: string,
): Promise<Record<16 | 32 | 48 | 128, ImageData> | null> {
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") {
    return null;
  }
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const result = {} as Record<16 | 32 | 48 | 128, ImageData>;
    for (const size of TOOLBAR_ICON_SIZES) {
      const canvas = new OffscreenCanvas(size, size);
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(bitmap, 0, 0, size, size);
      result[size] = ctx.getImageData(0, 0, size, size);
    }
    return result;
  } finally {
    bitmap.close();
  }
}

export function createExtensionBrandController({
  chromeApi,
  log = () => undefined,
  renderCustomIcon = renderDataUrlToActionImageData,
}: BrandControllerOptions) {
  const resolveUrl = (assetPath: string) =>
    getExtensionAssetUrl(assetPath, chromeApi.runtime);

  let currentBrand: ResolvedExtensionBrand = resolveExtensionBrand(
    undefined,
    resolveUrl,
  );
  let applySeq = 0;

  async function applyBrand(raw: unknown): Promise<ResolvedExtensionBrand> {
    const seq = ++applySeq;
    const brand = resolveExtensionBrand(raw, resolveUrl);
    currentBrand = brand;

    let customImageData: Record<16 | 32 | 48 | 128, ImageData> | null = null;
    if (brand.iconPreset === "custom" && brand.customIconDataUrl) {
      try {
        customImageData = await renderCustomIcon(brand.customIconDataUrl);
      } catch (error) {
        log("Failed to decode custom extension icon", error);
      }
      if (seq !== applySeq) return currentBrand;
    }

    try {
      await chromeApi.action?.setTitle?.({ title: brand.name });
    } catch (error) {
      log("Failed to set extension action title", error);
    }
    if (seq !== applySeq) return currentBrand;

    try {
      if (customImageData) {
        await chromeApi.action?.setIcon?.({ imageData: customImageData });
      } else if (brand.iconPaths) {
        await chromeApi.action?.setIcon?.({ path: brand.iconPaths });
      }
    } catch (error) {
      log("Failed to set extension action icon", error);
    }

    return currentBrand;
  }

  async function sync(): Promise<ResolvedExtensionBrand> {
    try {
      const stored = await chromeApi.storage?.local?.get?.(EXTENSION_BRAND_STORAGE_KEY);
      return await applyBrand(stored?.[EXTENSION_BRAND_STORAGE_KEY]);
    } catch (error) {
      log("Failed to load extension brand settings", error);
      return currentBrand;
    }
  }

  function start(): void {
    void sync();
    chromeApi.storage?.onChanged?.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes[EXTENSION_BRAND_STORAGE_KEY]) return;
      void applyBrand(changes[EXTENSION_BRAND_STORAGE_KEY].newValue);
    });
  }

  function getBrand(): ResolvedExtensionBrand {
    return currentBrand;
  }

  return {
    start,
    sync,
    applyBrand,
    getBrand,
  };
}
