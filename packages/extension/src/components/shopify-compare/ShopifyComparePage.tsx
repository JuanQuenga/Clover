import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { ArrowUpRight, Columns3, RefreshCw } from "lucide-react";
import { getShopifyProductDetails, type ShopifyProductDetails } from "../../shopify-audit/client";
import { compareProductIds, compareShop, shopifyComparePath } from "../../shopify-compare/compare-url";
import { buildCompareModel, compareRowCount } from "../../shopify-compare/compare-model";
import { parseListingHtml } from "../../shopify-compare/listing";
import { CompareColumn } from "./CompareColumn";
import { applyDocumentBrand } from "../../domain/extension-brand";
import { useExtensionBrand } from "../../hooks/useExtensionBrand";
import "./shopify-compare.css";

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; products: ShopifyProductDetails[] }
  | { kind: "error"; message: string };

export function ShopifyComparePage() {
  const [ids, setIds] = useState(() => compareProductIds(window.location.search));
  const [requestedIds] = useState(ids);
  const [shop] = useState(() => compareShop(window.location.search));
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [retry, setRetry] = useState(0);
  const [onlyDifferences, setOnlyDifferences] = useState(false);

  const { brand } = useExtensionBrand();

  useEffect(() => {
    applyDocumentBrand(brand, `Compare · ${brand.name}`);
  }, [brand]);

  useEffect(() => {
    if (!requestedIds.length) return;
    let canceled = false;
    setState({ kind: "loading" });
    getShopifyProductDetails(requestedIds, shop)
      .then((result) => { if (!canceled) setState({ kind: "ready", products: result.products }); })
      .catch((cause: unknown) => {
        if (!canceled) setState({ kind: "error", message: cause instanceof Error ? cause.message : "Could not load Shopify products." });
      });
    return () => { canceled = true; };
  }, [requestedIds, shop, retry]);

  const products = useMemo(
    () => (state.kind === "ready" ? state.products.filter((product) => ids.includes(product.id)) : []),
    [state, ids],
  );
  const details = useMemo(
    () => new Map(state.kind === "ready" ? state.products.map((product) => [product.id, parseListingHtml(product.descriptionHtml, product.title)]) : []),
    [state],
  );
  const model = useMemo(() => buildCompareModel(products, (product) => details.get(product.id) ?? []), [products, details]);
  const showOnlyDifferences = onlyDifferences && products.length > 1;
  const facts = showOnlyDifferences ? model.facts.filter((row) => row.differs) : model.facts;
  const specs = showOnlyDifferences ? model.specs.filter((row) => row.differs) : model.specs;
  const rowCount = compareRowCount({ ...model, facts, specs });
  const missing = state.kind === "ready" ? requestedIds.length - state.products.length : 0;

  const remove = (id: string) => {
    const next = ids.filter((value) => value !== id);
    setIds(next);
    window.history.replaceState(null, "", shopifyComparePath(next, shop));
  };

  const columnCount = state.kind === "ready" ? products.length : requestedIds.length;

  return (
    <div className="compare-root">
      <header className="compare-header">
        <div className="compare-header-brand">
          <img alt="" src={brand.iconUrl} />
          <div>
            <h1>Compare products</h1>
            <p>{columnCount} {columnCount === 1 ? "item" : "items"} side by side</p>
          </div>
        </div>
        <div className="compare-header-tools">
          {missing > 0 && <p className="compare-notice" role="status">{missing} {missing === 1 ? "product is" : "products are"} no longer in Shopify.</p>}
          {products.length > 1 && (
            <label className="compare-toggle">
              <input checked={onlyDifferences} onChange={(event) => setOnlyDifferences(event.target.checked)} type="checkbox" />
              <span aria-hidden="true" className="compare-toggle-track" />
              Only differences
            </label>
          )}
        </div>
      </header>

      {!requestedIds.length || (state.kind === "ready" && !products.length) ? (
        <div className="compare-message">
          <Columns3 aria-hidden="true" size={28} />
          <strong>Nothing to compare</strong>
          <span>Search Shopify on the new tab and pick products with the compare button.</span>
        </div>
      ) : state.kind === "error" ? (
        <div className="compare-message" role="alert">
          <strong>Couldn’t load Shopify products</strong>
          <span>{state.message}</span>
          <div className="compare-message-actions">
            <button onClick={() => setRetry((value) => value + 1)} type="button"><RefreshCw aria-hidden="true" size={14} /> Try again</button>
            <a href="/options.html#shopify-audit">Shopify settings <ArrowUpRight aria-hidden="true" size={14} /></a>
          </div>
        </div>
      ) : (
        <main
          aria-busy={state.kind === "loading"}
          className="compare-grid"
          style={{ "--compare-columns": columnCount, "--compare-rows": state.kind === "loading" ? 1 : rowCount } as CSSProperties}
        >
          {state.kind === "loading"
            ? requestedIds.map((id) => (
              <div className="compare-column compare-column-skeleton" key={id} aria-hidden="true">
                <span /><span /><span /><span /><span /><span />
              </div>
            ))
            : model.items.map((item, index) => (
              <CompareColumn
                facts={facts}
                hasDetails={model.hasDetails}
                hasNotes={model.hasNotes}
                index={index}
                item={item}
                key={item.product.id}
                onRemove={() => remove(item.product.id)}
                specs={specs}
              />
            ))}
        </main>
      )}
    </div>
  );
}
