import { ShopifyFloorPage } from "@/src/components/shopify-floor/ShopifyFloorPage";
import { parseFrontLocation, rewriteSkuForFrontLocation, type FrontItem } from "@/src/domain/front-of-store";
import { shop, shopifyStatus } from "../fixtures/shopify";
import { ACTIVE_CLERK_SUBJECT_KEY } from "@/src/cloud-scanner/active-account";
import { floorCacheKey } from "@/src/shopify-floor/floor-cache";
import { waitFor } from "../dom";
import { defineScenario } from "../scenario";

// Example inventory from the PayMore Taylor, MI storefront (taylormi.paymore.com/products.json): real titles,
// prices, conditions, photos, and SKUs, whose trailing codes are the store's actual S/F/D/C floor locations.
// Every shelf of S1, F1, D1, C1, and C2 is stocked, as on the real floor.
const STORE_ADMIN = "https://admin.shopify.com/store/volt-demo/products";

const floorItem = (
  productId: number,
  variantId: number,
  title: string,
  sku: string,
  price: string,
  condition: string,
  imageUrl: string | null,
  totalInventory = 1,
): FrontItem => ({
  id: `gid://shopify/Product/${productId}`,
  variantId: `gid://shopify/ProductVariant/${variantId}`,
  title,
  status: "ACTIVE",
  totalInventory,
  url: `${STORE_ADMIN}/${productId}`,
  imageUrl,
  price,
  currencyCode: "USD",
  condition,
  sku,
  locationCode: parseFrontLocation(sku)?.code ?? "S1R1",
  updatedAt: "2026-11-20T09:00:00Z",
});

const initialItems: FrontItem[] = [
  floorItem(10187655708896, 54807759388896, "Apple Vision Pro M2 256GB 21W Dual Loop Band L A2117", "MI01-9028B-C1R1", "1649.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/178913997048853r2qzg.jpg?v=1789140727&width=480"),
  floorItem(15485543776480, 68095168512224, "Factory Unlocked Apple iPhone 17 Pro Max 256GB Cosmic Orange MFXH4LL/A", "MI01-9507A-C1R1", "1009.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1792679931518y7a5ccz.jpg?v=1792680128&width=480"),
  floorItem(15446065479904, 67848990130400, "Factory Unlocked Apple iPhone 17 Pro 512GB Cosmic Orange NG7P4LL/A", "MI01-9377A-C1R1", "999.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1791645684072ur3kt9q.jpg?v=1791645758&width=480"),
  floorItem(15501521027296, 68182099722464, "Factory Unlocked Apple iPhone 17 Pro Max 256GB Cosmic Orange MFXH4LL/A", "MI01-9561A-C1R1", "989.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1792009144020f2solv9.jpg?v=1793024861&width=480"),
  floorItem(15539894616288, 68417391165664, "WiFi Only Apple iPad Air 11\" M4 128GB Space Gray MH304LL/A", "MI01-9655A-C1R2", "649.99", "Used - Flawless", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1788465332027af6ql4i.jpg?v=1793646629&width=480"),
  floorItem(15549524639968, 68474376159456, "Factory Unlocked Apple iPad Pro 11\" 3rd Gen 128GB Silver MHMU3LL/A", "MI01-9666A-C1R2", "489.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/32E4E13C-9900-4045-A1F7-9554449AEAC0.jpg?v=1793829232&width=480"),
  floorItem(10161373479136, 54656971473120, "Apple AirPods Max 2 Wireless Over-Ear Headphones Blue A3454", "MI01-8879A-C1R2", "349.99", "Used - Flawless", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1788446238650wwvs446.jpg?v=1788446550&width=480"),
  floorItem(15605550416096, 68685953958112, "Factory Unlocked Motorola 2026 Razr Fold 512GB 16 Black", "MI01-9818A-C2R1", "1149.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1794861698978fzo0uh6.jpg?v=1794861854&width=480"),
  floorItem(15482475610336, 68072708178144, "Ray-Ban Meta Display & Neural Band Shiny Black Transitions AI Smart Glasses", "MI01-9491A-C2R1", "769.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/C183F154-EE8B-4C26-AC55-ED36AABA0871.jpg?v=1792597335&width=480"),
  floorItem(15603786121440, 68677478842592, "Ray-Ban Meta Display & Neural Band Shiny Black Transitions 004X AI Smart Glasses", "MI01-9797B-C2R1", "759.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1794854476641pt7d43t.jpg?v=1794854551&width=480"),
  floorItem(15530468344032, 68360588919008, "Factory Unlocked Samsung S25 FE 8GB RAM 128GB SM-S731U1 IceBlue", "MI01-9614A-C2R1", "409.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1793469725094a46t94e.jpg?v=1793469903&width=480"),
  floorItem(10192531226848, 54832923214048, "Sony Alpha 7 III 24.2MP Mirrorless Digital Camera", "MI01-9046A-C2R2", "859.99", "Used - Flawless", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1789226993075iprbk14.jpg?v=1789227438&width=480"),
  floorItem(15568240705760, 68560829251808, "Sony ZV-E10 24.2MP APS-C Interchangeable Lens Camera", "MI01-9734A-C2R2", "489.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1794248013444z5o7b2a.jpg?v=1794248115&width=480"),
  floorItem(15622619889888, 68755699237088, "Canon PowerShot SX540 HS 20.3MP Digital Bridge Camera", "MI01-9828A-C2R2", "219.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1769881347930y50p91o.jpg?v=1795026793&width=480"),
  floorItem(15529900310752, 68358103597280, "2025 Apple MacBook Air 13.6\" M5 10C GPU 4.6GHz 16GB RAM 1TB SSD MDHJ4LL/A", "MI01-9597A-D1R1", "1249.99", "Used - Flawless", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1793461242476m7dfomd.jpg?v=1793461786&width=480"),
  floorItem(15667493208288, 68949733114080, "New 2026 Apple MacBook Neo 13\" A18 Pro 5C GPU 4.0GHz 8GB RAM 256GB SSD MHFD4LL/A", "MI01-9901A-D1R1", "799.99", "New", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1795632188948_npg1xjk.jpg?v=1795632333&width=480"),
  floorItem(15599833415904, 68664742346976, "2026 Apple MacBook Pro 14\" M5 10C GPU 4.6GHz 16GB RAM 1TB SSD MDE14LL/A", "MI01-9802A-D1R2", "1749.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1794760877983u831in3.jpg?v=1794761308&width=480"),
  floorItem(15692771492064, 69121279262944, "New 2026 Apple MacBook Pro 14\" M5 10C GPU 4.6GHz 16GB RAM 1TB SSD MDE54LL/A", "MI01-9917A-D1R2", "1699.99", "New", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/b44bdc6b-9755-41b2-8670-64b58ef1ebe7.jpg?v=1795805051&width=480"),
  floorItem(15492034560224, 68129424834784, "Acer Nitro V 16 ANV16-61 16\" Ryzen AI 7 350 16GB RAM 1TB SSD GeForce RTX 5060", "MI01-9542A-D1R3", "1119.99", "Used - Flawless", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1792856081656duurvy9.jpg?v=1792856417&width=480"),
  floorItem(15571178324192, 68569524371680, "HP OmniBook X 16-CP1013DX 16\" Snapdragon X2 Elite 4.0GHz 24GB RAM 512GB SSD", "MI01-9719A-D1R3", "929.99", "Used - Flawless", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1794324141765kge8cxe.jpg?v=1794324207&width=480"),
  floorItem(10202054263008, 54889523478752, "Lenovo Yoga Book 9i 82YQ 13.5\" i7-1355U 1.7GHz 16GB RAM 1TB SSD", "MI01-9067A-D1R4", "1049.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1789409757259q5zaseb.jpg?v=1789410116&width=480"),
  floorItem(15568500687072, 68562434490592, "Lenovo Legion 5 15ACH6 15.6\" Ryzen 7 5800H 32GB RAM 2TB SSD GeForce RTX 3050 Ti", "MI01-9701A-D1R4", "879.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1794254455275m6lfk1u.jpg?v=1794256746&width=480"),
  floorItem(15520927514848, 68307889324256, "Sega Dreamcast Console Gaming System White HKT-3020", "MI01-INV183-F1R1", "329.99", "Used - Flawless", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1793216096162cgldext.jpg?v=1793216494&width=480"),
  floorItem(15579228405984, 68593710301408, "Sega Dreamcast Console Gaming System White HKT-3021", "MI01-9568B-F1R1", "139.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/17944261098536uqf0h9.jpg?v=1794426516&width=480"),
  floorItem(15697827168480, 69145173131488, "Sony PlayStation 5 PS5 PlayStation Portal White CFI-Y1001", "MI01-9934B-F1R2", "159.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/46ef57f3-9daa-4d16-bf47-15b3edb44697.jpg?v=1795901347&width=480"),
  floorItem(15493008163040, 68133738741984, "New Nintendo 3DS XL Handheld Game Console RED-001 Red", "MI01-8758C-F1R3", "339.99", "Used", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1792873045387aihklzk.jpg?v=1792873638&width=480"),
  floorItem(10162836832480, 54664713928928, "New Nintendo 3DS Handheld Game Console CTR-001 Super Mario Black Edition", "MI01-8923A-F1R3", "329.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1788466533323gntfkix.jpg?v=1788466650&width=480"),
  floorItem(15579465253088, 68594463965408, "Nintendo DSi XL Handheld Game Console C/UTL-USZ Black/Red", "MI01-INV197-F1R3", "179.99", "Used - Fair", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/17944302550885chyx6e.jpg?v=1794430624&width=480"),
  floorItem(15496461975776, 68153660997856, "Nintendo Switch 2 Console Gaming System BEE‑001 Black", "MI01-9465A-F1R4", "449.99", "Used - Flawless", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1776371873159v8of3ql.jpg?v=1792952208&width=480"),
  floorItem(10159685239008, 54645745713376, "Nintendo Switch v1 HAC-007 Super Smash Bros. Ultimate Edition", "MI01-8896A-F1R4", "219.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1788381903877fxuawu5.jpg?v=1788382749&width=480"),
  floorItem(10142965563616, 54550291546336, "Lenovo Legion Go 8.8\" AMD Ryzen Z1 Extreme 16GB RAM 512GB Shadow Black", "MI01-8844A-S1R1", "509.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/178795131340347x24f8.jpg?v=1787951546&width=480"),
  floorItem(15638172991712, 68827130331360, "Zotac GeForce RTX 3060 Twin Edge OC 12GB GDDR6 Graphics Card 9288-SN630-301Z8", "MI01-9856A-S1R2", "374.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/IMG_20260402_152409.jpg?v=1795283767&width=480"),
  floorItem(15697741709536, 69144776573152, "Asus GeForce RTX 3060 6GB GDDR6 Graphics Card PH-RTX3060-12G", "MI01-9935A2-S1R2", "319.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1795899180955_ii4p9f8.jpg?v=1795899271&width=480"),
  floorItem(15436659032288, 67796171522272, "CyberPower Custom PC Ryzen 7 7700X 4.50GHz 32GB RAM 2TB SSD Radeon RX 7900 XT", "MI01-9328A-S1R3", "1459.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1791406598190mr07lm3.jpg?v=1791406840&width=480"),
  floorItem(15488931627232, 68116061782240, "New CyberPower Custom PC Ryzen 5 8400F 4.70GHz 16GB RAM 1TB SSD GeForce RTX 5060", "MI01-9521A-S1R3", "979.99", "New", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1786546130319dwdt1ja.jpg?v=1792771393&width=480"),
];

// Back-of-house products (store bins E*/R*, not on the floor yet), for testing "+ Add item".
const catalogItem = (
  productId: number,
  variantId: number,
  title: string,
  sku: string,
  price: string,
  condition: string,
  imageUrl: string | null,
) => ({
  id: `gid://shopify/Product/${productId}`,
  variantId: `gid://shopify/ProductVariant/${variantId}`,
  title,
  status: "ACTIVE",
  totalInventory: 1,
  url: `${STORE_ADMIN}/${productId}`,
  imageUrl,
  price,
  currencyCode: "USD",
  condition,
  sku,
});

const backOfHouseCatalog = [
  catalogItem(15697762844896, 69144814125280, "Canon EOS R50 24.2MP Full Frame Mirrorless Digital Camera 3140 Shutter Count", "MI01-9923A-E4", "549.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/98739373-3C46-46DC-8182-92D98D7BE08E.jpg?v=1795900062&width=480"),
  catalogItem(15697668014304, 69144640684256, "JBL Xtreme 3 Portable Bluetooth Party Speaker Black XTREME 3N", "MI01-9938B-R4R4", "129.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1765240329323j67uvtl.jpg?v=1795897007&width=480"),
  catalogItem(15696843866336, 69140859617504, "New Ray-Ban Meta Wayfarer Gen 2 Matte Black Polarized 0RW4012 AI Smart Glasses", "MI01-9937A-E8", "329.99", "New", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/178257301065417gpl83.jpg?v=1795884769&width=480"),
  catalogItem(15667325731040, 68949394522336, "Factory Unlocked Apple iPhone 15 Pro 128GB White Titanium MTQN3LL/A", "MI01-9900A-E6", "499.99", "Used - Good", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/IMG_5897_d2f85a09-7749-4ec0-a84f-5da53842a9af.jpg?v=1795627196&width=480"),
  catalogItem(15692826869984, 69121435042016, "Sony PlayStation 5 PS5 DualSense Wireless Controller White CFI-ZCT1W", "MI01-9916A-R1R4", "39.99", "Used - Fair", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/1795805892298_8gp30go.jpg?v=1795805940&width=480"),
  catalogItem(15667199410400, 68949152858336, "Unlocked Samsung Galaxy Watch8 Classic Stainless Steel Smartwatch SM-L505U", "MI01-9907A-E5", "214.99", "Used - Flawless", "https://cdn.shopify.com/s/files/1/0676/9144/6496/files/library-217F8FCC-A1E8-4670-B6E5-168A832A6A06-L0-001.jpg?v=1795622317&width=480"),
];

const mockSkus = new Map<string, string>([
  ...initialItems.map((item): [string, string] => [item.variantId, item.sku]),
  ...backOfHouseCatalog.map((item): [string, string] => [item.variantId, item.sku]),
]);

/**
 * ?cached=1: a scan from an earlier visit is saved in this browser, and the
 * connection check and fresh scan never answer, to show Retail opening from its cache.
 */
const cached = new URLSearchParams(location.search).get("cached") === "1";
const never = () => new Promise<never>(() => undefined);
/** ?loading=1: a first visit (nothing saved) whose scan never answers, to show the loading lanes. */
const loading = new URLSearchParams(location.search).get("loading") === "1";

/** ?readonly=1: the store granted read access only, so products can't move between shelves. */
const readOnly = new URLSearchParams(location.search).get("readonly") === "1";
/** Shelf moves sent to Shopify, for checking that blocked drops never reach it. */
const setFrontLocationCalls: unknown[] = [];
(window as unknown as { __shopifySetFrontLocationCalls: unknown[] }).__shopifySetFrontLocationCalls = setFrontLocationCalls;

export default defineScenario({
  description: "Front of House floor with live drag-and-drop and Add from Inventory (?drawer=1 opens the drawer; ?labels=1 uses labelled locations from Settings; ?readonly=1 simulates a store without write access; ?cached=1 opens from a saved scan while Shopify loads; ?loading=1 shows the first-visit loading lanes)",
  viewport: { width: 1360, height: 960 },
  fullPage: true,
  chrome: {
    // ?labels=1: locations configured in Settings, with labels; C2 removed (it still shows, marked "Not in settings").
    storage: cached
      ? {
        local: {
          shopifyActiveShop: shop,
          [ACTIVE_CLERK_SUBJECT_KEY]: "user_preview",
          [floorCacheKey(shop)]: {
            inventory: { shop, items: initialItems, truncated: false, scannedProducts: 412, canWrite: !readOnly },
            loadedAt: Date.now() - 20 * 60 * 1000,
            account: "user_preview",
          },
        },
      }
      : new URLSearchParams(location.search).get("labels") === "1"
      ? {
        local: {
          shopifyFloorLocations: {
            [shop]: [
              { id: "S1", name: "Front wall", shelves: 3 },
              { id: "F1", name: "Games tower", shelves: 4 },
              { id: "D1", name: "Laptops", shelves: 4 },
              { id: "C1", name: "Phones by register", shelves: 2 },
              { id: "D2", name: "Clearance", shelves: 2 },
            ],
          },
        },
      }
      : undefined,
    messages: {
      shopifyAuditStatus: cached ? never : shopifyStatus,
      shopifyAuditFrontInventory: () => cached || loading ? never() : ({
        success: true,
        value: { shop, items: initialItems, truncated: false, scannedProducts: 412, canWrite: !readOnly },
      }),
      shopifyAuditSetFrontLocation: (message) => {
        setFrontLocationCalls.push(message);
        if (readOnly) {
          return { success: false, error: "Shopify write access is required. Reconnect your store in Clover settings to grant write_products and write_inventory permissions." };
        }
        const { productId, variantId, locationCode } = message as {
          productId: string;
          variantId: string;
          locationCode: string;
        };
        const currentSku = mockSkus.get(variantId) ?? "";
        const nextSku = rewriteSkuForFrontLocation(currentSku, locationCode);
        mockSkus.set(variantId, nextSku);
        return {
          success: true,
          value: { shop, productId, variantId, sku: nextSku, locationCode: parseFrontLocation(locationCode)!.code },
        };
      },
      shopifyAuditSearchProducts: (message) => {
        const query = String((message as { query?: string }).query ?? "").trim().toLowerCase();
        const combined = [
          ...backOfHouseCatalog,
          ...initialItems.map((item) => ({
            id: item.id,
            variantId: item.variantId,
            title: item.title,
            status: item.status,
            totalInventory: item.totalInventory,
            url: item.url,
            imageUrl: item.imageUrl,
            price: item.price,
            currencyCode: item.currencyCode,
            condition: item.condition,
            sku: mockSkus.get(item.variantId) ?? item.sku,
          })),
        ];
        const products = combined
          .filter((entry) => entry.title.toLowerCase().includes(query) || entry.sku.toLowerCase().includes(query))
          .map(({ variantId: _variantId, ...rest }) => rest);
        return { success: true, value: { shop, products } };
      },
      shopifyAuditProductDetails: (message) => {
        const ids = (message as { productIds?: string[] }).productIds ?? [];
        const all = [...backOfHouseCatalog, ...initialItems];
        const products = ids.flatMap((id) => {
          const found = all.find((entry) => entry.id === id);
          if (!found) return [];
          return [{
            id: found.id,
            title: found.title,
            status: found.status,
            totalInventory: found.totalInventory,
            url: found.url,
            images: found.imageUrl ? [found.imageUrl] : [],
            currencyCode: found.currencyCode,
            minPrice: found.price,
            maxPrice: found.price,
            condition: found.condition,
            vendor: null,
            productType: null,
            descriptionHtml: "",
            variants: [{ id: found.variantId, title: "Default Title", sku: mockSkus.get(found.variantId) ?? found.sku, price: found.price }],
          }];
        });
        return { success: true, value: { shop, products } };
      },
    },
  },
  render: () => <ShopifyFloorPage />,
  act: async (params) => {
    await waitFor(loading ? ".floor-item.is-skeleton" : ".floor-item:not(.is-skeleton)");
    const images = [...document.querySelectorAll<HTMLImageElement>(".floor-item-photo img")];
    for (const image of images) image.loading = "eager";
    await Promise.all(images.map((image) => (image.complete ? null : new Promise((resolve) => { image.onload = image.onerror = resolve; }))));
    if (params.get("drawer") === "1") {
      const btn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Add item"));
      btn?.click();
      await waitFor(".floor-drawer");
    }
  },
});
