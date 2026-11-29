import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  isHandbookOffscreenRuntimeMessage,
  isScannerOffscreenRuntimeMessage,
  isShopifyAuditOffscreenRuntimeMessage,
  parseRuntimeMessage,
} from "./messages.ts";

test("offscreen delivery messages are handled by background scanner delivery", () => {
  const scanMessage = parseRuntimeMessage({
    action: "scannerOffscreenScan",
    scan: {
      barcode: "012345678905",
      id: "scan-1",
      kind: "barcode",
      scannedAt: "2026-06-23T00:00:00.000Z",
    },
  });
  const photoMessage = parseRuntimeMessage({
    action: "scannerOffscreenPhoto",
    photo: {
      id: "photo-1",
      kind: "photo",
      name: "photo.jpg",
      mimeType: "image/jpeg",
      size: 100,
    },
  });

  assert.equal(isScannerOffscreenRuntimeMessage(scanMessage), false);
  assert.equal(isScannerOffscreenRuntimeMessage(photoMessage), false);
});

test("Shopify audit commands addressed to the offscreen document bypass background's unknown-action reply", () => {
  for (const action of [
    "shopifyAuditOffscreenStatus",
    "shopifyAuditOffscreenStores",
    "shopifyAuditOffscreenConnect",
    "shopifyAuditOffscreenDisconnect",
    "shopifyAuditOffscreenListYesterday",
    "shopifyAuditOffscreenSearchProducts",
    "shopifyAuditOffscreenProductDetails",
    "shopifyAuditOffscreenFrontInventory",
    "shopifyAuditOffscreenSetFrontLocation",
  ]) {
    assert.equal(isShopifyAuditOffscreenRuntimeMessage({ action }), true);
  }
  assert.equal(isShopifyAuditOffscreenRuntimeMessage({ action: "shopifyAuditOpenYesterday" }), false);
});

test("background-to-offscreen commands are still ignored by the background listener", () => {
  assert.equal(
    isScannerOffscreenRuntimeMessage(parseRuntimeMessage({ action: "scannerOffscreenGetState" })),
    true
  );
  assert.equal(
    isScannerOffscreenRuntimeMessage(parseRuntimeMessage({ action: "scannerOffscreenUpdateTarget", target: {} })),
    true
  );
});

test("sidepanel close notification preserves its window id", () => {
  assert.deepEqual(parseRuntimeMessage({ action: "sidePanelDidClose", windowId: 42 }), {
    action: "sidePanelDidClose",
    windowId: 42,
  });
});

test("every Shopify audit and handbook action the offscreen document handles passes its listener's guard", () => {
  const source = readFileSync(new URL("../offscreen/mobile-scanner-offscreen.ts", import.meta.url), "utf8");
  // The listener only enters its handlers past this guard; it must use the shared lists.
  const guard = source.slice(source.indexOf('message.action === "workspaceOffscreenStartSubscriptions"'));
  const guardEnd = guard.indexOf(") {");
  assert.match(guard.slice(0, guardEnd), /isShopifyAuditOffscreenRuntimeMessage\(message\)/);
  assert.match(guard.slice(0, guardEnd), /isHandbookOffscreenRuntimeMessage\(message\)/);
  const handled = [...new Set([...source.matchAll(/message\.action === "((?:shopifyAuditOffscreen|handbookOffscreen)\w+)"/g)].map((match) => match[1]))];
  assert.ok(handled.includes("shopifyAuditOffscreenSetFrontLocation"));
  for (const action of handled) {
    assert.ok(
      isShopifyAuditOffscreenRuntimeMessage({ action }) || isHandbookOffscreenRuntimeMessage({ action }),
      `${action} has a handler but is not in the offscreen guard`,
    );
  }
});
