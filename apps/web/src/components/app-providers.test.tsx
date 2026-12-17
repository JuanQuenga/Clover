import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../lib/env", () => ({ CLERK_PUBLISHABLE_KEY: "pk_live_" + btoa("clerk.clover.juanquenga.com$") }));
vi.mock("@clerk/clerk-react", () => ({
  ClerkProvider: ({ children }: { children: React.ReactNode }) => <div data-clerk-provider>{children}</div>,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each(["voltresale.app", "donut.juanquenga.com"])(
  "renders Clover's public site without initializing Clerk on %s",
  async (hostname) => {
    vi.stubGlobal("window", { location: { hostname } });
    const { AppProviders, authConfigured } = await import("./app-providers");
    expect(authConfigured).toBe(false);
    expect(renderToStaticMarkup(<AppProviders><p>Clover</p></AppProviders>)).toBe("<p>Clover</p>");
  },
);

it("keeps the existing Clerk provider on the trusted account origin", async () => {
  vi.stubGlobal("window", { location: { hostname: "clover.juanquenga.com" } });
  const { AppProviders, authConfigured } = await import("./app-providers");
  expect(authConfigured).toBe(true);
  expect(renderToStaticMarkup(<AppProviders><p>Clover</p></AppProviders>)).toContain("data-clerk-provider");
});

it("accepts a Clover production key only on Clover", async () => {
  const { acceptsClerkHost } = await import("./app-providers");
  const key = "pk_live_" + btoa("clerk.clover.juanquenga.com$");
  expect(acceptsClerkHost(key, "clover.juanquenga.com")).toBe(true);
  expect(acceptsClerkHost(key, "voltresale.app")).toBe(false);
  expect(acceptsClerkHost(key, "clover.juanquenga.com.evil.test")).toBe(false);
});
