# Findings: `src/matcher.ts`

Ranked by how much each point would hurt in production. The README sets the yardstick: **an
incorrect pairing is worse than no pairing**, because it writes a wrong accounting record that the
customer is unlikely to notice. So silent wrong matches come first, missed matches (lost
automation, more manual work) come next, and operational issues come after.

Figures come from running the job once on the seed (company `900997767`, 1,200 transactions,
35,017 invoices). It reported **508 matches in 5 min 49 s**.

The rework replaces this file, so it is no longer in the tree: read it in the first commit
(`git show $(git rev-list --max-parents=0 HEAD):src/matcher.ts`).

---

## 1. It matches records that can never be a valid pair

There is no eligibility filter. `Math.abs(transaction.amount)` turns incoming money into
"payments" of supplier invoices, `deleted_at` is ignored on both tables, `Cancelled` invoices are
candidates, and nothing stops two transactions from taking the same invoice.

**Consequence.** Of the 508 matches, **77 (15%) are wrong with certainty**: 8 incoming
transactions, 5 deleted transactions, 12 deleted invoices, 29 cancelled invoices, and 13 invoices
"paid" twice (26 matches). Each is a false accounting entry, sometimes with VAT deducted from a
cancelled invoice. One double assignment isn't even two payments: the rent line
`BNK-2026-000777` (−1,500 €) was imported twice by the bank feed, same `remote_id`.

**Fix.** Filter eligibility in SQL, and back it with a unique index on
`transaction.matched_invoice_id` so a double assignment fails instead of passing silently.

**Not a bug: `Paid` invoices.** Online services issue the invoice already paid when they charge
the card or the direct debit, so the bank line is its normal counterpart. Excluding them would
even _create_ wrong matches: `PRLV SEPA HISCOX −21.91 €` would fall on a `ToPay` Allianz invoice
instead of the `Paid` Hiscox one.

## 2. When several invoices fit, it guesses

`findMatch` returns the first candidate, however many there are, and the tie-breaker is weak:

- The label bonus is a substring test: `SFR` matches `VIR TRANSFERT SFRI SARL`, while
  `Total Energies` never matches `CB TOTALENERGIES STATION`. The invoice with an empty
  `invoice_number` gets the bonus against **every** transaction (`label.includes("")`).
- Otherwise the closest due date wins, then database row order, which isn't stable.
- The `reference` column is ignored. It is useful but not proof: of 248 references, 121 name the
  right invoice, 90 name an invoice from **another** supplier (two suppliers can use the same
  number), and 15 the right supplier with an amount off by 0.01 € or 1.00 €.

**Consequence.** **221 transactions have two or more candidates** with the right amount and date.
An exact reference settles 27 and the supplier name 13; **the other 181 are guesses written as
facts.** Typically recurring bills: `PRLV SEPA ORANGE SA −59.99 €` has 13 Orange invoices of
59.99 € in the window. The wrong one is marked paid and the right one stays open.

**Fix.** Several candidates means no match, unless an exact reference names one of them. Keep
every candidate on record, so a person picks instead of starting from scratch.

## 3. Every run re-matches everything, including what was already settled

The transaction query has no `matched_invoice_id is null` filter, and the update overwrites the
column unconditionally.

**Consequence.** Each run can silently replace an earlier match, including one a customer made
or corrected by hand, whenever a "better" candidate appears (a new invoice uploaded, an invoice
edited). The customer fixes an entry and the nightly job quietly breaks it again. Results also
depend on when the job runs, so they can't be reproduced.

**Fix.** Only process unmatched transactions. Write with a guard
(`... where id = $1 and matched_invoice_id is null`), so a match made in the meantime is never
overwritten.

## 4. Money is stored and compared as floating point

Amounts are `real` (4-byte float) columns, and the check is
`tax_free_total + vat_amount === Math.abs(amount)`.

**Consequence.**

- **Missed matches.** 501 (transaction, invoice) pairs are equal to the cent and inside the date
  window, but fail `===` because of float rounding (for example `388.69 + 77.74`).
- **Wrong matches, indirectly.** When the true invoice drops out on rounding, a coincidental
  candidate that happens to compare equal can win instead.
- **Lost cents on large amounts.** `real` keeps about 7 significant digits, so amounts above
  roughly 100,000 € can't store cents exactly: `1234567.89` is stored as `1234567.9`. That loss
  happens at write time, and no migration can bring the cent back.

**Fix.** A migration to `numeric(12,2)` (or integer cents), and comparison in cents. The migration
itself has a trap: Postgres's direct cast `real::numeric` keeps only 6 significant digits, so
`12345.67` becomes `12345.7` and `99999.99` becomes `100000`. Converting through text
(`round(x::text::numeric, 2)`) is exact for everything `real` still holds. On the seed, all 72,335
amounts have at most 2 decimals (max 4,961.23 €) and convert with no difference.

## 5. The date window depends on the server's timezone

`pg` returns the `date` column as a JS `Date` at **local** midnight, while `due_date` is a string
that `new Date()` parses as **UTC** midnight. `dayDiff` then floors a difference that is off by
the timezone offset.

**Consequence.** On a host set to Europe/Paris the window is **[−4, +29] days** instead of the
specified [−3, +30]. An invoice due 4 days _before_ the payment is accepted (a wrong-match
source), and one due 30 days after is rejected. On a UTC host it's correct, so behaviour changes
with deployment config and works in CI but not on a laptop, or the reverse. Separately,
`due_date` is a `varchar`: 1,051 invoices have an empty one, which silently becomes `NaN` and
drops out.

**Fix.** Compute the window in SQL on real `date` values (a migration from `varchar` to `date`),
or compare calendar-date strings without going through `Date`.

## 6. Errors are swallowed, and the summary hides them

`catch (e) { console.log("skip", e) }` continues the loop. The single invoice with a `null`
`supplier_name` makes `normalizeLabel` throw, so every transaction for which it is a candidate is
skipped, and logged like a normal line. An unknown SIREN crashes with
`Cannot read properties of undefined`. The final line reports matches, but not failures.

**Consequence.** A data-quality problem in one invoice quietly disables matching for unrelated
transactions, and nobody is alerted: the job "succeeds". On-call can't tell a bad run from a
quiet day.

**Fix.** Validate inputs up front, fail loudly on unexpected errors (non-zero exit), and report
matched / ambiguous / no-candidate / failed counts.

## 7. No trace of what the job decided, or why

A match is a bare `matched_invoice_id`. There is no record of whether it came from the job or a
human, when it was made, by which version of the rules, or what the alternatives were.

**Consequence.** Since a wrong pairing is "unlikely to be noticed", the only way to find and undo
the damage from a bad run (points 1–5) is a trace of it. Without one, a bug can't be scoped, its
matches can't be reverted, and auto-matches can't be told apart from manual ones (which point 3
needs).

**Fix.** Store at least the source (auto/manual), the timestamp, and the rule that fired, either
on the transaction or in a `match` table.

## 8. It is slow, and slow runs will overlap

`getCandidates` runs **inside** the loop: all 35,017 invoices are fetched again for each of the
1,200 transactions, about 42 million rows over the wire, filtered in JS. One company takes almost
6 minutes.

**Consequence.** The run time grows with transactions × invoices, so the largest customers get
slower first. Once runs exceed their schedule they overlap, and with no lock or database
transaction, two runs race on the same rows, making point 1's double assignments more likely.

**Fix.** Load candidates once (or let SQL join on amount and date with an index), and take an
advisory lock per company.

## 9. SQL is built by string interpolation

Every query embeds values with `'${...}'`.

**Consequence.** Today the only external input is the SIREN, hard-coded in `main.ts`, so this
isn't exploitable as shipped. That's why it ranks here and not first. But the function's
signature invites calling it from an API or a queue, and at that point a crafted SIREN becomes
SQL injection on a database holding accounting data. It's also a correctness bug: a supplier
name or value containing `'` breaks the query.

**Fix.** Parameterised queries (`$1`) everywhere. Cheap, so it ships with the rework anyway.

## 10. The schema and the tests don't protect anything

- **Schema.** No foreign keys, no `not null`, `siren` isn't unique (`rows: [company]` silently
  takes the first), and nothing stops an invoice being matched twice. `remote_id`, the bank's own
  id for a line, is only meaningful per account (the same `BNK-2026-000777` also names an
  unrelated line on another account), but nothing enforces `(account_id, remote_id)` as unique, so
  a bank line imported twice is stored twice (see point 1). Without a foreign key on
  `transaction.account_id`, a bank line can point to an account that doesn't exist: the seed has
  one (`CB PAPETERIE CENTRALE`, 99 €). It belongs to no company, so no job will ever match it, and
  nobody is told. It should be refused at import, or flagged.
- **Tests.** They cover only `normalizeLabel` and `dayDiff`, and the `dayDiff` test passes only
  because both arguments are strings. It never exercises the `Date` path that the job actually
  uses (point 5).

**Consequence.** Every bug above shipped green. The data layer accepts whatever the job writes.

**Fix.** Constraints by migration, and tests on the matching rules themselves: one case per
point above.

---

## The rework, in short

SQL finds the candidates (hard rules), a pure function `decide()` picks one or none (soft rules),
and the whole run is written in one database transaction.

| Point | What the rework does                                                                                                                                                                                                                                                                                                                             | Where it's tested                    |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| 1     | Eligibility in SQL: outgoing, booked, not deleted, invoice not cancelled and not already matched. Unique index on `matched_invoice_id`. A bank line imported twice is flagged (`duplicate_of`) and never matched.                                                                                                                                | scenarios 5, 9, 10, 12               |
| 2     | Supplier names compared as whole words. When the label names a supplier, other suppliers' invoices are dropped. Several candidates left: an exact, non-empty reference picks one, otherwise nothing is matched and every candidate goes to `match_candidate`.                                                                                    | scenarios 2, 4, 13; `decide.test.ts` |
| 3     | Only unmatched transactions are processed; every write re-checks `matched_invoice_id is null`.                                                                                                                                                                                                                                                   | second run, manual match kept        |
| 4     | Migration to `numeric(12,2)` through text; exact comparison in SQL.                                                                                                                                                                                                                                                                              | scenario 3                           |
| 5     | The window is computed in SQL on calendar dates, no timezone involved.                                                                                                                                                                                                                                                                           | scenario 7                           |
| 6     | Unknown or duplicated SIREN is an error; any failure rolls back the run and exits with code 1. The summary counts every outcome.                                                                                                                                                                                                                 | unknown SIREN                        |
| 7     | `match_source` (auto / manual) and `matched_at` on each match.                                                                                                                                                                                                                                                                                   |                                      |
| 8     | One query for all candidates, backed by an index on `(company_id, tax_free_total + vat_amount)`: right after a reset that query went from 17.7 s to 0.16 s. A per-company advisory lock refuses an overlapping run, and the chosen invoices are re-read `FOR SHARE` before writing, so a concurrent deletion or cancellation rolls the run back. | lock held elsewhere                  |
| 9     | Parameterised queries everywhere.                                                                                                                                                                                                                                                                                                                |                                      |
| 10    | A foreign key and the unique index on `matched_invoice_id`; unit tests on the rules, integration tests on a real Postgres.                                                                                                                                                                                                                       | `npm test`                           |

**On the seed:** 348 matches, 155 transactions left for review, in under a second (was 508 matches,
at least 77 of them wrong, in 5 min 49 s). The seed's 13 hand-made scenarios each have an
integration test. One of them is a trap I first misread: `CB PAPETERIE CENTRALE` sits on an
account that doesn't exist, so it is correctly left alone (point 10).

**One rule goes beyond the brief.** The brief matches on amount and date only. On the seed, 27
transactions had exactly one such candidate, from another supplier than the one the label names
(`VIR TRANSGOURMET` paired with an Accor Hotels invoice). The rework refuses those: a coincidence
of amount and date is not a payment. When the label names no known supplier
(`PRLV SEPA ASSURANCE`), amount and date still decide alone.

## What I left out, what product needs to decide, what comes next

**Left out on purpose**

- **One payment for several invoices, or several payments for one invoice.** The schema allows
  one invoice per transaction, and the data shows no real case: of the transactions with no candidate,
  92% "find" two invoices summing to their amount, which is coincidence, not signal. It needs a
  strong signal first (a reference listing the invoices, a known instalment plan).
- **Amount tolerance.** 15 references name the right supplier with an amount off by 0.01 € or
  1.00 €. They stay unmatched.
- **Constraints the seed itself breaks:** unique `(account_id, remote_id)`, a foreign key on
  `transaction.account_id`, `due_date` as a real `date` (1,051 are empty). Each needs a data
  cleanup first; until then the job copes (dedupe, orphan lines ignored, empty dates skipped).
- **Pending bank lines** are skipped until the bank books them.
- **Prefix matching of names.** It would match `OVHcloud` invoices to `OVH SAS` labels, but it
  would also bring back `SFR` inside `SFRI`. Those few stay a missed match, not a wrong one.
- **Not covered by a test:** an invoice changed during a run. The code guards it (`FOR SHARE`,
  rollback), but the race is hard to reproduce reliably.

**For product to decide**

- Keep the supplier rule above? It trades a few missed matches for no coincidental ones.
- Should an invoice with no supplier name be matched on amount and date alone? It is today.
- How do the ambiguous cases reach a person (155 on the seed), and who resolves them?
- Is a small amount tolerance acceptable, and for which suppliers?

**What comes next**

- A review screen on `match_candidate`: the person picks, the choice is saved as `manual`.
- Let users teach the matcher: confirm once that `OVH SAS` in the bank means `OVHcloud`, or that a
  monthly debit pays a given contract, and reuse it automatically. A small company adds only a few
  new suppliers a month, so a handful of answers would settle most of the recurring cases.
- Record which rule made each match (single candidate, reference) and a run id, so a bad run can
  be found and undone.
- Fix ingestion: refuse duplicate bank lines and unknown accounts at import, then add the
  constraints listed above.
- Alert on failed runs, and on a sudden rise in ambiguous or unmatched transactions.
