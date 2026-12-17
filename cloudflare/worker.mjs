const canonical = "clover.juanquenga.com";
const account = /^\/(?:sign-in|sign-up|dashboard|settings|handbook|scanner-results)(?:\/|\.html$|$)/;
const shopDomain = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const association = /^\/(?:\.well-known\/)?apple-app-site-association$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    // Do not turn unassigned subdomains (including the retired kiosk) into app origins.
    if (url.hostname.endsWith(".voltresale.app") && url.hostname !== "www.voltresale.app") {
      return new Response(null, { status: 404 });
    }
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (/^\/api\/shopify\/admin\/(status|yesterday|search)$/.test(path)) {
      const headers = new Headers();
      for (const name of ["authorization", "content-type", "origin", "accept"]) {
        if (request.headers.has(name)) headers.set(name, request.headers.get(name));
      }
      const site = local ? "https://adorable-hornet-19.convex.site" : "https://sincere-trout-414.convex.site";
      return fetch(site + path + url.search, {
        method: request.method, headers, body: request.body, redirect: "manual",
      });
    }
    if (/^\/api(?:\/|$)/.test(path)) return new Response(null, { status: 404 });
    if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405 });
    const redirect = (host, target, status) => {
      url.host = host;
      url.protocol = "https:";
      url.pathname = target;
      return new Response(null, { status, headers: { Location: url.href, "Cache-Control": "no-store" } });
    };
    if (/^\/upc-search(?:\/|$)/.test(path)) return redirect(canonical, "/", 308);
    const auth = env.AUTH_HOST === "voltresale.app" ? env.AUTH_HOST : canonical;
    if (/^\/(catalog|api-keys|billing|admin)\/?$/.test(path)) return redirect(auth, "/dashboard", 307);
    const page = /^\/(shopify|clip|app-sign-in)(?:\/|\.html)?$/.exec(path)?.[1];
    const isAssociation = association.test(path);
    const asset = /\.[^/]+$/.test(path) && !path.endsWith(".html");
    // Keep installed clients' universal links and embedded Shopify URLs on their original hosts.
    if (!page && !isAssociation && !asset) {
      const host = account.test(path) ? auth : canonical;
      if (url.hostname !== host && !local) {
        return redirect(host, path, host === canonical && !account.test(path) ? 308 : 307);
      }
    }
    if (path === "/privacy.html") return redirect(canonical, "/privacy", 308);
    if (page) url.pathname = "/" + page + ".html";
    else if (path === "/") url.pathname = "/index.html";
    else if (path === "/brand/donut.svg") url.pathname = "/brand/clover.svg";
    else if (!asset && !isAssociation && !path.endsWith(".html")) url.pathname = "/app.html";
    const response = await env.ASSETS.fetch(new Request(url, request));
    const headers = new Headers(response.headers);
    if (isAssociation) headers.set("Content-Type", "application/json");
    if (page === "shopify") {
      const shop = url.searchParams.get("shop")?.toLowerCase() ?? "";
      const parents = shopDomain.test(shop) ? "https://" + shop + " https://admin.shopify.com" : "'none'";
      headers.set("Content-Security-Policy", "frame-ancestors " + parents);
      headers.set("Cache-Control", "private, no-store");
    }
    if (!asset && !isAssociation && !/^\/(index\.html|privacy\/?)?$/.test(path)) headers.set("X-Robots-Tag", "noindex");
    return new Response(response.body, { status: response.status, headers });
  },
};
