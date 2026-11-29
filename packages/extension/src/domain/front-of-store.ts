import {
  parseFrontLocation,
  rewriteSkuForFrontLocation,
  type FrontFixtureType,
  type FrontLocation,
} from "../../../../convex/shopifyFrontLocation";

export { parseFrontLocation, rewriteSkuForFrontLocation };
export type { FrontFixtureType, FrontLocation };

/** One located variant from the Shopify front-of-house scan. */
export type FrontItem = {
  id: string;
  variantId: string;
  title: string;
  status: string;
  totalInventory: number;
  url: string;
  imageUrl: string | null;
  price: string | null;
  currencyCode: string | null;
  condition: string | null;
  sku: string;
  locationCode: string;
  updatedAt: string;
};

export type FrontInventory = {
  shop: string; items: FrontItem[]; truncated: boolean; scannedProducts: number;
  /** Whether the connection may move items between shelves (needs write_products and write_inventory). */
  canWrite: boolean;
};

export const FIXTURE_TYPES: readonly FrontFixtureType[] = ["S", "F", "D", "C"];

/** Each fixture's look, its shelf count (top is R1), and the units every floor starts with. */
export const FIXTURES: Record<FrontFixtureType, { name: string; short: string; group: string; rows: number; starterUnits: number }> = {
  S: { name: "Shelf", short: "Shelves", group: "Shelves", rows: 3, starterUnits: 1 },
  F: { name: "4-Tier Shelf", short: "4-Tier", group: "4-Tier Shelves", rows: 4, starterUnits: 1 },
  D: { name: "Display Case", short: "Cases", group: "Display Cases", rows: 4, starterUnits: 1 },
  C: { name: "Small Case", short: "Small", group: "Small Cases", rows: 2, starterUnits: 2 },
};

/*
 * Store-configured Front of House locations (Settings → Front of House
 * locations), saved per store in chrome.storage.local. A location is one
 * fixture unit: its code (type letter + number, matching the end of product
 * SKUs, e.g. "C1" for SKUs ending in C1R1/C1R2), an optional display name, and
 * its shelf count. With nothing saved, the floor uses the starter units.
 */
export const SHOPIFY_FLOOR_LOCATIONS_KEY = "shopifyFloorLocations";
export const MAX_FLOOR_SHELVES = 12;
export const MAX_FLOOR_LOCATION_NAME = 40;
export type FloorLocation = { id: string; name: string; shelves: number };

const LOCATION_ID = /^([SFDC])([1-9]\d?)$/;

export function parseFloorLocationId(id: string): { type: FrontFixtureType; unit: number } | null {
  const match = LOCATION_ID.exec(id);
  return match ? { type: match[1] as FrontFixtureType, unit: Number(match[2]) } : null;
}

/** The starter floor: each fixture type's starter units with its usual shelf count. */
export function defaultFloorLocations(): FloorLocation[] {
  return FIXTURE_TYPES.flatMap((type) => Array.from(
    { length: FIXTURES[type].starterUnits },
    (_, index) => ({ id: `${type}${index + 1}`, name: "", shelves: FIXTURES[type].rows }),
  ));
}

/** The first unused unit code of a fixture type, e.g. "S2" when S1 exists. */
export function nextFloorLocationId(locations: readonly FloorLocation[], type: FrontFixtureType): string {
  const taken = new Set(locations.map((location) => location.id));
  let unit = 1;
  while (taken.has(`${type}${unit}`) && unit < 99) unit++;
  return `${type}${unit}`;
}

/** A saved location list, cleaned: valid codes only, no duplicates, shelves 1–12, names trimmed. Null if not a list. */
export function normalizeFloorLocations(value: unknown): FloorLocation[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const result: FloorLocation[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const { id, name, shelves } = entry as Record<string, unknown>;
    const code = typeof id === "string" ? id.trim().toUpperCase() : "";
    if (!parseFloorLocationId(code) || seen.has(code)) continue;
    seen.add(code);
    const count = typeof shelves === "number" && Number.isFinite(shelves) ? Math.round(shelves) : 0;
    result.push({
      id: code,
      name: typeof name === "string" ? name.trim().slice(0, MAX_FLOOR_LOCATION_NAME) : "",
      shelves: Math.min(MAX_FLOOR_SHELVES, Math.max(1, count || FIXTURES[code[0] as FrontFixtureType].rows)),
    });
  }
  return result;
}

/** Stored per-store location lists, keyed by shop domain; anything malformed is dropped. */
export function parseFloorLocationsState(value: unknown): Record<string, FloorLocation[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, FloorLocation[]> = {};
  for (const [shop, list] of Object.entries(value)) {
    const locations = normalizeFloorLocations(list);
    if (locations) result[shop] = locations;
  }
  return result;
}

export type FloorRow = { code: string; row: number; items: FrontItem[] };
/**
 * `shelfCount` is the unit's full height, even when `rows` is filtered. `name`
 * is the store's own name for it (from settings) or the fixture type's name.
 * `configured` is false only for a unit that holds items but was removed from
 * the store's location settings.
 */
export type FloorUnit = {
  id: string;
  type: FrontFixtureType;
  unit: number;
  name: string;
  configured: boolean;
  rows: FloorRow[];
  shelfCount: number;
  itemCount: number;
};
export type FloorGroup = { type: FrontFixtureType; units: FloorUnit[] };

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * Fixture type → unit → row, with every row of every unit present so empty
 * shelves show. The store's configured `locations` (or, with none saved, the
 * starter units) always appear; `layoutItems` can add units and rows beyond
 * them, so no item is ever hidden; `items` fills them. Pass the full list as
 * `layoutItems` when `items` is filtered, so the floor keeps its shape.
 */
export function buildFloor(
  items: readonly FrontItem[],
  layoutItems: readonly FrontItem[] = items,
  locations: readonly FloorLocation[] | null = null,
): FloorGroup[] {
  const rowsByUnit = new Map<string, { type: FrontFixtureType; unit: number; rows: number }>();
  const names = new Map<string, string>();
  for (const location of locations ?? defaultFloorLocations()) {
    const parsed = parseFloorLocationId(location.id);
    if (!parsed) continue;
    rowsByUnit.set(location.id, { ...parsed, rows: location.shelves });
    if (location.name) names.set(location.id, location.name);
  }
  const configuredIds = new Set(rowsByUnit.keys());
  const located = (list: readonly FrontItem[]) => list.flatMap((item) => {
    const location = parseFrontLocation(item.locationCode);
    return location ? [{ item, location }] : [];
  });
  for (const { location } of located([...layoutItems, ...items])) {
    const current = rowsByUnit.get(location.unitId);
    const rows = Math.max(current?.rows ?? FIXTURES[location.type].rows, location.row);
    rowsByUnit.set(location.unitId, { type: location.type, unit: location.unit, rows });
  }
  const units = new Map<string, FloorUnit>();
  for (const [id, { type, unit, rows }] of rowsByUnit) {
    units.set(id, {
      id, type, unit, itemCount: 0, shelfCount: rows,
      name: names.get(id) ?? FIXTURES[type].name,
      configured: locations === null || configuredIds.has(id),
      rows: Array.from({ length: rows }, (_, index) => ({ code: `${id}R${index + 1}`, row: index + 1, items: [] })),
    });
  }
  for (const { item, location } of located(items)) {
    const unit = units.get(location.unitId);
    unit?.rows[location.row - 1]?.items.push(item);
    if (unit) unit.itemCount++;
  }
  for (const unit of units.values()) {
    for (const row of unit.rows) row.items.sort((a, b) => collator.compare(a.title, b.title) || collator.compare(a.sku, b.sku));
  }
  return FIXTURE_TYPES.map((type) => ({
    type,
    units: [...units.values()].filter((unit) => unit.type === type).sort((a, b) => a.unit - b.unit),
  }));
}

/** A search for a place on the floor: a unit like "D1" or one shelf like "C2R2". */
export type LocationQuery = { unitId: string; code: string | null };

export function locationQuery(query: string): LocationQuery | null {
  const match = /^([SFDC])0*([1-9]\d?)(?:R0*([1-9]\d?))?$/i.exec(query.trim());
  if (!match) return null;
  const unitId = `${match[1].toUpperCase()}${Number(match[2])}`;
  return { unitId, code: match[3] ? `${unitId}R${Number(match[3])}` : null };
}

/** Title or SKU search, or a location search ("D1", "c2r2", "s1R1") that matches only that unit or shelf. */
export function matchesFloorQuery(item: FrontItem, query: string): boolean {
  const text = query.trim().toLowerCase();
  if (!text) return true;
  const location = locationQuery(text);
  if (location) {
    const code = parseFrontLocation(item.locationCode);
    return !!code && (location.code ? code.code === location.code : code.unitId === location.unitId);
  }
  return item.title.toLowerCase().includes(text) || item.sku.toLowerCase().includes(text);
}

export type FloorView = {
  fixture: FrontFixtureType | "all";
  query: string;
};

/**
 * The floor to draw for a filter. With no search (or a location search) every
 * shelf of the shown units appears, so an empty shelf really is empty. Text
 * searches show only shelves with matches.
 */
export function selectFloor(
  items: readonly FrontItem[],
  view: FloorView,
  locations: readonly FloorLocation[] | null = null,
): { units: FloorUnit[]; groups: FloorGroup[]; complete: boolean; matches: number } {
  const location = locationQuery(view.query);
  const visible = items.filter((item) => matchesFloorQuery(item, view.query));
  const complete = !view.query.trim() || location !== null;
  const groups = buildFloor(visible, items, locations)
    .filter((group) => view.fixture === "all" || group.type === view.fixture)
    .map((group) => ({
      ...group,
      units: group.units.flatMap((unit) => {
        if (complete) {
          if (!location) return [unit];
          if (unit.id !== location.unitId) return [];
          const rows = location.code ? unit.rows.filter((row) => row.code === location.code) : unit.rows;
          return rows.length ? [{ ...unit, rows }] : [];
        }
        const rows = unit.rows.filter((row) => row.items.length);
        return rows.length ? [{ ...unit, rows }] : [];
      }),
    }))
    .filter((group) => group.units.length);
  const units = groups.flatMap((group) => group.units);
  return { units, groups, complete, matches: visible.length };
}

/** Flat ordered list of every shelf code on the floor (e.g. ["S1R1", "S1R2", ...]). */
export function listFloorShelfCodes(items: readonly FrontItem[], locations: readonly FloorLocation[] | null = null): string[] {
  return buildFloor(items, items, locations).flatMap((group) =>
    group.units.flatMap((unit) => unit.rows.map((row) => row.code)),
  );
}

/**
 * Applies a SKU/location move to the local floor list (updating an existing
 * variant in place, or adding a newly placed item from back-of-house inventory).
 */
export function applyFloorLocationChange(
  items: readonly FrontItem[],
  change: { variantId: string; sku: string; locationCode: string; addedItem?: FrontItem },
): FrontItem[] {
  const index = items.findIndex((item) => item.variantId === change.variantId);
  if (index >= 0) {
    return items.map((item, i) =>
      i === index ? { ...item, sku: change.sku, locationCode: change.locationCode } : item,
    );
  }
  if (!change.addedItem) return [...items];
  return [...items, { ...change.addedItem, sku: change.sku, locationCode: change.locationCode }];
}

/**
 * Listed value on the floor. A product on one shelf counts its whole stock;
 * one split across shelves counts each shelf's variant once.
 */
export function floorValue(items: readonly FrontItem[]): { amount: number; currencyCode: string | null } {
  const shelvesPerProduct = new Map<string, number>();
  for (const item of items) shelvesPerProduct.set(item.id, (shelvesPerProduct.get(item.id) ?? 0) + 1);
  let amount = 0;
  let currencyCode: string | null = null;
  for (const item of items) {
    if (item.price === null) continue;
    currencyCode ??= item.currencyCode;
    const quantity = shelvesPerProduct.get(item.id) === 1 ? Math.max(1, item.totalInventory) : 1;
    amount += Number(item.price) * quantity;
  }
  return { amount: Math.round(amount * 100) / 100, currencyCode };
}

export const SHOPIFY_FLOOR_LAYOUT_KEY = "shopifyFloorLayout";

/**
 * Saved layout, per store, purely visual (nothing here touches Shopify):
 * - `order`: the location lanes, left to right. Empty means the natural order
 *   (S, F, D, C, then unit number).
 * - `shelves`: per shelf code, the variant ids in the order they sit on the
 *   real shelf, left to right. Shelves not listed sort by title.
 */
export type FloorLayout = { order: string[]; shelves: Record<string, string[]> };

export const EMPTY_FLOOR_LAYOUT: FloorLayout = { order: [], shelves: {} };

const MAX_SAVED_SHELVES = 400;
const MAX_SHELF_ITEMS = 300;
const VARIANT_ID = /^gid:\/\/shopify\/ProductVariant\/\d{1,20}$/;

const UNIT_ID = /^[SFDC][1-9]\d?$/;
const SHOP_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;

/** A layout differs from the default floor (so "Reset layout" has something to undo). */
export function isFloorLayoutCustomized(layout: FloorLayout): boolean {
  return layout.order.length > 0 || Object.keys(layout.shelves).length > 0;
}

function parseShelfOrders(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, string[]> = {};
  for (const [code, ids] of Object.entries(value as Record<string, unknown>).slice(0, MAX_SAVED_SHELVES)) {
    if (parseFrontLocation(code)?.code !== code || !Array.isArray(ids)) continue;
    const clean = [...new Set(ids.filter((id): id is string => typeof id === "string" && VARIANT_ID.test(id)))].slice(0, MAX_SHELF_ITEMS);
    if (clean.length) result[code] = clean;
  }
  return result;
}

function parseUnitIds(value: unknown, seen: Set<string>): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => {
    if (typeof id !== "string" || !UNIT_ID.test(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** Row-by-row reading order of a column layout (left to right, then down). */
export function readingOrder(placement: readonly (readonly string[])[]): string[] {
  const order: string[] = [];
  const depth = Math.max(0, ...placement.map((column) => (Array.isArray(column) ? column.length : 0)));
  for (let row = 0; row < depth; row++) {
    for (const column of placement) if (Array.isArray(column) && row < column.length) order.push(column[row]);
  }
  return order;
}

/**
 * Per-shop saved layouts. Older payloads migrate to their reading order: the
 * tiled-columns layout (`{ columns, weights, placement }`) and the original
 * `{ order, spans }` grid.
 */
export function parseFloorLayoutState(value: unknown): Record<string, FloorLayout> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, FloorLayout> = {};
  for (const [shop, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!SHOP_DOMAIN.test(shop) || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as { placement?: unknown; order?: unknown; shelves?: unknown };
    const seen = new Set<string>();
    const order = Array.isArray(entry.order)
      ? parseUnitIds(entry.order, seen)
      : Array.isArray(entry.placement) ? parseUnitIds(readingOrder(entry.placement as string[][]), seen) : [];
    result[shop] = { order, shelves: parseShelfOrders(entry.shelves) };
  }
  return result;
}

/**
 * The lane order to draw: the saved order (minus fixtures that no longer
 * exist), with any fixture it doesn't mention placed where it falls in the
 * natural order `ids` (right after the fixture that precedes it there).
 */
export function orderFloorLanes(ids: readonly string[], saved: readonly string[]): string[] {
  const known = new Set(ids);
  const order = saved.filter((id) => known.has(id));
  const placed = new Set(order);
  ids.forEach((id, index) => {
    if (placed.has(id)) return;
    const before = ids.slice(0, index).reverse().find((entry) => placed.has(entry));
    order.splice(before === undefined ? 0 : order.indexOf(before) + 1, 0, id);
    placed.add(id);
  });
  return order;
}

/**
 * Moves `id` to `visibleIndex` among the entries `isVisible` keeps (the current
 * filter); hidden entries keep their slots. Used for lanes and shelf items.
 */
export function moveInOrder(
  order: readonly string[],
  id: string,
  visibleIndex: number,
  isVisible: (id: string) => boolean = () => true,
): string[] {
  if (!order.includes(id)) return [...order];
  const visible = order.filter((entry) => entry !== id && isVisible(entry));
  visible.splice(Math.max(0, Math.min(visibleIndex, visible.length)), 0, id);
  let next = 0;
  return order.map((entry) => (entry === id || isVisible(entry) ? visible[next++] : entry));
}

/**
 * Lanes view: groups the lanes (in order) into columns. Neighbouring fixtures
 * share a column, one above the other, while their shelves together fit
 * within the tallest fixture's, e.g. two 2-shelf cases beside a 4-shelf rack.
 * Order is kept; reading the stacks left to right, top to bottom gives it back.
 */
export function stackFloorLanes(lanes: readonly { id: string; shelves: number }[]): string[][] {
  const tallest = Math.max(0, ...lanes.map((lane) => lane.shelves));
  const stacks: string[][] = [];
  let height = Infinity;
  for (const lane of lanes) {
    if (height + lane.shelves <= tallest) {
      stacks[stacks.length - 1].push(lane.id);
      height += lane.shelves;
    } else {
      stacks.push([lane.id]);
      height = lane.shelves;
    }
  }
  return stacks;
}

/**
 * A shelf's items in their saved visual order: the ones in `saved` first, in
 * that order, then any others (new arrivals) in their current order.
 */
export function orderShelfItems<T extends { variantId: string }>(items: readonly T[], saved: readonly string[] | undefined): T[] {
  if (!saved?.length) return [...items];
  const rank = new Map(saved.map((id, index) => [id, index]));
  return items
    .map((item, index) => ({ item, index, rank: rank.get(item.variantId) }))
    .sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.index - b.index)
    .map((entry) => entry.item);
}

/** Units with each shelf's items in the store's saved visual order. */
export function applyShelfOrders(units: readonly FloorUnit[], shelves: Readonly<Record<string, string[]>>): FloorUnit[] {
  if (!Object.keys(shelves).length) return [...units];
  return units.map((unit) => ({
    ...unit,
    rows: unit.rows.map((row) => (shelves[row.code] ? { ...row, items: orderShelfItems(row.items, shelves[row.code]) } : row)),
  }));
}

export type FixtureNudge = "up" | "down" | "left" | "right";
