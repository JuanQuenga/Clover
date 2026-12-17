# Clover production domains

The Cloudflare Worker `juan-clover` serves [Clover](https://clover.juanquenga.com). The routes and current account host are in [wrangler.jsonc](../wrangler.jsonc). Legacy public URLs redirect to Clover. The Worker serves Apple association files, launch pages, embedded Shopify pages and their assets directly on the incoming host. Shopify version `clover-5` opens the Clover URL.

## Production sign-in

The primary Clerk domain is `clover.juanquenga.com`. The production Convex deployment `sincere-trout-414` trusts `https://clerk.clover.juanquenga.com` for the `convex` JWT audience. Google returns to `https://clerk.clover.juanquenga.com/v1/oauth_callback`. The account portal is `https://accounts.clover.juanquenga.com`. Keep the Clerk CNAME records unproxied.

Use the same live publishable key in the web build (`VITE_CLERK_PUBLISHABLE_KEY`), the GitHub Actions variable `WXT_CLERK_PUBLISHABLE_KEY` and the embedded iOS configuration. The Xcode credential domain must match Clerk's Frontend API. Keep the extension ID in Clerk's allowed origins.

The December 2026 domain change preceded the signed client releases. Older iOS and Chrome builds with the retired key may require an update to sign in. Test fresh login, logout, extension session sync, pairing, and photo sync when releasing those builds. Website redirects cannot update embedded keys.

## Apple links

The app and Clip entitlements include the Clover, Donut and Volt hosts. Ship a signed build with those entitlements and register a replacement App Clip experience for `https://clover.juanquenga.com/clip`. Verify on a physical device before switching `NATIVE_LINK_ORIGIN` in the scanner protocol to `SCANNER_WEB_APP_URL`. Update the protocol fixtures and link tests together. The backend and extension share that origin. Release updated App Store URL metadata with the next editable submission. Keep bundle IDs, purchase IDs, storage keys and existing custom URL schemes stable.
