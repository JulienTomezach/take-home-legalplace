// Runs the real job against a real Postgres loaded with the seed.
// The seed holds 13 hand-made scenarios: transaction e00000NN-… goes with
// invoice f00000NN-…. Each test below states the expected outcome.

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AlreadyRunningError, runAutoMatching, Summary, UnknownCompanyError } from "./auto-match";
import { freshTestDatabase } from "./test-database";

const SIREN = "900997767";

function tx(scenario: number, copy = 1): string {
  const nn = String(scenario).padStart(2, "0");
  return `e00000${nn}-0000-4000-8000-00000000000${copy}`;
}

type State = {
  matchedNumber: string | null;
  matchSource: string | null;
  isDuplicate: boolean;
  candidateNumbers: string[];
};

async function stateOf(pool: Pool, transactionId: string): Promise<State> {
  const { rows } = await pool.query(
    `select i.invoice_number as "matchedNumber",
            t.match_source as "matchSource",
            t.duplicate_of is not null as "isDuplicate",
            coalesce((select array_agg(ci.invoice_number order by ci.invoice_number)
                        from match_candidate mc
                        join buying_invoice ci on ci.id = mc.invoice_id
                       where mc.transaction_id = t.id), '{}') as "candidateNumbers"
       from transaction t
       left join buying_invoice i on i.id = t.matched_invoice_id
      where t.id = $1`,
    [transactionId],
  );
  if (rows.length !== 1) throw new Error(`no transaction ${transactionId}`);
  return rows[0];
}

const matched = (number: string): State => ({
  matchedNumber: number, matchSource: "auto", isDuplicate: false, candidateNumbers: [],
});
const untouched: State = { matchedNumber: null, matchSource: null, isDuplicate: false, candidateNumbers: [] };

describe("auto-matching on the seed", () => {
  let pool: Pool;
  let summary: Summary;

  beforeAll(async () => {
    pool = await freshTestDatabase();
    summary = await runAutoMatching(pool, SIREN);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
  });

  it.each([
    [1, "a plain match (control)", tx(1), matched("DS-2026-0210")],
    [3, "cents that a float would lose (512.83 + 102.57)", tx(3), matched("CBC-117")],
    [4, "SFRI SARL, not SFR", tx(4), matched("SFRI-2026-031")],
    [7, "due date exactly 30 days after", tx(7), matched("CM-2026-0329")],
    [8, "an invoice already marked Paid", tx(8), matched("ADB-99120")],
    [12, "the rent: first copy matched", tx(12, 1), matched("LOYER-2026-12")],
    [13, "an invoice with no supplier name", tx(13, 1), matched("ASS-2026-01")],
    [13, "Sage, not Qonto (empty invoice number)", tx(13, 2), matched("SG-2026-0127")],
  ])("scenario %i, %s: matched", async (_n, _what, id, expected) => {
    expect(await stateOf(pool, id)).toEqual(expected);
  });

  it("scenario 2: two suppliers, label names neither: ambiguous, both kept for review", async () => {
    expect(await stateOf(pool, tx(2))).toEqual({
      ...untouched, candidateNumbers: ["BV-2026-0441", "LY-88412"],
    });
  });

  it("scenario 5: the match already in the seed is kept as is", async () => {
    expect(await stateOf(pool, tx(5, 1))).toEqual({ ...untouched, matchedNumber: "OVH-FR-551230" });
  });

  it("scenario 5: a second OVH debit can't take the invoice already matched", async () => {
    expect(await stateOf(pool, tx(5, 2))).toEqual(untouched);
  });

  it.each([
    [6, "invoice without a due date", tx(6)],
    [9, "incoming money", tx(9)],
    [10, "deleted invoice", tx(10)],
    [11, "transaction on an account that doesn't exist", tx(11)],
  ])("scenario %i, %s: not matched", async (_n, _what, id) => {
    expect(await stateOf(pool, id)).toEqual(untouched);
  });

  it("scenario 12: the rent imported twice: second copy flagged, not matched", async () => {
    expect(await stateOf(pool, tx(12, 2))).toEqual({ ...untouched, isDuplicate: true });
  });

  it("never pairs two transactions with one invoice", async () => {
    const { rows } = await pool.query(
      `select matched_invoice_id from transaction
        where matched_invoice_id is not null
        group by 1 having count(*) > 1`,
    );
    expect(rows).toEqual([]);
  });

  // Whole-seed numbers, so a change of behaviour shows up in review.
  it("reports what it did", () => {
    expect(summary).toEqual({
      companyId: "c0000000-0000-4000-8000-00000000000a",
      duplicates: 1,
      considered: 982,
      matched: 348,
      matchedByReference: 16,
      ambiguous: 155,
      otherSupplier: 48,
      noCandidate: 431,
    });
  });

  it("matches nothing new when run again", async () => {
    const before = await pool.query("select count(*)::int as n from transaction where matched_invoice_id is not null");
    const again = await runAutoMatching(pool, SIREN);
    const after = await pool.query("select count(*)::int as n from transaction where matched_invoice_id is not null");
    expect(again.matched).toBe(0);
    expect(again.duplicates).toBe(0);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it("refuses an unknown SIREN instead of doing nothing silently", async () => {
    await expect(runAutoMatching(pool, "000000000")).rejects.toBeInstanceOf(UnknownCompanyError);
  });

  it("refuses to run while another run holds the company's lock", async () => {
    const other = await pool.connect();
    try {
      await other.query("begin");
      await other.query(
        "select pg_advisory_xact_lock(hashtext('auto-matching'), hashtext($1))",
        ["c0000000-0000-4000-8000-00000000000a"],
      );
      await expect(runAutoMatching(pool, SIREN)).rejects.toBeInstanceOf(AlreadyRunningError);
    } finally {
      await other.query("rollback");
      other.release();
    }
  });
});

describe("auto-matching next to a person", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = await freshTestDatabase();
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("never overwrites a match made by hand", async () => {
    // Someone pairs the Docusign payment with another invoice by hand.
    await pool.query(
      `update transaction
          set matched_invoice_id = 'f0000011-0000-4000-8000-000000000001', match_source = 'manual'
        where id = $1`,
      [tx(1)],
    );
    await runAutoMatching(pool, SIREN);

    expect(await stateOf(pool, tx(1))).toEqual({
      matchedNumber: "PC-0220", matchSource: "manual", isDuplicate: false, candidateNumbers: [],
    });
  });
});
