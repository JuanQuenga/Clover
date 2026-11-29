import { describe, expect, test, vi } from "vitest";
import { EXTENSION_BRAND_STORAGE_KEY } from "../domain/extension-brand";
import { createExtensionBrandController } from "./brand-controller";

describe("createExtensionBrandController", () => {
  test("applies stored preset icon and title on startup and reacts to storage changes", async () => {
    const setTitle = vi.fn().mockResolvedValue(undefined);
    const setIcon = vi.fn().mockResolvedValue(undefined);
    const listeners: Array<
      (changes: Record<string, { newValue?: unknown }>, areaName: string) => void
    > = [];

    const chromeApi = {
      runtime: {
        getURL: (assetPath: string) => `chrome-extension://ext${assetPath}`,
      },
      action: { setTitle, setIcon },
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({
            [EXTENSION_BRAND_STORAGE_KEY]: { name: "Volt", iconPreset: "volt" },
          }),
        },
        onChanged: {
          addListener: vi.fn((fn) => {
            listeners.push(fn);
          }),
        },
      },
    } as unknown as typeof chrome;

    const controller = createExtensionBrandController({ chromeApi });
    controller.start();
    await vi.waitFor(() => expect(setTitle).toHaveBeenCalledWith({ title: "Volt" }));
    expect(setIcon).toHaveBeenCalledWith({
      path: {
        16: "assets/icons/presets/volt-16.png",
        32: "assets/icons/presets/volt-32.png",
        48: "assets/icons/presets/volt-48.png",
        128: "assets/icons/presets/volt-128.png",
      },
    });
    expect(controller.getBrand().name).toBe("Volt");

    for (const listener of listeners) {
      listener(
        { [EXTENSION_BRAND_STORAGE_KEY]: { newValue: { name: "Donut", iconPreset: "donut" } } },
        "local",
      );
    }
    await vi.waitFor(() => expect(setTitle).toHaveBeenCalledWith({ title: "Donut" }));
    expect(setIcon).toHaveBeenCalledWith({
      path: {
        16: "assets/icons/presets/donut-16.png",
        32: "assets/icons/presets/donut-32.png",
        48: "assets/icons/presets/donut-48.png",
        128: "assets/icons/presets/donut-128.png",
      },
    });
  });

  test("ignores a slower custom icon decode that finishes after a newer preset update", async () => {
    const setTitle = vi.fn().mockResolvedValue(undefined);
    const setIcon = vi.fn().mockResolvedValue(undefined);
    let resolveDecode!: (
      value: Record<16 | 32 | 48 | 128, ImageData> | null,
    ) => void;
    const renderCustomIcon = vi.fn(
      () =>
        new Promise<Record<16 | 32 | 48 | 128, ImageData> | null>((resolve) => {
          resolveDecode = resolve;
        }),
    );

    const chromeApi = {
      runtime: {
        getURL: (assetPath: string) => `chrome-extension://ext${assetPath}`,
      },
      action: { setTitle, setIcon },
      storage: {
        local: { get: vi.fn().mockResolvedValue({}) },
        onChanged: { addListener: vi.fn() },
      },
    } as unknown as typeof chrome;

    const controller = createExtensionBrandController({
      chromeApi,
      renderCustomIcon,
    });
    const customPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const slowCustom = controller.applyBrand({
      name: "Custom",
      iconPreset: "custom",
      customIconDataUrl: customPng,
    });
    const newerPreset = controller.applyBrand({ name: "Volt", iconPreset: "volt" });
    await newerPreset;
    resolveDecode?.({
      16: {} as ImageData,
      32: {} as ImageData,
      48: {} as ImageData,
      128: {} as ImageData,
    });
    await slowCustom;

    expect(controller.getBrand().name).toBe("Volt");
    expect(setIcon).toHaveBeenCalledTimes(1);
    expect(setIcon).toHaveBeenLastCalledWith({
      path: {
        16: "assets/icons/presets/volt-16.png",
        32: "assets/icons/presets/volt-32.png",
        48: "assets/icons/presets/volt-48.png",
        128: "assets/icons/presets/volt-128.png",
      },
    });
  });
});
