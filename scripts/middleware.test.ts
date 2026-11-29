import { describe, expect, it, vi } from "vitest";

vi.mock("@vercel/functions", () => ({ next: () => new Response() }));

import middleware, { config } from "../middleware";

describe("Donut and Clover account-domain compatibility", () => {
  const paths = ["sign-in", "sign-up", "dashboard", "settings", "handbook", "scanner-results", "clip", "clip.html", "app-sign-in", "app-sign-in.html"];
  it.each(["donut.juanquenga.com", "clover.juanquenga.com"].flatMap((host) => paths.map((path) => [host, path])))(
    "keeps %s/%s on the existing trusted auth origin and preserves the query",
    (host, path) => {
      const response = middleware(new Request(`https://${host}/${path}?code=example&view=photos`));
      expect(response.status).toBe(307);
      expect(response.headers.get("Location")).toBe(`https://voltresale.app/${path}?code=example&view=photos`);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    },
  );

  it.each([
    "https://voltresale.app/dashboard",
    "https://voltresale.app/app-sign-in",
    "https://donut.juanquenga.com/",
    "https://donut.juanquenga.com/privacy",
    "https://donut.juanquenga.com/.well-known/apple-app-site-association",
    "https://donut.juanquenga.com.evil.example/dashboard",
    "https://clover.juanquenga.com/",
    "https://clover.juanquenga.com/privacy",
    "https://clover.juanquenga.com.evil.example/dashboard",
  ])("does not redirect %s", (url) => {
    expect(middleware(new Request(url)).headers.get("Location")).toBeNull();
  });
});

describe("voltresale.app public pages", () => {
  it.each(["/", "/index.html", "/privacy", "/privacy.html", "/privacy/", "/data-sources", "/scanner-demo", "/thankyou"])(
    "moves %s to clover.juanquenga.com",
    (path) => {
      const response = middleware(new Request(`https://voltresale.app${path}?ref=old`));
      expect(response.status).toBe(308);
      expect(response.headers.get("Location")).toBe(`https://clover.juanquenga.com${path}?ref=old`);
    },
  );

  it.each([
    "https://voltresale.app/dashboard",
    "https://voltresale.app/sign-in",
    "https://voltresale.app/app-sign-in.html",
    "https://voltresale.app/clip",
    "https://voltresale.app/settings",
    "https://voltresale.app/privacy-extra",
    "https://clover.juanquenga.com/",
    "https://clover.juanquenga.com/privacy",
  ])("keeps %s where it is", (url) => {
    expect(middleware(new Request(url)).headers.get("Location")).toBeNull();
  });

  it("routes every public page through the middleware", () => {
    expect(config.matcher).toEqual(expect.arrayContaining(["/", "/index.html", "/privacy/:path*", "/privacy.html", "/data-sources/:path*", "/scanner-demo/:path*", "/thankyou/:path*"]));
  });
});

describe("Shopify Admin frame policy", () => {
  it("permits only the requested Shopify store and Shopify Admin", () => {
    const response = middleware(new Request("https://voltresale.app/shopify?shop=demo-shop.myshopify.com"));
    expect(response.headers.get("Content-Security-Policy"))
      .toBe("frame-ancestors https://demo-shop.myshopify.com https://admin.shopify.com");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(config.matcher).toContain("/shopify.html");
  });

  it.each([
    "https://voltresale.app/shopify",
    "https://voltresale.app/shopify?shop=bad.example.com",
    "https://voltresale.app/shopify?shop=demo.myshopify.com.evil.example",
  ])("refuses framing without a valid shop: %s", (url) => {
    const response = middleware(new Request(url));
    expect(response.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
  });
});
