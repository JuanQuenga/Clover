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

const COMPUTER_REGISTRATION_SUBJECT_KEY = "volt.cloudScanner.computerRegistrationSubject.v1";

export async function clearComputerRegistrationCache(): Promise<void> {
  await storageLocal.remove([COMPUTER_REGISTRATION_KEY, COMPUTER_REGISTRATION_SUBJECT_KEY]).catch(() => undefined);
}

/**
 * Writes this computer's presence row so the phone can list it as online.
 *
 * The registration is keyed by install id + account subject so switching
 * accounts immediately registers under the new workspace while same-account
 * contexts (offscreen vs sidepanel) skip redundant Convex mutations.
 */
export async function registerComputer(
  client: ComputerRegistrationClient,
  options: { force?: boolean; subject?: string | null } = {},
): Promise<ComputerRegistration> {
  const identity = await getMobileScannerExtensionIdentity();
  if (!options.force && typeof options.subject === "string" && options.subject.length > 0) {
    const stored = await storageLocal
      .get([COMPUTER_REGISTRATION_KEY, COMPUTER_REGISTRATION_SUBJECT_KEY])
      .catch(() => undefined);
    const cached = stored?.[COMPUTER_REGISTRATION_KEY] as Partial<ComputerRegistration> | undefined;
    const cachedSubject = stored?.[COMPUTER_REGISTRATION_SUBJECT_KEY];
    if (
      cached
      && cachedSubject === options.subject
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
  if (typeof options.subject === "string" && options.subject.length > 0) {
    await storageLocal.set({ [COMPUTER_REGISTRATION_SUBJECT_KEY]: options.subject });
  } else {
    await storageLocal.remove([COMPUTER_REGISTRATION_SUBJECT_KEY]).catch(() => undefined);
  }
  return registration;
}
