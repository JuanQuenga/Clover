import { useEffect, useState, type PointerEvent, type ReactNode } from "react";

import { authConfigured } from "./app-providers";
import { ScanIllustration } from "./scan-illustration";
import "./auth-page.css";

function trackPointer(event: PointerEvent<HTMLElement>) {
  if (event.pointerType !== "mouse") return;
  const panel = event.currentTarget;
  const bounds = panel.getBoundingClientRect();
  panel.style.setProperty("--pointer-x", String((event.clientX - bounds.left) / bounds.width));
  panel.style.setProperty("--pointer-y", String((event.clientY - bounds.top) / bounds.height));
}

function resetPointer(event: PointerEvent<HTMLElement>) {
  event.currentTarget.style.removeProperty("--pointer-x");
  event.currentTarget.style.removeProperty("--pointer-y");
}

function BrandLink() {
  return (
    <a href="/" className="inline-flex w-fit items-center gap-2 text-xl font-semibold tracking-tight">
      <img src="/brand/clover.svg" alt="" className="size-9" />
      Clover
    </a>
  );
}

export function AuthPage({ children }: { children: ReactNode }) {
  // Clerk's widgets render their own DOM, so they stay out of the prerendered
  // markup and mount only once the browser has taken over.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  return (
    <main className="min-h-screen bg-white text-zinc-950 lg:grid lg:grid-cols-2">
      <section
        className="auth-panel hidden flex-col text-white lg:flex"
        onPointerMove={trackPointer}
        onPointerLeave={resetPointer}
        onPointerCancel={resetPointer}
      >
        <BrandLink />
        <div className="my-auto py-9">
          <ScanIllustration />
          <h2 className="max-w-[16ch] text-balance text-[clamp(2.75rem,4vw,5rem)] font-semibold leading-[1.06] tracking-[-0.045em]">
            The fastest way to resell electronics.
          </h2>
        </div>
        <div className="flex gap-6 text-sm text-zinc-400">
          <a className="hover:text-white" href="/privacy">Privacy</a>
          <a className="hover:text-white" href="https://github.com/JuanQuenga/Clover/issues">Support</a>
        </div>
      </section>

      <section className="relative flex min-h-screen flex-col justify-center px-4 py-12 sm:px-8 lg:px-14">
        <div className="relative mb-8 flex justify-center lg:hidden">
          <BrandLink />
        </div>
        <div className="auth-form mx-auto w-full max-w-[23rem]">
          {!authConfigured ? (
            <AuthUnavailable />
          ) : mounted ? (
            children
          ) : (
            <div className="h-[26rem] rounded-[1.2rem] bg-zinc-200/60" />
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
