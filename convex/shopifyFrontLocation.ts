/**
 * Front-of-store locations live at the end of a variant SKU as
 * `<Fixture><Unit>R<Row>`, e.g. `12345-S1R1` or `10042F1R3`.
 * Shared by the Convex scan and the extension's floor map.
 */
export type FrontFixtureType = "S" | "F" | "D" | "C";

export type FrontLocation = {
  /** Normalized code, e.g. "D1R4". */
  code: string;
  type: FrontFixtureType;
  unit: number;
  row: number;
  /** Fixture unit, e.g. "D1". */
  unitId: string;
  /** Where the code starts in the trimmed SKU, for highlighting it. */
  index: number;
};

// The code must be the whole SKU or follow a separator or a digit, so words
// ending in letters like "...ACS1R1" never count as a location.
const LOCATION = /(?:^|[\s\-_.\/#:|,;]|(?<=\d))([SFDC])0*([1-9]\d?)R0*([1-9]\d?)$/i;

export function parseFrontLocation(sku: string | null | undefined): FrontLocation | null {
  if (typeof sku !== "string") return null;
  const value = sku.trim();
  const match = LOCATION.exec(value);
  if (!match) return null;
  const type = match[1].toUpperCase() as FrontFixtureType;
  const unit = Number(match[2]);
  const row = Number(match[3]);
  const index = value.length - match[0].replace(/^[\s\-_.\/#:|,;]/, "").length;
  return { code: `${type}${unit}R${row}`, type, unit, row, unitId: `${type}${unit}`, index };
}

/**
 * Rewrites the trailing front-of-house location code on a SKU, or appends one
 * (with `-`) if the item is not currently shelved in FOH.
 */
export function rewriteSkuForFrontLocation(
  sku: string | null | undefined,
  targetLocationCode: string,
): string {
  const target = parseFrontLocation(targetLocationCode);
  if (!target || target.index !== 0) {
    throw new Error(`Invalid front-of-house location code: ${targetLocationCode}`);
  }
  const value = typeof sku === "string" ? sku.trim() : "";
  if (!value) return target.code;
  const existing = parseFrontLocation(value);
  const next = existing
    ? `${value.slice(0, existing.index)}${target.code}`
    : /[\s\-_.\/#:|,;]$/.test(value)
      ? `${value}${target.code}`
      : `${value}-${target.code}`;
  if (next.length > 255) {
    throw new Error("Updated SKU exceeds Shopify's 255-character limit.");
  }
  return next;
}
