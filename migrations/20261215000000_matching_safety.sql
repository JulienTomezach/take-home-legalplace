-- Make the database refuse the mistakes the matching job used to make, and give it a place to
-- record what it decided.

-- 1. Money as exact decimals instead of 4-byte floats.
--    Convert through text: a direct real::numeric cast keeps only 6 significant digits
--    (12345.67 would become 12345.7). Through text, every value real still holds is exact.
alter table transaction
  alter column amount type numeric(12, 2) using round(amount::text::numeric, 2);
alter table buying_invoice
  alter column tax_free_total type numeric(12, 2) using round(tax_free_total::text::numeric, 2),
  alter column vat_amount type numeric(12, 2) using round(vat_amount::text::numeric, 2);

-- 2. A match must point to an invoice that exists, and an invoice can be matched only once.
alter table transaction
  add constraint transaction_matched_invoice_fk
  foreign key (matched_invoice_id) references buying_invoice (id);
create unique index transaction_matched_invoice_unique
  on transaction (matched_invoice_id)
  where matched_invoice_id is not null;

-- 3. Where a match came from, and when. A match with no source predates this migration.
alter table transaction
  add column match_source varchar(16) check (match_source in ('auto', 'manual')),
  add column matched_at timestamptz;

-- 4. A bank line imported twice: the copy points to the line it duplicates and is never matched.
alter table transaction
  add column duplicate_of uuid references transaction (id);

-- 5. Every candidate of a transaction the job could not decide, for a human to choose from.
create table match_candidate (
  transaction_id uuid not null references transaction (id),
  invoice_id uuid not null references buying_invoice (id),
  created_at timestamptz not null default now(),
  primary key (transaction_id, invoice_id)
);
