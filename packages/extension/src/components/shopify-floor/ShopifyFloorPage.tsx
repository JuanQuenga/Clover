import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Columns3, LayoutGrid, ListChecks, RefreshCw, RotateCcw, Search, Store, TriangleAlert, X } from "lucide-react";
import { listShopifyFrontInventory, type FrontInventory, type FrontItem } from "../../shopify-audit/client";
import { useShopifyStores } from "../../shopify-audit/use-shopify-stores";
import { useFloorCheck } from "../../shopify-floor/use-floor-check";
import {
  activeFixtureCount,
  FIXTURE_TYPES,
  FIXTURES,
  floorCheckKey,
  floorCheckProgress,
  floorValue,
  parseFrontLocation,
  selectFloor,
  toggleCompareSelection,
  type FloorCheckMark,
  type FrontFixtureType,
} from "../../domain/front-of-store";
import { MAX_COMPARE_PRODUCTS, shopifyShopLabel } from "../../domain/shopify-audit";
import { shopifyComparePath } from "../../shopify-compare/compare-url";
import { applyDocumentBrand } from "../../domain/extension-brand";
import { useExtensionBrand } from "../../hooks/useExtensionBrand";
import { formatMoney } from "../shopify-compare/CompareColumn";
import { FloorFixture, type FloorMode } from "./FloorFixture";
import "./shopify-floor.css";

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; inventory: FrontInventory; loadedAt: number }
  | { kind: "error"; message: string };

const MODES: Array<{ mode: FloorMode; label: string; icon: typeof LayoutGrid }> = [
  { mode: "browse", label: "Browse", icon: LayoutGrid },
  { mode: "check", label: "Floor check", icon: ListChecks },
  { mode: "compare", label: "Compare", icon: Columns3 },
];

export function ShopifyFloorPage() {
  const { brand } = useExtensionBrand();
  const stores = useShopifyStores();
  const shop = stores.connection?.shop ?? null;
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState("");
  const [fixture, setFixture] = useState<FrontFixtureType | "all">("all");
  const [mode, setMode] = useState<FloorMode>("browse");
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const { marks, toggleMark: toggleCheckMark, reset: resetMarks } = useFloorCheck(shop);

  useEffect(() => {
    applyDocumentBrand(brand, `Front of Store · ${brand.name}`);
  }, [brand]);

  useEffect(() => {
    if (!shop) return;
    let canceled = false;
    setState({ kind: "loading" });
    setSelected([]);
    listShopifyFrontInventory(shop)
      .then((inventory) => { if (!canceled) setState({ kind: "ready", inventory, loadedAt: Date.now() }); })
      .catch((cause: unknown) => {
        if (!canceled) setState({ kind: "error", message: cause instanceof Error ? cause.message : "Could not load the front of store." });
      });
    return () => { canceled = true; };
  }, [shop, retry]);

  const items = useMemo(() => (state.kind === "ready" ? state.inventory.items : []), [state]);
  const view = useMemo(
    () => selectFloor(items, { fixture, query, flaggedOnly: mode === "check" && flaggedOnly, marks: marks }),
    [items, fixture, query, mode, flaggedOnly, marks],
  );
  const value = useMemo(() => floorValue(items), [items]);
  const progress = useMemo(() => floorCheckProgress(items, marks), [items, marks]);
  const typeCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const item of items) {
      const type = parseFrontLocation(item.locationCode)?.type;
      if (type) counts[type] = (counts[type] ?? 0) + 1;
    }
    return counts;
  }, [items]);
  const flagged = useMemo(() => items.filter((item) => marks[floorCheckKey(item)] === "missing"), [items, marks]);
  const selectedItems = useMemo(() => selected.flatMap((id) => items.find((item) => item.id === id) ?? []), [selected, items]);

  const toggleMark = useCallback((item: FrontItem, mark: FloorCheckMark) => { void toggleCheckMark(floorCheckKey(item), mark); }, [toggleCheckMark]);
  const toggleSelect = useCallback((item: FrontItem) => setSelected((current) => toggleCompareSelection(current, item.id)), []);
  const openCompare = () => {
    if (selected.length < 2 || !shop) return;
    void chrome.tabs.create({ url: chrome.runtime.getURL(shopifyComparePath(selected, shop)), active: true });
  };
  const resetCheck = () => {
    if (progress.checked && !window.confirm(`Clear the floor check? ${progress.checked} checked ${progress.checked === 1 ? "item" : "items"} will be unmarked.`)) return;
    setFlaggedOnly(false);
    void resetMarks();
  };

  const connected = stores.loaded && stores.connection !== null;
  const ready = state.kind === "ready";
  const subtitle = !shop ? "Shelves, 4-tier shelves, and display cases"
    : ready ? `${shopifyShopLabel(shop)} · updated ${new Date(state.loadedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
      : shopifyShopLabel(shop);

  return (
    <div className="floor-root">
      <header className="floor-header">
        <div className="floor-header-brand">
          <img alt="" src={brand.iconUrl} />
          <div>
            <h1>Front of Store</h1>
            <p>{subtitle}</p>
          </div>
        </div>
        {connected && (
          <div className="floor-header-tools">
            {stores.connection && stores.connection.shops.length > 1 && (
              <label className="floor-store">
                <Store aria-hidden="true" size={14} />
                <span className="floor-visually-hidden">Shopify store</span>
                <select onChange={(event) => void stores.select(event.target.value)} value={stores.connection.shop}>
                  {stores.connection.shops.map((value) => <option key={value} value={value}>{shopifyShopLabel(value)}</option>)}
                </select>
              </label>
            )}
            <div aria-label="Floor mode" className="floor-modes" role="group">
              {MODES.map(({ mode: value, label, icon: Icon }) => (
                <button aria-pressed={mode === value} key={value} onClick={() => setMode(value)} type="button">
                  <Icon aria-hidden="true" size={14} /> {label}
                </button>
              ))}
            </div>
            <button className="floor-button" disabled={state.kind === "loading"} onClick={() => setRetry((count) => count + 1)} type="button">
              <RefreshCw aria-hidden="true" className={state.kind === "loading" ? "is-spinning" : ""} size={14} /> Refresh
            </button>
          </div>
        )}
      </header>

      {!stores.loaded ? (
        <div className="floor-message" aria-busy="true"><span>Checking your Shopify connection…</span></div>
      ) : !connected ? (
        <div className="floor-message" role="alert">
          <Store aria-hidden="true" size={28} />
          <strong>{stores.error ? "Couldn’t check Shopify" : "Connect Shopify first"}</strong>
          <span>{stores.error ?? "The floor map reads the location code at the end of each product SKU, like S1R1 or D1R4."}</span>
          <div className="floor-message-actions">
            {stores.error && <button onClick={() => void stores.refresh().catch(() => undefined)} type="button"><RefreshCw aria-hidden="true" size={14} /> Try again</button>}
            <a href="/options.html#shopify-audit">Shopify settings <ArrowUpRight aria-hidden="true" size={14} /></a>
          </div>
        </div>
      ) : state.kind === "error" ? (
        <div className="floor-message" role="alert">
          <strong>Couldn’t load the front of store</strong>
          <span>{state.message}</span>
          <div className="floor-message-actions">
            <button onClick={() => setRetry((count) => count + 1)} type="button"><RefreshCw aria-hidden="true" size={14} /> Try again</button>
            <a href="/options.html#shopify-audit">Shopify settings <ArrowUpRight aria-hidden="true" size={14} /></a>
          </div>
        </div>
      ) : (
        <>
          <dl className="floor-stats" aria-busy={!ready}>
            <div><dt>Front items</dt><dd>{ready ? items.length.toLocaleString() : "—"}</dd></div>
            <div><dt>Floor value</dt><dd>{ready ? formatMoney(value.amount.toFixed(2), value.currencyCode) : "—"}</dd></div>
            <div><dt>Active fixtures</dt><dd>{ready ? activeFixtureCount(items) : "—"}</dd></div>
            {mode === "check" && (
              <div className="floor-stat-check">
                <dt>Floor check</dt>
                <dd>
                  {progress.checked}/{progress.total}
                  <span className="floor-progress" aria-hidden="true">
                    <span className="is-verified" style={{ width: `${progress.total ? (progress.verified / progress.total) * 100 : 0}%` }} />
                    <span className="is-missing" style={{ width: `${progress.total ? (progress.missing / progress.total) * 100 : 0}%` }} />
                  </span>
                </dd>
              </div>
            )}
          </dl>

          <div className="floor-toolbar">
            <label className="floor-search">
              <Search aria-hidden="true" size={15} />
              <span className="floor-visually-hidden">Filter the floor</span>
              <input
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Filter by title, SKU, or location (D1, C2R2)"
                spellCheck={false}
                type="search"
                value={query}
              />
              {query && <button aria-label="Clear filter" onClick={() => setQuery("")} type="button"><X aria-hidden="true" size={14} /></button>}
            </label>
            <div aria-label="Fixture type" className="floor-pills" role="group">
              <button aria-pressed={fixture === "all"} onClick={() => setFixture("all")} type="button">All <span>{items.length}</span></button>
              {FIXTURE_TYPES.map((type) => (
                <button aria-pressed={fixture === type} key={type} onClick={() => setFixture(type)} type="button">
                  {FIXTURES[type].group} ({type}) <span>{typeCounts[type] ?? 0}</span>
                </button>
              ))}
            </div>
            {mode === "check" && (
              <div className="floor-check-tools">
                <button aria-pressed={flaggedOnly} className="floor-pill-flagged" onClick={() => setFlaggedOnly((value) => !value)} type="button">
                  <TriangleAlert aria-hidden="true" size={13} /> Flagged / Missing <span>{flagged.length}</span>
                </button>
                <button className="floor-button" disabled={!progress.checked} onClick={resetCheck} type="button">
                  <RotateCcw aria-hidden="true" size={13} /> Reset check
                </button>
              </div>
            )}
          </div>

          {ready && state.inventory.truncated && (
            <p className="floor-notice" role="status">
              Showing items from the {state.inventory.scannedProducts.toLocaleString()} most recently updated in-stock products. Older listings may be missing.
            </p>
          )}
          {mode === "check" && flaggedOnly && flagged.length > 0 && (
            <p className="floor-notice is-flagged" role="status">
              Open a flagged item in Shopify to update its SKU to the shelf it moved to, or mark it on shelf once it’s found.
            </p>
          )}

          {!ready ? (
            <main aria-busy="true" className="floor-group-units">
              {[0, 1, 2].map((index) => <div aria-hidden="true" className="floor-unit floor-unit-skeleton" key={index}><span /><span /><span /></div>)}
            </main>
          ) : view.groups.length === 0 ? (
            <div className="floor-message">
              <strong>{flaggedOnly ? "Nothing flagged" : "No matching shelves"}</strong>
              <span>{flaggedOnly ? "Items marked missing during the floor check show here." : "Try another title, SKU, or location like S1 or D1R2."}</span>
            </div>
          ) : (
            <main className="floor-groups">
              {view.groups.map((group) => (
                <section aria-label={FIXTURES[group.type].group} className="floor-group" key={group.type}>
                  <h2><span className="floor-group-letter">{group.type}</span>{FIXTURES[group.type].group}</h2>
                  <div className="floor-group-units">
                    {group.units.map((unit) => (
                      <FloorFixture
                        complete={view.complete}
                        key={unit.id}
                        marks={marks}
                        mode={mode}
                        onToggleMark={toggleMark}
                        onToggleSelect={toggleSelect}
                        selected={selected}
                        unit={unit}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </main>
          )}
        </>
      )}

      {mode === "compare" && (
        <div className="floor-compare-tray" role="region" aria-label="Products to compare">
          <span>
            {selected.length
              ? `${selected.length} of ${MAX_COMPARE_PRODUCTS} picked${selectedItems.length ? ` · ${selectedItems.map((item) => item.title).join(", ")}` : ""}`
              : "Pick 2 or more items on the floor to compare them"}
          </span>
          <div>
            {selected.length > 0 && <button className="floor-button" onClick={() => setSelected([])} type="button">Clear</button>}
            <button className="floor-button is-primary" disabled={selected.length < 2} onClick={openCompare} type="button">
              <Columns3 aria-hidden="true" size={14} /> Compare {selected.length > 1 ? selected.length : ""}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
