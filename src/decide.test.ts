import { describe, expect, it } from "vitest";
import { Candidate, decide, decideAll } from "./decide";

const KNOWN = [
  "Orange", "Hiscox", "Allianz", "Sage SAS", "Qonto", "SFR", "SFRI SARL",
  "Bureau Vallée", "Lyreco France", "Transgourmet", "Accor Hotels", null,
];

function invoice(id: string, supplierName: string | null, invoiceNumber: string | null = id): Candidate {
  return { id, supplierName, invoiceNumber };
}

describe("decide", () => {
  it("returns none when there is no candidate", () => {
    expect(decide({ label: "PRLV SEPA ORANGE SA", reference: null }, [], KNOWN))
      .toEqual({ kind: "none", reason: "no-candidate" });
  });

  it("matches a single candidate from the supplier the label names", () => {
    expect(decide({ label: "PRLV SEPA ORANGE SA", reference: null }, [invoice("o1", "Orange")], KNOWN))
      .toEqual({ kind: "matched", invoiceId: "o1", reason: "single-candidate" });
  });

  // Seen 27 times in the seed: same amount, date in the window, wrong supplier.
  it("refuses a single candidate when the label names another supplier", () => {
    expect(decide({ label: "VIR TRANSGOURMET", reference: null }, [invoice("a1", "Accor Hotels")], KNOWN))
      .toEqual({ kind: "none", reason: "label-names-another-supplier" });
  });

  // Seed scenario 13a: the rule is amount + date, and nothing contradicts it.
  it("matches a single candidate with no supplier when the label names nobody known", () => {
    expect(decide({ label: "PRLV SEPA ASSURANCE", reference: null }, [invoice("x1", null)], KNOWN))
      .toEqual({ kind: "matched", invoiceId: "x1", reason: "single-candidate" });
  });

  // Seed scenario 4.
  it("picks SFRI SARL over SFR", () => {
    const candidates = [invoice("sfr", "SFR"), invoice("sfri", "SFRI SARL")];
    expect(decide({ label: "VIR TRANSFERT SFRI SARL", reference: null }, candidates, KNOWN))
      .toEqual({ kind: "matched", invoiceId: "sfri", reason: "single-candidate" });
  });

  // Seed scenario 13b: Qonto's empty invoice number must not count as cited.
  it("picks Sage over Qonto, ignoring an empty reference", () => {
    const candidates = [invoice("qonto", "Qonto", ""), invoice("sage", "Sage SAS", "SG-2026-0127")];
    expect(decide({ label: "PRLV SEPA SAGE", reference: "" }, candidates, KNOWN))
      .toEqual({ kind: "matched", invoiceId: "sage", reason: "single-candidate" });
  });

  it("uses an exact reference to single out one of several same-supplier bills", () => {
    const candidates = [invoice("F-2026-00015", "Orange"), invoice("F-2026-00016", "Orange"), invoice("F-2026-00017", "Orange")];
    expect(decide({ label: "PRLV SEPA ORANGE SA F-2026-00016", reference: "f-2026-00016 " }, candidates, KNOWN))
      .toEqual({ kind: "matched", invoiceId: "F-2026-00016", reason: "reference" });
  });

  it("leaves identical bills ambiguous when nothing tells them apart", () => {
    const candidates = [invoice("o1", "Orange"), invoice("o2", "Orange")];
    expect(decide({ label: "PRLV SEPA ORANGE SA", reference: null }, candidates, KNOWN))
      .toEqual({ kind: "ambiguous", invoiceIds: ["o1", "o2"] });
  });

  it("ignores a reference that cites an invoice outside the candidates", () => {
    const candidates = [invoice("o1", "Orange"), invoice("o2", "Orange")];
    expect(decide({ label: "PRLV SEPA ORANGE SA F-2026-00001", reference: "F-2026-00001" }, candidates, KNOWN))
      .toEqual({ kind: "ambiguous", invoiceIds: ["o1", "o2"] });
  });

  // Seed scenario 2: "0512" is a date, not an invoice number.
  it("leaves two suppliers ambiguous when the label names neither", () => {
    const candidates = [invoice("bv", "Bureau Vallée"), invoice("ly", "Lyreco France")];
    expect(decide({ label: "PRLV SEPA FACT 0512", reference: null }, candidates, KNOWN))
      .toEqual({ kind: "ambiguous", invoiceIds: ["bv", "ly"] });
  });

  it("keeps only the named supplier's invoices in an ambiguous result", () => {
    const candidates = [invoice("h1", "Hiscox"), invoice("h2", "Hiscox"), invoice("al", "Allianz")];
    expect(decide({ label: "PRLV SEPA HISCOX", reference: null }, candidates, KNOWN))
      .toEqual({ kind: "ambiguous", invoiceIds: ["h1", "h2"] });
  });
});

describe("decideAll", () => {
  it("matches each transaction to its own invoice", () => {
    const result = decideAll([
      { id: "t1", label: "PRLV SEPA ORANGE SA", reference: null, candidates: [invoice("o1", "Orange")] },
      { id: "t2", label: "PRLV SEPA HISCOX", reference: null, candidates: [invoice("h1", "Hiscox")] },
      { id: "t3", label: "PRLV SEPA HISCOX", reference: null, candidates: [] },
    ], KNOWN);
    expect(result.matches).toEqual([
      { transactionId: "t1", invoiceId: "o1", byReference: false },
      { transactionId: "t2", invoiceId: "h1", byReference: false },
    ]);
    expect(result.noCandidate).toBe(1);
  });

  // Two real debits of the same amount, one invoice: which one paid it?
  it("matches neither transaction when both would take the same invoice", () => {
    const result = decideAll([
      { id: "t1", label: "PRLV SEPA ORANGE SA", reference: null, candidates: [invoice("o1", "Orange")] },
      { id: "t2", label: "PRLV SEPA ORANGE SA", reference: null, candidates: [invoice("o1", "Orange")] },
    ], KNOWN);
    expect(result.matches).toEqual([]);
    expect(result.ambiguous).toEqual(new Map([["t1", ["o1"]], ["t2", ["o1"]]]));
  });
});
