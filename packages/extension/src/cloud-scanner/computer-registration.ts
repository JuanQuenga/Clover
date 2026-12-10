import type { FunctionReturnType } from "convex/server";
import { api } from "../../../../convex/_generated/api";
import { getMobileScannerExtensionIdentity } from "../domain/mobile-scanner-identity";
import { storageLocal } from "../access/storage-local";

export const COMPUTER_REGISTRATION_KEY = "volt.cloudScanner.computerRegistration.v1";
export const COMPUTER_REGISTRATION_TTL_MS = 180_000;
export const COMPUTER_REGISTRATION_INTERVAL_MS = 90_000;
const COMPUTER_REGISTRATION_DEDUPE_MARGIN_MS = 95_000;
export const COMPUTER_CAPABILITIES = [
  "workspace-results",
  "cursor-insertion",
  "photo-download",
];

export type ComputerRegistration = FunctionReturnType<
  typeof api.cloudWorkspace.registerComputer
>;

// Both the offscreen document's ConvexClient and the panel's ConvexReactClient
// satisfy this, and neither type needs to be imported to describe it.
export type ComputerRegistrationClient = {
  mutation: (
    reference: typeof api.cloudWorkspace.registerComputer,
    args: {
      installationId: string;
      label: string;
      capabilities: string[];
      ttlMs: number;
    },
  ) => Promise<ComputerRegistration>;
};

/**
 * Writes this computer's presence row so the phone can list it as online.
 *
 * The registration is keyed by the install id rather than by the calling
 * context, and skips redundant Convex mutations when another extension context
 * (offscreen vs sidepanel) already refreshed the lease recently.
 */
export async function registerComputer(
  client: ComputerRegistrationClient,
  options: { force?: boolean } = {},
): Promise<ComputerRegistration> {
  const identity = await getMobileScannerExtensionIdentity();
  if (!options.force) {
    const stored = await storageLocal.get([COMPUTER_REGISTRATION_KEY]).catch(() => undefined);
    const cached = stored?.[COMPUTER_REGISTRATION_KEY] as Partial<ComputerRegistration> | undefined;
    if (
      cached
      && cached.deviceId === identity.installId
      && typeof cached.expiresAt === "number"
      && cached.expiresAt - Date.now() > COMPUTER_REGISTRATION_DEDUPE_MARGIN_MS
    ) {
      return cached as ComputerRegistration;
    }
  }
  const registration = await client.mutation(api.cloudWorkspace.registerComputer, {
    installationId: identity.installId,
    label: identity.sessionLabel,
    capabilities: COMPUTER_CAPABILITIES,
    ttlMs: COMPUTER_REGISTRATION_TTL_MS,
  });
  await storageLocal.set({ [COMPUTER_REGISTRATION_KEY]: registration });
  return registration;
}
