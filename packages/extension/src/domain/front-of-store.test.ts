import { describe, expect, test } from "vitest";
import {
  activeFixtureCount,
  buildFloor,
  floorCheckKey,
  floorCheckProgress,
  floorValue,
  locationQuery,
  matchesFloorQuery,
  MAX_FLOOR_CHECK_MARKS,
  parseFloorCheckState,
  parseFrontLocation,
  selectFloor,
  toggleCompareSelection,
  withFloorCheckMark,
  type FloorGroup,
  type FloorView,
  type FrontItem,
} from "./front-of-store";

let next = 0;
function item(locationCode: string, overrides: Partial<FrontItem> = {}): FrontItem {
  next++;
  return {
    id: `gid://shopify/Product/${next}`, variantId: `gid://shopify/ProductVariant/${next}`, title: `Item ${next}`, status: "ACTIVE", totalInventory: 1,
    url: `https://admin.shopify.com/store/sample/products/${next}`, imageUrl: null, price: "10.00", currencyCode: "USD", condition: null,
    sku: `SKU${next}-${locationCode}`, locationCode, updatedAt: "2026-11-20T10:00:00Z", ...overrides,
  };
}
/** "S1:R1,R2,R3" per unit, for compact layout assertions. */
const shape = (groups: FloorGroup[]) => groups.flatMap((group) => group.units.map((unit) => `${unit.id}:${unit.rows.map((row) => `R${row.row}${row.items.length ? `(${row.items.length})` : ""}`).join(",")}`));
const view = (overrides: Partial<FloorView> = {}): FloorView => ({ fixture: "all", query: "", flaggedOnly: false, marks: {}, ...overrides });

describe("SKU locations", () => {
  test("parses trailing codes from the shared parser", () => {
    expect(parseFrontLocation("12345-S1R1")?.code).toBe("S1R1");
    expect(parseFrontLocation("PM-99812 d1r4")?.code).toBe("D1R4");
    expect(parseFrontLocation("ABC_C2R2")?.unitId).toBe("C2");
    expect(parseFrontLocation("10042F1R3")?.row).toBe(3);
    expect(parseFrontLocation("SPEAKERS1R1")).toBeNull();
  });
  test("reads unit and shelf searches", () => {
    expect(locationQuery("d1")).toEqual({ unitId: "D1", code: null });
    expect(locationQuery(" C2r2 ")).toEqual({ unitId: "C2", code: "C2R2" });
    expect(locationQuery("S01R03")).toEqual({ unitId: "S1", code: "S1R3" });
    expect(locationQuery("iphone")).toBeNull();
    expect(locationQuery("D0")).toBeNull();
  });
});

describe("floor model", () => {
  test("starts with every default fixture and shows all its empty shelves top to bottom", () => {
    expect(shape(buildFloor([]))).toEqual(["S1:R1,R2,R3", "F1:R1,R2,R3,R4", "D1:R1,R2,R3,R4", "C1:R1,R2", "C2:R1,R2"]);
  });

  test("adds discovered units in natural order and grows a unit when a lower shelf appears", () => {
    const items = [item("S10R1"), item("S2R2"), item("S2R2"), item("D1R6"), item("C3R1"), item("F2R4")];
    expect(shape(buildFloor(items))).toEqual([
      "S1:R1,R2,R3", "S2:R1,R2(2),R3", "S10:R1(1),R2,R3",
      "F1:R1,R2,R3,R4", "F2:R1,R2,R3,R4(1)",
      "D1:R1,R2,R3,R4,R5,R6(1)",
      "C1:R1,R2", "C2:R1,R2", "C3:R1(1),R2",
    ]);
    const s2 = buildFloor(items)[0].units[1];
    expect(s2.itemCount).toBe(2);
    expect(s2.rows[1].code).toBe("S2R2");
  });

  test("sorts a shelf's items by title, naturally", () => {
    const items = [item("S1R1", { title: "iPhone 13" }), item("S1R1", { title: "iPhone 5" }), item("S1R1", { title: "AirPods" })];
    expect(buildFloor(items)[0].units[0].rows[0].items.map((entry) => entry.title)).toEqual(["AirPods", "iPhone 5", "iPhone 13"]);
  });

  test("keeps the full layout when items are filtered", () => {
    const all = [item("S3R1"), item("D2R2")];
    expect(shape(buildFloor([], all))).toContain("S3:R1,R2,R3");
    expect(shape(buildFloor([], all))).toContain("D2:R1,R2,R3,R4");
  });
});

describe("floor filters", () => {
  const phone = item("D1R2", { title: "iPhone 13 Pro", sku: "IP13P-D1R2" });
  const watch = item("C2R1", { title: "Apple Watch", sku: "AW-C2R1" });
  const tv = item("S1R3", { title: "Samsung TV", sku: "TV-55-S1R3" });
  const d10 = item("D10R1", { title: "Camera", sku: "CAM-D10R1" });
  const items = [phone, watch, tv, d10];

  test("matches title, SKU, or an exact location", () => {
    expect(matchesFloorQuery(phone, "iphone")).toBe(true);
    expect(matchesFloorQuery(tv, "tv-55")).toBe(true);
    expect(matchesFloorQuery(phone, "D1")).toBe(true);
    expect(matchesFloorQuery(d10, "D1")).toBe(false);
    expect(matchesFloorQuery(watch, "c2r1")).toBe(true);
    expect(matchesFloorQuery(watch, "c2r2")).toBe(false);
  });

  test("shows the whole floor with no search", () => {
    const result = selectFloor(items, view());
    expect(result.complete).toBe(true);
    expect(result.matches).toBe(4);
    expect(shape(result.groups)).toContain("C1:R1,R2");
  });

  test("a unit search shows that unit's real shelves, empty ones included", () => {
    const result = selectFloor(items, view({ query: "d1" }));
    expect(shape(result.groups)).toEqual(["D1:R1,R2(1),R3,R4"]);
    expect(result.complete).toBe(true);
    expect(shape(selectFloor(items, view({ query: "C1R2" })).groups)).toEqual(["C1:R2"]);
    expect(selectFloor(items, view({ query: "S1R9" })).groups).toEqual([]);
    expect(selectFloor(items, view({ query: "D7" })).groups).toEqual([]);
  });

  test("a text search shows only shelves with matches", () => {
    const result = selectFloor(items, view({ query: "apple" }));
    expect(result.complete).toBe(false);
    expect(shape(result.groups)).toEqual(["C2:R1(1)"]);
  });

  test("filters by fixture type", () => {
    expect(selectFloor(items, view({ fixture: "C" })).groups.map((group) => group.type)).toEqual(["C"]);
    expect(shape(selectFloor(items, view({ fixture: "S", query: "apple" })).groups)).toEqual([]);
  });

  test("the flagged filter shows only items marked missing", () => {
    const marks = { [floorCheckKey(watch)]: "missing" as const, [floorCheckKey(phone)]: "verified" as const };
    const result = selectFloor(items, view({ flaggedOnly: true, marks }));
    expect(result.complete).toBe(false);
    expect(shape(result.groups)).toEqual(["C2:R1(1)"]);
  });
});

describe("floor stats", () => {
  test("counts active units and listed value", () => {
    const single = item("S1R1", { price: "100.00", totalInventory: 3 });
    const splitA = item("D1R1", { id: "gid://shopify/Product/900", price: "20.00", totalInventory: 5 });
    const splitB = item("D1R2", { id: "gid://shopify/Product/900", price: "30.00", totalInventory: 5 });
    const unpriced = item("D1R1", { price: null, currencyCode: null });
    expect(activeFixtureCount([single, splitA, splitB, unpriced])).toBe(2);
    expect(floorValue([single, splitA, splitB, unpriced])).toEqual({ amount: 350, currencyCode: "USD" });
    expect(floorValue([])).toEqual({ amount: 0, currencyCode: null });
  });

  test("counts floor check progress", () => {
    const [a, b, c] = [item("S1R1"), item("S1R2"), item("S1R3")];
    expect(floorCheckProgress([a, b, c], { [floorCheckKey(a)]: "verified", [floorCheckKey(b)]: "missing", "other@S1R1": "verified" }))
      .toEqual({ total: 3, verified: 1, missing: 1, checked: 2 });
  });
});

describe("floor check marks", () => {
  test("keys a mark to the variant and its shelf", () => {
    const shelved = item("S1R1");
    expect(floorCheckKey(shelved)).toBe(`${shelved.variantId}@S1R1`);
    expect(floorCheckKey({ ...shelved, locationCode: "D1R1" })).not.toBe(floorCheckKey(shelved));
  });

  test("sets, replaces, and clears marks, newest last, capped", () => {
    let marks = withFloorCheckMark({}, "a", "verified");
    marks = withFloorCheckMark(marks, "b", "missing");
    marks = withFloorCheckMark(marks, "a", "missing");
    expect(Object.entries(marks)).toEqual([["b", "missing"], ["a", "missing"]]);
    expect(withFloorCheckMark(marks, "b", null)).toEqual({ a: "missing" });
    const many = Object.fromEntries(Array.from({ length: MAX_FLOOR_CHECK_MARKS }, (_, index) => [`k${index}`, "verified" as const]));
    const capped = withFloorCheckMark(many, "new", "missing");
    expect(Object.keys(capped)).toHaveLength(MAX_FLOOR_CHECK_MARKS);
    expect(capped.k0).toBeUndefined();
    expect(capped.new).toBe("missing");
  });

  test("parses saved progress per store and drops anything malformed", () => {
    expect(parseFloorCheckState(null)).toEqual({});
    expect(parseFloorCheckState([])).toEqual({});
    expect(parseFloorCheckState({
      "sample.myshopify.com": { marks: { a: "verified", b: "missing", c: "maybe" }, updatedAt: 5 },
      "evil.example.com": { marks: { a: "verified" }, updatedAt: 1 },
      "other.myshopify.com": { marks: [] },
      "third.myshopify.com": { marks: {}, updatedAt: "soon" },
    })).toEqual({
      "sample.myshopify.com": { marks: { a: "verified", b: "missing" }, updatedAt: 5 },
      "third.myshopify.com": { marks: {}, updatedAt: 0 },
    });
  });
});

test("compare selection toggles products and stops at the compare limit", () => {
  expect(toggleCompareSelection([], "a")).toEqual(["a"]);
  expect(toggleCompareSelection(["a", "b"], "a")).toEqual(["b"]);
  const full = Array.from({ length: 8 }, (_, index) => `p${index}`);
  expect(toggleCompareSelection(full, "extra")).toEqual(full);
});
