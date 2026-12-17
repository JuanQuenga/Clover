import assert from "node:assert/strict";
import test from "node:test";
import worker from "../cloudflare/worker.mjs";

const site = "clover.juanquenga.com";
const legacy = "voltresale.app";
function visit(host, path, AUTH_HOST = legacy) {
  return worker.fetch(new Request("https://" + host + path), {
    AUTH_HOST,
    ASSETS: { fetch: req => new Response(new URL(req.url).pathname) },
  });
}

test("account URLs follow the configured Clerk host in either phase", async () => {
  for (const auth of [legacy, site]) {
    for (const host of [site, legacy, "donut.juanquenga.com"]) {
      for (const page of ["sign-in", "sign-up", "dashboard", "settings", "handbook", "scanner-results"]) {
        const path = "/" + page + "?next=one%20two";
        const r = await visit(host, path, auth);
        if (host === auth) assert.equal(await r.text(), "/app.html");
        else {
          assert.equal(r.status, 307);
          assert.equal(r.headers.get("location"), "https://" + auth + path);
          assert.equal(r.headers.get("cache-control"), "no-store");
        }
      }
    }
  }
});

test("legacy public URLs move to Clover and assets remain accessible", async () => {
  for (const host of [legacy, "donut.juanquenga.com", "www.voltresale.app"]) {
    for (const path of ["/", "/privacy", "/scanner-demo", "/data-sources", "/thankyou"]) {
      assert.equal((await visit(host, path)).headers.get("location"), "https://" + site + path);
    }
    assert.equal(await (await visit(host, "/assets/main.js")).text(), "/assets/main.js");
  }
  assert.equal((await visit("pm.voltresale.app", "/")).status, 404);
  assert.equal((await visit(site, "/api/unknown")).status, 404);
});

test("Apple association and launch paths never redirect", async () => {
  for (const host of [legacy, site, "donut.juanquenga.com"]) {
    for (const path of ["/.well-known/apple-app-site-association", "/apple-app-site-association"]) {
      const r = await visit(host, path);
      assert.equal(r.headers.get("content-type"), "application/json");
      assert.equal(await r.text(), path);
    }
    for (const path of ["/clip", "/app-sign-in"]) {
      assert.equal(await (await visit(host, path)).text(), path + ".html");
    }
  }
});

test("only a valid Shopify store may frame the embedded page", async () => {
  for (const path of ["/shopify", "/shopify/", "/shopify.html"]) {
    for (const shop of ["", "example.com", "demo.myshopify.com.evil", "demo.myshopify.com"]) {
      const r = await visit(site, path + "?shop=" + shop);
      const ancestors = shop === "demo.myshopify.com" ? "https://demo.myshopify.com https://admin.shopify.com" : "'none'";
      assert.equal(r.headers.get("content-security-policy"), "frame-ancestors " + ancestors);
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.equal(await r.text(), "/shopify.html");
    }
  }
});
