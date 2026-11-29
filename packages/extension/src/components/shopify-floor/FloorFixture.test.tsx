import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { buildFloor, selectFloor, type FloorUnit, type FrontItem } from "../../domain/front-of-store";
import { FloorFixture, FloorSku } from "./FloorFixture";

const item = (id: number, locationCode: string, overrides: Partial<FrontItem> = {}): FrontItem => ({
  id: `gid://shopify/Product/${id}`, variantId: `gid://shopify/ProductVariant/${id}`, title: `iPhone ${id}`, status: "ACTIVE", totalInventory: 1,
  url: `https://admin.shopify.com/store/sample/products/${id}`, imageUrl: "https://cdn.shopify.com/a.jpg", price: "199.00", currencyCode: "USD",
  condition: "Used - Good", sku: `IP${id}-${locationCode}`, locationCode, updatedAt: "2026-11-20T10:00:00Z", ...overrides,
});
const unitFrom = (items: FrontItem[], id: string) => buildFloor(items).flatMap((group) => group.units).find((unit) => unit.id === id) as FloorUnit;

function render(
  unit: FloorUnit,
  {
    complete = true,
    draggingVariantId = null,
    dropTargetCode = null,
    blockedTargetCode = null,
  }: { complete?: boolean; draggingVariantId?: string | null; dropTargetCode?: string | null; blockedTargetCode?: string | null } = {},
) {
  return renderToStaticMarkup(
    <FloorFixture
      complete={complete}
      draggingVariantId={draggingVariantId}
      dropTargetCode={dropTargetCode}
      blockedTargetCode={blockedTargetCode}
      onAddToShelf={vi.fn()}
      onItemPointerDown={vi.fn()}
      savingVariantIds={new Set()}
      unit={unit}
    />,
  );
}

test("draws a compact draggable shelf fixture top to bottom with empty drop zones", () => {
  const html = render(unitFrom([item(1, "S1R2", { totalInventory: 2 })], "S1"));
  expect(html).toContain('aria-label="Shelf S1"');
  expect(html).toContain("is-rack");
  expect(html).toContain("$398.00");
  expect(html.indexOf("S1R1")).toBeLessThan(html.indexOf("S1R2"));
  expect(html.indexOf("S1R2")).toBeLessThan(html.indexOf("S1R3"));
  expect(html).toContain('data-variant="gid://shopify/ProductVariant/1"');
  expect(html).toContain('aria-label="Add inventory item to S1R1"');
  expect(html).toContain("$199.00");
  expect(html).toContain("<small> ×2</small>");
  expect(html).toContain("Used - Good");
  expect(html).toContain('href="https://admin.shopify.com/store/sample/products/1"');
  expect(html).not.toContain("On shelf");
  expect(html).not.toContain('type="checkbox"');
});

test("marks display cases distinctly and highlights active drop targets", () => {
  const html = render(unitFrom([], "D1"), { dropTargetCode: "D1R2" });
  expect(html).toContain('aria-label="Display Case D1"');
  expect(html).toContain("is-case");
  expect(html).toContain("is-drop-target");
  expect(html).toContain("Drop here to move to D1R2");
  expect(render(unitFrom([], "C2"))).toContain('aria-label="Small Case C2"');
});

test("a shelf blocked by missing write access turns red with a write-access notice instead of a drop slot", () => {
  const html = render(unitFrom([item(1, "D1R2"), item(2, "D1R2")], "D1"), { blockedTargetCode: "D1R2" });
  expect(html).toContain("is-drop-blocked");
  expect(html).not.toContain("is-drop-target");
  expect(html).toContain("Write access required");
  expect(html).toContain("Reconnect Shopify");
  // Only the hovered shelf shows the notice.
  expect(html.match(/floor-tier-blocked"/g)).toHaveLength(1);
  expect(render(unitFrom([], "D1"))).not.toContain("Write access required");
});

test("filtered views show only matching shelves", () => {
  const items = [item(1, "S1R1", { title: "Apple Watch" }), item(2, "S1R3", { title: "Samsung TV" })];
  const unit = selectFloor(items, { fixture: "all", query: "watch" }).units[0];
  const html = render(unit, { complete: false });
  expect(html).toContain("Apple Watch");
  expect(html).not.toContain("S1R3");
});

test("highlights the location suffix of a SKU including mixed case like s1R1", () => {
  expect(renderToStaticMarkup(<FloorSku sku="PM-99812 D1R4" />)).toBe('<code class="floor-sku" title="PM-99812 D1R4"><span>PM-99812 </span><mark>D1R4</mark></code>');
  expect(renderToStaticMarkup(<FloorSku sku="IP13-128-s1R1" />)).toContain("<span>IP13-128-</span><mark>s1R1</mark>");
  expect(renderToStaticMarkup(<FloorSku sku="PLAIN" />)).toBe('<code class="floor-sku">PLAIN</code>');
});

test("lanes have a pointer-driven move handle and no per-fixture resizing", () => {
  const onMoveFixture = vi.fn();
  const html = renderToStaticMarkup(
    <FloorFixture
      complete
      draggingVariantId={null}
      dropTargetCode={null}
      onAddToShelf={vi.fn()}
      onItemPointerDown={vi.fn()}
      onMoveFixture={onMoveFixture}
      onReorderPointerDown={vi.fn()}
      reordering
      savingVariantIds={new Set()}
      unit={unitFrom([item(1, "S1R1")], "S1")}
    />,
  );
  expect(html).toContain('aria-label="Move S1: drag the header, or use arrow keys"');
  expect(html).toContain("is-reordering");
  expect(html).toContain('data-unit="S1"');
  // Width comes from the lane's contents: no edge handles, spans, ghosts, or inline sizing.
  expect(html).not.toContain("floor-unit-resize");
  expect(html).not.toMatch(/Resize S1/);
  expect(html).not.toContain("--unit-span");
  expect(html).not.toContain("cols</span>");
  expect(html).not.toMatch(/<section[^>]*style=/);
  // Products and lanes drag by pointer (cards glide aside live); nothing uses native HTML drag-and-drop.
  expect(html).not.toContain('draggable="true"');
  expect(html.match(/<article[^>]*data-variant=/g)).toHaveLength(1);
});

test("without reorder handlers the header is not a move handle", () => {
  const html = render(unitFrom([], "C1"));
  expect(html).not.toContain("Move C1");
  expect(html).not.toContain("is-reorderable");
});

test("each shelf is one unwrapped row of cards; price and condition sit under the title, not over the photo", () => {
  const unit = unitFrom([item(1, "S1R1"), item(2, "S1R1"), item(3, "S1R3")], "S1");
  const html = render(unit);
  expect(html.match(/class="floor-tier-strip"/g)).toHaveLength(2);
  expect(html.match(/<article/g)).toHaveLength(3);
  expect(html).not.toContain("floor-tier-grid");
  expect(html).not.toContain("is-view-");
  expect(html).not.toContain("floor-item-badges");
  // Photo first, then title, price line, SKU.
  const card = html.slice(html.indexOf("<article"), html.indexOf("</article>"));
  expect(card.indexOf("floor-item-photo")).toBeLessThan(card.indexOf("<h4"));
  expect(card.indexOf("<h4")).toBeLessThan(card.indexOf("floor-item-meta"));
  expect(card).toMatch(/<div class="floor-item-meta"><span class="floor-item-price">\$199\.00<\/span><span class="floor-item-condition" title="Used - Good">Good<\/span><\/div>/);
  expect(card.indexOf("floor-item-meta")).toBeLessThan(card.indexOf("floor-sku"));
});

test("no grab indicators: whole cards drag and the whole header is the fixture handle", () => {
  const unit = unitFrom([item(1, "S1R1")], "S1");
  const html = renderToStaticMarkup(
    <FloorFixture
      complete draggingVariantId={null} dropTargetCode={null} onAddToShelf={vi.fn()} onItemPointerDown={vi.fn()} onMoveFixture={vi.fn()} onReorderPointerDown={vi.fn()}
      savingVariantIds={new Set()} unit={unit}
    />,
  );
  expect(html).not.toContain("floor-item-grip");
  expect(html).not.toContain("floor-unit-grip");
  expect(html).not.toContain("lucide-grip");
  expect(html).toMatch(/<header class="floor-unit-header is-reorderable"/);
  expect(html).toMatch(/<button aria-label="Move S1: drag the header, or use arrow keys" class="floor-unit-move" type="button"><\/button>/);
});
