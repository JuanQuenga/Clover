import { isTrustedExtensionPageSender, type ExtensionMessageSender } from "../access/sender-policy";
import { readActiveAccount } from "../cloud-scanner/active-account";
import { EXTENSION_BRAND_STORAGE_KEY, normalizeExtensionBrandSettings } from "../domain/extension-brand";
import {
  parseFloorLayoutState,
  parseFloorLocationsState,
  SHOPIFY_FLOOR_LAYOUT_KEY,
  SHOPIFY_FLOOR_LOCATIONS_KEY,
} from "../domain/front-of-store";
import { SHOPIFY_ACTIVE_SHOP_KEY } from "../domain/shopify-audit";

/**
 * Syncs settings kept in chrome.storage.local through the account:
 * - the toolbar name and icon, per account;
 * - Retail locations and layout, per Shopify store (shared by everyone connected to it).
 *
 * Local edits are pushed as they're saved (the server times them, so a slow
 * clock can't lose them). Pulls happen when a Retail or Settings page opens
 * and every few minutes. The latest edit wins. What was last synced is
 * remembered per setting, so applying a pulled value isn't pushed back, a
 * pulled value older than what's synced here is ignored, and an edit made
 * offline is pushed on the next pull with the time it was made.
 *
 * The brand is remembered with the account it belongs to: after another
 * account signs in on this Chrome profile, that account's own brand replaces
 * it, and an unsent edit from the previous account is dropped.
 */
export const PREF_SYNC_META_KEY = "clover.prefSync.v1";
/** Local setups replaced by the first sync, kept in case one is wanted back. */
export const PREF_SYNC_BACKUP_KEY = "clover.prefSync.backup.v1";
const LAST_PULL_SESSION_KEY = "clover.prefSync.lastPull";
/** Background pulls (not ones a page asks for) run at most this often. */
export const PREF_SYNC_PULL_INTERVAL_MS = 5 * 60 * 1000;
const MAX_PULLED_SHOPS = 10;

type RetailField = "layout" | "locations";
type Synced = { value: string; editedAt: number };
/**
 * `json`: the value last synced, or a local edit not yet confirmed (`pending`).
 * `account`: for the brand, the account it was synced with or edited under.
 */
type MetaEntry = { json: string; editedAt: number; pending?: boolean; account?: string };
type Saved = { saved: Synced | null; account?: string };
type Meta = Record<string, MetaEntry>;

type SyncedSetting = {
  metaKey: string;
  /** Belongs to the signed-in account rather than to a store. */
  perAccount?: boolean;
  /** The current local value (validated), or null when there is none. */
  read: () => Promise<unknown>;
  /** A pulled value, validated; undefined when it's malformed. */
  fromRemote: (value: unknown) => unknown;
  apply: (value: unknown) => Promise<void>;
  /** `live`: an edit made just now, timed by the server; otherwise one saved earlier, at `editedAt`. */
  save: (json: string, editedAt: number, live: boolean, account?: string) => Promise<Saved>;
};

const RETAIL_KEYS: Record<RetailField, string> = { layout: SHOPIFY_FLOOR_LAYOUT_KEY, locations: SHOPIFY_FLOOR_LOCATIONS_KEY };
const RETAIL_PARSERS: Record<RetailField, (value: unknown) => Record<string, unknown>> = {
  layout: parseFloorLayoutState,
  locations: parseFloorLocationsState,
};

function recordFrom(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function syncedFrom(value: unknown): Synced | null {
  const record = recordFrom(value);
  return record && typeof record.value === "string" && typeof record.editedAt === "number"
    ? { value: record.value, editedAt: record.editedAt }
    : null;
}

const toJson = (value: unknown) => JSON.stringify(value ?? null);

function parseJson(value: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(value) };
  } catch {
    return { ok: false };
  }
}

type ControllerOptions = {
  chromeApi: typeof chrome;
  sendOffscreenMessage: (message: unknown) => Promise<unknown>;
  extensionId: string;
  now?: () => number;
};

export function createPrefSyncController({ chromeApi, sendOffscreenMessage, extensionId, now = Date.now }: ControllerOptions) {
  const local = chromeApi.storage.local;
  // One operation at a time, so a pull and a push never interleave their bookkeeping.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  };

  async function offscreen(message: Record<string, unknown>): Promise<unknown> {
    const response = recordFrom(await sendOffscreenMessage(message));
    if (response?.success !== true) throw new Error(typeof response?.error === "string" ? response.error : "Sync failed.");
    return response.value;
  }

  async function readMeta(): Promise<Meta> {
    const stored = await local.get(PREF_SYNC_META_KEY);
    return (recordFrom(stored?.[PREF_SYNC_META_KEY]) ?? {}) as Meta;
  }

  async function writeMeta(key: string, entry: MetaEntry) {
    const meta = await readMeta();
    await local.set({ [PREF_SYNC_META_KEY]: { ...meta, [key]: entry } });
  }

  const brandSetting: SyncedSetting = {
    metaKey: "brand",
    perAccount: true,
    read: async () => {
      const raw = (await local.get(EXTENSION_BRAND_STORAGE_KEY))?.[EXTENSION_BRAND_STORAGE_KEY];
      return raw === undefined || raw === null ? null : normalizeExtensionBrandSettings(raw);
    },
    fromRemote: (value) => (value === null ? null : recordFrom(value) ? normalizeExtensionBrandSettings(value) : undefined),
    apply: async (value) => {
      if (value === null) await local.remove(EXTENSION_BRAND_STORAGE_KEY);
      else await local.set({ [EXTENSION_BRAND_STORAGE_KEY]: value });
    },
    save: async (json, editedAt, live, account) => {
      const response = recordFrom(await offscreen({ action: "prefSyncOffscreenSetBrand", value: json, editedAt, live, account }));
      return { saved: syncedFrom(response?.synced), account: typeof response?.account === "string" ? response.account : undefined };
    },
  };

  function retailSetting(field: RetailField, shop: string): SyncedSetting {
    const key = RETAIL_KEYS[field];
    return {
      metaKey: `${field}:${shop}`,
      read: async () => RETAIL_PARSERS[field]((await local.get(key))?.[key])[shop] ?? null,
      fromRemote: (value) => (value === null ? null : RETAIL_PARSERS[field]({ [shop]: value })[shop] ?? undefined),
      apply: async (value) => {
        const map = { ...(recordFrom((await local.get(key))?.[key]) ?? {}) };
        if (value === null) delete map[shop];
        else map[shop] = value;
        await local.set({ [key]: map });
      },
      save: async (json, editedAt, live) => ({ saved: syncedFrom(await offscreen({ action: "prefSyncOffscreenSetRetail", shop, field, value: json, editedAt, live })) }),
    };
  }

  /**
   * Shows a value that's saved in the account (recording it first, so the storage change isn't pushed back).
   * `basisJson` is the local value the decision was made on: if it changed since, the newer local edit is
   * kept, and its own storage change pushes it.
   */
  async function adopt(setting: SyncedSetting, remote: Synced, basisJson: string, account?: string) {
    const parsed = parseJson(remote.value);
    const value = parsed.ok ? setting.fromRemote(parsed.value) : undefined;
    if (value === undefined) return;
    const meta = (await readMeta())[setting.metaKey];
    // An older answer than what's already synced here (say, a pull that crossed an edit).
    if (meta && !meta.pending && meta.account === account && remote.editedAt < meta.editedAt) return;
    const json = toJson(value);
    await writeMeta(setting.metaKey, { json, editedAt: remote.editedAt, account });
    const current = toJson(await setting.read());
    if (current === basisJson && json !== current) await setting.apply(value);
  }

  async function push(setting: SyncedSetting, json: string, editedAt: number, live: boolean, account?: string) {
    await writeMeta(setting.metaKey, { json, editedAt, pending: true, account });
    let result: Saved;
    try {
      result = await setting.save(json, editedAt, live, account);
    } catch {
      return; // Offline, signed out, or another account signed in: stays pending for the next pull.
    }
    const { saved } = result;
    if (!saved) return;
    const savedAccount = result.account ?? account;
    if (saved.value === json) await writeMeta(setting.metaKey, { json, editedAt: saved.editedAt, account: savedAccount });
    else await adopt(setting, saved, json, savedAccount); // A later edit from another computer won.
  }

  /** Keeps a local setup the first sync replaces. */
  async function backUp(setting: SyncedSetting, json: string) {
    const stored = recordFrom((await local.get(PREF_SYNC_BACKUP_KEY))?.[PREF_SYNC_BACKUP_KEY]) ?? {};
    if (stored[setting.metaKey]) return;
    await local.set({ [PREF_SYNC_BACKUP_KEY]: { ...stored, [setting.metaKey]: { json, replacedAt: now() } } });
  }

  async function reconcile(setting: SyncedSetting, remote: Synced | null, account?: string) {
    const localJson = toJson(await setting.read());
    const meta = (await readMeta())[setting.metaKey];
    if (setting.perAccount && meta?.account !== undefined && meta.account !== account) {
      // Synced or edited under another account on this Chrome profile: this account's own value replaces it.
      if (remote) return adopt(setting, remote, localJson, account);
      await writeMeta(setting.metaKey, { json: "null", editedAt: 0, account });
      if (localJson !== "null") await setting.apply(null);
      return;
    }
    const pushAccount = setting.perAccount ? meta?.account ?? account : undefined;
    // Edited offline: the edit keeps the time it was made, and the newer edit wins on the server.
    if (meta?.pending) return push(setting, localJson, meta.editedAt, false, pushAccount);
    // Edited here since the last sync, with no push recorded: it counts as edited now.
    if (meta && localJson !== meta.json) return push(setting, localJson, now(), true, pushAccount);
    if (remote) {
      if (!meta && localJson !== "null") await backUp(setting, localJson);
      return adopt(setting, remote, localJson, account);
    }
    // Nothing saved on the server (first sync, or the remote row was deleted):
    // push this computer's setup so it becomes the synced one.
    if (localJson !== "null") return push(setting, localJson, now(), true, pushAccount);
  }

  async function localChange(setting: SyncedSetting) {
    const json = toJson(await setting.read());
    const meta = (await readMeta())[setting.metaKey];
    if (meta && meta.json === json) return; // Already synced, e.g. a pulled value just applied.
    const account = setting.perAccount ? (await readActiveAccount(local)) ?? undefined : undefined;
    await push(setting, json, now(), true, account);
  }

  async function shopsToPull(shop?: string): Promise<string[]> {
    if (shop) return [shop];
    const stored = await local.get([SHOPIFY_ACTIVE_SHOP_KEY, SHOPIFY_FLOOR_LAYOUT_KEY, SHOPIFY_FLOOR_LOCATIONS_KEY]);
    const active = typeof stored?.[SHOPIFY_ACTIVE_SHOP_KEY] === "string" ? [stored[SHOPIFY_ACTIVE_SHOP_KEY] as string] : [];
    const known = [SHOPIFY_FLOOR_LAYOUT_KEY, SHOPIFY_FLOOR_LOCATIONS_KEY].flatMap((key) => Object.keys(recordFrom(stored?.[key]) ?? {}));
    return [...new Set([...active, ...known])].slice(0, MAX_PULLED_SHOPS);
  }

  /** Pulls the toolbar brand and Retail setup (one store, or every store this computer knows). */
  async function pull(options: { shop?: string; force?: boolean } = {}) {
    if (!options.force && !options.shop) {
      const session = chromeApi.storage.session;
      const last = (await session?.get(LAST_PULL_SESSION_KEY).catch(() => undefined))?.[LAST_PULL_SESSION_KEY];
      if (typeof last === "number" && now() - last < PREF_SYNC_PULL_INTERVAL_MS) return;
      await session?.set({ [LAST_PULL_SESSION_KEY]: now() }).catch(() => undefined);
    }
    if (!options.shop) {
      let brand: Record<string, unknown> | null;
      try {
        brand = recordFrom(await offscreen({ action: "prefSyncOffscreenGetBrand" }));
      } catch {
        return; // Signed out or offline.
      }
      if (typeof brand?.account === "string") {
        const account = brand.account;
        const synced = syncedFrom(brand.synced);
        await serial(() => reconcile(brandSetting, synced, account));
      }
    }
    for (const shop of await shopsToPull(options.shop)) {
      const remote = await offscreen({ action: "prefSyncOffscreenGetRetail", shop }).then(recordFrom, () => undefined);
      if (!remote) continue; // Not connected to this store, or offline.
      for (const field of ["locations", "layout"] as const) {
        await serial(() => reconcile(retailSetting(field, shop), syncedFrom(remote[field])));
      }
    }
  }

  function onStorageChanged(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) {
    if (area !== "local") return;
    if (changes[EXTENSION_BRAND_STORAGE_KEY]) void serial(() => localChange(brandSetting)).catch(() => undefined);
    for (const field of ["locations", "layout"] as const) {
      const change = changes[RETAIL_KEYS[field]];
      if (!change) continue;
      const before = RETAIL_PARSERS[field](change.oldValue);
      const after = RETAIL_PARSERS[field](change.newValue);
      for (const shop of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (toJson(before[shop]) === toJson(after[shop])) continue;
        void serial(() => localChange(retailSetting(field, shop))).catch(() => undefined);
      }
    }
  }

  function start() {
    chromeApi.storage.onChanged.addListener(onStorageChanged);
    return () => chromeApi.storage.onChanged.removeListener(onStorageChanged);
  }

  function handleMessage(rawMessage: unknown, sender: ExtensionMessageSender, sendResponse: (response?: unknown) => void) {
    const message = recordFrom(rawMessage);
    if (message?.action !== "prefSyncPull") return false;
    if (!isTrustedExtensionPageSender(sender, extensionId, ["/options.html", "/shopify-floor.html", "/newtab.html"])) {
      sendResponse({ success: false, error: "unauthorized_extension_sender" });
      return true;
    }
    const shop = typeof message.shop === "string" && message.shop ? message.shop : undefined;
    void pull({ shop, force: true })
      .then(() => sendResponse({ success: true }))
      .catch((error: unknown) => sendResponse({ success: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }

  return { start, pull, handleMessage };
}
