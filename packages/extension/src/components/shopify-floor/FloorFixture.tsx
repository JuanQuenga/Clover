import { ArrowUpRight, Check, ImageOff, TriangleAlert } from "lucide-react";
import {
  FIXTURES,
  floorCheckKey,
  floorCheckProgress,
  parseFrontLocation,
  type FloorCheckMark,
  type FloorCheckMarks,
  type FloorRow,
  type FloorUnit,
  type FrontItem,
} from "../../domain/front-of-store";
import { formatMoney } from "../shopify-compare/CompareColumn";

/** Browse the floor, walk it checking items off, or pick items to compare. */
export type FloorMode = "browse" | "check" | "compare";

type ItemActions = {
  mode: FloorMode;
  marks: FloorCheckMarks;
  selected: readonly string[];
  onToggleMark: (item: FrontItem, mark: FloorCheckMark) => void;
  onToggleSelect: (item: FrontItem) => void;
};

/** The SKU with its location suffix set apart, e.g. IP13-<mark>S1R1</mark>. */
export function FloorSku({ sku }: { sku: string }) {
  const location = parseFrontLocation(sku);
  const value = sku.trim();
  if (!location) return <code className="floor-sku">{value}</code>;
  return (
    <code className="floor-sku" title={value}>
      <span>{value.slice(0, location.index)}</span>
      <mark>{value.slice(location.index)}</mark>
    </code>
  );
}

/** Photo first, so staff can spot the item on the shelf; price and condition sit on the photo. */
export function FloorItemCard({ item, mode, marks, selected, onToggleMark, onToggleSelect }: ItemActions & { item: FrontItem }) {
  // Marks belong to the floor check; elsewhere they'd blur which items are picked.
  const mark = mode === "check" ? marks[floorCheckKey(item)] : undefined;
  const picked = selected.includes(item.id);
  const price = formatMoney(item.price, item.currencyCode);
  const classes = ["floor-item", mark ? `is-${mark}` : "", mode === "compare" && picked ? "is-picked" : ""].filter(Boolean).join(" ");
  return (
    <article aria-label={item.title} className={classes}>
      <div className="floor-item-photo">
        {item.imageUrl
          ? <img alt="" loading="lazy" src={item.imageUrl} />
          : <span className="floor-item-no-photo"><ImageOff aria-hidden="true" size={22} />No photo</span>}
        {mark && (
          <span className={`floor-item-mark is-${mark}`} title={mark === "verified" ? "On shelf" : "Missing or moved"}>
            {mark === "verified" ? <Check aria-hidden="true" size={13} /> : <TriangleAlert aria-hidden="true" size={13} />}
          </span>
        )}
        <div className="floor-item-actions">
          {mode === "compare" && (
            <label className="floor-item-pick" title={picked ? "Remove from compare" : "Add to compare"}>
              <input aria-label={`Compare ${item.title}`} checked={picked} onChange={() => onToggleSelect(item)} type="checkbox" />
              <span aria-hidden="true"><Check size={14} /></span>
            </label>
          )}
          <a aria-label={`Open ${item.title} in Shopify`} className="floor-item-open" href={item.url} rel="noreferrer" target="_blank" title="Open in Shopify admin">
            <ArrowUpRight aria-hidden="true" size={14} />
          </a>
        </div>
        <div className="floor-item-badges">
          {price && <span className="floor-item-price">{price}{item.totalInventory > 1 && <small> ×{item.totalInventory}</small>}</span>}
          {item.condition && <span className="floor-item-condition">{item.condition}</span>}
        </div>
      </div>
      <div className="floor-item-body">
        <h4 title={item.title}>{item.title}</h4>
        <FloorSku sku={item.sku} />
      </div>
      {mode === "check" && (
        <div className="floor-item-check" role="group" aria-label={`Floor check for ${item.title}`}>
          <button aria-pressed={mark === "verified"} className="is-verify" onClick={() => onToggleMark(item, "verified")} type="button">
            <Check aria-hidden="true" size={13} /> On shelf
          </button>
          <button aria-pressed={mark === "missing"} className="is-flag" onClick={() => onToggleMark(item, "missing")} type="button">
            <TriangleAlert aria-hidden="true" size={13} /> Missing
          </button>
        </div>
      )}
    </article>
  );
}

function shelfLabel(row: FloorRow, shelfCount: number): string {
  if (row.row === 1) return "Top";
  if (row.row === shelfCount) return "Bottom";
  return `Shelf ${row.row}`;
}

/**
 * One shelf rack or display case, its tiers stacked top (R1) to bottom.
 * `complete` means every shelf is shown, so an empty one really is empty.
 */
export function FloorFixture({ unit, complete, ...actions }: ItemActions & { unit: FloorUnit; complete: boolean }) {
  const fixture = FIXTURES[unit.type];
  const isCase = unit.type === "D" || unit.type === "C";
  const items = unit.rows.flatMap((row) => row.items);
  const unitProgress = floorCheckProgress(items, actions.marks);
  return (
    <section
      aria-label={`${fixture.name} ${unit.id}`}
      className={`floor-unit ${isCase ? "is-case" : "is-rack"} is-type-${unit.type.toLowerCase()}`}
    >
      <header className="floor-unit-header">
        <span className="floor-unit-id">{unit.id}</span>
        <div>
          <h3>{fixture.name}</h3>
          <p>
            {unit.shelfCount} shelves · {items.length} {items.length === 1 ? "item" : "items"}
            {actions.mode === "check" && items.length > 0 && <> · {unitProgress.checked}/{unitProgress.total} checked</>}
          </p>
        </div>
      </header>
      <div className="floor-unit-frame">
        {unit.rows.map((row) => {
          const progress = floorCheckProgress(row.items, actions.marks);
          return (
            <div className={`floor-tier${row.items.length ? "" : " is-empty"}`} key={row.code}>
              <div className="floor-tier-label">
                <span className="floor-tier-code">{row.code}</span>
                <span className="floor-tier-name">{shelfLabel(row, unit.shelfCount)}</span>
                <span className="floor-tier-count">
                  {actions.mode === "check" && row.items.length > 0
                    ? `${progress.checked}/${progress.total}${progress.missing ? ` · ${progress.missing} missing` : ""}`
                    : row.items.length}
                </span>
              </div>
              <div className="floor-tier-shelf">
                {row.items.length
                  ? row.items.map((item) => <FloorItemCard item={item} key={`${item.variantId}@${row.code}`} {...actions} />)
                  : <span className="floor-tier-empty">{complete ? "Empty shelf" : "No matches"}</span>}
              </div>
            </div>
          );
        })}
      </div>
      {isCase && <div aria-hidden="true" className="floor-unit-base" />}
    </section>
  );
}
