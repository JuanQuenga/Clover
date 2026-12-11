# Clover Agent Guide

## Verification Commands
- Lint & typecheck (repo health + all workspace TypeScript checks): `pnpm lint`
- Full test suite (Node + Vitest): `pnpm test`
- Full deterministic build (extension + web SSR & static + kiosk; skips Xcode on non-macOS): `pnpm build`

## Enforced Invariants (`scripts/check-repo-health.mjs`)
Every recurring defect class is enforced in code rather than prose:
- Never call `Date.now()` inside reactive Convex `query` handlers (breaks query caching on every ~50s Clerk JWT refresh).
- Never chain `.filter()` after `.withIndex()` in Convex — define an index instead.
- Keep `convex/_generated/api.d.ts` in sync whenever adding or removing a Convex module.
- Never add nested `pnpm-lock.yaml`, `// @ts-nocheck`, `declare const chrome: any`, Expo/EAS config, or `chrome://` web links.
- Keep source files under 1,000 lines and import `@volt/scanner-protocol` through its package boundary.

## Deploy Order
- Backend schema/function changes must be deployed via `pnpm deploy:backend` before releasing extension or iOS clients that depend on them.
- See [CONTEXT.md](CONTEXT.md) for domain terms and [docs/authentication.md](docs/authentication.md) for access contracts.
