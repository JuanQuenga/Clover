/** The Clover account (Clerk subject) this Chrome profile's local data belongs to; removed on sign-out. */
export const ACTIVE_CLERK_SUBJECT_KEY = "volt.cloudScanner.activeClerkSubject.v1";

export async function readActiveAccount(storage: { get: (keys: string) => Promise<Record<string, unknown>> }): Promise<string | null> {
  try {
    const value = (await storage.get(ACTIVE_CLERK_SUBJECT_KEY))?.[ACTIVE_CLERK_SUBJECT_KEY];
    return typeof value === "string" && value ? value : null;
  } catch {
    return null;
  }
}
