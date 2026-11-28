import { defineConfig, type WxtViteConfig } from "wxt";
import tailwindcss from "@tailwindcss/vite";

// See https://wxt.dev/api/config.html
export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  webExt: {
    disabled: process.env.VOLT_MANUAL_CHROME === "1",
  },
  // Use the official Tailwind v4 Vite plugin for class scanning + HMR.
  vite: () => ({ plugins: [tailwindcss()] }) as WxtViteConfig,
  outDir: ".output", // Base output directory
  outDirTemplate: "volt", // Custom output directory name (removes browser/manifest folder nesting)
  zip: {
    artifactTemplate: "volt-extension-{{version}}-chrome.zip",
  },
  manifest: () => ({
    // Stable public key => stable extension ID for Clerk's allowed origin.
    key: process.env.WXT_EXTENSION_PUBLIC_KEY || undefined,
    ...(process.env.WXT_GOOGLE_CHROME_EXTENSION_CLIENT_ID ? {
      oauth2: { client_id: process.env.WXT_GOOGLE_CHROME_EXTENSION_CLIENT_ID, scopes: ["openid", "email"] },
    } : {}),
    content_scripts: [
      {
        matches: ["<all_urls>"],
        js: ["context-menu.js"],
        run_at: "document_idle",
        all_frames: true,
        match_about_blank: true,
      },
      {
        matches: ["<all_urls>"],
        js: ["mobile-scanner-editable-tracker.js"],
        run_at: "document_idle",
        all_frames: true,
        match_about_blank: true,
      },
      {
        matches: ["<all_urls>"],
        js: ["upc-highlighter.js"],
        run_at: "document_idle",
        all_frames: true,
      },
      {
        matches: [
          "https://admin.shopify.com/*",
          "https://*.myshopify.com/admin/*",
        ],
        js: ["shopify-buttons.js", "shopify-product-search.js"],

        run_at: "document_idle",
      },
      {
        matches: ["https://www.ebay.com/sch/*"],
        js: ["ebay-sold-listing-warning.js"],
        run_at: "document_idle",
      },
      {
        matches: ["<all_urls>"],
        js: ["link-previewer.js"],
        run_at: "document_start",
      },
    ],
    name: "Clover",
    description:
      "Clover brings resale research, mobile scanner pairing, and browser tools into one workspace.",
    permissions: [
      ...(process.env.WXT_GOOGLE_CHROME_EXTENSION_CLIENT_ID ? ["identity", "identity.email"] : []),
      "storage",
      "cookies",
      "tabs",
      "tabGroups",
      "activeTab",
      "scripting",
      "sidePanel",
      "offscreen",
      "system.display",
      // Needed for adding right-click context menu actions
      "contextMenus",
      "clipboardRead",
      "clipboardWrite",
      // Needed for CMDK bookmarks and history
      "bookmarks",
      "history",
      // Needed for Save As button in context menu
      "downloads",
      // Needed for accessing recently closed tabs
      "sessions",
      // Needed to wake the service worker so saved mobile sessions can reconnect without opening extension UI
      "alarms",
      // Needed by Chrome Push API so Convex signaling can wake the service worker for saved mobile scanner reconnects,
      // and to show iPhone QR sign-in requests
      "notifications",
      "favicon",
    ],
    host_permissions: ["<all_urls>"],
    icons: {
      16: "assets/icons/logo-16.png",
      32: "assets/icons/logo-32.png",
      48: "assets/icons/logo-48.png",
      128: "assets/icons/logo-128.png",
    },
    action: {
      default_title: "Clover",
      default_icon: {
        16: "assets/icons/logo-16.png",
        32: "assets/icons/logo-32.png",
        48: "assets/icons/logo-48.png",
        128: "assets/icons/logo-128.png",
      },
    },
    side_panel: {
      default_path: "sidepanel.html",
    },
    options_page: "options.html",
    web_accessible_resources: [
      {
        resources: ["assets/fonts/*"],
        matches: ["<all_urls>"],
      },
      {
        resources: ["assets/images/*"],
        matches: ["<all_urls>"],
      },
      {
        resources: ["assets/icons/*", "assets/icons/presets/*"],
        matches: ["<all_urls>"],
      },
      {
        resources: ["assets/logos/*"],
        matches: ["<all_urls>"],
      },
    ],
    commands: {
      "open-options": {
        suggested_key: {
          default: "Ctrl+Shift+O",
          mac: "Command+Shift+O",
        },
        description: "Open Clover Web Extension Options",
      },
      "reopen-last-tab": {
        suggested_key: {
          default: "Ctrl+Shift+Z",
          mac: "Command+Shift+Z",
        },
        description: "Reopen last closed tab",
      },
      "promote-preview": {
        description: "Promote preview popup to a full tab",
      },
    },
    chrome_url_overrides: {
      newtab: "newtab.html",
    },
  }),
});
