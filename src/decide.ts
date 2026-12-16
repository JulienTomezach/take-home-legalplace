// Given one bank transaction and the invoices that pass the hard rules
// (exact amount, due date in the window, invoice still available), decide
// whether to match, and to which invoice.
//
// No database here: the SQL layer finds the candidates, this function only
// decides, so every rule can be unit-tested.
//
// Guiding rule from the brief: an incorrect pairing is worse than no pairing.
// So we match only when exactly one candidate is left standing, and when in
// doubt we return the candidates for a human to choose.

import { labelNamesSupplier } from "./supplier-name";

export type Transaction = {
  label: string | null;
  reference: string | null;
};

export type Candidate = {
  id: string;
  supplierName: string | null;
  invoiceNumber: string | null;
};

export type Decision =
  | { kind: "matched"; invoiceId: string; reason: "single-candidate" | "reference" }
  | { kind: "ambiguous"; invoiceIds: string[] }
  | { kind: "none"; reason: "no-candidate" | "label-names-another-supplier" };

/**
 * @param knownSuppliers supplier names of the company's invoices. Used to tell
 *   "the label names nobody we know" from "the label names someone else".
 */
export function decide(
  transaction: Transaction,
  candidates: Candidate[],
  knownSuppliers: Iterable<string | null>,
): Decision {
  if (candidates.length === 0) return { kind: "none", reason: "no-candidate" };

  // 1. Supplier filter. When the label names one of the company's suppliers,
  //    a candidate from another supplier is a coincidence of amount and date,
  //    not a payment of that invoice. Keep only the named supplier's invoices.
  //    When the label names nobody we know ("PRLV SEPA ASSURANCE"), we have no
  //    signal either way and keep every candidate.
  const labelNamesSomeone = [...knownSuppliers].some((name) =>
    labelNamesSupplier(transaction.label, name),
  );
  const remaining = labelNamesSomeone
    ? candidates.filter((c) => labelNamesSupplier(transaction.label, c.supplierName))
    : candidates;

  if (remaining.length === 0) return { kind: "none", reason: "label-names-another-supplier" };
  if (remaining.length === 1) {
    return { kind: "matched", invoiceId: remaining[0].id, reason: "single-candidate" };
  }

  // 2. Reference. Among candidates that already fit, an exact invoice number
  //    singles one out (e.g. one Orange bill among 13 identical ones).
  //    An empty reference means nothing: it would equal every empty number.
  const reference = normalizeNumber(transaction.reference);
  if (reference) {
    const cited = remaining.filter((c) => normalizeNumber(c.invoiceNumber) === reference);
    if (cited.length === 1) {
      return { kind: "matched", invoiceId: cited[0].id, reason: "reference" };
    }
  }

  // 3. Nothing tells them apart: leave it to a human.
  return { kind: "ambiguous", invoiceIds: remaining.map((c) => c.id) };
}

function normalizeNumber(value: string | null): string {
  return (value ?? "").trim().toUpperCase();
}

export type TransactionToMatch = Transaction & { id: string; candidates: Candidate[] };

export type RunDecisions = {
  matches: { transactionId: string; invoiceId: string; byReference: boolean }[];
  /** Transaction id -> the invoices a person should choose from. */
  ambiguous: Map<string, string[]>;
  otherSupplier: number;
  noCandidate: number;
};

/**
 * Decides a whole run. On top of decide(), one rule needs every transaction
 * at once: if two transactions would take the same invoice, we can't tell
 * which payment is the right one, so neither is matched and both go to review.
 */
export function decideAll(
  transactions: TransactionToMatch[],
  knownSuppliers: Iterable<string | null>,
): RunDecisions {
  const suppliers = [...knownSuppliers];
  const claims = new Map<string, { transactionId: string; byReference: boolean }[]>();
  const result: RunDecisions = { matches: [], ambiguous: new Map(), otherSupplier: 0, noCandidate: 0 };

  for (const transaction of transactions) {
    const decision = decide(transaction, transaction.candidates, suppliers);
    if (decision.kind === "matched") {
      const list = claims.get(decision.invoiceId) ?? [];
      list.push({ transactionId: transaction.id, byReference: decision.reason === "reference" });
      claims.set(decision.invoiceId, list);
    } else if (decision.kind === "ambiguous") {
      result.ambiguous.set(transaction.id, decision.invoiceIds);
    } else if (decision.reason === "label-names-another-supplier") {
      result.otherSupplier++;
    } else {
      result.noCandidate++;
    }
  }

  for (const [invoiceId, list] of claims) {
    if (list.length === 1) {
      result.matches.push({ ...list[0], invoiceId });
    } else {
      for (const claim of list) result.ambiguous.set(claim.transactionId, [invoiceId]);
    }
  }
  return result;
}
