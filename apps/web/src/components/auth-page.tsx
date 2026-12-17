import { useEffect, useState, type ReactNode } from "react";

import { authConfigured } from "./app-providers";
import "./auth-page.css";

function BrandLink() {
  return (
    <a href="/" className="inline-flex w-fit items-center gap-2 text-xl font-semibold tracking-tight">
      <img src="/brand/clover.svg" alt="" className="size-9" />
      Clover
    </a>
  );
}

function CloverArtwork() {
  // Offset translucent impressions of the brand mark, from the back to the face.
  return (
    <div className="auth-clover" aria-hidden="true">
      {Array.from({ length: 12 }, (_, index) => (
        <span
          key={index}
          style={{
            transform: `rotate(${index * 4 - 51}deg) translateY(${(11 - index) * 1.25}%)`,
            opacity: 0.22 + index * 0.06,
          }}
        />
      ))}
    </div>
  );
}

export function AuthPage({
  children,
  title,
}: {
  children: ReactNode;
  title: ReactNode;
}) {
  // Clerk's widgets render their own DOM, so they stay out of the prerendered
  // markup and mount only once the browser has taken over.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  return (
    <main className="min-h-screen bg-zinc-50 text-zinc-950 lg:grid lg:grid-cols-[1.05fr_1fr]">
      <section className="auth-panel hidden flex-col text-white lg:flex">
        <BrandLink />
        <div className="my-auto py-8">
          <CloverArtwork />
          <h2 className="text-[clamp(3rem,4.6vw,5.5rem)] font-medium leading-[1.02] tracking-[-0.055em]">
            {title}
          </h2>
          <p className="mt-5 max-w-sm text-base leading-relaxed text-emerald-50/70">
            Scan barcodes, text, and photos on your iPhone. Pick up where you left off in Chrome.
          </p>
        </div>
        <div className="flex gap-6 text-sm text-emerald-50/65">
          <a className="hover:text-white" href="/privacy">Privacy</a>
          <a className="hover:text-white" href="https://github.com/JuanQuenga/Clover/issues">Support</a>
        </div>
      </section>

      <section className="relative flex min-h-screen flex-col justify-center px-4 py-12 sm:px-8 lg:px-14">
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_70%_45%_at_50%_0%,rgba(16,185,129,0.10),transparent),radial-gradient(ellipse_50%_35%_at_100%_100%,rgba(16,185,129,0.06),transparent)]" />
        <div className="relative mb-8 flex justify-center lg:hidden">
          <BrandLink />
        </div>
        <div className="relative mx-auto w-full max-w-[25rem]">
          {!authConfigured ? (
            <AuthUnavailable />
          ) : mounted ? (
            children
          ) : (
            <div className="h-[26rem] animate-pulse rounded-[1.2rem] bg-zinc-200/60" />
          )}
        </div>
      </section>
    </main>
  );
}

export function AuthUnavailable() {
  return (
    <div className="rounded-[1.2rem] border border-amber-200 bg-amber-50 p-5">
      <h2 className="text-sm font-semibold text-amber-900">
        Sign-in is not configured
      </h2>
      <p className="mt-2 text-sm leading-6 text-amber-800">
        This build was made without a Clerk publishable key, so accounts are
        unavailable. Set <code>VITE_CLERK_PUBLISHABLE_KEY</code> and rebuild.
      </p>
    </div>
  );
}
