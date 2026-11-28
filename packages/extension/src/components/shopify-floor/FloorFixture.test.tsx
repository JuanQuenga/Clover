import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { buildFloor, floorCheckKey, selectFloor, type FloorCheckMarks, type FloorUnit, type FrontItem } from "../../domain/front-of-store";
import { FloorFixture, FloorSku, type FloorMode } from "./FloorFixture";

const item = (id: number, locationCode: string, overrides: Partial<FrontItem> = {}): FrontItem => ({
  id: `gid://shopify/Product/${id}`, variantId: `gid://shopify/ProductVariant/${id}`, title: `iPhone ${id}`, status: "ACTIVE", totalInventory: 1,
  url: `https://admin.shopify.com/store/sample/products/${id}`, imageUrl: "https://cdn.shopify.com/a.jpg", price: "199.00", currencyCode: "USD",
  condition: "Used - Good", sku: `IP${id}-${locationCode}`, locationCode, updatedAt: "2026-11-20T10:00:00Z", ...overrides,
});
const unitFrom = (items: FrontItem[], id: string) => buildFloor(items).flatMap((group) => group.units).find((unit) => unit.id === id) as FloorUnit;

function render(unit: FloorUnit, { mode = "browse", marks = {}, selected = [], complete = true }: { mode?: FloorMode; marks?: FloorCheckMarks; selected?: string[]; complete?: boolean } = {}) {
  return renderToStaticMarkup(
    <FloorFixture complete={complete} marks={marks} mode={mode} onToggleMark={vi.fn()} onToggleSelect={vi.fn()} selected={selected} unit={unit} />,
  );
}

test("draws a shelf rack top to bottom with empty shelves called out", () => {
  const html = render(unitFrom([item(1, "S1R2", { totalInventory: 2 })], "S1"));
  expect(html).toContain('aria-label="Shelf S1"');
  expect(html).toContain("is-rack");
  expect(html).toContain("3 shelves · 1 item");
  expect(html.indexOf("S1R1")).toBeLessThan(html.indexOf("S1R2"));
  expect(html.indexOf("S1R2")).toBeLessThan(html.indexOf("S1R3"));
  expect(html).toMatch(/S1R1<\/span><span class="floor-tier-name">Top/);
  expect(html).toMatch(/S1R2<\/span><span class="floor-tier-name">Shelf 2/);
  expect(html).toMatch(/S1R3<\/span><span class="floor-tier-name">Bottom/);
  expect(html.match(/Empty shelf/g)).toHaveLength(2);
  expect(html).toContain("$199.00");
  expect(html).toContain("<small> ×2</small>");
  expect(html).toContain("Used - Good");
  expect(html).toContain('href="https://admin.shopify.com/store/sample/products/1"');
  expect(html).not.toContain("On shelf");
  expect(html).not.toContain("type=\"checkbox\"");
});

test("draws display cases as glass cases on a base", () => {
  const html = render(unitFrom([], "D1"));
  expect(html).toContain('aria-label="Display Case D1"');
  expect(html).toContain("is-case");
  expect(html).toContain("floor-unit-base");
  expect(html.match(/Empty shelf/g)).toHaveLength(4);
  expect(render(unitFrom([], "C2"))).toContain('aria-label="Small Display Case C2"');
});

test("floor check mode shows marks and per-shelf progress", () => {
  const verified = item(1, "D1R1");
  const missing = item(2, "D1R1");
  const unchecked = item(3, "D1R3");
  const marks = { [floorCheckKey(verified)]: "verified" as const, [floorCheckKey(missing)]: "missing" as const };
  const html = render(unitFrom([verified, missing, unchecked], "D1"), { mode: "check", marks });
  expect(html).toContain("3 items · 2/3 checked");
  expect(html).toContain("2/2 · 1 missing");
  expect(html).toContain("0/1");
  expect(html).toContain("floor-item is-verified");
  expect(html).toContain("floor-item is-missing");
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(2);
  expect(html.match(/ On shelf<\/button>/g)).toHaveLength(3);
  expect(html).toContain("floor-item-mark is-verified");
});

test("compare mode shows pick boxes with the picked items checked", () => {
  const html = render(unitFrom([item(1, "C1R1"), item(2, "C1R2")], "C1"), { mode: "compare", selected: ["gid://shopify/Product/2"] });
  expect(html.match(/type="checkbox"/g)).toHaveLength(2);
  expect(html).toMatch(/aria-label="Compare iPhone 2"[^>]*checked=""/);
  expect(html).not.toMatch(/aria-label="Compare iPhone 1"[^>]*checked=""/);
  expect(html).toContain("floor-item is-picked");
});

test("filtered views show only matching shelves and keep the unit height label", () => {
  const items = [item(1, "S1R1", { title: "Apple Watch" }), item(2, "S1R3", { title: "Samsung TV" })];
  const unit = selectFloor(items, { fixture: "all", query: "watch", flaggedOnly: false, marks: {} }).groups[0].units[0];
  const html = render(unit, { complete: false });
  expect(html).toContain("3 shelves · 1 item");
  expect(html).toContain("Apple Watch");
  expect(html).not.toContain("S1R3");
  expect(html).not.toContain("Empty shelf");
});

test("highlights the location suffix of a SKU", () => {
  expect(renderToStaticMarkup(<FloorSku sku="PM-99812 D1R4" />)).toBe('<code class="floor-sku" title="PM-99812 D1R4"><span>PM-99812 </span><mark>D1R4</mark></code>');
  expect(renderToStaticMarkup(<FloorSku sku="10042f1r3" />)).toContain("<span>10042</span><mark>f1r3</mark>");
  expect(renderToStaticMarkup(<FloorSku sku="PLAIN" />)).toBe('<code class="floor-sku">PLAIN</code>');
});
