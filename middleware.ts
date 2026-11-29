import { next } from "@vercel/functions";

export const config = {
  matcher: [
    "/shopify", "/shopify/", "/shopify.html",
    "/sign-in/:path*", "/sign-up/:path*", "/dashboard/:path*",
    "/settings/:path*", "/handbook/:path*", "/scanner-results/:path*",
    "/app-sign-in/:path*", "/app-sign-in.html", "/clip/:path*", "/clip.html",
    // Public pages, which move off voltresale.app.
    "/", "/index.html", "/privacy/:path*", "/privacy.html", "/data-sources/:path*",
    "/scanner-demo/:path*", "/thankyou/:path*",
  ],
};

const shopDomain = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
// Public-only hosts (see PUBLIC_ONLY_HOSTS in apps/web): account pages live on the Clerk primary domain.
const publicOnlyHosts = new Set(["donut.juanquenga.com", "clover.juanquenga.com"]);
// voltresale.app keeps only what signed-in users and installed apps need until
// Clerk moves; its public pages live on clover.juanquenga.com.
const publicRoute = /^\/(?:index\.html|(?:privacy|data-sources|scanner-demo|thankyou)(?:\/|\.html)?)?$/;
const accountRoute = /^\/(?:sign-in|sign-up|dashboard|settings|handbook|scanner-results|app-sign-in|clip)(?:\/|\.html$|$)/;

export default function middleware(request: Request) {
  const url = new URL(request.url);
  // Keep the installed Chrome and iOS clients on their trusted auth origin.
  if (publicOnlyHosts.has(url.hostname) && accountRoute.test(url.pathname)) {
    url.hostname = "voltresale.app";
    return new Response(null, {
      status: 307,
      headers: { Location: url.href, "Cache-Control": "no-store" },
    });
  }
  if (url.hostname === "voltresale.app" && publicRoute.test(url.pathname)) {
    url.hostname = "clover.juanquenga.com";
    return new Response(null, {
      status: 308,
      headers: { Location: url.href, "Cache-Control": "no-store" },
    });
  }
  if (!/^\/shopify(?:\/|\.html)?$/.test(url.pathname)) return next();
  const shop = url.searchParams.get("shop")?.toLowerCase() ?? "";
  const frameAncestors = shopDomain.test(shop)
    ? `https://${shop} https://admin.shopify.com`
    : "'none'";
  const response = next();
  response.headers.set("Content-Security-Policy", `frame-ancestors ${frameAncestors}`);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
