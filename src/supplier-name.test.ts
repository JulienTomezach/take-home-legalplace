import { describe, expect, it } from "vitest";
import { labelNamesSupplier, supplierKeys, words } from "./supplier-name";

describe("words", () => {
  it("uppercases, strips accents and splits on punctuation", () => {
    expect(words("Bureau Vallée")).toEqual(["BUREAU", "VALLEE"]);
    expect(words("Metro Cash & Carry")).toEqual(["METRO", "CASH", "CARRY"]);
    expect(words("CB SLACK T0123")).toEqual(["CB", "SLACK", "T0123"]);
  });

  it("returns nothing for a missing text", () => {
    expect(words(null)).toEqual([]);
    expect(words("")).toEqual([]);
  });
});

describe("supplierKeys", () => {
  it("skips legal forms and generic prefixes", () => {
    expect(supplierKeys("Cabinet Lefebvre Avocats")?.brand).toBe("LEFEBVRE");
    expect(supplierKeys("SCI des Lilas")?.brand).toBe("LILAS");
    expect(supplierKeys("La Poste")?.brand).toBe("POSTE");
  });

  it("returns null when no meaningful word is left", () => {
    expect(supplierKeys(null)).toBeNull();
    expect(supplierKeys("")).toBeNull();
    expect(supplierKeys("SAS")).toBeNull();
  });
});

describe("labelNamesSupplier", () => {
  // Seed scenario 4: the old substring test found "sfr" inside "sfri".
  it("compares whole words: SFR is not SFRI", () => {
    const label = "VIR TRANSFERT SFRI SARL";
    expect(labelNamesSupplier(label, "SFRI SARL")).toBe(true);
    expect(labelNamesSupplier(label, "SFR")).toBe(false);
  });

  // Seed scenario 13b: Sage must win over Qonto.
  it("finds Sage SAS in a Sage direct debit, not Qonto", () => {
    const label = "PRLV SEPA SAGE";
    expect(labelNamesSupplier(label, "Sage SAS")).toBe(true);
    expect(labelNamesSupplier(label, "Qonto")).toBe(false);
  });

  it("never matches a missing or empty supplier name", () => {
    expect(labelNamesSupplier("PRLV SEPA ASSURANCE", null)).toBe(false);
    expect(labelNamesSupplier("PRLV SEPA ASSURANCE", "")).toBe(false);
  });

  it("ignores accents and case", () => {
    expect(labelNamesSupplier("VIR BUREAU VALLEE", "Bureau Vallée")).toBe(true);
    expect(labelNamesSupplier("prlv sepa docusign", "Docusign France")).toBe(true);
  });

  it("matches on the brand when the bank drops the rest of the name", () => {
    expect(labelNamesSupplier("CB METRO PARIS NANTERRE", "Metro Cash & Carry")).toBe(true);
    expect(labelNamesSupplier("CB SLACK T0123", "Slack Technologies")).toBe(true);
    expect(labelNamesSupplier("VIR SEPA LEFEBVRE AVOCATS", "Cabinet Lefebvre Avocats")).toBe(true);
  });

  it("matches the glued form of a two-word name", () => {
    expect(labelNamesSupplier("CB TOTALENERGIES STATION", "Total Energies")).toBe(true);
  });

  it("does not confuse two firms that share a generic prefix", () => {
    expect(labelNamesSupplier("VIR CABINET MARTIN", "Cabinet Bernard Conseil")).toBe(false);
  });

  // Seed scenario 2: neither supplier appears in the label.
  it("finds no supplier in a label that names none", () => {
    expect(labelNamesSupplier("PRLV SEPA FACT 0512", "Bureau Vallée")).toBe(false);
    expect(labelNamesSupplier("PRLV SEPA FACT 0512", "Lyreco France")).toBe(false);
  });
});
