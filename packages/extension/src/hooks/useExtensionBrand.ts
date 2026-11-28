import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_EXTENSION_BRAND_SETTINGS,
  EXTENSION_BRAND_STORAGE_KEY,
  normalizeExtensionBrandSettings,
  resolveExtensionBrand,
  type ExtensionBrandSettings,
} from "../domain/extension-brand";

export function useExtensionBrand() {
  const [settings, setSettings] = useState<ExtensionBrandSettings>(() => ({
    ...DEFAULT_EXTENSION_BRAND_SETTINGS,
  }));
  const [isSaved, setIsSaved] = useState(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showSavedFeedback = useCallback(() => {
    setIsSaved(true);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => {
      setIsSaved(false);
      savedTimerRef.current = null;
    }, 2000);
  }, []);

  useEffect(() => {
    if (typeof chrome === "undefined" || !chrome.storage?.local?.get) return;

    let cancelled = false;
    try {
      void Promise.resolve(chrome.storage.local.get(EXTENSION_BRAND_STORAGE_KEY))
        .then((result) => {
          if (cancelled || !result) return;
          setSettings(normalizeExtensionBrandSettings(result[EXTENSION_BRAND_STORAGE_KEY]));
        })
        .catch(() => undefined);
    } catch {
      // Ignore storage access failures in non-extension contexts.
    }

    const handleChange: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (
      changes,
      areaName,
    ) => {
      if (areaName === "local" && changes[EXTENSION_BRAND_STORAGE_KEY]) {
        setSettings(
          normalizeExtensionBrandSettings(changes[EXTENSION_BRAND_STORAGE_KEY].newValue),
        );
      }
    };
    chrome.storage.onChanged?.addListener(handleChange);

    return () => {
      cancelled = true;
      chrome.storage.onChanged?.removeListener(handleChange);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  const brand = useMemo(() => resolveExtensionBrand(settings), [settings]);

  const saveBrand = useCallback(
    async (next: ExtensionBrandSettings) => {
      const normalized = normalizeExtensionBrandSettings(next);
      setSettings(normalized);
      if (typeof chrome !== "undefined" && chrome.storage?.local?.set) {
        await chrome.storage.local.set({ [EXTENSION_BRAND_STORAGE_KEY]: normalized });
      }
      showSavedFeedback();
    },
    [showSavedFeedback],
  );

  const resetBrand = useCallback(async () => {
    setSettings({ ...DEFAULT_EXTENSION_BRAND_SETTINGS });
    if (typeof chrome !== "undefined" && chrome.storage?.local?.remove) {
      await chrome.storage.local.remove(EXTENSION_BRAND_STORAGE_KEY);
    }
    showSavedFeedback();
  }, [showSavedFeedback]);

  return {
    brand,
    settings,
    isSaved,
    saveBrand,
    resetBrand,
  };
}
