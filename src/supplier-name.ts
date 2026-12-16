// Does a bank label name a given supplier?
//
// Used only to break ties between candidates that already pass the amount
// and date rules, never to create a match on its own.
//
// The old matcher did `label.includes(supplier_name)`, a substring test:
// "SFR" was found inside "SFRI SARL", and an empty name was found everywhere.
// Here we compare whole words, after normalising both sides.

// Words that say nothing about who the supplier is: legal forms, articles,
// and generic prefixes. "Cabinet Martin" and "Cabinet Bernard Conseil" must
// not look alike because both start with "Cabinet".
const NOISE_WORDS = new Set([
  // legal forms
  "SA", "SAS", "SASU", "SARL", "EURL", "SCI", "SNC", "SE", "GMBH", "LTD", "INC",
  // articles and connectors
  "L", "LA", "LE", "LES", "D", "DE", "DES", "DU", "ET", "THE", "TO", "IN",
  // generic prefixes
  "CABINET", "FRANCE",
]);

/** Uppercase, accents removed, split on anything that is not a letter or digit. */
export function words(text: string | null | undefined): string[] {
  if (!text) return [];
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((word) => word.length > 0);
}

/**
 * The words that identify a supplier: its first meaningful word (the brand),
 * and all its meaningful words glued together.
 *
 * - Brand: banks often keep the brand and drop the rest.
 *   "Metro Cash & Carry" shows up as "CB METRO PARIS NANTERRE",
 *   "Slack Technologies" as "CB SLACK T0123".
 * - Glued form: "Total Energies" shows up as "CB TOTALENERGIES STATION".
 *
 * Returns null when nothing meaningful is left (null, empty or noise-only name).
 */
export function supplierKeys(
  supplierName: string | null | undefined,
): { brand: string; glued: string } | null {
  const meaningful = words(supplierName).filter((word) => !NOISE_WORDS.has(word));
  if (meaningful.length === 0) return null;
  return { brand: meaningful[0], glued: meaningful.join("") };
}

/** True when the label contains the supplier's brand or glued name as a whole word. */
export function labelNamesSupplier(
  label: string | null | undefined,
  supplierName: string | null | undefined,
): boolean {
  const keys = supplierKeys(supplierName);
  if (!keys) return false;
  const labelWords = new Set(words(label));
  return labelWords.has(keys.brand) || labelWords.has(keys.glued);
}
