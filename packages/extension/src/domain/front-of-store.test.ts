import { describe, expect, test } from "vitest";
import {
  applyFloorLocationChange,
  buildFloor,
  floorValue,
  isFloorLayoutCustomized,
  listFloorShelfCodes,
  locationQuery,
  matchesFloorQuery,
  defaultFloorLocations,
  moveInOrder,
  orderShelfItems,
  applyShelfOrders,
  orderFloorLanes,
  stackFloorLanes,
  nextFloorLocationId,
  normalizeFloorLocations,
  parseFloorLocationsState,
  parseFloorLayoutState,
  parseFrontLocation,
  readingOrder,
  rewriteSkuForFrontLocation,
  selectFloor,
  EMPTY_FLOOR_LAYOUT,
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
const shape = (groups: FloorGroup[]) => groups.flatMap((group) => group.units.map((unit) => `${unit.id}:${unit.rows.map((row) => `R${row.row}${row.items.length ? `(${row.items.length})` : ""}`).join(",")}`));
const view = (overrides: Partial<FloorView> = {}): FloorView => ({ fixture: "all", query: "", ...overrides });

describe("SKU locations", () => {
  test("parses trailing codes case-insensitively (including s1R1)", () => {
    expect(parseFrontLocation("12345-S1R1")?.code).toBe("S1R1");
    expect(parseFrontLocation("IP13-128-s1R1")?.code).toBe("S1R1");
    expect(parseFrontLocation("PM-99812-d1r4")?.code).toBe("D1R4");
    expect(parseFrontLocation("MI01-9028B-C2R2")?.unitId).toBe("C2");
    // The code must follow a dash.
    expect(parseFrontLocation("10042F1R3")).toBeNull();
    expect(parseFrontLocation("ABC_C2R2")).toBeNull();
    expect(parseFrontLocation("SPEAKERS1R1")).toBeNull();
  });

  test("rewrites existing shelf codes and appends to back-of-house SKUs", () => {
    expect(rewriteSkuForFrontLocation("IP13-128-s1R1", "D1R2")).toBe("IP13-128-D1R2");
    expect(rewriteSkuForFrontLocation("NSW-OLED-64", "S1R2")).toBe("NSW-OLED-64-S1R2");
  });

  test("reads unit and shelf searches", () => {
    expect(locationQuery("d1")).toEqual({ unitId: "D1", code: null });
    expect(locationQuery(" s1R1 ")).toEqual({ unitId: "S1", code: "S1R1" });
    expect(locationQuery(" C2r2 ")).toEqual({ unitId: "C2", code: "C2R2" });
    expect(locationQuery("S01R03")).toEqual({ unitId: "S1", code: "S1R3" });
    expect(locationQuery("iphone")).toBeNull();
    expect(locationQuery("D0")).toBeNull();
  });
});

describe("floor model", () => {
  test("starts with every default fixture and shows all its empty shelves top to bottom", () => {
    expect(shape(buildFloor([]))).toEqual(["S1:R1,R2,R3", "F1:R1,R2,R3,R4", "D1:R1,R2,R3,R4", "C1:R1,R2", "C2:R1,R2"]);
    expect(listFloorShelfCodes([])).toEqual([
      "S1R1", "S1R2", "S1R3",
      "F1R1", "F1R2", "F1R3", "F1R4",
      "D1R1", "D1R2", "D1R3", "D1R4",
      "C1R1", "C1R2", "C2R1", "C2R2",
    ]);
  });

  test("adds discovered units in natural order and grows a unit when a lower shelf appears", () => {
    const items = [item("S10R1"), item("S2R2"), item("S2R2"), item("D1R6"), item("C3R1"), item("F2R4")];
    expect(shape(buildFloor(items))).toEqual([
      "S1:R1,R2,R3", "S2:R1,R2(2),R3", "S10:R1(1),R2,R3",
      "F1:R1,R2,R3,R4", "F2:R1,R2,R3,R4(1)",
      "D1:R1,R2,R3,R4,R5,R6(1)",
      "C1:R1,R2", "C2:R1,R2", "C3:R1(1),R2",
    ]);
  });

  test("sorts a shelf's items by title, naturally", () => {
    const items = [item("S1R1", { title: "iPhone 13" }), item("S1R1", { title: "iPhone 5" }), item("S1R1", { title: "AirPods" })];
    expect(buildFloor(items)[0].units[0].rows[0].items.map((entry) => entry.title)).toEqual(["AirPods", "iPhone 5", "iPhone 13"]);
  });

  test("applies in-place moves and newly added inventory items cleanly", () => {
    const first = item("S1R1", { sku: "IP13-S1R1" });
    const moved = applyFloorLocationChange([first], { variantId: first.variantId, sku: "IP13-D1R2", locationCode: "D1R2" });
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({ sku: "IP13-D1R2", locationCode: "D1R2" });

    const backOfHouse = item("C1R1", { sku: "PS5-001", locationCode: "C1R1" });
    const placed = applyFloorLocationChange(moved, {
      variantId: backOfHouse.variantId,
      sku: "PS5-001-C1R1",
      locationCode: "C1R1",
      addedItem: backOfHouse,
    });
    expect(placed).toHaveLength(2);
    expect(placed[1]).toMatchObject({ sku: "PS5-001-C1R1", locationCode: "C1R1" });
  });
});

describe("floor filters and value", () => {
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

  test("selects full floor, unit queries, text queries, and fixture filters", () => {
    expect(selectFloor(items, view()).complete).toBe(true);
    expect(shape(selectFloor(items, view({ query: "d1" })).groups)).toEqual(["D1:R1,R2(1),R3,R4"]);
    expect(shape(selectFloor(items, view({ query: "apple" })).groups)).toEqual(["C2:R1(1)"]);
    expect(selectFloor(items, view({ fixture: "C" })).groups.map((group) => group.type)).toEqual(["C"]);
  });

  test("computes floor listed value", () => {
    const single = item("S1R1", { price: "100.00", totalInventory: 3 });
    const splitA = item("D1R1", { id: "gid://shopify/Product/900", price: "20.00", totalInventory: 5 });
    const splitB = item("D1R2", { id: "gid://shopify/Product/900", price: "30.00", totalInventory: 5 });
    const unpriced = item("D1R1", { price: null, currencyCode: null });
    // Each card's totalInventory is its own variant's stock: 100×3 + 20×5 + 30×5.
    expect(floorValue([single, splitA, splitB, unpriced])).toEqual({ amount: 550, currencyCode: "USD" });
    expect(floorValue([])).toEqual({ amount: 0, currencyCode: null });
  });
});

describe("lane order", () => {
  const ids = ["S1", "F1", "D1", "C1", "C2"];

  test("saved order wins; gone fixtures drop out; new ones land where they fall naturally", () => {
    expect(orderFloorLanes(ids, [])).toEqual(ids);
    expect(orderFloorLanes(ids, ["C2", "D1", "S1", "F1", "C1"])).toEqual(["C2", "D1", "S1", "F1", "C1"]);
    // Z9 no longer exists; F1 and C2 weren't saved: F1 follows S1, C2 follows C1.
    expect(orderFloorLanes(ids, ["D1", "Z9", "C1", "S1"])).toEqual(["D1", "C1", "C2", "S1", "F1"]);
    // A new fixture that comes first naturally goes first.
    expect(orderFloorLanes(["S1", "F1"], ["F1"])).toEqual(["S1", "F1"]);
  });

  test("moves a lane among the visible ones; hidden lanes keep their slots", () => {
    expect(moveInOrder(ids, "C1", 0)).toEqual(["C1", "S1", "F1", "D1", "C2"]);
    expect(moveInOrder(ids, "S1", 99)).toEqual(["F1", "D1", "C1", "C2", "S1"]);
    const visible = (id: string) => id !== "F1" && id !== "C1";
    // Visible lanes: S1, D1, C2. Move C2 to the front.
    expect(moveInOrder(ids, "C2", 0, visible)).toEqual(["C2", "F1", "S1", "C1", "D1"]);
    expect(moveInOrder(ids, "Z9", 0)).toEqual(ids);
  });

  test("reads column layouts row by row", () => {
    expect(readingOrder([["S1", "D1", "C2"], ["F1"]])).toEqual(["S1", "F1", "D1", "C2"]);
  });

  test("parses saved orders per shop and migrates older column layouts by reading order", () => {
    expect(parseFloorLayoutState({
      "sample.myshopify.com": { order: ["D1", "BAD", "S1", "D1"] },
      "tiled.myshopify.com": { columns: 2, weights: [0.6, 0.4], placement: [["S1", "D1"], ["F1"]] },
      "legacy.myshopify.com": { order: ["C1"], spans: { C1: 8 } },
      "blank.myshopify.com": { spans: { D1: 8 } },
      "evil.test": { order: ["S1"] },
    })).toEqual({
      "sample.myshopify.com": { order: ["D1", "S1"], shelves: {} },
      "tiled.myshopify.com": { order: ["S1", "F1", "D1"], shelves: {} },
      "legacy.myshopify.com": { order: ["C1"], shelves: {} },
      "blank.myshopify.com": { order: [], shelves: {} },
    });
    expect(parseFloorLayoutState(null)).toEqual({});
    expect(parseFloorLayoutState(["x"])).toEqual({});
    expect(isFloorLayoutCustomized(EMPTY_FLOOR_LAYOUT)).toBe(false);
    expect(isFloorLayoutCustomized({ order: ["S1"], shelves: {} })).toBe(true);
    expect(isFloorLayoutCustomized({ order: [], shelves: { S1R1: ["gid://shopify/ProductVariant/1"] } })).toBe(true);
  });
});

describe("shelf item order (visual only)", () => {
  const v = (n: number) => `gid://shopify/ProductVariant/${n}`;

  test("parses saved shelf orders: valid shelf codes and variant ids only, no duplicates", () => {
    const parsed = parseFloorLayoutState({
      "sample.myshopify.com": {
        order: [],
        shelves: { S1R1: [v(2), v(1), v(2), "nope", 5], s1r2: [v(3)], C1R2: [], D1R1: "bad", F1R1: [v(9)] },
      },
    })["sample.myshopify.com"];
    expect(parsed.shelves).toEqual({ S1R1: [v(2), v(1)], F1R1: [v(9)] });
  });

  test("saved ids lead in their order; new arrivals follow in their current order", () => {
    const items = [1, 2, 3, 4].map((n) => ({ variantId: v(n) }));
    expect(orderShelfItems(items, [v(3), v(1), v(99)]).map((item) => item.variantId)).toEqual([v(3), v(1), v(2), v(4)]);
    expect(orderShelfItems(items, undefined)).toEqual(items);
  });

  test("applies saved orders to the shelves of a floor without touching others", () => {
    const [first, second, third] = [item("S1R1", { title: "A" }), item("S1R1", { title: "B" }), item("S1R2", { title: "C" })];
    const units = selectFloor([first, second, third], view()).units;
    const ordered = applyShelfOrders(units, { S1R1: [second.variantId, first.variantId] });
    expect(ordered[0].rows[0].items.map((entry) => entry.title)).toEqual(["B", "A"]);
    expect(ordered[0].rows[1]).toBe(units[0].rows[1]);
    expect(applyShelfOrders(units, {})).toEqual(units);
  });
});

describe("store-configured locations", () => {
  test("defaults are the starter units with their usual shelf counts", () => {
    expect(defaultFloorLocations()).toEqual([
      { id: "S1", name: "", shelves: 3 },
      { id: "F1", name: "", shelves: 4 },
      { id: "D1", name: "", shelves: 4 },
      { id: "C1", name: "", shelves: 2 },
      { id: "C2", name: "", shelves: 2 },
    ]);
  });

  test("configured locations replace the starter units, with their names and shelf counts", () => {
    const locations = [{ id: "S1", name: "Front wall", shelves: 5 }, { id: "S2", name: "", shelves: 2 }, { id: "D3", name: "Phones", shelves: 3 }];
    const groups = buildFloor([item("S2R1")], undefined, locations);
    expect(shape(groups)).toEqual(["S1:R1,R2,R3,R4,R5", "S2:R1(1),R2", "D3:R1,R2,R3"]);
    const units = groups.flatMap((group) => group.units);
    expect(units.map((unit) => unit.name)).toEqual(["Front wall", "Shelf", "Phones"]);
    expect(units.every((unit) => unit.configured)).toBe(true);
  });

  test("items never disappear: removed locations and extra shelves still show, marked unconfigured", () => {
    const units = buildFloor([item("C1R1"), item("S1R4")], undefined, [{ id: "S1", name: "", shelves: 2 }]).flatMap((group) => group.units);
    expect(units.map((unit) => `${unit.id}:${unit.shelfCount}:${unit.configured}`)).toEqual(["S1:4:true", "C1:2:false"]);
  });

  test("an empty list means no fixed locations; only shelves with items show", () => {
    expect(shape(buildFloor([item("F2R3")], undefined, []))).toEqual(["F2:R1,R2,R3(1),R4"]);
    expect(listFloorShelfCodes([], [])).toEqual([]);
  });

  test("selectFloor passes locations through", () => {
    const { units } = selectFloor([], view(), [{ id: "C4", name: "Register", shelves: 1 }]);
    expect(units.map((unit) => `${unit.id}:${unit.name}`)).toEqual(["C4:Register"]);
  });

  test("saved lists are cleaned: bad codes and duplicates dropped, shelves clamped, names trimmed", () => {
    expect(normalizeFloorLocations("nope")).toBeNull();
    expect(normalizeFloorLocations([
      { id: "s1", name: "  Front  ", shelves: 40 },
      { id: "S1", name: "dupe", shelves: 2 },
      { id: "E12", name: "unsupported letter", shelves: 2 },
      { id: "F2", name: 7, shelves: 0 },
      { id: "C3", name: "x".repeat(60), shelves: 2.4 },
      null,
    ])).toEqual([
      { id: "S1", name: "Front", shelves: 12 },
      { id: "F2", name: "", shelves: 4 },
      { id: "C3", name: "x".repeat(40), shelves: 2 },
    ]);
    expect(parseFloorLocationsState({ "a.myshopify.com": [{ id: "D1", name: "", shelves: 3 }], "b.myshopify.com": "bad" }))
      .toEqual({ "a.myshopify.com": [{ id: "D1", name: "", shelves: 3 }] });
    expect(parseFloorLocationsState(null)).toEqual({});
  });

  test("next free code per fixture type", () => {
    const locations = [{ id: "S1", name: "", shelves: 3 }, { id: "S2", name: "", shelves: 3 }, { id: "C1", name: "", shelves: 2 }];
    expect(nextFloorLocationId(locations, "S")).toBe("S3");
    expect(nextFloorLocationId(locations, "D")).toBe("D1");
  });
});

describe("stackFloorLanes", () => {
  const lane = (id: string, shelves: number) => ({ id, shelves });

  test("neighbours share a column while their shelves fit within the tallest fixture's", () => {
    expect(stackFloorLanes([lane("S1", 3), lane("F1", 4), lane("D1", 4), lane("C1", 2), lane("C2", 2)]))
      .toEqual([["S1"], ["F1"], ["D1"], ["C1", "C2"]]);
    expect(stackFloorLanes([lane("C1", 2), lane("C2", 2), lane("C3", 2), lane("D1", 4)])).toEqual([["C1", "C2"], ["C3"], ["D1"]]);
    expect(stackFloorLanes([lane("S1", 3), lane("C1", 1), lane("C2", 1)])).toEqual([["S1"], ["C1", "C2"]]);
  });

  test("keeps order, never reorders to pack tighter", () => {
    expect(stackFloorLanes([lane("C1", 2), lane("F1", 4), lane("C2", 2)])).toEqual([["C1"], ["F1"], ["C2"]]);
  });

  test("equal heights never stack; empty input is empty", () => {
    expect(stackFloorLanes([lane("D1", 4), lane("D2", 4)])).toEqual([["D1"], ["D2"]]);
    expect(stackFloorLanes([])).toEqual([]);
  });
});
