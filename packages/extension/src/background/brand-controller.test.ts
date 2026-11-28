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
});
