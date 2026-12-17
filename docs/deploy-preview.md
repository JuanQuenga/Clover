# Clover web deployment

From the repository root, install dependencies with `pnpm install --frozen-lockfile`. The web build needs a matching pair of public values, `VITE_CLERK_PUBLISHABLE_KEY` and `VITE_CONVEX_URL`. Keep Clerk secret keys out of the web build.

## Local review

Use the development Clerk key and `https://adorable-hornet-19.convex.cloud`. Run `pnpm build:cf` followed by `pnpm preview:cf`. Wrangler serves the Worker locally and sends local Shopify requests to development Convex. The production deployment has public preview URLs disabled.

## Production

Use the live Clerk key for the account host in `wrangler.jsonc` and `https://sincere-trout-414.convex.cloud`. Check [domain migration](domain-migration.md) before changing the issuer or account host.

Run `pnpm lint`, `pnpm test`, and `pnpm build`. The last command finishes with the static build in `apps/web/dist`. Run `pnpm deploy:cf` to publish the current build, then `pnpm check:shopify-backend`. Verify the home page, account redirect, both Apple association URLs and embedded Shopify framing. Use `pnpm dlx wrangler@4 rollback -c wrangler.jsonc` to restore the previous Worker version. DNS and external provider changes are separate.
