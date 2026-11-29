import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ArrowUpRight, ImageOff, Loader2, Lock, PackagePlus, Search, X } from "lucide-react";
import {
  getShopifyProductDetails,
  searchShopifyProducts,
  type FrontItem,
  type ShopifyProductDetails,
  type ShopifySearchProduct,
} from "../../shopify-audit/client";
import { parseFrontLocation, rewriteSkuForFrontLocation } from "../../domain/front-of-store";
import { formatMoney } from "../shopify-compare/CompareColumn";

type AddFromInventoryDrawerProps = {
  open: boolean;
  shop: string;
  shelfCodes: readonly string[];
  initialShelf: string;
  floorItems: readonly FrontItem[];
  /** Whether the store granted write access; without it, browsing works but placing is disabled. */
  canWrite?: boolean;
  onClose: () => void;
  onPlaceItem: (input: {
    product: ShopifySearchProduct;
    variantId: string;
    currentSku: string;
    targetCode: string;
    /** The chosen variant's own price and stock (the search row's are for the whole product). */
    price: string | null;
    inventoryQuantity: number | null;
  }) => Promise<void>;
};

/** A variant Shopify reports as having no stock can't go out on a shelf. */
const soldOut = (variant: ShopifyProductDetails["variants"][number]) =>
  typeof variant.inventoryQuantity === "number" && variant.inventoryQuantity <= 0;

export function AddFromInventoryDrawer({
  open,
  shop,
  shelfCodes,
  initialShelf,
  floorItems,
  canWrite = true,
  onClose,
  onPlaceItem,
}: AddFromInventoryDrawerProps) {
  const [targetShelf, setTargetShelf] = useState(initialShelf);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ShopifySearchProduct[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [placingId, setPlacingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [variantPicker, setVariantPicker] = useState<{
    product: ShopifySearchProduct;
    details: ShopifyProductDetails;
  } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setTargetShelf(initialShelf || shelfCodes[0] || "S1R1");
      setActionError(null);
      setVariantPicker(null);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open, initialShelf, shelfCodes]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setResults([]);
      setSearchError(null);
      setSearching(false);
      return;
    }
    let canceled = false;
    setSearching(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      searchShopifyProducts(trimmed, shop)
        .then((response) => {
          if (!canceled) setResults(response.products);
        })
        .catch((cause: unknown) => {
          if (!canceled) {
            setResults([]);
            setSearchError(cause instanceof Error ? cause.message : "Could not search Shopify inventory.");
          }
        })
        .finally(() => {
          if (!canceled) setSearching(false);
        });
    }, 220);
    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, shop]);

  const floorByProductId = useMemo(() => {
    const map = new Map<string, FrontItem>();
    for (const item of floorItems) map.set(item.id, item);
    return map;
  }, [floorItems]);

  if (!open) return null;

  const commitVariant = async (
    product: ShopifySearchProduct,
    variant: ShopifyProductDetails["variants"][number],
  ) => {
    if (!canWrite) return;
    setPlacingId(product.id);
    setActionError(null);
    try {
      await onPlaceItem({
        product,
        variantId: variant.id,
        currentSku: variant.sku ?? product.sku ?? "",
        targetCode: targetShelf,
        price: variant.price,
        inventoryQuantity: variant.inventoryQuantity ?? null,
      });
      setVariantPicker(null);
    } catch (cause: unknown) {
      setActionError(cause instanceof Error ? cause.message : "Could not update SKU in Shopify.");
    } finally {
      setPlacingId(null);
    }
  };

  const handlePickProduct = async (product: ShopifySearchProduct) => {
    if (!canWrite) return;
    setPlacingId(product.id);
    setActionError(null);
    try {
      // Always look the variants up: a product can have several on the floor,
      // and the search row doesn't say which one the user means.
      const { products } = await getShopifyProductDetails([product.id], shop);
      const details = products[0];
      if (!details || details.variants.length === 0) {
        throw new Error("This product has no Shopify variants to update.");
      }
      if (details.variants.length === 1) {
        const only = details.variants[0];
        if (soldOut(only)) throw new Error("This product is out of stock.");
        await commitVariant(product, only);
        return;
      }
      setVariantPicker({ product, details });
      setPlacingId(null);
    } catch (cause: unknown) {
      setActionError(cause instanceof Error ? cause.message : "Could not load product variants.");
      setPlacingId(null);
    }
  };

  return (
    <div className="floor-drawer-backdrop" onClick={onClose} role="presentation">
      <aside
        aria-label="Add item from Shopify inventory"
        className="floor-drawer"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="floor-drawer-head">
          <div className="floor-drawer-title">
            <PackagePlus aria-hidden="true" size={16} />
            <h2>Add from inventory</h2>
          </div>
          <button aria-label="Close drawer" className="floor-icon-btn" onClick={onClose} type="button">
            <X aria-hidden="true" size={16} />
          </button>
        </header>

        {!canWrite && (
          <div className="floor-drawer-notice" role="note">
            <span className="floor-drawer-notice-icon"><Lock aria-hidden="true" size={13} strokeWidth={2.4} /></span>
            <span className="floor-drawer-notice-text">
              <strong>Write access required</strong>
              <small>You can browse the catalog. Reconnect Shopify to place items.</small>
            </span>
            <a className="floor-btn is-sm" href="/options.html#shopify-audit" rel="noreferrer" target="_blank">
              Reconnect <ArrowUpRight aria-hidden="true" size={13} />
            </a>
          </div>
        )}

        <div className="floor-drawer-controls">
          <label className="floor-drawer-shelf">
            <span>Place on shelf</span>
            <select onChange={(event) => setTargetShelf(event.target.value)} value={targetShelf}>
              {shelfCodes.map((code) => (
                <option key={code} value={code}>{code}</option>
              ))}
            </select>
          </label>
          <label className="floor-drawer-search">
            <Search aria-hidden="true" size={14} />
            <input
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search Shopify catalog by title or SKU…"
              ref={inputRef}
              spellCheck={false}
              type="search"
              value={query}
            />
            {query && (
              <button aria-label="Clear search" onClick={() => setQuery("")} type="button">
                <X aria-hidden="true" size={13} />
              </button>
            )}
          </label>
        </div>

        {actionError && (
          <div className="floor-drawer-alert" role="alert">
            <span>{actionError}</span>
          </div>
        )}

        {variantPicker ? (
          <div className="floor-drawer-body">
            <div className="floor-drawer-subhead">
              <strong>Choose variant for {variantPicker.product.title}</strong>
              <button className="floor-link-btn" onClick={() => setVariantPicker(null)} type="button">Back</button>
            </div>
            <div className="floor-drawer-list">
              {variantPicker.details.variants.map((variant) => {
                const nextSku = rewriteSkuForFrontLocation(variant.sku, targetShelf);
                const variantSoldOut = soldOut(variant);
                return (
                  <div className="floor-drawer-row" key={variant.id}>
                    <div className="floor-drawer-row-info">
                      <strong>{variant.title}</strong>
                      <div className="floor-drawer-sku-diff">
                        <code>{variant.sku || "No SKU"}</code>
                        <ArrowRight aria-hidden="true" size={11} />
                        <code className="is-next">{nextSku}</code>
                      </div>
                    </div>
                    <button
                      className={`floor-btn is-sm${canWrite ? " is-primary" : ""}`}
                      disabled={!canWrite || placingId === variantPicker.product.id || variantSoldOut}
                      title={variantSoldOut ? "Out of stock" : canWrite ? undefined : "Write access required"}
                      onClick={() => void commitVariant(variantPicker.product, variant)}
                      type="button"
                    >
                      {!canWrite && <Lock aria-hidden="true" size={12} />}
                      Place on {targetShelf}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="floor-drawer-body">
            {query.trim().length < 2 ? (
              <div className="floor-drawer-empty">
                <p>Search any product in Shopify — including back-of-house items without a shelf code yet.</p>
                <span>Picking an item updates its SKU suffix to <code>{targetShelf}</code>.</span>
              </div>
            ) : searching ? (
              <div className="floor-drawer-empty">
                <Loader2 aria-hidden="true" className="is-spinning" size={18} />
                <p>Searching Shopify inventory…</p>
              </div>
            ) : searchError ? (
              <div className="floor-drawer-empty">
                <p>{searchError}</p>
              </div>
            ) : results.length === 0 ? (
              <div className="floor-drawer-empty">
                <p>No matching products in Shopify.</p>
              </div>
            ) : (
              <div className="floor-drawer-list">
                {results.map((product) => {
                  const currentLocation = parseFrontLocation(product.sku)?.code ?? floorByProductId.get(product.id)?.locationCode ?? null;
                  const alreadyHere = currentLocation === targetShelf;
                  const nextSku = rewriteSkuForFrontLocation(product.sku, targetShelf);
                  const price = formatMoney(product.price, product.currencyCode);
                  const busy = placingId === product.id;
                  const soldOut = product.totalInventory <= 0;

                  return (
                    <div className="floor-drawer-row" key={product.id}>
                      <div className="floor-drawer-thumb">
                        {product.imageUrl
                          ? <img alt="" src={product.imageUrl} />
                          : <ImageOff aria-hidden="true" size={14} />}
                      </div>
                      <div className="floor-drawer-row-info">
                        <strong title={product.title}>{product.title}</strong>
                        <div className="floor-drawer-row-meta">
                          {price && <span>{price}</span>}
                          <span className={product.totalInventory > 0 ? "is-instock" : "is-oos"}>
                            {product.totalInventory > 0 ? `${product.totalInventory} in stock` : "Out of stock"}
                          </span>
                          <span className={`floor-drawer-loc ${currentLocation ? "is-on-floor" : ""}`}>
                            {currentLocation ? `On ${currentLocation}` : "Not in Retail"}
                          </span>
                        </div>
                        <div className="floor-drawer-sku-diff">
                          <code>{product.sku || "No SKU"}</code>
                          <ArrowRight aria-hidden="true" size={11} />
                          <code className="is-next">{nextSku}</code>
                        </div>
                      </div>
                      <button
                        className={`floor-btn is-sm${canWrite ? " is-primary" : ""}`}
                        disabled={!canWrite || alreadyHere || busy || soldOut}
                        title={soldOut ? "Out of stock" : canWrite || alreadyHere ? undefined : "Write access required"}
                        onClick={() => void handlePickProduct(product)}
                        type="button"
                      >
                        {!canWrite && !alreadyHere && <Lock aria-hidden="true" size={12} />}
                        {busy
                          ? <Loader2 aria-hidden="true" className="is-spinning" size={13} />
                          : alreadyHere
                            ? `On ${targetShelf}`
                            : currentLocation
                              ? `Move → ${targetShelf}`
                              : `Add → ${targetShelf}`}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}
