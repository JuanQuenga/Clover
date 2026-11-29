/**
 * Asks the background to pull synced settings now: the toolbar name and icon,
 * plus one store's Retail setup when a shop is given. Best effort; pulled
 * values reach open pages through storage change events.
 */
export function requestPrefSync(shop?: string | null): void {
  try {
    void Promise.resolve(chrome.runtime?.sendMessage?.({ action: "prefSyncPull", ...(shop ? { shop } : {}) })).catch(() => undefined);
  } catch {
    // No extension runtime (e.g. a preview): nothing to sync.
  }
}
