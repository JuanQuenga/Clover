import { parseFrontLocation, type FrontFixtureType, type FrontLocation } from "../../../../convex/shopifyFrontLocation";
import { MAX_COMPARE_PRODUCTS } from "./shopify-audit";

export { parseFrontLocation };
export type { FrontFixtureType, FrontLocation };

/** One located variant from the Shopify front-of-store scan. */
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

export type FrontInventory = { shop: string; items: FrontItem[]; truncated: boolean; scannedProducts: number };

export const FIXTURE_TYPES: readonly FrontFixtureType[] = ["S", "F", "D", "C"];

/** Each fixture's look, its shelf count (top is R1), and the units every floor starts with. */
export const FIXTURES: Record<FrontFixtureType, { name: string; group: string; rows: number; starterUnits: number }> = {
  S: { name: "Shelf", group: "Shelves", rows: 3, starterUnits: 1 },
  F: { name: "4-Tier Shelf", group: "4-Tier Shelves", rows: 4, starterUnits: 1 },
  D: { name: "Display Case", group: "Display Cases", rows: 4, starterUnits: 1 },
  C: { name: "Small Display Case", group: "Small Cases", rows: 2, starterUnits: 2 },
};

export type FloorRow = { code: string; row: number; items: FrontItem[] };
/** `shelfCount` is the unit's full height, even when `rows` is filtered. */
export type FloorUnit = { id: string; type: FrontFixtureType; unit: number; rows: FloorRow[]; shelfCount: number; itemCount: number };
export type FloorGroup = { type: FrontFixtureType; units: FloorUnit[] };

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * Fixture type → unit → row, with every row of every unit present so empty
 * shelves show. `layoutItems` decides which units and rows exist (plus the
 * starter units); `items` fills them. Pass the full list as `layoutItems` when
 * `items` is filtered, so the floor keeps its shape.
 */
export function buildFloor(items: readonly FrontItem[], layoutItems: readonly FrontItem[] = items): FloorGroup[] {
  const rowsByUnit = new Map<string, { type: FrontFixtureType; unit: number; rows: number }>();
  for (const type of FIXTURE_TYPES) {
    for (let unit = 1; unit <= FIXTURES[type].starterUnits; unit++) rowsByUnit.set(`${type}${unit}`, { type, unit, rows: FIXTURES[type].rows });
  }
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

/** Title or SKU search, or a location search ("D1", "C2R2") that matches only that unit or shelf. */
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

export type FloorCheckMark = "verified" | "missing";
export type FloorCheckMarks = Record<string, FloorCheckMark>;

/** Marks follow the variant at its shelf, so a re-shelved item needs checking again. */
export const floorCheckKey = (item: Pick<FrontItem, "variantId" | "locationCode">) => `${item.variantId}@${item.locationCode}`;

export type FloorView = {
  fixture: FrontFixtureType | "all";
  query: string;
  /** Only items marked missing or moved during the floor check. */
  flaggedOnly: boolean;
  marks: FloorCheckMarks;
};

/**
 * The floor to draw for a filter. With no search (or a location search) every
 * shelf of the shown units appears, so an empty shelf really is empty. Text
 * searches and the flagged filter show only shelves with matches.
 */
export function selectFloor(items: readonly FrontItem[], view: FloorView): { groups: FloorGroup[]; complete: boolean; matches: number } {
  const location = locationQuery(view.query);
  const visible = items.filter((item) => matchesFloorQuery(item, view.query)
    && (!view.flaggedOnly || view.marks[floorCheckKey(item)] === "missing"));
  const complete = !view.flaggedOnly && (!view.query.trim() || location !== null);
  const groups = buildFloor(visible, items)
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
  return { groups, complete, matches: visible.length };
}

/** Units on the floor that hold at least one item. */
export const activeFixtureCount = (items: readonly FrontItem[]) =>
  new Set(items.flatMap((item) => parseFrontLocation(item.locationCode)?.unitId ?? [])).size;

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

/** Checked and flagged counts for a set of items. */
export function floorCheckProgress(items: readonly FrontItem[], marks: FloorCheckMarks) {
  let verified = 0;
  let missing = 0;
  for (const item of items) {
    const mark = marks[floorCheckKey(item)];
    if (mark === "verified") verified++;
    else if (mark === "missing") missing++;
  }
  return { total: items.length, verified, missing, checked: verified + missing };
}

/** Floor check progress per store, in chrome.storage.local so a refresh keeps it. */
export const SHOPIFY_FLOOR_CHECK_KEY = "shopifyFloorCheck";
export const MAX_FLOOR_CHECK_MARKS = 5000;
export type FloorCheckState = Record<string, { marks: FloorCheckMarks; updatedAt: number }>;

export function parseFloorCheckState(value: unknown): FloorCheckState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const state: FloorCheckState = {};
  for (const [shop, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shop) || !entry || typeof entry !== "object") continue;
    const { marks, updatedAt } = entry as { marks?: unknown; updatedAt?: unknown };
    if (!marks || typeof marks !== "object" || Array.isArray(marks)) continue;
    const valid = Object.entries(marks as Record<string, unknown>)
      .filter((pair): pair is [string, FloorCheckMark] => pair[0].length <= 300 && (pair[1] === "verified" || pair[1] === "missing"))
      .slice(-MAX_FLOOR_CHECK_MARKS);
    state[shop] = { marks: Object.fromEntries(valid), updatedAt: typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : 0 };
  }
  return state;
}

/** Sets or clears (null) one mark as the newest entry, keeping the newest MAX_FLOOR_CHECK_MARKS. */
export function withFloorCheckMark(marks: FloorCheckMarks, key: string, mark: FloorCheckMark | null): FloorCheckMarks {
  const rest = Object.entries(marks).filter(([existing]) => existing !== key);
  return Object.fromEntries((mark ? [...rest, [key, mark] as const] : rest).slice(-MAX_FLOOR_CHECK_MARKS));
}

/** Picked products for Quick Compare: one entry per product, capped at the compare limit. */
export function toggleCompareSelection(selected: readonly string[], productId: string): string[] {
  if (selected.includes(productId)) return selected.filter((id) => id !== productId);
  return selected.length >= MAX_COMPARE_PRODUCTS ? [...selected] : [...selected, productId];
}
