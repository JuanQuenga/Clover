import { subscribeWorkspaceHeadDelta, fetchWorkspaceHeadDelta } from "@volt/scanner-protocol";
import type { createClerkClient } from "@clerk/chrome-extension/client";
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { CLERK_PUBLISHABLE_KEY, convexDeploymentUrlFromHttpActionsUrl } from "../access/config";
import { offscreenStorageCache } from "./offscreen-storage-cache";
import { getMobileScannerExtensionIdentity } from "../domain/mobile-scanner-identity";
import { EXTENSION_SCANNER_SIGNAL_URL } from "../domain/mobile-scanner-signal-url";
import type { ShopifyProductDetails } from "../domain/shopify-audit";
import type { FrontInventory } from "../domain/front-of-store";
import {
  clearComputerRegistrationCache,
  COMPUTER_REGISTRATION_INTERVAL_MS,
  registerComputer,
} from "../cloud-scanner/computer-registration";
import { createComputerRegistrationHeartbeat } from "../cloud-scanner/computer-registration-heartbeat";

type ExtensionSettingsRecord = {
  payload: string;
  revision: number;
  updatedAt: number;
};

const getExtensionSettingsReference = makeFunctionReference<
  "query",
  Record<string, never>,
  { subject: string; value: ExtensionSettingsRecord | null }
>("extensionSettings:get");
const saveExtensionSettingsReference = makeFunctionReference<
  "mutation",
  { payload: string; expectedRevision: number | null; expectedSubject: string },
  ExtensionSettingsRecord
>("extensionSettings:save");
const shopifyStartConnectReference = makeFunctionReference<
  "action", { shop: string }, { url: string; browserCookie: { url: string; name: string; value: string } }
>("shopifyAudit:startConnect");
const shopifyGetConnectionReference = makeFunctionReference<
  "query", Record<string, never>, { shop: string } | null
>("shopifyAudit:getConnection");
const shopifyListConnectionsReference = makeFunctionReference<
  "query", Record<string, never>, Array<{ shop: string }>
>("shopifyAudit:listConnections");
const shopifyDisconnectReference = makeFunctionReference<
  "mutation", { shop?: string }, null
>("shopifyAudit:disconnect");
const shopifyListYesterdayReference = makeFunctionReference<
  "action", { startUtc: string; endUtc: string; date: string; shop?: string },
  { shop: string; date: string; products: Array<{ id: string; title: string; status: string; url: string }> }
>("shopifyAudit:listYesterday");
const shopifySearchProductsReference = makeFunctionReference<
  "action", { query: string; shop?: string },
  { shop: string; products: Array<{ id: string; title: string; status: string; totalInventory: number; url: string; imageUrl: string | null; price: string | null; currencyCode: string | null; condition: string | null; sku: string | null }> }
>("shopifyAudit:searchProducts");
const shopifyProductDetailsReference = makeFunctionReference<
  "action", { productIds: string[]; shop?: string },
  { shop: string; products: ShopifyProductDetails[] }
>("shopifyAudit:productDetails");
const shopifyListFrontInventoryReference = makeFunctionReference<
  "action", { shop?: string }, FrontInventory
>("shopifyAudit:listFrontInventory");
const shopifySetFrontLocationReference = makeFunctionReference<
  "action",
  { productId: string; variantId: string; locationCode: string; shop?: string },
  { shop: string; productId: string; variantId: string; sku: string; locationCode: string }
>("shopifyAudit:setFrontItemLocation");
const shopifyListHiddenProductsReference = makeFunctionReference<
  "query", { shop?: string }, Array<{ id: string; title: string }>
>("shopifyAudit:listHiddenProducts");
const shopifySetProductHiddenReference = makeFunctionReference<
  "mutation", { productId: string; title: string; hidden: boolean; shop?: string }, null
>("shopifyAudit:setProductHidden");
type SyncedPref = { value: string; editedAt: number };
const getRetailPrefsReference = makeFunctionReference<
  "query", { shop: string }, { layout: SyncedPref | null; locations: SyncedPref | null } | null
>("prefSync:getRetailPrefs");
const setRetailPrefReference = makeFunctionReference<
  "mutation", { shop: string; field: "layout" | "locations"; value: string; editedAt: number; live?: boolean }, SyncedPref
>("prefSync:setRetailPref");
const getBrandPrefReference = makeFunctionReference<"query", Record<string, never>, SyncedPref | null>("prefSync:getBrandPref");
const setBrandPrefReference = makeFunctionReference<"mutation", { value: string; editedAt: number; live?: boolean }, SyncedPref>("prefSync:setBrandPref");
// Without a shop, the backend uses the account's first-connected store.
const forShop = (shop: string | undefined) => (shop ? { shop } : {});

export function objectFrom(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
// "unknown" means we could not reach Clerk, not that the user signed out.
// The two must stay distinct: a sign-out wipes the local result history, so
// treating a failed handshake as one destroys already-synced captures.
type ClerkAuthState =
  | { status: "signed-in"; token: string }
  | { status: "signed-out" }
  | { status: "unknown" };

const SIGNED_OUT_RECHECK_MS = 60_000;
const SIGN_IN_SETTLE_MS = 6_000;
const SIGN_IN_SETTLE_POLL_MS = 50;
const RECONCILE_INTERVAL_MS = 120_000;

// createClerkClient({ background: true }) performs a full Frontend API
// handshake on every call, so the reconcile loop must reuse one client instead
// of minting one every 15s and getting rate limited into a permanent outage.
let backgroundClerkPromise: Promise<Awaited<
  ReturnType<typeof createClerkClient>
>> | null = null;
let lastSignedOutAt = 0;

// Offscreen documents get only the messaging half of chrome.runtime, so
// getManifest is absent here — and Clerk calls it to check that "storage" is
// permitted before it will mint a token, so every token fetch died on a
// TypeError. The document can still read the manifest over its own origin,
// which is the same file Clerk would have been handed anyway.
let manifestAccessPromise: Promise<void> | null = null;

// The chrome types agree it is absent, so the patch goes through a structural
// view of runtime rather than pretending the declared surface has it.
type ManifestReader = { getManifest?: () => unknown };

function ensureManifestAccess(): Promise<void> {
  const runtime: ManifestReader = chrome.runtime;
  if (typeof runtime.getManifest === "function") return Promise.resolve();
  if (!manifestAccessPromise) {
    manifestAccessPromise = fetch("/manifest.json")
      .then((response) => response.json())
      .then((manifest: unknown) => {
        runtime.getManifest = () => manifest;
      })
      .catch((error: unknown) => {
        manifestAccessPromise = null;
        throw error;
      });
  }
  return manifestAccessPromise;
}

export function backgroundClerkClient() {
  if (!backgroundClerkPromise) {
    // Imported lazily: clerk-js is by far the heaviest thing this document
    // touches, and pulling it into the startup path delayed the message
    // listener past the service worker's readiness ping, which then tore the
    // document down as broken. Nothing here is needed until a token is minted.
    //
    // The cookie handshake is deliberately left unconfigured: offscreen
    // documents have no chrome.cookies to run it with. Clerk instead reads the
    // client JWT the service worker mirrors into chrome.storage.local, which is
    // what puts this document on the same account as every other Volt surface.
    // It reads it through storageCache, because chrome.storage is missing here
    // too and Clerk's default cache goes straight to browser.storage.local.
    backgroundClerkPromise = ensureManifestAccess()
      .then(() => import("@clerk/chrome-extension/client"))
      .then((clerk) =>
        clerk.createClerkClient({
          publishableKey: CLERK_PUBLISHABLE_KEY,
          background: true,
          storageCache: offscreenStorageCache,
        }),
      )
      .catch((error: unknown) => {
        backgroundClerkPromise = null;
        throw error;
      });
  }
  return backgroundClerkPromise;
}

async function resolveClerkAuth(forceRefresh = false): Promise<ClerkAuthState> {
  if (!CLERK_PUBLISHABLE_KEY) return { status: "unknown" };
  if (!forceRefresh && !backgroundClerkPromise && Date.now() - lastSignedOutAt < SIGNED_OUT_RECHECK_MS) {
    return { status: "signed-out" };
  }
  try {
    const clerk = await backgroundClerkClient();
    if (!clerk.session) {
      // Drop the cached client so a later sign-in is picked up, but rate limit
      // how often the signed-out state is re-verified against Clerk.
      backgroundClerkPromise = null;
      lastSignedOutAt = Date.now();
      return { status: "signed-out" };
    }
    const token = await clerk.session.getToken({
      template: "convex",
      organizationId: clerk.organization?.id,
      ...(forceRefresh ? { skipCache: true } : {}),
    });
    if (!token) {
      backgroundClerkPromise = null;
      return { status: "unknown" };
    }
    lastSignedOutAt = 0;
    return { status: "signed-in", token };
  } catch (error) {
    console.warn("[Volt Cloud Workspace] Clerk token fetch failed", error);
    backgroundClerkPromise = null;
    return { status: "unknown" };
  }
}

export async function getClerkToken(options?: { forceRefreshToken?: boolean }) {
  const auth = await resolveClerkAuth(options?.forceRefreshToken === true);
  return auth.status === "signed-in" ? auth.token : null;
}

function clerkSubjectFromToken(token: string | null) {
  if (!token) return null;
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")));
    const record = objectFrom(decoded);
    return typeof record?.sub === "string" && record.sub ? record.sub : null;
  } catch {
    return null;
  }
}

export class CloudWorkspaceSubscriptions {
  private readonly client = new ConvexClient(
    convexDeploymentUrlFromHttpActionsUrl(EXTENSION_SCANNER_SIGNAL_URL),
  );
  private workspaceSnapshotUnsubscribe: (() => void) | null = null;
  private cursorDeliveriesUnsubscribe: (() => void) | null = null;
  private dictationDraftsUnsubscribe: (() => void) | null = null;
  private signInRequestsUnsubscribe: (() => void) | null = null;
  private computerRegistrationHeartbeat: ReturnType<
    typeof createComputerRegistrationHeartbeat
  > | null = null;
  private installationId: string | null = null;
  private clerkSubject: string | null = null;
  private hasReconciledSubject = false;
  private lastSnapshot: unknown = null;
  private started = false;
  private reconciling: Promise<void> | null = null;
  private reconcileAgain = false;
  private accountEpoch: string | null = null;
  private acceptedClientSubject: string | null = null;

  constructor() {
    this.armClientAuth();
  }

  // ConvexClient auth is not self-healing: if the fetcher returns null at
  // setAuth time (plus one forced refetch), the client settles into noAuth
  // and never calls the fetcher again. Re-arming is the only way back.
  private armClientAuth() {
    this.acceptedClientSubject = null;
    this.client.setAuth(getClerkToken, (authenticated) => {
      const claims = this.client.getAuth()?.decoded;
      this.acceptedClientSubject = authenticated && typeof claims?.sub === "string" ? claims.sub : null;
      void this.reconcileAuthentication();
    });
  }

  private clientAuthSubject() {
    return this.acceptedClientSubject;
  }

  // Shopify calls come from someone clicking a button, so they must not fail
  // just because this document hasn't caught up with a session Clerk already
  // has. A reconcile pass can return before that: before the background has
  // assigned an account epoch, while the Convex client is still confirming
  // the token (or stuck in noAuth from a check made before sign-in), or
  // inside the signed-out recheck window. Wait briefly for it instead.
  private async requireSignedIn(message: string, options: { fresh?: boolean } = {}): Promise<string> {
    const deadline = Date.now() + SIGN_IN_SETTLE_MS;
    lastSignedOutAt = 0;
    // Fast path for read-only calls: when Clerk's cached session already matches
    // the authenticated Convex client, avoid a live Clerk round trip. Mutating
    // callers pass `fresh: true` to force a live verification first.
    if (!options.fresh) {
      const cached = await resolveClerkAuth(false);
      if (cached.status === "signed-in") {
        const cachedSubject = clerkSubjectFromToken(cached.token);
        if (cachedSubject && this.clientAuthSubject() === cachedSubject) {
          return cachedSubject;
        }
      } else if (cached.status === "signed-out") {
        throw new Error(message);
      }
    }
    let armed = false;
    for (;;) {
      await this.reconcileAuthentication();
      const auth = await resolveClerkAuth(options.fresh === true);
      if (auth.status === "signed-out") throw new Error(message);
      const subject = auth.status === "signed-in" ? clerkSubjectFromToken(auth.token) : null;
      if (subject && this.clientAuthSubject() === subject) return subject;
      if (Date.now() >= deadline) throw new Error(message);
      if (subject && !armed) {
        armed = true;
        this.armClientAuth();
      }
      await new Promise((resolve) => setTimeout(resolve, SIGN_IN_SETTLE_POLL_MS));
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    void this.reconcileAuthentication();
    if (typeof window !== "undefined") {
      window.setInterval(() => {
        void this.reconcileAuthentication();
      }, RECONCILE_INTERVAL_MS);
    }
  }

  // The service worker owns the mirrored client JWT and tells this document
  // when it changes; watching chrome.storage from here is not an option since
  // the API is absent. The cached Clerk client holds the old session, so it has
  // to be dropped before the account change can take effect.
  accountChanged(epoch: string, force = true) {
    if (this.accountEpoch === epoch && !force) return this.reconcileAuthentication();
    if (this.accountEpoch !== epoch) {
      this.accountEpoch = epoch;
      this.stopSubscriptions();
      this.clerkSubject = null;
      this.hasReconciledSubject = false;
      this.lastSnapshot = null;
    }
    backgroundClerkPromise = null;
    lastSignedOutAt = 0;
    return this.reconcileAuthentication();
  }

  private stopSubscriptions() {
    this.workspaceSnapshotUnsubscribe?.();
    this.cursorDeliveriesUnsubscribe?.();
    this.dictationDraftsUnsubscribe?.();
    this.signInRequestsUnsubscribe?.();
    this.workspaceSnapshotUnsubscribe = null;
    this.cursorDeliveriesUnsubscribe = null;
    this.dictationDraftsUnsubscribe = null;
    this.signInRequestsUnsubscribe = null;
    this.computerRegistrationHeartbeat?.stop();
    this.computerRegistrationHeartbeat = null;
    this.installationId = null;
    void clearComputerRegistrationCache();
  }

  private async registerComputer() {
    if (!this.installationId || !this.clerkSubject) throw new Error("Cloud workspace is not signed in.");
    return await registerComputer(this.client, { subject: this.clerkSubject });
  }

  private startComputerRegistration() {
    this.computerRegistrationHeartbeat?.stop();
    this.computerRegistrationHeartbeat = createComputerRegistrationHeartbeat({
      attempt: () => this.registerComputer(),
      intervalMs: COMPUTER_REGISTRATION_INTERVAL_MS,
      retryDelayMs: 5_000,
      timers: {
        setInterval: (callback, delayMs) => Number(globalThis.setInterval(callback, delayMs)),
        clearInterval: (id) => globalThis.clearInterval(id),
        setTimeout: (callback, delayMs) => Number(globalThis.setTimeout(callback, delayMs)),
        clearTimeout: (id) => globalThis.clearTimeout(id),
      },
      onError: (error) => {
        console.warn("[Volt Cloud Workspace] computer registration failed", error);
      },
    });
    this.computerRegistrationHeartbeat.start();
  }

  private async reconcileAuthenticationNow() {
    const epoch = this.accountEpoch;
    if (epoch === null) return;
    const auth = await resolveClerkAuth();
    if (epoch !== this.accountEpoch) return;
    // A transient Clerk failure must not tear down subscriptions or report a
    // sign-out to the background — the next pass retries with state intact.
    if (auth.status === "unknown") return;
    const token = auth.status === "signed-in" ? auth.token : null;
    const subject = clerkSubjectFromToken(token);
    const subscriptionsActive =
      this.workspaceSnapshotUnsubscribe !== null
      && this.cursorDeliveriesUnsubscribe !== null
      && this.dictationDraftsUnsubscribe !== null
      && this.signInRequestsUnsubscribe !== null;
    const clientAuthenticated = subject !== null && this.clientAuthSubject() === subject;
    if (
      this.hasReconciledSubject
      && subject === this.clerkSubject
      && (subject === null || (subscriptionsActive && clientAuthenticated))
    ) return;

    this.stopSubscriptions();
    if (subject !== null && !clientAuthenticated) {
      this.armClientAuth();
      return;
    }
    const accountResponse = await chrome.runtime.sendMessage({
      action: "workspaceOffscreenAccountChanged",
      subject,
      accountEpoch: epoch,
    });
    const accountRecord = objectFrom(accountResponse);
    if (epoch !== this.accountEpoch) return;
    if (accountRecord?.success !== true) {
      console.warn(
        "[Volt Cloud Workspace] account sync rejected",
        typeof accountRecord?.error === "string" ? accountRecord.error : "no_response",
      );
      return;
    }

    this.clerkSubject = subject;
    this.hasReconciledSubject = true;
    this.lastSnapshot = null;
    if (!subject) {
      // Signed out: drop the Convex client's last login too, so nothing can
      // still run as the previous account. Re-arming fetches no token.
      if (this.acceptedClientSubject !== null) this.armClientAuth();
      // Not an error on its own — but this document reads the account from the
      // cookie the service worker mirrors into storage, so it can sit here
      // signed out while the panel is signed in perfectly well. Nothing else
      // reports that split, and it is the difference between a computer the
      // phone can see and one it cannot.
      console.warn(
        "[Volt Cloud Workspace] offscreen has no Clerk session; this computer will not register from here",
      );
      return;
    }

    const identity = await getMobileScannerExtensionIdentity();
    if (epoch !== this.accountEpoch) return;
    this.installationId = identity.installId;
    const snapshotSubject = this.clerkSubject;
    this.workspaceSnapshotUnsubscribe = subscribeWorkspaceHeadDelta({
      subscribeHead: (onValue, onError) => this.client.onUpdate(api.cloudWorkspace.workspaceSyncHead, {}, onValue, onError),
      fetchDelta: (args) => this.client.query(api.cloudWorkspace.workspaceDeltaPage, args),
      onSnapshot: (snapshot) => {
        this.lastSnapshot = snapshot;
        void chrome.runtime.sendMessage({
          action: "workspaceOffscreenSnapshotChanged",
          subject: snapshotSubject,
          accountEpoch: epoch,
          snapshot,
        }).catch(() => undefined);
      },
      onError: (error) => {
        console.warn("[Volt Cloud Workspace] snapshot subscription failed", error);
      },
    });
    this.cursorDeliveriesUnsubscribe = this.client.onUpdate(
      api.cloudWorkspace.pendingCursorDeliveries,
      { installationId: identity.installId },
      (deliveries) => {
        void chrome.runtime.sendMessage({
          action: "workspaceOffscreenCursorDeliveriesChanged",
          subject: snapshotSubject,
          accountEpoch: epoch,
          deliveries,
        }).catch(() => undefined);
      },
      (error) => console.warn("[Volt Cloud Workspace] cursor subscription failed", error),
    );
    this.dictationDraftsUnsubscribe = this.client.onUpdate(
      api.cloudWorkspace.liveDictationDraftsForComputer,
      { installationId: identity.installId },
      (drafts) => {
        void chrome.runtime.sendMessage({
          action: "workspaceOffscreenDictationDraftsChanged",
          subject: snapshotSubject,
          accountEpoch: epoch,
          drafts,
        }).catch(() => undefined);
      },
      (error) => console.warn("[Volt Cloud Workspace] dictation subscription failed", error),
    );
    // iPhone QR sign-in requests for this account; the background turns each
    // one into a notification.
    this.signInRequestsUnsubscribe = this.client.onUpdate(
      api.mobileSignIn.pendingForComputer,
      {},
      (requests) => {
        void chrome.runtime.sendMessage({
          action: "workspaceOffscreenSignInRequestsChanged",
          subject: snapshotSubject,
          accountEpoch: epoch,
          requests,
        }).catch(() => undefined);
      },
      (error) => console.warn("[Volt Cloud Workspace] sign-in request subscription failed", error),
    );
    this.startComputerRegistration();
  }

  reconcileAuthentication() {
    // A request landing while a pass is in flight must trigger one more full
    // pass, not coalesce into the current one — the in-flight pass may have
    // already read stale auth state (e.g. setAuth's onChange fires mid-pass).
    if (this.reconciling) {
      this.reconcileAgain = true;
      return this.reconciling;
    }
    this.reconciling = this.reconcileAuthenticationNow()
      // An unexpected throw anywhere in the pass used to reject into nothing and
      // leave the workspace unsubscribed until the next service worker restart.
      .catch((error: unknown) => {
        console.warn("[Volt Cloud Workspace] auth reconcile failed", error);
      })
      .finally(() => {
        this.reconciling = null;
        if (this.reconcileAgain) {
          this.reconcileAgain = false;
          void this.reconcileAuthentication();
        }
      });
    return this.reconciling;
  }

  async reconcileSnapshot() {
    await this.reconcileAuthentication();
    const accountEpoch = this.accountEpoch;
    const subject = this.clerkSubject;
    const envelope = (snapshot: unknown) => ({ snapshot, subject, accountEpoch });
    if (!subject) return envelope(null);
    try {
      const snapshot = await fetchWorkspaceHeadDelta((args) => this.client.query(api.cloudWorkspace.workspaceDeltaPage, args));
      if (this.clerkSubject !== subject || this.accountEpoch !== accountEpoch) return envelope(null);
      this.lastSnapshot = snapshot;
      return envelope(snapshot);
    } catch (error) {
      if (this.clerkSubject !== subject || this.accountEpoch !== accountEpoch) return envelope(null);
      if (this.lastSnapshot !== null) return envelope(this.lastSnapshot);
      throw error;
    }
  }

  async createEnrollment(label: string) {
    await this.reconcileAuthentication();
    if (!this.clerkSubject) throw new Error("Cloud workspace is not signed in.");
    return this.client.mutation(api.cloudWorkspace.createEnrollment, {
      kind: "ios",
      label,
    });
  }

  async issueMobileSignInQr(requestId: string) {
    await this.requireSignedIn("Sign in to Clover in Chrome to show this QR code.");
    return this.client.mutation(api.mobileSignIn.issueQr, {
      requestId: requestId as Id<"mobileSignInRequests">,
    });
  }

  async dismissMobileSignIn(requestId: string) {
    await this.requireSignedIn("Sign in to Clover in Chrome first.");
    return this.client.mutation(api.mobileSignIn.dismiss, {
      requestId: requestId as Id<"mobileSignInRequests">,
    });
  }

  async createPhotoDownloadUrl(batchId: string, resultId: string) {
    if (!this.clerkSubject) await this.reconcileAuthentication();
    if (!this.clerkSubject) throw new Error("Cloud workspace is not signed in.");
    return this.client.action(api.cloudWorkspace.createPhotoDownloadUrl, {
      batchId,
      resultId,
    });
  }

  async deleteWorkspaceResults(resultIds: string[]) {
    await this.reconcileAuthentication();
    if (!this.clerkSubject) throw new Error("Cloud workspace is not signed in.");
    return this.client.mutation(api.cloudWorkspace.deleteWorkspaceResults, { resultIds });
  }

  async restoreWorkspaceResults(resultIds: string[]) {
    await this.reconcileAuthentication();
    if (!this.clerkSubject) throw new Error("Cloud workspace is not signed in.");
    return this.client.mutation(api.cloudWorkspace.restoreWorkspaceResults, { resultIds });
  }

  async getExtensionSettings() {
    await this.reconcileAuthentication();
    const subject = this.clerkSubject;
    if (!this.hasReconciledSubject) throw new Error("Cloud settings account is still being verified.");
    if (!subject) return { value: null, subject: null };
    const result = await this.client.query(getExtensionSettingsReference, {});
    if (result.subject !== subject) throw new Error("Cloud settings account changed. Try again.");
    return result.value ? { ...result.value, subject } : { value: null, subject };
  }

  async saveExtensionSettings(payload: string, expectedRevision: number | null, expectedSubject: string) {
    await this.reconcileAuthentication();
    const subject = this.clerkSubject;
    if (!subject) throw new Error("Cloud settings require a signed-in account.");
    if (expectedSubject !== subject) {
      throw new Error("stale_extension_settings_subject");
    }
    const value = await this.client.mutation(saveExtensionSettingsReference, {
      payload,
      expectedRevision,
      expectedSubject: subject,
    });
    return { ...value, subject };
  }

  async getShopifyConnection() {
    await this.requireSignedIn("Sign in to Clover before connecting Shopify.");
    return this.client.query(shopifyGetConnectionReference, {});
  }

  async listShopifyConnections() {
    await this.requireSignedIn("Sign in to Clover before connecting Shopify.");
    return this.client.query(shopifyListConnectionsReference, {});
  }

  async startShopifyConnection(shop: string) {
    await this.requireSignedIn("Sign in to Clover before connecting Shopify.", { fresh: true });
    return this.client.action(shopifyStartConnectReference, { shop });
  }

  async disconnectShopify(shop?: string) {
    await this.requireSignedIn("Sign in to Clover before disconnecting Shopify.", { fresh: true });
    return this.client.mutation(shopifyDisconnectReference, forShop(shop));
  }

  async listShopifyYesterday(startUtc: string, endUtc: string, date: string, shop?: string) {
    await this.requireSignedIn("Sign in to Clover before auditing Shopify.");
    return this.client.action(shopifyListYesterdayReference, { startUtc, endUtc, date, ...forShop(shop) });
  }

  async searchShopifyProducts(query: string, shop?: string) {
    await this.requireSignedIn("Sign in to Clover before searching Shopify.");
    return this.client.action(shopifySearchProductsReference, { query, ...forShop(shop) });
  }

  async getShopifyProductDetails(productIds: string[], shop?: string) {
    await this.requireSignedIn("Sign in to Clover before comparing Shopify products.");
    return this.client.action(shopifyProductDetailsReference, { productIds, ...forShop(shop) });
  }

  async listShopifyFrontInventory(shop?: string) {
    await this.requireSignedIn("Sign in to Clover before loading Retail.");
    return this.client.action(shopifyListFrontInventoryReference, forShop(shop));
  }

  async setShopifyFrontLocation(productId: string, variantId: string, locationCode: string, shop?: string) {
    await this.requireSignedIn("Sign in to Clover before updating shelf locations.", { fresh: true });
    return this.client.action(shopifySetFrontLocationReference, { productId, variantId, locationCode, ...forShop(shop) });
  }

  async listHiddenShopifyProducts(shop?: string) {
    await this.requireSignedIn("Sign in to Clover before managing Shopify.");
    return this.client.query(shopifyListHiddenProductsReference, forShop(shop));
  }

  async setShopifyProductHidden(productId: string, title: string, hidden: boolean, shop?: string) {
    await this.requireSignedIn("Sign in to Clover before managing Shopify.", { fresh: true });
    return this.client.mutation(shopifySetProductHiddenReference, { productId, title, hidden, ...forShop(shop) });
  }

  async getRetailPrefs(shop: string) {
    await this.requireSignedIn("Sign in to Clover to sync Retail.");
    return this.client.query(getRetailPrefsReference, { shop });
  }

  async setRetailPref(shop: string, field: "layout" | "locations", value: string, editedAt: number, live: boolean) {
    await this.requireSignedIn("Sign in to Clover to sync Retail.", { fresh: true });
    return this.client.mutation(setRetailPrefReference, { shop, field, value, editedAt, live });
  }

  // The brand belongs to an account, so its answers say which one, and are refused if the account changed meanwhile.
  async getBrandPref() {
    const account = await this.requireSignedIn("Sign in to Clover to sync your extension name and icon.");
    const synced = await this.client.query(getBrandPrefReference, {});
    if (this.clientAuthSubject() !== account) throw new Error("Clover account changed. Try again.");
    return { account, synced };
  }

  // `account`: the account the edit was made under; it's only saved to that account.
  async setBrandPref(value: string, editedAt: number, live: boolean, account?: string) {
    const current = await this.requireSignedIn("Sign in to Clover to sync your extension name and icon.", { fresh: true });
    if (account !== undefined && account !== current) throw new Error("Clover account changed.");
    return { account: current, synced: await this.client.mutation(setBrandPrefReference, { value, editedAt, live }) };
  }

  // Runs a handbook call only as the account the background currently knows about.
  // A newer epoch than this document has seen means an account change it hasn't
  // processed yet, so it is applied first (dropping the cached Clerk session). The
  // call then waits for Clerk and the Convex client to agree on the account, and its
  // result is refused if the account changed while it ran.
  private async asCurrentAccount<T>(epoch: string, run: () => Promise<T>, options: { fresh?: boolean } = {}): Promise<T> {
    if (epoch !== this.accountEpoch) await this.accountChanged(epoch);
    const subject = await this.requireSignedIn("Sign in to Clover to use the handbook.", options);
    const result = await run();
    if (this.accountEpoch !== epoch || this.clientAuthSubject() !== subject) {
      throw new Error("Clover account changed. Try again.");
    }
    return result;
  }

  listHandbook(epoch: string) {
    return this.asCurrentAccount(epoch, () => this.client.query(api.handbook.entries, {}));
  }

  revealHandbookSecret(epoch: string, id: string) {
    // Convex validates the id and refuses entries from another account.
    return this.asCurrentAccount(
      epoch,
      () => this.client.mutation(api.handbook.revealSecret, { id: id as Id<"handbookEntries"> }),
      { fresh: true },
    );
  }

  async acknowledgeCursorDelivery(
    deliveryId: string,
    state: "delivered" | "failed",
    errorCode?: string,
  ) {
    if (!this.installationId) await this.reconcileAuthentication();
    if (!this.installationId) throw new Error("Cloud workspace is not signed in.");
    return this.client.mutation(api.cloudWorkspace.acknowledgeCursorDelivery, {
      installationId: this.installationId,
      deliveryId,
      state,
      ...(errorCode ? { errorCode } : {}),
    });
  }
}
