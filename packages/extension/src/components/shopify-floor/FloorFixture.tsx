import React from "react";
import { ArrowUpRight, ImageOff, Loader2, Lock, Plus } from "lucide-react";
import {
  FIXTURES,
  floorValue,
  parseFrontLocation,
  type FixtureNudge,
  type FloorRow,
  type FloorUnit,
  type FrontItem,
} from "../../domain/front-of-store";
import { formatMoney } from "../shopify-compare/CompareColumn";

type FixtureHandlers = {
  /** This fixture is lifted and following the pointer; its slot shows a drop placeholder. */
  reordering?: boolean;
  /** The product being dragged; its card stays in place, invisible, holding its slot. */
  draggingVariantId: string | null;
  /** Another shelf the dragged product will move to (rewriting its SKU) if dropped now. */
  dropTargetCode: string | null;
  /** Another shelf under the dragged product that it can't move to: the store hasn't granted write access. */
  blockedTargetCode?: string | null;
  savingVariantIds: ReadonlySet<string>;
  /** Pointer down on a product card; dragging starts once the pointer moves a few px. */
  onItemPointerDown: (item: FrontItem, event: React.PointerEvent<HTMLElement>) => void;
  onAddToShelf: (code: string) => void;
  /** Pointer down anywhere on the header; reordering starts once the pointer moves a few px. */
  onReorderPointerDown?: (unitId: string, event: React.PointerEvent<HTMLElement>) => void;
  /** Arrow keys on the header's (visually hidden) move button. */
  onMoveFixture?: (unitId: string, direction: FixtureNudge) => void;
};

const ARROW_NUDGES: Record<string, FixtureNudge> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };

/** The SKU, with its trailing FOH location code split out so it never truncates, e.g. IP13-<mark>S1R1</mark>. */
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

/*
 * Store photos are square studio shots; the photo frame is usually wider. The
 * space beside the photo is painted with the photo's own backdrop color,
 * sampled from its left and right edge pixels, so the backdrop simply extends
 * edge to edge: no bars, nothing cropped. Samples are cached per image URL.
 */
const backdrops = new Map<string, { left: string; right: string }>();
const BACKDROP_SIZE = 32;
let sharedBackdropContext: CanvasRenderingContext2D | null | undefined;

function getBackdropContext(): CanvasRenderingContext2D | null {
  if (sharedBackdropContext !== undefined) return sharedBackdropContext;
  const canvas = document.createElement("canvas");
  canvas.width = BACKDROP_SIZE;
  canvas.height = BACKDROP_SIZE;
  sharedBackdropContext = canvas.getContext("2d", { willReadFrequently: true });
  return sharedBackdropContext;
}

/** Shopify's CDN allows cross-origin reads, so its pixels can be sampled; other hosts keep the neutral fill. */
function readableImage(url: string): boolean {
  return url.startsWith("https://cdn.shopify.com/");
}

function backdropStyle(url: string | null): React.CSSProperties | undefined {
  const sample = url ? backdrops.get(url) : undefined;
  return sample ? { ["--edge-left" as string]: sample.left, ["--edge-right" as string]: sample.right } : undefined;
}

function averageColor(data: Uint8ClampedArray): string {
  let red = 0;
  let green = 0;
  let blue = 0;
  const pixels = data.length / 4;
  for (let index = 0; index < data.length; index += 4) {
    red += data[index];
    green += data[index + 1];
    blue += data[index + 2];
  }
  return `rgb(${Math.round(red / pixels)} ${Math.round(green / pixels)} ${Math.round(blue / pixels)})`;
}

function applyBackdropNow(img: HTMLImageElement) {
  if (!img.isConnected) return;
  const url = img.currentSrc || img.src;
  let sample = backdrops.get(url);
  if (!sample) {
    if (!readableImage(url)) return;
    try {
      const context = getBackdropContext();
      if (!context) return;
      context.clearRect(0, 0, BACKDROP_SIZE, BACKDROP_SIZE);
      context.drawImage(img, 0, 0, BACKDROP_SIZE, BACKDROP_SIZE);
      sample = {
        left: averageColor(context.getImageData(0, 0, 2, BACKDROP_SIZE).data),
        right: averageColor(context.getImageData(BACKDROP_SIZE - 2, 0, 2, BACKDROP_SIZE).data),
      };
      backdrops.set(url, sample);
    } catch {
      return; // Unreadable after all (no CORS): keep the neutral fill.
    }
  }
  const frame = img.parentElement;
  frame?.style.setProperty("--edge-left", sample.left);
  frame?.style.setProperty("--edge-right", sample.right);
}

function applyBackdrop(img: HTMLImageElement) {
  const url = img.currentSrc || img.src;
  if (backdrops.has(url)) {
    applyBackdropNow(img);
    return;
  }
  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(() => applyBackdropNow(img), { timeout: 250 });
  } else {
    setTimeout(() => applyBackdropNow(img), 0);
  }
}

/**
 * Shelf item card (the whole card drags: press and move): an unobstructed product photo, then
 * the title, a price line (price, quantity, condition), and the SKU.
 */
export const FloorItemCard = React.memo(function FloorItemCard({
  item,
  dragging,
  saving,
  onPointerDown,
}: {
  item: FrontItem;
  dragging: boolean;
  saving: boolean;
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
}) {
  const price = formatMoney(item.price, item.currencyCode);
  const classes = [
    "floor-item",
    dragging ? "is-dragging" : "",
    saving ? "is-saving" : "",
  ].filter(Boolean).join(" ");

  return (
    <article
      aria-label={item.title}
      className={classes}
      data-variant={item.variantId}
      onPointerDown={saving ? undefined : onPointerDown}
    >
      <div className="floor-item-photo" style={backdropStyle(item.imageUrl)}>
        {item.imageUrl
          ? (
            <img
              alt=""
              crossOrigin={readableImage(item.imageUrl) ? "anonymous" : undefined}
              decoding="async"
              draggable={false}
              loading="lazy"
              onLoad={(event) => applyBackdrop(event.currentTarget)}
              src={item.imageUrl}
            />
          )
          : <span className="floor-item-no-photo"><ImageOff aria-hidden="true" size={18} /></span>}
        <a
          aria-label={`Open ${item.title} in Shopify`}
          className="floor-item-open"
          draggable={false}
          href={item.url}
          rel="noreferrer"
          target="_blank"
          title="Open in Shopify admin"
        >
          <ArrowUpRight aria-hidden="true" size={13} />
        </a>
        {saving && (
          <span aria-label="Updating SKU in Shopify" className="floor-item-saving">
            <Loader2 aria-hidden="true" className="is-spinning" size={16} />
          </span>
        )}
      </div>
      <div className="floor-item-body">
        <h4 title={item.title}>{item.title}</h4>
        {(price || item.condition) && (
          <div className="floor-item-meta">
            {price && (
              <span className="floor-item-price">
                {price}
                {item.totalInventory > 1 && <small> ×{item.totalInventory}</small>}
              </span>
            )}
            {item.condition && (
              <span className="floor-item-condition" title={item.condition}>
                {item.condition.replace(/^Used\s*-\s*/i, "")}
              </span>
            )}
          </div>
        )}
        <FloorSku sku={item.sku} />
      </div>
    </article>
  );
});

/** Placeholder cards a shelf shows while Retail loads: the same size as real ones, so nothing jumps when they arrive. */
const SKELETON_CARDS = 2;

function FloorItemSkeleton() {
  return (
    <div aria-hidden="true" className="floor-item is-skeleton">
      <div className="floor-item-photo" />
      {/* The real card's elements with hidden sample text, so each bar sits where a line of text will. */}
      <div className="floor-item-body">
        <h4><span className="floor-skeleton-text">Product title on the shelf here</span></h4>
        <div className="floor-item-meta">
          <span className="floor-item-price"><span className="floor-skeleton-text">$000.00</span></span>
        </div>
        <code className="floor-sku"><span className="floor-skeleton-text">MI01-0000A-S1R1</span></code>
      </div>
    </div>
  );
}

function shelfHint(row: FloorRow, shelfCount: number): string {
  if (row.row === 1) return "Top";
  if (row.row === shelfCount) return "Bottom";
  return `Row ${row.row}`;
}

/**
 * One location lane (shelf rack or display case): its header (the drag handle
 * for reordering lanes) and its shelves, top to bottom, each one unwrapped row
 * of cards.
 */
export const FloorFixture = React.memo(function FloorFixture({
  unit,
  complete,
  loading = false,
  reordering = false,
  draggingVariantId,
  dropTargetCode,
  blockedTargetCode = null,
  savingVariantIds,
  onItemPointerDown,
  onAddToShelf,
  onReorderPointerDown,
  onMoveFixture,
}: FixtureHandlers & {
  unit: FloorUnit;
  complete: boolean;
  /** Retail is still loading: shelves show placeholder cards and can't be edited yet. */
  loading?: boolean;
}) {
  const fixture = FIXTURES[unit.type];
  const isCase = unit.type === "D" || unit.type === "C";
  const unitItems = unit.rows.flatMap((row) => row.items);
  const subtotal = floorValue(unitItems);
  const unitClasses = [
    "floor-unit",
    isCase ? "is-case" : "is-rack",
    `is-type-${unit.type.toLowerCase()}`,
    reordering ? "is-reordering" : "",
    loading ? "is-loading" : "",
  ].filter(Boolean).join(" ");

  return (
    <section
      aria-label={`${unit.name} ${unit.id}`}
      className={unitClasses}
      data-unit={unit.id}
    >
      <div className="floor-unit-inner">
        <header
          className={`floor-unit-header${onReorderPointerDown ? " is-reorderable" : ""}`}
          onPointerDown={onReorderPointerDown ? (event) => onReorderPointerDown(unit.id, event) : undefined}
        >
          <div className="floor-unit-title">
            {onMoveFixture && (
              // The header itself is the drag handle; this keeps moving keyboard-accessible without a visible grip.
              <button
                aria-label={`Move ${unit.id}: drag the header, or use arrow keys`}
                className="floor-unit-move"
                onKeyDown={(event) => {
                  const direction = ARROW_NUDGES[event.key];
                  if (!direction) return;
                  event.preventDefault();
                  onMoveFixture(unit.id, direction);
                }}
                type="button"
              />
            )}
            <span className="floor-unit-id">{unit.id}</span>
            <h3 title={unit.name === fixture.name ? undefined : `${unit.name} · ${fixture.name}`}>{unit.name}</h3>
            {!unit.configured && (
              <span className="floor-unit-unlisted" title="Holds items in Shopify but isn't in Settings → Retail locations">
                Not in settings
              </span>
            )}
          </div>
          {subtotal.amount > 0 && (
            <span className="floor-unit-value" title={`${unitItems.length} items across ${unit.shelfCount} shelves`}>
              {formatMoney(subtotal.amount.toFixed(2), subtotal.currencyCode)}
            </span>
          )}
        </header>

        <div className="floor-unit-rows">
          {unit.rows.map((row) => {
            const isOver = dropTargetCode === row.code;
            const isBlocked = !isOver && blockedTargetCode === row.code;
            const isEmpty = !loading && row.items.length === 0;
            const rowClasses = [
              "floor-tier",
              isEmpty ? "is-empty" : "",
              isOver ? "is-drop-target" : "",
              isBlocked ? "is-drop-blocked" : "",
            ].filter(Boolean).join(" ");

            return (
              <div
                className={rowClasses}
                data-shelf={row.code}
                key={row.code}
              >
                {/* Shelf label: a slim vertical strip with the code, the item count, and add. */}
                <div className="floor-tier-head">
                  <span className="floor-tier-code" title={`${row.code} · ${shelfHint(row, unit.shelfCount)}`}>{row.code}</span>
                  <div className="floor-tier-right">
                    <button
                      aria-label={`Add inventory item to ${row.code}`}
                      className="floor-tier-add"
                      disabled={loading}
                      onClick={() => onAddToShelf(row.code)}
                      title={`Add item to ${row.code}`}
                      type="button"
                    >
                      <Plus aria-hidden="true" size={13} />
                    </button>
                  </div>
                </div>

                {loading ? (
                  <div className="floor-tier-strip">
                    {Array.from({ length: SKELETON_CARDS }, (_, index) => <FloorItemSkeleton key={index} />)}
                  </div>
                ) : isEmpty ? (
                  <button
                    className="floor-tier-empty"
                    onClick={() => onAddToShelf(row.code)}
                    type="button"
                  >
                    {isOver
                      ? `Drop here to move to ${row.code}`
                      : complete
                        ? "Empty — drop item or click to place"
                        : "No matches"}
                  </button>
                ) : (
                  <div className="floor-tier-strip">
                    {row.items.map((item) => (
                      <FloorItemCard
                        dragging={draggingVariantId === item.variantId}
                        item={item}
                        key={`${item.variantId}@${row.code}`}
                        onPointerDown={(event) => onItemPointerDown(item, event)}
                        saving={savingVariantIds.has(item.variantId)}
                      />
                    ))}
                  </div>
                )}

                {isBlocked && (
                  <div className="floor-tier-blocked" role="status">
                    <span className="floor-tier-blocked-pill">
                      <Lock aria-hidden="true" size={13} strokeWidth={2.4} />
                      <span>
                        <strong>Write access required</strong>
                        <small>Reconnect Shopify to move items</small>
                      </span>
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
});
