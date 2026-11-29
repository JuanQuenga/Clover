export const EXTENSION_BRAND_STORAGE_KEY = "extensionBrandOverride";
export const DEFAULT_EXTENSION_BRAND_NAME = "Clover";
export const MAX_EXTENSION_BRAND_NAME_LENGTH = 40;
export const MAX_CUSTOM_ICON_DATA_URL_LENGTH = 262_144;

export type ExtensionBrandIconPreset = "clover" | "volt" | "donut" | "custom";

export interface ExtensionBrandSettings {
  name: string;
  iconPreset: ExtensionBrandIconPreset;
  customIconDataUrl?: string;
}

export interface ResolvedExtensionBrand {
  name: string;
  iconPreset: ExtensionBrandIconPreset;
  iconUrl: string;
  iconPaths: Record<16 | 32 | 48 | 128, string> | null;
  customIconDataUrl: string | null;
}

export const DEFAULT_EXTENSION_BRAND_SETTINGS: ExtensionBrandSettings = {
  name: DEFAULT_EXTENSION_BRAND_NAME,
  iconPreset: "clover",
};

export const EXTENSION_BRAND_PRESETS: ReadonlyArray<{
  id: Exclude<ExtensionBrandIconPreset, "custom">;
  label: string;
  defaultName: string;
  svgPath: string;
  iconPaths: Record<16 | 32 | 48 | 128, string>;
}> = [
  {
    id: "clover",
    label: "Clover",
    defaultName: "Clover",
    svgPath: "/assets/icons/logo-hd.svg",
    iconPaths: {
      16: "assets/icons/logo-16.png",
      32: "assets/icons/logo-32.png",
      48: "assets/icons/logo-48.png",
      128: "assets/icons/logo-128.png",
    },
  },
  {
    id: "volt",
    label: "Volt",
    defaultName: "Volt",
    svgPath: "/assets/icons/presets/volt.svg",
    iconPaths: {
      16: "assets/icons/presets/volt-16.png",
      32: "assets/icons/presets/volt-32.png",
      48: "assets/icons/presets/volt-48.png",
      128: "assets/icons/presets/volt-128.png",
    },
  },
  {
    id: "donut",
    label: "Donut",
    defaultName: "Donut",
    svgPath: "/assets/icons/presets/donut.svg",
    iconPaths: {
      16: "assets/icons/presets/donut-16.png",
      32: "assets/icons/presets/donut-32.png",
      48: "assets/icons/presets/donut-48.png",
      128: "assets/icons/presets/donut-128.png",
    },
  },
];

function isValidCustomIconDataUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_CUSTOM_ICON_DATA_URL_LENGTH &&
    /^data:image\/(?:png|jpeg|jpg|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i.test(value)
  );
}

export function normalizeExtensionBrandSettings(raw: unknown): ExtensionBrandSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_EXTENSION_BRAND_SETTINGS };
  }

  const record = raw as Record<string, unknown>;
  const rawName = typeof record.name === "string" ? record.name.trim() : "";
  const name = rawName
    ? rawName.slice(0, MAX_EXTENSION_BRAND_NAME_LENGTH)
    : DEFAULT_EXTENSION_BRAND_NAME;

  const customIconDataUrl = isValidCustomIconDataUrl(record.customIconDataUrl)
    ? record.customIconDataUrl
    : undefined;

  const rawPreset = record.iconPreset;
  let iconPreset: ExtensionBrandIconPreset = "clover";
  if (rawPreset === "clover" || rawPreset === "volt" || rawPreset === "donut") {
    iconPreset = rawPreset;
  } else if (rawPreset === "custom" && customIconDataUrl) {
    iconPreset = "custom";
  }

  return customIconDataUrl
    ? { name, iconPreset, customIconDataUrl }
    : { name, iconPreset };
}

export function getExtensionAssetUrl(
  assetPath: string,
  runtime?: Pick<typeof chrome.runtime, "getURL">,
): string {
  try {
    const fn = runtime?.getURL ?? (typeof chrome !== "undefined" ? chrome.runtime?.getURL : undefined);
    if (typeof fn === "function") {
      return (fn as (path: string) => string)(assetPath);
    }
  } catch {
    // Fallback to asset path when outside an extension runtime.
  }
  return assetPath;
}

export function resolveExtensionBrand(
  raw: unknown,
  getURL: (assetPath: string) => string = (assetPath) => getExtensionAssetUrl(assetPath),
): ResolvedExtensionBrand {
  const settings = normalizeExtensionBrandSettings(raw);
  if (settings.iconPreset === "custom" && settings.customIconDataUrl) {
    return {
      name: settings.name,
      iconPreset: "custom",
      iconUrl: settings.customIconDataUrl,
      iconPaths: null,
      customIconDataUrl: settings.customIconDataUrl,
    };
  }

  const preset =
    EXTENSION_BRAND_PRESETS.find((item) => item.id === settings.iconPreset) ??
    EXTENSION_BRAND_PRESETS[0];

  return {
    name: settings.name,
    iconPreset: preset.id,
    iconUrl: getURL(preset.svgPath),
    iconPaths: preset.iconPaths,
    customIconDataUrl: settings.customIconDataUrl ?? null,
  };
}

export function applyDocumentBrand(
  brand: Pick<ResolvedExtensionBrand, "name" | "iconUrl">,
  title?: string,
): void {
  if (typeof document === "undefined") return;
  if (title !== undefined) {
    document.title = title;
  }
  const existing = document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
  if (existing) {
    existing.href = brand.iconUrl;
    if (brand.iconUrl.startsWith("data:image/png")) {
      existing.type = "image/png";
    } else if (brand.iconUrl.endsWith(".svg") || brand.iconUrl.startsWith("data:image/svg+xml")) {
      existing.type = "image/svg+xml";
    }
  } else if (document.head) {
    const link = document.createElement("link");
    link.rel = "icon";
    link.href = brand.iconUrl;
    document.head.appendChild(link);
  }
}
