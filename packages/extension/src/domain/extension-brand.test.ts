import { describe, expect, test } from "vitest";
import {
  DEFAULT_EXTENSION_BRAND_NAME,
  normalizeExtensionBrandSettings,
  resolveExtensionBrand,
} from "./extension-brand";

const fakeGetUrl = (path: string) => `chrome-extension://ext${path}`;

describe("extension brand settings", () => {
  test("defaults to Clover with transparent logo-hd.svg and preset icon paths", () => {
    const brand = resolveExtensionBrand(undefined, fakeGetUrl);
    expect(brand.name).toBe(DEFAULT_EXTENSION_BRAND_NAME);
    expect(brand.iconPreset).toBe("clover");
    expect(brand.iconUrl).toBe("chrome-extension://ext/assets/icons/logo-hd.svg");
    expect(brand.iconPaths).toEqual({
      16: "assets/icons/logo-16.png",
      32: "assets/icons/logo-32.png",
      48: "assets/icons/logo-48.png",
      128: "assets/icons/logo-128.png",
    });
  });

  test("resolves built-in Volt and Donut presets with custom display names", () => {
    const volt = resolveExtensionBrand({ name: "  My Shop  ", iconPreset: "volt" }, fakeGetUrl);
    expect(volt.name).toBe("My Shop");
    expect(volt.iconPreset).toBe("volt");
    expect(volt.iconUrl).toBe("chrome-extension://ext/assets/icons/presets/volt.svg");
    expect(volt.iconPaths?.[16]).toBe("assets/icons/presets/volt-16.png");

    const donut = resolveExtensionBrand({ name: "", iconPreset: "donut" }, fakeGetUrl);
    expect(donut.name).toBe("Clover");
    expect(donut.iconPreset).toBe("donut");
    expect(donut.iconPaths?.[128]).toBe("assets/icons/presets/donut-128.png");
  });

  test("validates custom PNG data URLs and rejects invalid URLs", () => {
    const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const custom = resolveExtensionBrand(
      { name: "Mint", iconPreset: "custom", customIconDataUrl: validPng },
      fakeGetUrl,
    );
    expect(custom.iconPreset).toBe("custom");
    expect(custom.iconUrl).toBe(validPng);
    expect(custom.iconPaths).toBeNull();

    const rejected = normalizeExtensionBrandSettings({
      name: "Bad",
      iconPreset: "custom",
      customIconDataUrl: "javascript:alert(1)",
    });
    expect(rejected.iconPreset).toBe("clover");
    expect(rejected.customIconDataUrl).toBeUndefined();
  });
});
