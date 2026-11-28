import {
  applyDocumentBrand,
  EXTENSION_BRAND_STORAGE_KEY,
  resolveExtensionBrand,
} from "../../src/domain/extension-brand";
import { isShopifyAdminProductUrl } from "../../src/domain/shopify-audit";

// Stands in for a queued audit product so background tabs stay cheap; the real
// Shopify admin page loads only once the tab is actually viewed.
const params = new URLSearchParams(location.search);
const target = params.get("u") ?? "";
const title = params.get("t")?.trim() || "Shopify product";
document.title = title;
const heading = document.getElementById("title");
if (heading) heading.textContent = title;
const validTarget = isShopifyAdminProductUrl(target);

const applyAuditTabBrand = (raw: unknown) => {
  const brand = resolveExtensionBrand(raw);
  applyDocumentBrand(brand, params.get("t")?.trim() ? title : `Shopify product · ${brand.name}`);
  if (!validTarget) {
    const status = document.getElementById("status");
    if (status) status.textContent = `Start the audit again from the ${brand.name} new tab.`;
  }
};

void chrome.storage?.local?.get?.(EXTENSION_BRAND_STORAGE_KEY)
  .then((stored) => applyAuditTabBrand(stored?.[EXTENSION_BRAND_STORAGE_KEY]))
  .catch(() => undefined);
chrome.storage?.onChanged?.addListener((changes, areaName) => {
  if (areaName === "local" && changes[EXTENSION_BRAND_STORAGE_KEY]) {
    applyAuditTabBrand(changes[EXTENSION_BRAND_STORAGE_KEY].newValue);
  }
});

if (validTarget) {
  const open = () => {
    if (document.visibilityState === "visible") location.replace(target);
  };
  open();
  document.addEventListener("visibilitychange", open);
} else {
  if (heading) heading.textContent = "This audit link is invalid.";
  const status = document.getElementById("status");
  if (status) status.textContent = "Start the audit again from the Clover new tab.";
}
