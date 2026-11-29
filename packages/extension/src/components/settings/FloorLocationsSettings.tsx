import { useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, Minus, Plus, RotateCcw, X } from "lucide-react";
import {
  defaultFloorLocations,
  FIXTURE_TYPES,
  FIXTURES,
  MAX_FLOOR_LOCATION_NAME,
  MAX_FLOOR_SHELVES,
  nextFloorLocationId,
  type FloorLocation,
  type FrontFixtureType,
} from "../../domain/front-of-store";
import { useShopifyStores } from "../../shopify-audit/use-shopify-stores";
import { useFloorLocations } from "../../shopify-floor/use-floor-locations";

/** One editable location row. `unit` stays a string while typing so the field can be briefly empty. */
type DraftRow = { key: string; type: FrontFixtureType; unit: string; label: string; shelves: number };

let rowKey = 0;
const toDraft = (locations: readonly FloorLocation[]): DraftRow[] => locations.map((location) => ({
  key: `row-${rowKey++}`,
  type: location.id[0] as FrontFixtureType,
  unit: location.id.slice(1),
  label: location.name,
  shelves: location.shelves,
}));

const codeOf = (row: DraftRow) => `${row.type}${Number(row.unit)}`;
const unitValid = (row: DraftRow) => /^[1-9]\d?$/.test(row.unit.trim());

function rowErrors(rows: readonly DraftRow[]): Map<string, string> {
  const errors = new Map<string, string>();
  const seen = new Map<string, string>();
  for (const row of rows) {
    if (!unitValid(row)) {
      errors.set(row.key, "Use a number from 1 to 99.");
      continue;
    }
    const code = codeOf(row);
    if (seen.has(code)) errors.set(row.key, `${code} is already listed.`);
    else seen.set(code, row.key);
  }
  return errors;
}

const toLocations = (rows: readonly DraftRow[]): FloorLocation[] =>
  rows.map((row) => ({ id: codeOf(row), name: row.label.trim(), shelves: row.shelves }));

/**
 * Settings → Front of House locations: the fixtures on each store's sales
 * floor (code, label, shelf count). Valid edits save as you type and show up
 * on an open Front of House page right away.
 */
export function FloorLocationsSettings() {
  const stores = useShopifyStores();
  const shops = stores.connection?.shops ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const shop = picked && shops.includes(picked) ? picked : stores.connection?.shop ?? null;
  const { locations, loaded, save, reset } = useFloorLocations(shop);

  const [rows, setRows] = useState<DraftRow[]>([]);
  const lastSaved = useRef<string>("");
  const effective = useMemo(() => locations ?? defaultFloorLocations(), [locations]);

  // Load the store's saved list (or the defaults), and pick up changes made elsewhere.
  useEffect(() => {
    if (!loaded) return;
    // Keyed by store too: two stores with the same list must not share an unsaved draft.
    const serialized = JSON.stringify([shop, effective]);
    if (serialized === lastSaved.current) return;
    lastSaved.current = serialized;
    setRows(toDraft(effective));
  }, [effective, loaded, shop]);

  const errors = useMemo(() => rowErrors(rows), [rows]);

  const update = (next: DraftRow[]) => {
    setRows(next);
    if (rowErrors(next).size) return;
    const list = toLocations(next);
    lastSaved.current = JSON.stringify([shop, list]);
    save(list);
  };
  const patch = (key: string, change: Partial<DraftRow>) => update(rows.map((row) => (row.key === key ? { ...row, ...change } : row)));

  const addLocation = () => {
    const type = rows.at(-1)?.type ?? "S";
    const id = nextFloorLocationId(toLocations(rows.filter(unitValid)), type);
    update([...rows, { key: `row-${rowKey++}`, type, unit: id.slice(1), label: "", shelves: FIXTURES[type].rows }]);
  };

  return (
    <section className="scroll-mt-20 space-y-5" id="front-of-house">
      <div>
        <h2 className="text-2xl font-bold">Retail locations</h2>
        <p className="text-muted-foreground">
          The fixtures on your sales floor, one column each on the Retail page. A product's location is the end of its SKU, after a dash:
          {" "}<code className="rounded bg-muted px-1 py-0.5 text-xs">MI01-9028B-<b>C1R2</b></code> is location <b>C1</b>, shelf 2 (shelf 1 is the top).
        </p>
      </div>

      <div className="rounded-xl border border-border bg-card p-5 shadow-sm">
        {!stores.loaded ? (
          <p className="text-sm text-muted-foreground">Checking Shopify connection…</p>
        ) : !shop ? (
          <p className="text-sm text-muted-foreground">
            Connect a Shopify store under <a className="underline" href="#shopify-audit">Shopify product audit</a> to set up its locations.
          </p>
        ) : (
          <>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              {shops.length > 1 ? (
                <label className="flex items-center gap-2 text-sm font-medium">
                  Store
                  <select
                    className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                    onChange={(event) => setPicked(event.target.value)}
                    value={shop}
                  >
                    {shops.map((entry) => <option key={entry} value={entry}>{entry.replace(/\.myshopify\.com$/, "")}</option>)}
                  </select>
                </label>
              ) : (
                <p className="text-sm">Locations for <span className="font-medium">{shop.replace(/\.myshopify\.com$/, "")}</span></p>
              )}
              <a
                className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
                href="/shopify-floor.html"
                rel="noreferrer"
                target="_blank"
              >
                Open Retail <ExternalLink aria-hidden="true" size={14} />
              </a>
            </div>

            <div className="hidden grid-cols-[10rem_4.5rem_3.5rem_minmax(0,1fr)_7.5rem_2rem] gap-2 px-1 pb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground sm:grid">
              <span>Type</span><span>Number</span><span>Code</span><span>Label</span><span>Shelves</span><span />
            </div>
            <ol aria-label="Retail locations" className="space-y-2">
              {rows.map((row) => {
                const error = errors.get(row.key);
                const code = unitValid(row) ? codeOf(row) : `${row.type}?`;
                return (
                  <li key={row.key}>
                    <div className="grid grid-cols-2 items-center gap-2 rounded-lg border border-border bg-background p-2 sm:grid-cols-[10rem_4.5rem_3.5rem_minmax(0,1fr)_7.5rem_2rem]">
                      <select
                        aria-label={`Type of ${code}`}
                        className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                        onChange={(event) => {
                          const type = event.target.value as FrontFixtureType;
                          const others = toLocations(rows.filter((entry) => entry.key !== row.key && unitValid(entry)));
                          const taken = others.some((entry) => entry.id === `${type}${Number(row.unit)}`);
                          patch(row.key, { type, unit: taken ? nextFloorLocationId(others, type).slice(1) : row.unit });
                        }}
                        value={row.type}
                      >
                        {FIXTURE_TYPES.map((type) => <option key={type} value={type}>{FIXTURES[type].name} ({type})</option>)}
                      </select>
                      <input
                        aria-invalid={error ? true : undefined}
                        aria-label={`Number of ${code}`}
                        className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm aria-[invalid]:border-destructive"
                        inputMode="numeric"
                        max={99}
                        min={1}
                        onChange={(event) => patch(row.key, { unit: event.target.value.replace(/\D/g, "").slice(0, 2) })}
                        type="number"
                        value={row.unit}
                      />
                      <code className="justify-self-start rounded-md border border-border bg-muted px-2 py-1 text-sm font-semibold">{code}</code>
                      <input
                        aria-label={`Label for ${code}`}
                        className="col-span-2 h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm sm:col-span-1"
                        maxLength={MAX_FLOOR_LOCATION_NAME}
                        onChange={(event) => patch(row.key, { label: event.target.value })}
                        placeholder={`${FIXTURES[row.type].name} (e.g. Front wall, Phones)`}
                        value={row.label}
                      />
                      <div className="flex items-center gap-1" role="group" aria-label={`Shelves in ${code}`}>
                        <button
                          aria-label={`Fewer shelves in ${code}`}
                          className="grid h-8 w-8 place-items-center rounded-md border border-border hover:bg-muted disabled:opacity-40"
                          disabled={row.shelves <= 1}
                          onClick={() => patch(row.key, { shelves: row.shelves - 1 })}
                          type="button"
                        >
                          <Minus aria-hidden="true" size={14} />
                        </button>
                        <span className="w-7 text-center text-sm font-semibold tabular-nums" aria-live="polite">{row.shelves}</span>
                        <button
                          aria-label={`More shelves in ${code}`}
                          className="grid h-8 w-8 place-items-center rounded-md border border-border hover:bg-muted disabled:opacity-40"
                          disabled={row.shelves >= MAX_FLOOR_SHELVES}
                          onClick={() => patch(row.key, { shelves: row.shelves + 1 })}
                          type="button"
                        >
                          <Plus aria-hidden="true" size={14} />
                        </button>
                      </div>
                      <button
                        aria-label={`Remove ${code}`}
                        className="grid h-8 w-8 place-items-center justify-self-end rounded-md hover:bg-muted"
                        onClick={() => update(rows.filter((entry) => entry.key !== row.key))}
                        type="button"
                      >
                        <X aria-hidden="true" size={16} />
                      </button>
                    </div>
                    {error && <p className="mt-1 px-1 text-xs text-destructive" role="alert">{error} Changes save once it's fixed.</p>}
                  </li>
                );
              })}
            </ol>
            {rows.length === 0 && (
              <p className="rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground">
                No locations listed. The floor will only show locations that have products.
              </p>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                onClick={addLocation}
                type="button"
              >
                <Plus aria-hidden="true" size={15} /> Add location
              </button>
              {locations && (
                <button
                  className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border px-3 text-sm hover:bg-muted"
                  onClick={() => { lastSaved.current = ""; reset(); }}
                  type="button"
                >
                  <RotateCcw aria-hidden="true" size={14} /> Reset to defaults
                </button>
              )}
              <span className="text-xs text-muted-foreground">
                {errors.size ? "Not saved: fix the highlighted rows." : locations ? "Saved on this device." : "Using the default locations."}
              </span>
            </div>

            <p className="mt-4 text-xs text-muted-foreground">
              Removing a location never moves products. If Shopify still has products there, it stays on the floor marked
              "Not in settings". Location codes use S, F, D, or C because those are the letters the Retail scan reads from SKUs.
            </p>
          </>
        )}
      </div>
    </section>
  );
}
