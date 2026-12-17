import { createFileRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { SiteFooter, SiteHeader, supportUrl } from "../site-chrome";

export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [
      {
        name: "description",
        content: "Privacy policy for the Clover Scanner app and Chrome extension.",
      },
    ],
    title: "Privacy Policy - Clover",
  }),
  component: PrivacyPage,
});

function PrivacyPage() {
  return (
    <div className="min-h-screen bg-zinc-50 text-zinc-950">
      <SiteHeader />
      <main className="mx-auto max-w-3xl px-4 py-16 sm:px-6 lg:py-24">
        <p className="text-sm font-semibold uppercase tracking-[0.18em] text-green-700">
          Clover Scanner
        </p>
        <h1 className="mt-3 text-4xl font-bold tracking-tight sm:text-5xl">
          Privacy Policy
        </h1>
        <p className="mt-4 text-sm text-zinc-500">Effective October 25, 2026</p>

        <div className="mt-12 space-y-10 text-base leading-7 text-zinc-700">
          <PolicySection title="What Clover processes">
            <p>
              Clover processes account and workspace identifiers supplied by Clerk,
              anonymous trial identifiers, scanner session metadata, subscription
              status, and the captures you choose to sync. Synced captures may
              include text, barcodes, dictated notes, and photos.
            </p>
          </PolicySection>

          <PolicySection title="How information is used">
            <p>
              Information is used to authenticate you, pair the iPhone app or App
              Clip with the Chrome extension, synchronize your private scanner
              workspace, enforce service limits, restore purchases, prevent abuse,
              and operate and improve Clover.
            </p>
          </PolicySection>

          <PolicySection title="Shopify product audit">
            <p>
              When you install Clover Resale on a Shopify store, Clover stores the
              store&apos;s permanent domain and encrypted Shopify access and refresh
              tokens. Clover uses read-only product access to show products created
              yesterday and to search the store&apos;s catalog. Results can include
              product names, status, prices, inventory, images, SKUs, and condition
              details. Clover does not keep a copy of the product catalog in its
              database or request Shopify customer data.
            </p>
            <p className="mt-3">
              The Shopify Admin app works without a Clover account. If you separately
              connect the Chrome extension, Clover stores that connection under your
              signed-in Clover account. Uninstalling the Shopify app removes saved
              access for that store. You can also disconnect from extension settings.
            </p>
          </PolicySection>

          <PolicySection title="Store handbook">
            <p>
              The Chrome extension&apos;s handbook stores the entries you write,
              such as store phone numbers, addresses, setup guides, and logins
              your team saves, in your signed-in Clover account&apos;s workspace.
              Saved usernames and passwords are encrypted before they are stored,
              are hidden in lists and search, and are decrypted only when someone
              signed in to that account reveals or copies one. Clover does not use
              handbook entries for any other purpose. Deleting an entry removes it.
            </p>
          </PolicySection>

          <PolicySection title="Storage and service providers">
            <p>
              Account authentication is provided by Clerk. Workspace records and
              access state, including encrypted Shopify credentials and handbook
              logins, are stored
              with Convex. Private cloud photos are stored
              in a non-public Cloudflare R2 bucket and are accessed through
              short-lived signed URLs. Apple processes App Store purchases, and
              Cloudflare hosts Clover&apos;s public website. These providers process data
              under their own terms and privacy commitments.
            </p>
          </PolicySection>

          <PolicySection title="Pairing and device access">
            <p>
              Live scanner control uses an encrypted WebRTC connection between
              your devices. Clover&apos;s signaling service exchanges the limited
              connection metadata needed to establish that session. When cloud
              sync is enabled, captures you send are also copied to your authenticated
              workspace so they can appear on your other devices.
            </p>
          </PolicySection>

          <PolicySection title="Sharing and sale of data">
            <p>
              Clover does not sell your personal information. Information is shared
              only with the service providers needed to operate Clover, when you direct
              us to share it, or when disclosure is required by law or necessary to
              protect the service and its users.
            </p>
          </PolicySection>

          <PolicySection title="Your choices">
            <p>
              You control which captures are sent to Clover and can delete results
              from the workspace interface. You can manage or cancel a Clover Pro
              subscription through your Apple Account. To request access to or
              deletion of account data, contact us through the support link below.
            </p>
          </PolicySection>

          <PolicySection title="Security and retention">
            <p>
              Clover uses scoped credentials, authenticated workspace boundaries,
              private object storage, and encrypted transport to protect data. Data
              is retained while needed to provide the service, resolve disputes,
              meet legal obligations, and maintain security. No system can guarantee
              absolute security.
            </p>
          </PolicySection>

          <PolicySection title="Children and changes">
            <p>
              Clover is not directed to children under 13. We may update this policy
              as the service changes; the effective date above identifies the latest
              version.
            </p>
          </PolicySection>

          <PolicySection title="Contact">
            <p>
              Send privacy requests to{` `}
              <a className="font-semibold text-green-700 underline" href="mailto:juanquenga@gmail.com">
                juanquenga@gmail.com
              </a>
              . For other questions, visit{` `}
              <a className="font-semibold text-green-700 underline" href={supportUrl}>
                Clover support
              </a>.
            </p>
          </PolicySection>
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}

function PolicySection({
  children,
  title,
}: Readonly<{ children: ReactNode; title: string }>) {
  return (
    <section>
      <h2 className="text-xl font-semibold text-zinc-950">{title}</h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}
