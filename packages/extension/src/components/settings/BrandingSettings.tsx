import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { RotateCcw, Upload } from "lucide-react";
import { requestPrefSync } from "../../pref-sync/request";
import {
  DEFAULT_EXTENSION_BRAND_NAME,
  EXTENSION_BRAND_PRESETS,
  getExtensionAssetUrl,
  MAX_EXTENSION_BRAND_NAME_LENGTH,
  type ExtensionBrandIconPreset,
  type ExtensionBrandSettings,
  type ResolvedExtensionBrand,
} from "../../domain/extension-brand";

interface BrandingSettingsProps {
  brand: ResolvedExtensionBrand;
  settings: ExtensionBrandSettings;
  saveBrand: (next: ExtensionBrandSettings) => Promise<void>;
  resetBrand: () => Promise<void>;
}

const UPLOAD_ICON_SIZE = 128;

async function fileToSquarePngDataUrl(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not read that image file."));
      el.src = objectUrl;
    });

    const canvas = document.createElement("canvas");
    canvas.width = UPLOAD_ICON_SIZE;
    canvas.height = UPLOAD_ICON_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas is unavailable in this browser.");

    const naturalW = img.naturalWidth || UPLOAD_ICON_SIZE;
    const naturalH = img.naturalHeight || UPLOAD_ICON_SIZE;
    const scale = Math.min(UPLOAD_ICON_SIZE / naturalW, UPLOAD_ICON_SIZE / naturalH);
    const drawW = Math.round(naturalW * scale);
    const drawH = Math.round(naturalH * scale);
    const offsetX = Math.floor((UPLOAD_ICON_SIZE - drawW) / 2);
    const offsetY = Math.floor((UPLOAD_ICON_SIZE - drawH) / 2);

    ctx.clearRect(0, 0, UPLOAD_ICON_SIZE, UPLOAD_ICON_SIZE);
    ctx.drawImage(img, offsetX, offsetY, drawW, drawH);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function BrandingSettings({
  brand,
  settings,
  saveBrand,
  resetBrand,
}: BrandingSettingsProps) {
  // The name and icon follow the account: show the latest saved on another computer.
  useEffect(() => requestPrefSync(), []);
  const [nameInput, setNameInput] = useState(settings.name);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const settingsRef = useRef(settings);
  const mutationGenRef = useRef(0);

  useEffect(() => {
    settingsRef.current = settings;
    setNameInput(settings.name);
  }, [settings]);

  const runSave = async (next: ExtensionBrandSettings) => {
    setUploadError(null);
    try {
      await saveBrand(next);
    } catch (error) {
      setUploadError(
        error instanceof Error ? error.message : "Could not save branding settings.",
      );
    }
  };

  const commitName = () => {
    const nextName = nameInput.trim() || DEFAULT_EXTENSION_BRAND_NAME;
    setNameInput(nextName);
    if (nextName !== settingsRef.current.name) {
      mutationGenRef.current += 1;
      void runSave({ ...settingsRef.current, name: nextName });
    }
  };

  const selectPreset = (presetId: Exclude<ExtensionBrandIconPreset, "custom">) => {
    mutationGenRef.current += 1;
    const current = settingsRef.current;
    const preset = EXTENSION_BRAND_PRESETS.find((item) => item.id === presetId);
    const currentIsPresetDefault = EXTENSION_BRAND_PRESETS.some(
      (item) => item.defaultName === current.name,
    );
    const nextName =
      currentIsPresetDefault && preset ? preset.defaultName : current.name;
    setNameInput(nextName);
    void runSave({
      ...current,
      name: nextName,
      iconPreset: presetId,
    });
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const gen = ++mutationGenRef.current;
    setUploadError(null);
    try {
      const dataUrl = await fileToSquarePngDataUrl(file);
      if (gen !== mutationGenRef.current) return;
      const current = settingsRef.current;
      await saveBrand({
        ...current,
        name: current.name,
        iconPreset: "custom",
        customIconDataUrl: dataUrl,
      });
    } catch (error) {
      if (gen !== mutationGenRef.current) return;
      setUploadError(
        error instanceof Error ? error.message : "Could not use that image file.",
      );
    }
  };

  const isDefault =
    settings.name === DEFAULT_EXTENSION_BRAND_NAME &&
    settings.iconPreset === "clover" &&
    !settings.customIconDataUrl;

  return (
    <section id="branding" className="scroll-mt-20">
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold mb-2">Extension Icon &amp; Name</h2>
          <p className="text-muted-foreground">
            Customize the icon and name shown across the Chrome toolbar, tab titles,
            favicons, New Tab, Side Panel, Context Menu, and notifications.
          </p>
        </div>
        {!isDefault && (
          <button
            type="button"
            onClick={() => {
              mutationGenRef.current += 1;
              setUploadError(null);
              void resetBrand().catch((error) => {
                setUploadError(
                  error instanceof Error ? error.message : "Could not reset branding.",
                );
              });
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-border/60 hover:bg-muted/60 transition-colors shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset branding
          </button>
        )}
      </div>

      <div className="bg-card/50 backdrop-blur border border-border/50 rounded-xl p-6 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border/50 bg-background/60 p-4">
          <div className="flex items-center gap-3">
            <img
              src={brand.iconUrl}
              alt={brand.name}
              className="w-9 h-9 object-contain"
            />
            <div>
              <div className="font-semibold leading-tight">{brand.name}</div>
              <div className="text-xs text-muted-foreground">
                Live preview (toolbar tooltip &amp; extension header)
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <div className="inline-flex items-center gap-2 rounded-full border border-zinc-200 bg-zinc-100 px-3 py-1 text-xs text-zinc-600">
              <span>Light bar</span>
              <img src={brand.iconUrl} alt="" className="w-4 h-4 object-contain" />
            </div>
            <div className="inline-flex items-center gap-2 rounded-full border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs text-zinc-300">
              <span>Dark bar</span>
              <img src={brand.iconUrl} alt="" className="w-4 h-4 object-contain" />
            </div>
          </div>
        </div>

        <div className="space-y-2">
          <label htmlFor="extension-brand-name" className="block text-sm font-medium">
            Display name
          </label>
          <div className="flex gap-2 max-w-md">
            <input
              id="extension-brand-name"
              type="text"
              maxLength={MAX_EXTENSION_BRAND_NAME_LENGTH}
              value={nameInput}
              placeholder={DEFAULT_EXTENSION_BRAND_NAME}
              onChange={(event) => setNameInput(event.target.value)}
              onBlur={commitName}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.currentTarget.blur();
                }
              }}
              className="flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
            />
            <button
              type="button"
              onClick={commitName}
              className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-medium hover:opacity-90 transition-opacity"
            >
              Apply
            </button>
          </div>
        </div>

        <div className="space-y-3">
          <div className="text-sm font-medium">Icon</div>
          <div className="flex flex-wrap items-center gap-3">
            {EXTENSION_BRAND_PRESETS.map((preset) => {
              const active = settings.iconPreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => selectPreset(preset.id)}
                  className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm font-medium transition-colors ${
                    active
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-border/60 bg-background/60 text-muted-foreground hover:text-foreground hover:bg-muted/50"
                  }`}
                >
                  <img
                    src={getExtensionAssetUrl(preset.svgPath)}
                    alt=""
                    className="w-6 h-6 object-contain"
                  />
                  <span>{preset.label}</span>
                </button>
              );
            })}

            {settings.customIconDataUrl && (
              <button
                type="button"
                onClick={() => {
                  mutationGenRef.current += 1;
                  void runSave({ ...settingsRef.current, iconPreset: "custom" });
                }}
                className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm font-medium transition-colors ${
                  settings.iconPreset === "custom"
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border/60 bg-background/60 text-muted-foreground hover:text-foreground hover:bg-muted/50"
                }`}
              >
                <img
                  src={settings.customIconDataUrl}
                  alt=""
                  className="w-6 h-6 object-contain rounded"
                />
                <span>Custom</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-xl border border-dashed border-border px-3.5 py-2.5 text-sm font-medium text-muted-foreground hover:text-foreground hover:bg-muted/40 transition-colors"
            >
              <Upload className="w-4 h-4" />
              <span>Upload icon</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/svg+xml,image/webp,image/jpeg"
              onChange={(event) => void handleFileChange(event)}
              className="hidden"
            />
          </div>

          {uploadError && (
            <p className="text-xs text-destructive" role="alert">
              {uploadError}
            </p>
          )}

          <p className="text-xs text-muted-foreground">
            Syncs to every computer you’re signed in to. Note: Chrome keeps the published manifest name and icon on{" "}
            <code>chrome://extensions</code>, while the toolbar button, pages, and popups update immediately.
          </p>
        </div>
      </div>
    </section>
  );
}
