import { ShopifyFloorPage } from "@/src/components/shopify-floor/ShopifyFloorPage";
import { SHOPIFY_FLOOR_CHECK_KEY, type FrontItem } from "@/src/domain/front-of-store";
import { productImages, shop, shopifyStatus } from "../fixtures/shopify";
import { waitFor } from "../dom";
import { defineScenario } from "../scenario";

// Real product photos from Wikimedia Commons, like the other Shopify fixtures.
const commons = (file: string) => `https://commons.wikimedia.org/wiki/Special:FilePath/${file}?width=500`;
const photos = {
  switch: commons("Nintendo-Switch-wJoyCons-BlRd-Standing-FL.jpg"),
  wii: commons("Wii-console.jpg"),
  nes: commons("Nintendo-Entertainment-System-NES-Console-FL.jpg"),
  snes: commons("SNES-Mod1-Console-Set.jpg"),
  genesis: commons("Sega-Genesis-Mod1-Set.jpg"),
  n64: commons("Nintendo-64-wController-L.jpg"),
  xbox: commons("Xbox-console.jpg"),
  gameBoy: commons("Game-Boy-FL.jpg"),
  ds: commons("Nintendo-DS-Lite-Black-Open.jpg"),
  threeDs: commons("Nintendo-3DS-AquaOpen.jpg"),
  psp: commons("Psp-1000.jpg"),
};

const floorItem = (id: number, title: string, sku: string, price: string, condition: string, imageUrl: string | null, totalInventory = 1): FrontItem => ({
  id: `gid://shopify/Product/${id}`, variantId: `gid://shopify/ProductVariant/${id}`, title, status: "ACTIVE", totalInventory,
  url: `https://admin.shopify.com/store/volt-demo/products/${id}`, imageUrl, price, currencyCode: "USD", condition, sku,
  locationCode: sku.slice(-4).toUpperCase(), updatedAt: "2026-10-18T09:00:00Z",
});

// Empty on purpose: S1R2, F1R2, D1R4, C1R2, C2R1.
const items = [
  floorItem(201, "Apple iPhone 13 128GB Midnight — Unlocked", "IP13-128-S1R1", "389.00", "Used - Excellent", productImages.iphone13),
  floorItem(202, "Apple iPhone 13 mini 128GB Green — AT&T", "IP13M-128 S1R1", "279.00", "Used - Fair", productImages.iphone13Mini),
  floorItem(203, "Nintendo Game Boy (Original DMG-01)", "GB-DMG_S1R1", "89.00", "Used - Good", photos.gameBoy),
  floorItem(204, "Nintendo Switch V2 32GB — Neon Joy-Cons", "NSW-V2-S1R3", "219.00", "Used - Good", photos.switch),
  floorItem(205, "Nintendo Wii Console RVL-001 — White", "WII-001-S1R3", "59.00", "Used - Fair", photos.wii, 2),
  floorItem(206, "Nintendo Entertainment System (NES) Console", "NES-001-F1R1", "129.00", "Refurbished", photos.nes),
  floorItem(207, "Super Nintendo (SNES) Console Set", "10042F1R1", "149.00", "Used - Good", photos.snes),
  floorItem(208, "Sega Genesis Model 1 Console Set", "GEN-M1-F1R3", "99.00", "Used - Good", photos.genesis),
  floorItem(209, "Nintendo 64 with Controller", "N64-NUS-F1R3", "119.00", "Used - Excellent", photos.n64),
  floorItem(210, "Microsoft Xbox (Original) Console", "XBOX-OG F1R4", "79.00", "Used - Fair", photos.xbox),
  floorItem(211, "Apple iPhone 13 Pro 256GB Graphite — Unlocked", "IP13P-256_D1R1", "529.00", "Used - Good", productImages.iphone13Pro),
  floorItem(212, "Apple iPhone 13 Pro Max 512GB Gold — Unlocked", "IP13PM-512-D1R1", "689.00", "Open Box", productImages.iphone13ProMax),
  floorItem(213, "Nintendo 3DS — Aqua Blue", "3DS-AQUA-D1R2", "139.00", "Used - Good", photos.threeDs),
  floorItem(214, "Nintendo DS Lite — Onyx Black", "DSL-BLK-D1R2", "69.00", "Used - Fair", photos.ds),
  floorItem(215, "Sony PSP-1000 Handheld", "PSP1000-D1R3", "94.00", "Used - Good", photos.psp),
  floorItem(216, "Apple iPhone 13 128GB Pink — Verizon", "IP13-128-PNK-C1R1", "349.00", "Used - Good", productImages.iphone13),
  floorItem(217, "Apple iPhone 13 mini 256GB Blue", "IP13M-256-C2R2", "319.00", "Used - Excellent", null),
];
const key = (index: number) => `${items[index].variantId}@${items[index].locationCode}`;
const marks = { [key(0)]: "verified", [key(1)]: "verified", [key(3)]: "verified", [key(10)]: "missing" };

// ?mode=check opens Floor check with saved progress; ?mode=compare picks two items.
export default defineScenario({
  description: "Front of Store floor map (?mode=check|compare, ?stores=1 for a single store; check marks persist while you play)",
  viewport: { width: 1360, height: 1000 },
  fullPage: true,
  chrome: {
    storage: { local: { [SHOPIFY_FLOOR_CHECK_KEY]: { [shop]: { marks, updatedAt: 1 } } } },
    messages: {
      shopifyAuditStatus: shopifyStatus,
      shopifyAuditFrontInventory: () => ({ success: true, value: { shop, items, truncated: false, scannedProducts: 412 } }),
    },
  },
  render: () => <ShopifyFloorPage />,
  act: async (params) => {
    const mode = params.get("mode");
    await waitFor(".floor-unit:not(.floor-unit-skeleton)");
    // Full-page shots never scroll, so load every lazy photo up front.
    const images = [...document.querySelectorAll<HTMLImageElement>(".floor-item-photo img")];
    for (const image of images) image.loading = "eager";
    await Promise.all(images.map((image) => image.complete ? null : new Promise((resolve) => { image.onload = image.onerror = resolve; })));
    if (mode !== "check" && mode !== "compare") return;
    const label = mode === "check" ? "Floor check" : "Compare";
    [...document.querySelectorAll<HTMLButtonElement>(".floor-modes button")].find((button) => button.textContent?.includes(label))?.click();
    if (mode === "compare") {
      await waitFor(".floor-item-pick input");
      const boxes = document.querySelectorAll<HTMLInputElement>(".floor-item-pick input");
      boxes[0]?.click();
      boxes[10]?.click();
    }
  },
});
