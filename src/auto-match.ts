// The auto-matching job for one company, in three steps inside one database
// transaction (either the whole run is saved, or nothing is):
//
// 1. load:   SQL finds the candidates (hard rules: amount, date window,
//            invoice still available).
// 2. decide: decideAll() picks one invoice or none (soft rules: supplier,
//            reference, one invoice per payment). Pure code, unit-tested.
// 3. save:   matches and review candidates are written.
//
// Safety properties:
// - Only transactions with no match yet are touched, so a match made by a
//   person (or by an earlier run) is never overwritten.
// - Every UPDATE re-checks `matched_invoice_id is null`, and a unique index
//   refuses two transactions on one invoice even if this code had a bug.
// - A per-company advisory lock stops two runs from overlapping. Other
//   writers (a person matching by hand, a deletion) are handled at write
//   time: re-checked rows, the unique index, and a rollback if anything moved.
// - All values go through query parameters, never into the SQL text.

import { Pool, PoolClient } from "pg";
import { decideAll, RunDecisions, TransactionToMatch } from "./decide";

export type Summary = {
  companyId: string;
  /** Lines marked as copies of a bank line imported twice. */
  duplicates: number;
  /** Transactions considered in this run. */
  considered: number;
  matched: number;
  matchedByReference: number;
  /** Left unmatched, candidates stored in match_candidate for a human. */
  ambiguous: number;
  /** Refused: the label names another supplier than every candidate's. */
  otherSupplier: number;
  noCandidate: number;
};

export class AlreadyRunningError extends Error {}
export class UnknownCompanyError extends Error {}

export async function runAutoMatching(pool: Pool, siren: string): Promise<Summary> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const summary = await matchCompany(client, siren);
    await client.query("commit");
    return summary;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

async function matchCompany(client: PoolClient, siren: string): Promise<Summary> {
  const companyId = await findCompany(client, siren);
  await lockCompany(client, companyId);
  const duplicates = await markDuplicates(client, companyId);

  const { transactions, knownSuppliers } = await loadCandidates(client, companyId);
  const decisions = decideAll(transactions, knownSuppliers);
  await saveDecisions(client, companyId, decisions);

  return {
    companyId,
    duplicates,
    considered: transactions.length,
    matched: decisions.matches.length,
    matchedByReference: decisions.matches.filter((m) => m.byReference).length,
    ambiguous: decisions.ambiguous.size,
    otherSupplier: decisions.otherSupplier,
    noCandidate: decisions.noCandidate,
  };
}

async function findCompany(client: PoolClient, siren: string): Promise<string> {
  const company = await client.query<{ id: string }>("select id from company where siren = $1", [siren]);
  if (company.rowCount !== 1) {
    // siren has no unique constraint: refuse to guess between two companies.
    throw new UnknownCompanyError(`expected one company with SIREN ${siren}, found ${company.rowCount}`);
  }
  return company.rows[0].id;
}

/** Released automatically at commit or rollback. */
async function lockCompany(client: PoolClient, companyId: string): Promise<void> {
  const lock = await client.query<{ locked: boolean }>(
    "select pg_try_advisory_xact_lock(hashtext('auto-matching'), hashtext($1)) as locked",
    [companyId],
  );
  if (!lock.rows[0].locked) {
    throw new AlreadyRunningError(`auto-matching is already running for company ${companyId}`);
  }
}

/**
 * A bank line imported twice has the same remote_id on the same account.
 * Keep the first copy (a matched one if any, else the smallest id) and point
 * the others to it with duplicate_of, so they are never matched.
 */
async function markDuplicates(client: PoolClient, companyId: string): Promise<number> {
  const result = await client.query(
    `with ranked as (
       select t.id,
              first_value(t.id) over w as original_id,
              row_number() over w as copy_rank
         from transaction t
         join account a on a.id = t.account_id
        where a.company_id = $1
          and t.remote_id is not null
          and t.deleted_at is null
       window w as (partition by t.account_id, t.remote_id
                    order by (t.matched_invoice_id is null), t.id)
     )
     update transaction t
        set duplicate_of = r.original_id
       from ranked r
      where t.id = r.id
        and r.copy_rank > 1
        and t.duplicate_of is null
        and t.matched_invoice_id is null`,
    [companyId],
  );
  return result.rowCount ?? 0;
}

/**
 * Every transaction to match, each with its candidate invoices, in one query.
 * The left join keeps transactions that have no candidate.
 */
async function loadCandidates(
  client: PoolClient,
  companyId: string,
): Promise<{ transactions: TransactionToMatch[]; knownSuppliers: (string | null)[] }> {
  const rows = await client.query<{
    transaction_id: string;
    label: string | null;
    reference: string | null;
    invoice_id: string | null;
    supplier_name: string | null;
    invoice_number: string | null;
  }>(
    `select t.id as transaction_id, t.label, t.reference,
            i.id as invoice_id, i.supplier_name, i.invoice_number
       from transaction t
       join account a on a.id = t.account_id
       left join buying_invoice i
         on i.company_id = a.company_id
        and i.deleted_at is null
        and i.invoice_status is distinct from 'Cancelled'
        -- exact cents: both sides are numeric(12,2)
        and i.tax_free_total + i.vat_amount = -t.amount
        -- due date from 3 days before to 30 days after the payment, in
        -- calendar days (date arithmetic, so no timezone is involved);
        -- an empty or malformed due date gives null, so no candidate
        and case when i.due_date ~ '^\\d{4}-\\d{2}-\\d{2}$' then i.due_date::date end
            between t.date - 3 and t.date + 30
        -- still available: not already paired with any transaction
        and not exists (select 1 from transaction m where m.matched_invoice_id = i.id)
      where a.company_id = $1
        -- outgoing, confirmed by the bank, not deleted, not matched yet, not
        -- a copy. Pending lines wait: the bank may still change or cancel
        -- them, and the next run picks them up once they are booked.
        and t.amount < 0
        and t.status = 'Booked'
        and t.deleted_at is null
        and t.matched_invoice_id is null
        and t.duplicate_of is null
        and t.date is not null
      order by t.date, t.id`,
    [companyId],
  );

  const byId = new Map<string, TransactionToMatch>();
  for (const row of rows.rows) {
    let transaction = byId.get(row.transaction_id);
    if (!transaction) {
      transaction = { id: row.transaction_id, label: row.label, reference: row.reference, candidates: [] };
      byId.set(row.transaction_id, transaction);
    }
    if (row.invoice_id) {
      transaction.candidates.push({
        id: row.invoice_id,
        supplierName: row.supplier_name,
        invoiceNumber: row.invoice_number,
      });
    }
  }

  const suppliers = await client.query<{ supplier_name: string | null }>(
    "select distinct supplier_name from buying_invoice where company_id = $1",
    [companyId],
  );
  return { transactions: [...byId.values()], knownSuppliers: suppliers.rows.map((r) => r.supplier_name) };
}

async function saveDecisions(client: PoolClient, companyId: string, decisions: RunDecisions): Promise<void> {
  const { matches, ambiguous } = decisions;

  if (matches.length > 0) {
    // The lock only keeps other runs of this job out. A person (or another
    // service) may delete or cancel an invoice while we decide. FOR SHARE
    // waits for such a change, re-checks the rows on their latest version,
    // and blocks further changes until we commit.
    const stillValid = await client.query(
      `select id from buying_invoice
        where id = any($1::uuid[])
          and deleted_at is null
          and invoice_status is distinct from 'Cancelled'
          for share`,
      [matches.map((m) => m.invoiceId)],
    );
    if (stillValid.rowCount !== matches.length) {
      throw new Error("an invoice changed during the run; nothing was saved, run again");
    }

    const updated = await client.query(
      `update transaction t
          set matched_invoice_id = m.invoice_id, match_source = 'auto', matched_at = now()
         from unnest($1::uuid[], $2::uuid[]) as m(transaction_id, invoice_id)
        where t.id = m.transaction_id
          and t.matched_invoice_id is null
          and t.deleted_at is null`,
      [matches.map((m) => m.transactionId), matches.map((m) => m.invoiceId)],
    );
    // We hold the lock and filtered on the same condition: a difference means
    // the data changed under us. Roll back rather than save a partial run.
    if (updated.rowCount !== matches.length) {
      throw new Error(`expected to match ${matches.length} transactions, updated ${updated.rowCount}`);
    }
  }

  // Review candidates from an earlier run may be stale (an invoice got
  // matched since, or a transaction did): rebuild them for this company.
  await client.query(
    `delete from match_candidate mc
      using transaction t, account a
      where mc.transaction_id = t.id and a.id = t.account_id and a.company_id = $1`,
    [companyId],
  );
  const pairs = [...ambiguous].flatMap(([transactionId, invoiceIds]) =>
    invoiceIds.map((invoiceId) => ({ transactionId, invoiceId })),
  );
  if (pairs.length > 0) {
    await client.query(
      `insert into match_candidate (transaction_id, invoice_id)
       select * from unnest($1::uuid[], $2::uuid[])`,
      [pairs.map((p) => p.transactionId), pairs.map((p) => p.invoiceId)],
    );
  }
}
