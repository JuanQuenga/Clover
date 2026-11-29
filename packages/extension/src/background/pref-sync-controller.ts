import { isTrustedExtensionPageSender, type ExtensionMessageSender } from "../access/sender-policy";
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
 * Local edits are pushed as they're saved. Pulls happen when a Retail or
 * Settings page opens and every few minutes. The latest edit wins. What was
 * last synced is remembered per setting, so applying a pulled value isn't
 * pushed back, and an edit made offline is pushed on the next pull.
 */
export const PREF_SYNC_META_KEY = "clover.prefSync.v1";
const LAST_PULL_SESSION_KEY = "clover.prefSync.lastPull";
/** Background pulls (not ones a page asks for) run at most this often. */
export const PREF_SYNC_PULL_INTERVAL_MS = 5 * 60 * 1000;
const MAX_PULLED_SHOPS = 10;

type RetailField = "layout" | "locations";
type Synced = { value: string; editedAt: number };
/** `json`: the value last synced, or a local edit not yet confirmed (`pending`). */
type MetaEntry = { json: string; editedAt: number; pending?: boolean };
type Meta = Record<string, MetaEntry>;

type SyncedSetting = {
  metaKey: string;
  /** The current local value (validated), or null when there is none. */
  read: () => Promise<unknown>;
  /** A pulled value, validated; undefined when it's malformed. */
  fromRemote: (value: unknown) => unknown;
  apply: (value: unknown) => Promise<void>;
  save: (json: string, editedAt: number) => Promise<unknown>;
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
    read: async () => {
      const raw = (await local.get(EXTENSION_BRAND_STORAGE_KEY))?.[EXTENSION_BRAND_STORAGE_KEY];
      return raw === undefined || raw === null ? null : normalizeExtensionBrandSettings(raw);
    },
    fromRemote: (value) => (value === null ? null : recordFrom(value) ? normalizeExtensionBrandSettings(value) : undefined),
    apply: async (value) => {
      if (value === null) await local.remove(EXTENSION_BRAND_STORAGE_KEY);
      else await local.set({ [EXTENSION_BRAND_STORAGE_KEY]: value });
    },
    save: (json, editedAt) => offscreen({ action: "prefSyncOffscreenSetBrand", value: json, editedAt }),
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
      save: (json, editedAt) => offscreen({ action: "prefSyncOffscreenSetRetail", shop, field, value: json, editedAt }),
    };
  }

  /** Shows a value that's saved in the account (recording it first, so the storage change isn't pushed back). */
  async function adopt(setting: SyncedSetting, remote: Synced, localJson: string) {
    const parsed = parseJson(remote.value);
    const value = parsed.ok ? setting.fromRemote(parsed.value) : undefined;
    if (value === undefined) return;
    const json = toJson(value);
    await writeMeta(setting.metaKey, { json, editedAt: remote.editedAt });
    if (json !== localJson) await setting.apply(value);
  }

  async function push(setting: SyncedSetting, json: string, editedAt: number) {
    await writeMeta(setting.metaKey, { json, editedAt, pending: true });
    let saved: Synced | null;
    try {
      saved = syncedFrom(await setting.save(json, editedAt));
    } catch {
      return; // Offline or signed out: stays pending for the next pull.
    }
    if (!saved) return;
    if (saved.value === json) await writeMeta(setting.metaKey, { json, editedAt: saved.editedAt });
    else await adopt(setting, saved, json); // A later edit from another computer won.
  }

  async function reconcile(setting: SyncedSetting, remote: Synced | null) {
    const localJson = toJson(await setting.read());
    const meta = (await readMeta())[setting.metaKey];
    // Edited here since the last sync (perhaps offline): the newer edit wins on the server.
    if (meta && (meta.pending || localJson !== meta.json)) return push(setting, localJson, meta.pending ? meta.editedAt : now());
    if (remote) return adopt(setting, remote, localJson);
    // Nothing saved yet for this account or store: this computer's setup becomes the synced one.
    if (!meta && localJson !== "null") return push(setting, localJson, now());
  }

  async function localChange(setting: SyncedSetting) {
    const json = toJson(await setting.read());
    const meta = (await readMeta())[setting.metaKey];
    if (meta && meta.json === json) return; // Already synced, e.g. a pulled value just applied.
    await push(setting, json, now());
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
    let brand: unknown;
    try {
      brand = await offscreen({ action: "prefSyncOffscreenGetBrand" });
    } catch {
      return; // Signed out or offline.
    }
    await serial(() => reconcile(brandSetting, syncedFrom(brand)));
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
